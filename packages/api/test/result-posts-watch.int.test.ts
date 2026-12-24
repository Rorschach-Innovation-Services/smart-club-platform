/**
 * Results posts change tracking (plan Task 10) against dynalite with the REAL app and repo:
 *
 *  - POST /admin/result-posts/downloads stores the SERVER's fingerprint (a client's is only a
 *    hint), with `watchUntil` = `to` + 7 days at 23:59 SAST;
 *  - GET /admin/result-posts carries `sinceDownload`: the live diff (changes + affected slides);
 *  - GET /admin/result-posts/alerts reads the stored pending changes only, and
 *    POST /admin/result-posts/handled clears them;
 *  - after `watchUntil` the weekend is final and never listed or alerted;
 *  - tenant isolation, the admin gate (rep 403), the feature gate (404) and validation (400).
 *
 * The watched weekend is "yesterday + today" so it is inside its watch window whatever day the
 * suite runs; the final one is a fixed weekend long past.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { Series, StoredFixtureResult, TenantConfig } from '../src/types.js';
import type { WeekendPosts } from '../../engine/src/resultPosts.js';
import {
  fingerprintPosts,
  POSTS_FINGERPRINT_LIMITS,
  type PostChange,
} from '../../engine/src/resultPostsDiff.js';
import {
  dynaliteEnv,
  freePort,
  startDynalite,
  stopDynalite,
  withLocalUploads,
} from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubResultPostsWatch';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const T = 'dolphins';
const OTHER = 'titans';
const NOFEAT = 'lions';
const devAuth = (email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub: email, email, memberships })).toString('base64');
const ADMIN = devAuth('admin@test', [{ tenantId: T, role: 'admin', clubIds: [] }]);
const ADMIN2 = devAuth('second@test', [{ tenantId: T, role: 'admin', clubIds: [] }]);
const OTHER_ADMIN = devAuth('admin@titans', [{ tenantId: OTHER, role: 'admin', clubIds: [] }]);
const NOFEAT_ADMIN = devAuth('admin@lions', [{ tenantId: NOFEAT, role: 'admin', clubIds: [] }]);
const REP = devAuth('rep@test', [{ tenantId: T, role: 'rep', clubIds: ['c1'] }]);

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');

const call = (
  method: string,
  path: string,
  opts: { auth?: string; tenant?: string; body?: unknown; raw?: string } = {},
) =>
  app.request(path, {
    method,
    headers: {
      'x-tenant': opts.tenant ?? T,
      'x-dev-auth': opts.auth ?? ADMIN,
      'content-type': 'application/json',
    },
    ...(opts.raw !== undefined
      ? { body: opts.raw }
      : opts.body !== undefined
        ? { body: JSON.stringify(opts.body) }
        : {}),
  });
const json = async <X = Record<string, unknown>>(res: Response) => (await res.json()) as X;

const day = (offset: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};
const FROM = day(-1);
const TO = day(0);
const OLD_FROM = '2026-10-17';
const OLD_TO = '2026-10-18';

interface SinceDownload {
  downloadedAt: string;
  by: { name?: string; email?: string };
  changes: PostChange[];
  affectedSlides: string[];
  signature: string;
  watchUntil: string;
  final: boolean;
  handled: boolean;
}
type PostsResponse = WeekendPosts & { sinceDownload: SinceDownload | null };
interface Alert {
  from: string;
  to: string;
  count: number;
  lines: string[];
  watchUntil: string;
}

const getPosts = async (from = FROM, to = TO, auth = ADMIN, tenant = T) => {
  const res = await call('GET', `/admin/result-posts?from=${from}&to=${to}`, { auth, tenant });
  assert.equal(res.status, 200, await res.clone().text());
  return json<PostsResponse>(res);
};
/** What the SPA does after a download: fingerprint the posts it rendered and record it. */
const download = async (from = FROM, to = TO, auth = ADMIN, tenant = T) => {
  const { sinceDownload: _s, ...posts } = await getPosts(from, to, auth, tenant);
  const res = await call('POST', '/admin/result-posts/downloads', {
    auth,
    tenant,
    body: { from, to, fingerprint: fingerprintPosts(posts) },
  });
  assert.equal(res.status, 200, await res.clone().text());
  return json<{
    from: string;
    to: string;
    downloadedAt: string;
    watchUntil: string;
    final: boolean;
    fingerprintMatched: boolean;
  }>(res);
};
const alerts = async (auth = ADMIN, tenant = T) => {
  const res = await call('GET', '/admin/result-posts/alerts', { auth, tenant });
  assert.equal(res.status, 200, await res.clone().text());
  return json<Alert[]>(res);
};
/** Stand-in for the sync's change check (Task 11): store the live diff as pending changes. */
const runCheck = async (from = FROM, to = TO, tenant = T) => {
  const watch = (await repo.getResultPostsWatch(tenant, from))!;
  const since = (await getPosts(from, to, ADMIN, tenant)).sinceDownload!;
  await repo.setResultPostsPendingChanges(
    tenant,
    from,
    watch.downloadedAt,
    since.changes.length
      ? {
          count: since.changes.length,
          lines: since.changes.map((c) => c.text),
          signature: since.signature,
          checkedAt: new Date().toISOString(),
        }
      : null,
  );
  return since;
};

