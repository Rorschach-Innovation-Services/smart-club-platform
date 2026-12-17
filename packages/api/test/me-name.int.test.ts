/**
 * Self-serve display name (`PUT /me/name`) through the REAL Hono app on an in-process dynalite:
 *
 *  - a signed-in user sets, changes and clears only their OWN name (trimmed, 1–60 characters,
 *    no control characters; 400 `name-invalid` with a plain message otherwise);
 *  - `GET /me` returns it; a re-invite to the union keeps it;
 *  - audited `user.name.update`, NOT masked;
 *  - results posts use it: the download stores `downloadedBy.name`, `GET /admin/result-posts`
 *    names the downloader (`sinceDownload.by.name`, their current name), and change notices
 *    greet them by first name ("Hi Sipho"), else "Hi there".
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type {
  AuditDetail,
  AuditEntry,
  Series,
  StoredFixtureResult,
  TenantConfig,
  UserProfile,
} from '../src/types.js';
import { fingerprintPosts } from '../../engine/src/resultPostsDiff.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubMeNameTest';
const TENANT = 'dolphins';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const devAuth = (sub: string, tenant = TENANT) =>
  Buffer.from(
    JSON.stringify({
      sub,
      email: `${sub}@example.com`,
      memberships: [{ tenantId: tenant, role: 'admin', clubIds: [] }],
    }),
  ).toString('base64');

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let watch: typeof import('../src/result-posts-watch.js');
let posts: typeof import('../src/result-posts.js');

const call = (method: string, path: string, auth: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { 'x-tenant': TENANT, 'x-dev-auth': auth, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function json<T>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  const text = await r.text();
  assert.equal(r.status, status, text);
  return JSON.parse(text) as T;
}

const config = (): TenantConfig =>
  ({
    tenant: TENANT,
    branding: { name: 'KZN Coastal', title: 'KZN Coastal', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    features: { medicoachSync: true, resultPosts: true },
    resultPosts: { template: 'dolphins-pipeline' },
    leagues: [{ key: 'premier', label: 'Premier League', district: 'D' }],
  }) as unknown as TenantConfig;

const profile = (sub: string, over: Partial<UserProfile> = {}): UserProfile => ({
  sub,
  email: `${sub}@example.com`,
  memberships: [{ tenantId: TENANT, role: 'admin', clubIds: [] }],
  onboardingSeen: {},
  ...over,
});

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
  ({ app } = await import('../src/index.js'));
  watch = await import('../src/result-posts-watch.js');
  posts = await import('../src/result-posts.js');
  await repo.putTenantConfig(config());
});

after(async () => {
  await stopDynalite(ddb);
});

describe('PUT /me/name', () => {
  test('sets the caller’s own name, trimmed; GET /me returns it; null clears it', async () => {
    await repo.putUser(profile('u-set', { cell: '+27821234567' }));
    const auth = devAuth('u-set');
    const put = await json<UserProfile>(call('PUT', '/me/name', auth, { name: '  Alex Example ' }));
    assert.equal(put.name, 'Alex Example');
    const me = await json<UserProfile>(call('GET', '/me', auth));
    assert.equal(me.name, 'Alex Example');
    assert.equal(me.cell, '+27821234567'); // other fields untouched
    assert.deepEqual(me.memberships, profile('u-set').memberships);
    // Accents and apostrophes are fine; exactly 60 characters is fine.
    const accented = await json<UserProfile>(call('PUT', '/me/name', auth, { name: "Zoë O'Neil" }));
    assert.equal(accented.name, "Zoë O'Neil");
    const sixty = 'é'.repeat(60);
    assert.equal(
      (await json<UserProfile>(call('PUT', '/me/name', auth, { name: sixty }))).name,
      sixty,
    );

    const cleared = await json<UserProfile>(call('PUT', '/me/name', auth, { name: null }));
    assert.equal(cleared.name, undefined);
    assert.equal((await repo.getUser('u-set'))?.name, undefined);
    assert.equal((await repo.getUser('u-set'))?.cell, '+27821234567');
  });

  test('a missing (deleted) profile is never recreated: 404 profile-missing', async () => {
    const body = await json<{ code: string; error: string }>(
      call('PUT', '/me/name', devAuth('u-gone'), { name: 'Sipho' }),
      404,
    );
    assert.equal(body.code, 'profile-missing');
    assert.equal(body.error, "Your Smart Club profile wasn't found. Sign out and back in.");
    assert.equal(await repo.getUser('u-gone'), null);
  });

  test('only ever writes the caller’s own profile', async () => {
    await repo.putUser(profile('u-self'));
    await repo.putUser(profile('u-other'));
    await json(call('PUT', '/me/name', devAuth('u-self'), { name: 'Self', sub: 'u-other' }));
    assert.equal((await repo.getUser('u-self'))?.name, 'Self');
    assert.equal((await repo.getUser('u-other'))?.name, undefined);
  });

  test('rejects empty, too long, control characters and non-strings (400 name-invalid)', async () => {
    await repo.putUser(profile('u-bad', { name: 'Kept' }));
    const auth = devAuth('u-bad');
    for (const [name, pattern] of [
      ['', /Enter your name/],
      ['   ', /Enter your name/],
      ['x'.repeat(61), /at most 60 characters/],
      ['Sipho\nExample', /single line/],
      ['Tab\there', /single line/],
      [42, /Send your name/],
      [undefined, /Send your name/],
    ] as const) {
      const r = await call('PUT', '/me/name', auth, name === undefined ? {} : { name });
      assert.equal(r.status, 400, String(name));
      const body = (await r.json()) as { error: string; code: string };
      assert.equal(body.code, 'name-invalid');
      assert.match(body.error, pattern);
    }
    assert.equal((await repo.getUser('u-bad'))?.name, 'Kept');
  });

  test('requires a signed-in user', async () => {
    const r = await app.request('/me/name', {
      method: 'PUT',
      headers: { 'x-tenant': TENANT, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Anon' }),
    });
    assert.equal(r.status, 401);
  });

  test('a re-invite to the union keeps the name', async () => {
    await repo.putUser(profile('u-keep'));
    await json(call('PUT', '/me/name', devAuth('u-keep'), { name: 'Keeper' }));
    const { addAdminMembership } = await import('../src/tenant-admin.js');
    await addAdminMembership('u-keep', 'u-keep@example.com', TENANT);
    assert.equal((await repo.getUser('u-keep'))?.name, 'Keeper');
  });

  test('audited as user.name.update, not masked', async () => {
    await repo.putUser(profile('u-audit'));
    const auth = devAuth('u-audit');
    await json(call('PUT', '/me/name', auth, { name: 'Ayanda' }));
    const page = await json<{ items: AuditEntry[] }>(
      call('GET', `/admin/audit/entity/user/u-audit?limit=50`, auth),
    );
    const entries = page.items.filter((e) => e.action === 'user.name.update');
    assert.equal(entries.length, 1, JSON.stringify(page.items.map((e) => e.action)));
    const e = entries[0];
    const { detail } = await json<{ detail: AuditDetail | null }>(
      call('GET', `/admin/audit/entry/${encodeURIComponent(e.at)}/${e.id}`, auth),
    );
    const changes = detail?.targets.find((t) => t.type === 'user' && t.id === 'u-audit')?.changes;
    assert.deepEqual(changes, [{ field: 'name', to: 'Ayanda' }]);
  });
});

describe('results posts use the name', () => {
  const FROM = '2026-10-17';
  const TO = '2026-10-18';
  /** 10:00 SAST on the Monday after: inside the notice window. */
  const IN = new Date('2026-10-19T08:00:00.000Z');

  const P = (id: string, name: string) => ({ teamId: id, clubId: id, name });
  const series: Series = {
    id: 's-premier',
    name: 's-premier',
    leagueKey: 'premier',
    startDate: '2026-09-01',
    teams: ['c1', 'c2'],
    participants: [P('c1', 'Alpha'), P('c2', 'Bravo')],
    fixtures: [{ id: 'f1', round: 1, date: FROM, time: '10:00', home: 'c1', away: 'c2' }],
    kind: 'series',
    maxOvers: 20,
    approved: true,
    released: true,
    releasedAt: '2026-09-01T00:00:00.000Z',
    version: 1,
  } as unknown as Series;
  const result = (at: string, homeScore: string): StoredFixtureResult => ({
    seriesId: 's-premier',
    fixtureId: 'f1',
    ref: `smartclub:${TENANT}:fixture:s-premier:f1`,
    orderAt: at,
    recordedAt: at,
    resultSource: 'live',
    noResult: false,
    storedAt: at,
    homeScore,
    awayScore: '120/9 (20)',
    winner: 'home',
    summary: 'won by 40 runs',
  });

  test('the download stores the name; the GET names the downloader as they are now', async () => {
    await repo.putSeries(TENANT, series);
    await repo.putFixtureResultIfNewer(TENANT, result(`${FROM}T16:00:00.000Z`, '160/5 (20)'));
    await repo.putUser(profile('sipho', { name: 'Alex Example' }));
    const auth = devAuth('sipho');
    const page = await json<Parameters<typeof fingerprintPosts>[0]>(
      call('GET', `/admin/result-posts?from=${FROM}&to=${TO}`, auth),
    );
    await json(
      call('POST', '/admin/result-posts/downloads', auth, {
        from: FROM,
        to: TO,
        fingerprint: fingerprintPosts(page),
      }),
    );
    const w = (await repo.getResultPostsWatch(TENANT, FROM))!;
    assert.deepEqual(w.downloadedBy, {
      sub: 'sipho',
      email: 'sipho@example.com',
      name: 'Alex Example',
    });
    let since = await json<{ sinceDownload: { by: { name?: string; email?: string } } }>(
      call('GET', `/admin/result-posts?from=${FROM}&to=${TO}`, auth),
    );
    assert.deepEqual(since.sinceDownload.by, {
      email: 'sipho@example.com',
      name: 'Alex Example',
    });
    // A name changed after the download shows as it is now.
    await json(call('PUT', '/me/name', auth, { name: 'Sipho D.' }));
    since = await json(call('GET', `/admin/result-posts?from=${FROM}&to=${TO}`, auth));
    assert.equal(since.sinceDownload.by.name, 'Sipho D.');
  });

  test('change notices greet by first name, else "there"; the email says "Hi Sipho,"', async () => {
    const T = 'greet';
    await repo.putTenantConfig({ ...config(), tenant: T } as TenantConfig);
    await repo.putSeries(T, series);
    await repo.putFixtureResultIfNewer(T, result(`${FROM}T16:00:00.000Z`, '160/5 (20)'));
    const member = (sub: string, name?: string) =>
      repo.putUser({
        sub,
        email: `${sub}@example.com`,
        memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
        onboardingSeen: {},
        ...(name ? { name } : {}),
      });
    await member('g-named', '  Sipho   Example ');
    await member('g-plain');
    const at = new Date(`${TO}T18:00:00.000Z`);
    const built = await posts.loadWeekendPosts(T, FROM, TO, { repo, now: () => at });
    for (const sub of ['g-named', 'g-plain'])
      await repo.putResultPostsDownload(T, {
        from: FROM,
        to: TO,
        fingerprint: fingerprintPosts(built),
        downloadedAt: at.toISOString(),
        downloadedBy: { sub },
        watchUntil: posts.resultPostsWatchUntil(TO),
      });
    await repo.putFixtureResultIfNewer(T, result(`${FROM}T17:30:00.000Z`, '171/5 (20)'));
    const sent: Array<{ sub: string; name: string }> = [];
    await watch.checkResultPostsChanges(
      T,
      { kind: 'sync', summary: { status: 'ok', counts: { resultsStored: 1, resultsCleared: 0 } } },
      {
        repo,
        now: () => IN,
        linkOrigin: async () => 'https://x.example.com',
        whatsappTemplateStatus: () => 'registered',
        log: () => {},
        captureException: () => {},
        sendNotice: async (n) => {
          sent.push({ sub: n.recipient.sub, name: n.recipient.name });
          return n.channels.map((channel) => ({ channel, status: 'sent' as const }));
        },
      },
    );
    assert.deepEqual(
      sent.sort((a, b) => a.sub.localeCompare(b.sub)),
      [
        { sub: 'g-named', name: 'Sipho' },
        { sub: 'g-plain', name: 'there' },
      ],
    );
    const { resultPostsChangedEmailContent } = await import('../src/notify/email.js');
    const email = resultPostsChangedEmailContent({
      recipientName: 'Sipho',
      orgName: 'KZN Coastal',
      weekendText: 'Sat 17 – Sun 18 Oct',
      from: FROM,
      count: 1,
      lines: ['Alpha v Bravo: score 160/5 → 171/5'],
    });
    assert.ok(email.text.startsWith('Hi Sipho,'), email.text);
    const plain = resultPostsChangedEmailContent({
      recipientName: 'there',
      orgName: 'KZN Coastal',
      weekendText: 'Sat 17 – Sun 18 Oct',
      from: FROM,
      count: 1,
      lines: ['x'],
    });
    assert.ok(plain.text.startsWith('Hi there,'));
    const { resultPostsChangedParams } = await import('../src/notify/whatsapp.js');
    const params = resultPostsChangedParams({
      recipientName: 'Sipho',
      orgName: 'KZN Coastal',
      weekendText: 'Sat 17 – Sun 18 Oct',
      count: 1,
      link: 'https://x.example.com/admin/result_posts?from=2026-10-17',
    });
    assert.deepEqual(params[0], { type: 'text', text: 'Sipho' });
  });
});
