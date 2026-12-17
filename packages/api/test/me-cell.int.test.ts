/**
 * Self-serve WhatsApp cell (`PUT /me/cell`) through the REAL Hono app on an in-process dynalite:
 *
 *  - a signed-in user sets, changes and clears only their OWN cell; South African numbers are
 *    normalised to `+27…`, anything else is a 400 with a plain message;
 *  - `GET /me` returns it to the user themself; a re-invite keeps it;
 *  - the change is audited `user.cell.update` with the value masked (never stored);
 *  - with a cell on file, the results-posts change notice carries it and goes by WhatsApp.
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
const TABLE = 'SmartClubMeCellTest';
const TENANT = 'dolphins';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const devAuth = (sub: string, email: string, tenant = TENANT) =>
  Buffer.from(
    JSON.stringify({ sub, email, memberships: [{ tenantId: tenant, role: 'admin', clubIds: [] }] }),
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

const profile = (sub: string): UserProfile => ({
  sub,
  email: `${sub}@example.com`,
  memberships: [{ tenantId: TENANT, role: 'admin', clubIds: [] }],
  onboardingSeen: {},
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

describe('PUT /me/cell', () => {
  test('sets the caller’s own cell, normalised, and GET /me returns it', async () => {
    await repo.putUser(profile('u-set'));
    const auth = devAuth('u-set', 'u-set@example.com');
    const put = await json<UserProfile>(call('PUT', '/me/cell', auth, { cell: '082 123 4567' }));
    assert.equal(put.cell, '+27821234567');
    const me = await json<UserProfile>(call('GET', '/me', auth));
    assert.equal(me.cell, '+27821234567');
    // Other profile fields are untouched.
    assert.deepEqual(me.memberships, profile('u-set').memberships);
    assert.equal(me.email, 'u-set@example.com');

    for (const [input, out] of [
      ['+27 82 123 4567', '+27821234567'],
      ['27-71-555-0101', '+27715550101'],
      ['(060) 123 4567', '+27601234567'],
    ]) {
      const r = await json<UserProfile>(call('PUT', '/me/cell', auth, { cell: input }));
      assert.equal(r.cell, out, input);
    }
  });

  test('a missing (deleted) profile is never recreated: 404 profile-missing', async () => {
    const auth = devAuth('u-gone', 'u-gone@example.com');
    const body = await json<{ code: string; error: string }>(
      call('PUT', '/me/cell', auth, { cell: '082 123 4567' }),
      404,
    );
    assert.equal(body.code, 'profile-missing');
    assert.equal(body.error, "Your Smart Club profile wasn't found. Sign out and back in.");
    assert.equal(await repo.getUser('u-gone'), null);
  });

  test('only ever writes the caller’s own profile', async () => {
    await repo.putUser(profile('u-self'));
    await repo.putUser(profile('u-other'));
    const auth = devAuth('u-self', 'u-self@example.com');
    // A `sub` in the body is ignored: there is no way to name another user.
    await json(call('PUT', '/me/cell', auth, { cell: '0821112222', sub: 'u-other' }));
    assert.equal((await repo.getUser('u-self'))?.cell, '+27821112222');
    assert.equal((await repo.getUser('u-other'))?.cell, undefined);
    const other = await json<UserProfile>(
      call('GET', '/me', devAuth('u-other', 'u-other@example.com')),
    );
    assert.equal(other.cell, undefined);
  });

  test('anything that is not a South African cell is a 400 with a plain message', async () => {
    await repo.putUser({ ...profile('u-bad'), cell: '+27821234567' });
    const auth = devAuth('u-bad', 'u-bad@example.com');
    for (const cell of ['12345', '+44 7700 900123', '011 123 4567', 'call me', '', 42, undefined]) {
      const r = await call('PUT', '/me/cell', auth, cell === undefined ? {} : { cell });
      assert.equal(r.status, 400, String(cell));
      const body = (await r.json()) as { error: string };
      assert.match(body.error, /cell number/i);
    }
    // Nothing changed.
    assert.equal((await repo.getUser('u-bad'))?.cell, '+27821234567');
  });

  test('null clears the cell', async () => {
    await repo.putUser({ ...profile('u-clear'), cell: '+27821234567' });
    const auth = devAuth('u-clear', 'u-clear@example.com');
    const r = await json<UserProfile>(call('PUT', '/me/cell', auth, { cell: null }));
    assert.equal(r.cell, undefined);
    const me = await json<UserProfile>(call('GET', '/me', auth));
    assert.equal(me.cell, undefined);
    assert.equal((await repo.getUser('u-clear'))?.cell, undefined);
  });

  test('requires a signed-in user', async () => {
    const r = await app.request('/me/cell', {
      method: 'PUT',
      headers: { 'x-tenant': TENANT, 'content-type': 'application/json' },
      body: JSON.stringify({ cell: '0821234567' }),
    });
    assert.equal(r.status, 401);
  });

  test('a re-invite to the union keeps the cell', async () => {
    await repo.putUser(profile('u-keep'));
    await json(
      call('PUT', '/me/cell', devAuth('u-keep', 'u-keep@example.com'), { cell: '0829998888' }),
    );
    const { addAdminMembership } = await import('../src/tenant-admin.js');
    await addAdminMembership('u-keep', 'u-keep@example.com', TENANT);
    assert.equal((await repo.getUser('u-keep'))?.cell, '+27829998888');
  });

  test('audited as user.cell.update with the number masked', async () => {
    await repo.putUser(profile('u-audit'));
    const auth = devAuth('u-audit', 'u-audit@example.com');
    await json(call('PUT', '/me/cell', auth, { cell: '082 777 6666' }));
    await json(call('PUT', '/me/cell', auth, { cell: null }));
    const page = await json<{ items: AuditEntry[] }>(
      call('GET', `/admin/audit/entity/user/u-audit?limit=50`, auth),
    );
    const entries = page.items.filter((e) => e.action === 'user.cell.update');
    assert.equal(entries.length, 2, JSON.stringify(page.items.map((e) => e.action)));
    for (const e of entries) {
      assert.equal(e.actor.key, 'u-audit');
      const { detail } = await json<{ detail: AuditDetail | null }>(
        call('GET', `/admin/audit/entry/${encodeURIComponent(e.at)}/${e.id}`, auth),
      );
      const changes = detail?.targets.find((t) => t.type === 'user' && t.id === 'u-audit')?.changes;
      assert.deepEqual(changes, [{ field: 'cell', masked: true }]);
      const raw = JSON.stringify({ e, detail });
      // The whole number, in any stored form (a bare '777' can occur in a random id or a
      // timestamp's milliseconds, so look for the number's digit runs instead).
      for (const form of ['7776666', '777 6666', '82777', '0827776666'])
        assert.ok(!raw.includes(form), `the number is not stored (found ${form})`);
      assert.ok(!raw.includes('+2782'), 'no number is stored');
    }
  });
});

describe('results posts notices use the cell', () => {
  const FROM = '2026-10-17';
  const TO = '2026-10-18';
  const IN = new Date('2026-10-19T08:00:00.000Z'); // 10:00 SAST
  const P = (id: string, name: string) => ({ teamId: id, clubId: id, name });
  const result = (f: string, at: string, homeScore: string): StoredFixtureResult => ({
    seriesId: 's-premier',
    fixtureId: f,
    ref: `smartclub:${TENANT}:fixture:s-premier:${f}`,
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

  test('a cell set through PUT /me/cell gets the WhatsApp notice', async () => {
    await repo.putUser(profile('u-wa'));
    await json(
      call('PUT', '/me/cell', devAuth('u-wa', 'u-wa@example.com'), { cell: '082 123 4567' }),
    );
    await repo.putSeries(TENANT, {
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
    } as unknown as Series);
    await repo.putFixtureResultIfNewer(TENANT, result('f1', `${FROM}T16:00:00.000Z`, '160/5 (20)'));
    const at = new Date(`${TO}T18:00:00.000Z`);
    const built = await posts.loadWeekendPosts(TENANT, FROM, TO, { repo, now: () => at });
    await repo.putResultPostsDownload(TENANT, {
      from: FROM,
      to: TO,
      fingerprint: fingerprintPosts(built),
      downloadedAt: at.toISOString(),
      downloadedBy: { sub: 'u-wa' },
      watchUntil: posts.resultPostsWatchUntil(TO),
    });
    await repo.putFixtureResultIfNewer(TENANT, result('f1', `${FROM}T17:20:00.000Z`, '170/5 (20)'));

    const sent: Array<import('../src/result-posts-watch.js').ResultPostsNotice> = [];
    const s = await watch.checkResultPostsChanges(
      TENANT,
      { kind: 'sync', summary: { status: 'ok', counts: { resultsStored: 1, resultsCleared: 0 } } },
      {
        repo,
        now: () => IN,
        linkOrigin: async () => 'https://dolphins.club.example.com',
        whatsappTemplateStatus: () => 'registered',
        log: () => {},
        captureException: () => {},
        sendNotice: async (n) => {
          sent.push(n);
          return n.channels.map((channel) => ({ channel, status: 'sent' as const }));
        },
      },
    );
    assert.equal(s.notified, 1);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].channels, ['email', 'whatsapp']);
    assert.equal(sent[0].recipient.cell, '+27821234567');
  });
});