const P = (id: string, name: string) => ({ teamId: id, clubId: id, name });
const series = (id: string, fixtures: unknown[]): Series =>
  ({
    id,
    name: id,
    leagueKey: 'premier',
    startDate: '2026-09-01',
    teams: ['c1', 'c2', 'c3', 'c4'],
    participants: [P('c1', 'Alpha'), P('c2', 'Bravo'), P('c3', 'Charlie'), P('c4', 'Delta')],
    fixtures,
    kind: 'series',
    maxOvers: 20,
    approved: true,
    released: true,
    releasedAt: '2026-09-01T00:00:00.000Z',
    version: 1,
  }) as unknown as Series;
const fx = (id: string, date: string, home: string, away: string) => ({
  id,
  round: 1,
  date,
  time: '10:00',
  home,
  away,
});
const result = (
  tenant: string,
  f: string,
  at: string,
  over: Partial<StoredFixtureResult> = {},
): StoredFixtureResult => ({
  seriesId: 's-premier',
  fixtureId: f,
  ref: `smartclub:${tenant}:fixture:s-premier:${f}`,
  orderAt: at,
  recordedAt: at,
  resultSource: 'live',
  noResult: false,
  storedAt: at,
  homeScore: '160/5 (20)',
  awayScore: '120/9 (20)',
  winner: 'home',
  summary: 'won by 40 runs',
  ...over,
});
const config = (tenant: string, on = true): TenantConfig =>
  ({
    tenant,
    branding: { name: tenant, title: tenant, logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    features: { medicoachSync: true, resultPosts: on },
    resultPosts: { template: 'dolphins-pipeline' },
    leagues: [{ key: 'premier', label: 'Premier League', district: 'D' }],
  }) as unknown as TenantConfig;

const seedTenant = async (tenant: string, on = true) => {
  await repo.putTenantConfig(config(tenant, on));
  await repo.putSeries(
    tenant,
    series('s-premier', [
      fx('f1', FROM, 'c1', 'c2'),
      fx('f2', TO, 'c3', 'c4'),
      fx('f-old', OLD_FROM, 'c1', 'c3'),
    ]),
  );
  await repo.putFixtureResultIfNewer(tenant, result(tenant, 'f1', `${FROM}T16:00:00.000Z`));
  await repo.putFixtureResultIfNewer(tenant, result(tenant, 'f2', `${TO}T06:00:00.000Z`));
  await repo.putFixtureResultIfNewer(tenant, result(tenant, 'f-old', `${OLD_FROM}T16:00:00.000Z`));
};

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  ({ app } = await import('../src/index.js'));
  repo = await import('../src/repo.js');
  await seedTenant(T);
  await seedTenant(OTHER);
  await seedTenant(NOFEAT, false);
});

after(async () => {
  await stopDynalite(ddb);
});

describe('results posts: download, change, alert, handled', () => {
  test('a download stores the server fingerprint and starts the 7-day watch', async () => {
    const d = await download();
    assert.equal(d.fingerprintMatched, true);
    assert.equal(d.final, false);
    assert.equal(d.watchUntil, `${day(7)}T21:59:59.999Z`); // 23:59 SAST, 7 days after `to`

    const since = (await getPosts()).sinceDownload!;
    assert.deepEqual(since.changes, []);
    assert.deepEqual(since.affectedSlides, []);
    assert.equal(since.final, false);
    assert.deepEqual(since.by, { email: 'admin@test' });
    assert.equal(since.watchUntil, d.watchUntil);
    assert.deepEqual(await alerts(), []);

    // Stored: one weekend item, no player names, the downloader by user id.
    const watch = (await repo.getResultPostsWatch(T, FROM))!;
    assert.deepEqual(watch.downloaders, ['admin@test']);
    assert.equal(watch.to, TO);
  });

  test('a changed result shows in sinceDownload with the affected slides', async () => {
    await repo.putFixtureResultIfNewer(
      T,
      result(T, 'f1', `${FROM}T18:00:00.000Z`, { homeScore: '170/5 (20)' }),
    );
    const posts = await getPosts();
    const since = posts.sinceDownload!;
    const lines = since.changes.map((c) => c.text);
    assert.ok(lines.includes('Alpha v Bravo: score 160/5 → 170/5'), lines.join('\n'));
    const resultsSlide = posts.slides.find(
      (s) => s.kind === 'results' && s.cards.some((c) => c.fixtureId === 'f1'),
    )!;
    assert.ok(since.affectedSlides.includes(resultsSlide.id), since.affectedSlides.join(','));
    // Every affected id is a slide of the CURRENT posts.
    for (const id of since.affectedSlides)
      assert.ok(
        posts.slides.some((s) => s.id === id),
        id,
      );
    assert.equal(since.handled, false);

    // The alerts read stored items only: nothing until a check has stored the changes.
    assert.deepEqual(await alerts(), []);
    await runCheck();
    const [a, ...rest] = await alerts();
    assert.equal(rest.length, 0);
    assert.equal(a.from, FROM);
    assert.equal(a.to, TO);
    assert.equal(a.count, since.changes.length);
    assert.ok(a.lines.includes('Alpha v Bravo: score 160/5 → 170/5'));
  });

  test('Mark as handled clears the alert until something else changes', async () => {
    const res = await call('POST', '/admin/result-posts/handled', { body: { from: FROM } });
    assert.equal(res.status, 200, await res.clone().text());
    const body = await json<{ handledSignature: string; count: number }>(res);
    assert.ok(body.count > 0);
    assert.deepEqual(await alerts(), []);
    assert.equal((await getPosts()).sinceDownload!.handled, true);

    // A further change gives a new signature: the alert is back after the next check.
    await repo.putFixtureResultIfNewer(
      T,
      result(T, 'f2', `${TO}T08:00:00.000Z`, { awayScore: '121/9 (20)' }),
    );
    await runCheck();
    const back = await alerts();
    assert.equal(back.length, 1);
    assert.ok(back[0].lines.includes('Charlie v Delta: score 120/9 → 121/9'), back[0].lines.join());
  });

  test('a new download resets the changes and adds the downloader once', async () => {
    await download(FROM, TO, ADMIN2);
    await download(FROM, TO, ADMIN);
    assert.deepEqual(await alerts(), []);
    assert.deepEqual((await getPosts()).sinceDownload!.changes, []);
    const watch = (await repo.getResultPostsWatch(T, FROM))!;
    assert.deepEqual(watch.downloaders, ['second@test', 'admin@test']);
    assert.equal(watch.pendingChanges, undefined);
  });

  test("a client's fingerprint is only a hint: the server's is stored", async () => {
    const { sinceDownload: _s, ...posts } = await getPosts();
    const forged = fingerprintPosts(posts);
    // Claim the downloaded slides showed something else.
    forged.cards['s-premier:f1'].sides[0].score = '999/0';
    const res = await call('POST', '/admin/result-posts/downloads', {
      body: { from: FROM, to: TO, fingerprint: forged },
    });
    assert.equal(res.status, 200);
    assert.equal((await json<{ fingerprintMatched: boolean }>(res)).fingerprintMatched, false);
    assert.deepEqual((await getPosts()).sinceDownload!.changes, []);
  });

  test('after watchUntil the weekend is final and never listed or alerted', async () => {
    const d = await download(OLD_FROM, OLD_TO);
    assert.equal(d.watchUntil, '2026-10-25T21:59:59.999Z');
    assert.equal(d.final, true);
    await repo.putFixtureResultIfNewer(
      T,
      result(T, 'f-old', `${OLD_FROM}T19:00:00.000Z`, { homeScore: '150/5 (20)' }),
    );
    const since = (await getPosts(OLD_FROM, OLD_TO)).sinceDownload!;
    assert.equal(since.final, true);
    assert.ok(since.changes.length > 0); // still diffed on the page, just no longer watched

    await runCheck(OLD_FROM, OLD_TO);
    const listed = await repo.listWatchedResultPosts(T, new Date().toISOString());
    assert.deepEqual(
      listed.map((w) => w.from),
      [FROM],
    );
    assert.ok((await alerts()).every((a) => a.from !== OLD_FROM));
  });

  test('a GET for another window ending elsewhere has no sinceDownload', async () => {
    assert.equal((await getPosts(FROM, FROM)).sinceDownload, null);
  });
});

describe('results posts change tracking: isolation and gates', () => {
  test("another tenant never sees this tenant's downloads", async () => {
    assert.equal((await getPosts(FROM, TO, OTHER_ADMIN, OTHER)).sinceDownload, null);
    assert.deepEqual(await alerts(OTHER_ADMIN, OTHER), []);
    const res = await call('POST', '/admin/result-posts/handled', {
      auth: OTHER_ADMIN,
      tenant: OTHER,
      body: { from: FROM },
    });
    assert.equal(res.status, 404);
    assert.equal((await json<{ code: string }>(res)).code, 'rp-no-download');
    // An admin of one tenant can't act on another by switching the tenant header.
    const cross = await call('GET', '/admin/result-posts/alerts', {
      auth: OTHER_ADMIN,
      tenant: T,
    });
    assert.equal(cross.status, 403);
  });

  test('a club rep is refused (403) on every route', async () => {
    for (const [m, p, body] of [
      ['POST', '/admin/result-posts/downloads', { from: FROM, to: TO }],
      ['GET', '/admin/result-posts/alerts', undefined],
      ['POST', '/admin/result-posts/handled', { from: FROM }],
    ] as const) {
      const res = await call(m, p, { auth: REP, body });
      assert.equal(res.status, 403, `${m} ${p}`);
    }
  });

  test('feature off: 404 feature_off on every route', async () => {
    const { sinceDownload: _s, ...posts } = await getPosts();
    for (const [m, p, body] of [
      [
        'POST',
        '/admin/result-posts/downloads',
        { from: FROM, to: TO, fingerprint: fingerprintPosts(posts) },
      ],
      ['GET', '/admin/result-posts/alerts', undefined],
      ['POST', '/admin/result-posts/handled', { from: FROM }],
    ] as const) {
      const res = await call(m, p, { auth: NOFEAT_ADMIN, tenant: NOFEAT, body });
      assert.equal(res.status, 404, `${m} ${p}`);
      assert.equal((await json<{ code: string }>(res)).code, 'feature_off');
    }
  });

  test('a malformed download is refused (400 rp-validation; 413 when too big)', async () => {
    const { sinceDownload: _s, ...posts } = await getPosts();
    const fp = fingerprintPosts(posts);
    const bad: unknown[] = [
      { from: FROM, to: TO },
      { from: FROM, to: TO, fingerprint: { ...fp, v: 2 } },
      { from: FROM, to: TO, fingerprint: { ...fp, cards: 'nope' } },
      { from: FROM, to: TO, fingerprint: { ...fp, slides: { x: { h: 'Not A Hash', t: 'x' } } } },
      { from: FROM, to: day(1), fingerprint: fp }, // another window than the fingerprint's
      { from: 'yesterday', to: TO, fingerprint: fp },
      [],
    ];
    for (const body of bad) {
      const res = await call('POST', '/admin/result-posts/downloads', { body });
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
      assert.equal((await json<{ code: string }>(res)).code, 'rp-validation');
    }
    const notJson = await call('POST', '/admin/result-posts/downloads', { raw: '{nope' });
    assert.equal(notJson.status, 400);
    const huge = await call('POST', '/admin/result-posts/downloads', {
      raw: JSON.stringify({
        from: FROM,
        to: TO,
        pad: 'x'.repeat(POSTS_FINGERPRINT_LIMITS.maxBytes + 8192),
      }),
    });
    assert.equal(huge.status, 413);
    // Nothing was recorded by any of them for a fresh weekend.
    assert.equal(await repo.getResultPostsWatch(T, day(1)), null);
  });

  test('handled for a weekend never downloaded is 404; a bad date is 400', async () => {
    const res = await call('POST', '/admin/result-posts/handled', { body: { from: day(-5) } });
    assert.equal(res.status, 404);
    const bad = await call('POST', '/admin/result-posts/handled', { body: { from: 'x' } });
    assert.equal(bad.status, 400);
  });

  test('tenant erasure removes the download watches', async () => {
    await download(FROM, TO, OTHER_ADMIN, OTHER);
    assert.ok(await repo.getResultPostsWatch(OTHER, FROM));
    await withLocalUploads(() => repo.eraseTenantData(OTHER));
    assert.equal(await repo.getResultPostsWatch(OTHER, FROM), null);
  });
});
