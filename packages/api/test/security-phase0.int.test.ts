/**
 * Security plan Phase 0 (detection) through the REAL Hono app on an in-process dynalite:
 *
 * - Read audit (ADR 0023): `GET /clubs/:id/players` and admin `GET /clubs` write one `kind: 'read'`
 *   entry with counts and no player values; so do the clearance, review, user and doc-request
 *   lists; a refused read (403) by a member writes a `failed` read entry; a sign-in writes a
 *   `user.sign-in` entry per membership tenant (refreshes write none).
 * - Canaries (Task 0.2.3): a canary player never reaches the roster response; an unreadable canary
 *   config fails the roster read closed; a clearance or registration lookup of a canary identity
 *   raises `CanaryTouched` (EMF + log) and answers exactly as before.
 * - Volume metrics: `RegistrationLookup` and `ClearanceRequest` EMF lines.
 */
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AuditEntry, Club, PlayerRegistration } from '../src/types.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubSecurityPhase0Test';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const T = 'dolphins';
const devAuth = (sub: string, email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub, email, memberships })).toString('base64');
const ADMIN = devAuth('sub-admin', 'admin@test', [{ tenantId: T, role: 'admin', clubIds: [] }]);
const REP_A = devAuth('sub-rep-a', 'rep@test', [{ tenantId: T, role: 'rep', clubIds: ['club-a'] }]);

const call = (method: string, path: string, auth: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { 'x-tenant': T, 'x-dev-auth': auth, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let canary: typeof import('../src/canary.js');
let metrics: typeof import('../src/metrics.js');
let identity: typeof import('../src/player-identity.js');
let preToken: typeof import('../src/pre-token-gen.js');

const club = (id: string, name: string): Club =>
  ({
    id,
    name,
    district: 'North',
    sub: '',
    chair: `Chair ${id}`,
    exco: { chair: { name: `Chair ${id}` } },
    affiliation: 'complete',
    cqi: 0,
    docs: {},
    players: 0,
    teams: 1,
    women: 0,
    juniors: 0,
    color: '#123456',
    ground: { venue: `${name} Oval` },
    leagues: [],
    version: 1,
  }) as Club;

/** A valid-looking player row (the ID number only feeds the natural key here). */
const player = (clubId: string, first: string, last: string, idNumber: string) =>
  ({
    naturalKey: identity.playerNaturalKey({ idNumber }),
    clubId,
    firstName: first,
    lastName: last,
    dob: '2008-05-14',
    isMinor: true,
    idType: 'sa-id',
    idNumber,
    status: 'active',
    registeredVia: 'portal',
    version: 0,
    consentAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
  }) as PlayerRegistration;

let canaryId = '';
let canaryNk = '';
let canaryTag = '';
let lines: string[] = [];
const emf = (name: string) =>
  lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => name in r);

/** Newest headline in the tenant's feed. */
const newest = async (tenant = T): Promise<AuditEntry | undefined> =>
  (await repo.listAuditFeed(tenant, { limit: 1, visibility: ['tenant', 'operator'] })).items[0];

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  app = (await import('../src/index.js')).app;
  repo = await import('../src/repo.js');
  canary = await import('../src/canary.js');
  metrics = await import('../src/metrics.js');
  identity = await import('../src/player-identity.js');
  preToken = await import('../src/pre-token-gen.js');
  const seed = await import('../src/seed-core.js');
  await seed.seedTenantConfig(T);
  await repo.createClub(T, club('club-a', 'Aloe Strikers'));
  await repo.createClub(T, club('club-b', 'Baobab Rovers'));
  await repo.createPlayer(T, player('club-a', 'Thandi', 'Real', '0805145800084'));

  // A canary in club-b, registered in the canary config row exactly as the seeding CLI does.
  canaryId = canary.makeCanarySaId({ year: 2009, month: 3, day: 21 }, () => 3);
  canaryNk = identity.playerNaturalKey({ idNumber: canaryId });
  await repo.createCanaryPlayer(T, player('club-b', 'Sipho', 'Decoy', canaryId));
  canaryTag = canary.canaryKeyTag((await import('../src/env.js')).canaryKeySecret()!, canaryNk);
  // This suite's tenant is the declared decoy tenant (exclusion runs in decoy tenants only).
  await repo.putCanaryConfig(
    { keyTags: [canaryTag], decoyTenants: [T], version: 1, updatedAt: '2026-12-20T00:00:00.000Z' },
    0,
  );
  canary.resetCanaryCache();
});

after(() => {
  metrics.setMetricSinkForTests(null);
  return stopDynalite(ddb);
});

beforeEach(() => {
  lines = [];
  metrics.setMetricSinkForTests((l) => lines.push(l));
  canary.setCanaryLoaderForTests(null);
});

describe('read audit', () => {
  // Review of #40: these GETs return personal data (an official id is a name slug, a season run
  // keeps its creator's email, the overview carries each chair's contact), so they are audited.
  test('notify-status, season runs and the tenant overview each write a read entry', async () => {
    const OPERATOR = devAuth('sub-op', 'op@test', [
      { tenantId: '*', role: 'operator', clubIds: [] },
    ]);
    for (const [path, auth, action, tenant] of [
      ['/series/s-none/officials/notify-status', ADMIN, 'series.officials-notify.read', T],
      ['/season-runs', ADMIN, 'season-runs.read', T],
      [`/platform/tenants/${T}/overview`, OPERATOR, 'tenant.overview.read', T],
    ] as const) {
      const res = await call('GET', path, auth);
      assert.equal(res.status, 200, path);
      const e = (await newest(tenant))!;
      assert.equal(e.action, action, path);
      assert.equal(e.kind, 'read', path);
    }
  });

  test('GET /clubs/:id/players writes one read entry: club target, counts, no player values', async () => {
    const res = await call('GET', '/clubs/club-a/players', REP_A);
    assert.equal(res.status, 200);
    const e = (await newest())!;
    assert.equal(e.action, 'club.players.read');
    assert.equal(e.kind, 'read');
    assert.equal(e.outcome, 'ok');
    assert.deepEqual(e.counts, { players: 1 });
    assert.deepEqual(
      e.targets.map((t) => [t.type, t.id]),
      [['club', 'club-a']],
    );
    assert.equal(e.actor.key, 'sub-rep-a');
    assert.equal(e.route?.pattern, '/clubs/:id/players');
    // Nothing from the response is stored: no name, no ID number, no natural key.
    const full = await call('GET', `/admin/audit/entry/${encodeURIComponent(e.at)}/${e.id}`, ADMIN);
    const text = JSON.stringify(await full.json());
    for (const v of [
      'Thandi',
      'Real',
      '0805145800084',
      identity.playerNaturalKey({ idNumber: '0805145800084' }),
    ])
      assert.ok(!text.includes(v), `entry must not hold ${v}`);
  });

  // Review of #40, item 4: a sweep of other clubs' rosters must leave a trace.
  // A refused read keeps the club it was aimed at, never a natural key (stripRefusedRead).
  test('a refused roster read (another club) writes a failed read entry naming the club', async () => {
    assert.equal((await call('GET', '/clubs/club-b/players', REP_A)).status, 403);
    const e = (await newest())!;
    assert.equal(e.action, 'club.players.read');
    assert.equal(e.kind, 'read');
    assert.equal(e.status, 403);
    assert.equal(e.outcome, 'failed');
    assert.equal(e.actor.key, 'sub-rep-a');
    assert.equal(e.tenant, T);
    assert.equal(e.route?.pattern, '/clubs/:id/players');
    assert.deepEqual(
      e.targets.map((t) => [t.type, t.id]),
      [['club', 'club-b']],
    );
    assert.equal(e.counts, undefined, 'a refusal records no counts');
  });

  test('refused read audit rows hold no natural key (a 404 player detail read)', async () => {
    // A player with no record (an erased one answers the same): the read 404s.
    const nk = identity.playerNaturalKey({ idNumber: '9001015800085' });
    const res = await call('POST', `/clubs/club-a/players/${nk}/id-doc/view-url`, ADMIN);
    assert.equal(res.status, 404);
    const e = (await newest())!;
    assert.equal(e.action, 'player.id-doc.view');
    assert.equal(e.kind, 'read');
    assert.equal(e.outcome, 'failed');
    assert.deepEqual(e.targets, []);
    // Neither the headline/detail rows nor a per-entity pointer carry the key.
    const full = await call('GET', `/admin/audit/entry/${encodeURIComponent(e.at)}/${e.id}`, ADMIN);
    assert.equal(full.status, 200);
    assert.ok(!JSON.stringify(await full.json()).includes(nk), 'the entry holds no natural key');
    assert.deepEqual((await repo.listAuditForEntity(T, 'player', nk)).items, []);
    assert.deepEqual(
      (await repo.listAuditForClub(T, 'club-a', { kind: 'read' })).items.filter(
        (x) => x.id === e.id,
      ),
      [],
      'no club pointer either',
    );
  });

  test('an unauthenticated roster read writes no entry (no member to attribute it to)', async () => {
    const before = await newest();
    const res = await app.request('/clubs/club-b/players', { headers: { 'x-tenant': T } });
    assert.equal(res.status, 401);
    assert.equal((await newest())?.id, before?.id);
  });

  test('a refused admin read (a rep on /admin/clearances) is recorded too', async () => {
    assert.equal((await call('GET', '/admin/clearances', REP_A)).status, 403);
    const e = (await newest())!;
    assert.equal(e.action, 'clearances.read');
    assert.equal(e.outcome, 'failed');
    assert.equal(e.actor.key, 'sub-rep-a');
  });

  // Review of #40, item 3: bulk reads that return raw ID numbers are audited.
  test('GET /admin/clearances and GET /clubs/:id/clearances write read entries with counts', async () => {
    assert.equal((await call('GET', '/admin/clearances', ADMIN)).status, 200);
    let e = (await newest())!;
    assert.equal(e.action, 'clearances.read');
    assert.equal(e.kind, 'read');
    assert.equal(typeof e.counts?.clearances, 'number');
    assert.equal((await call('GET', '/clubs/club-a/clearances', REP_A)).status, 200);
    e = (await newest())!;
    assert.equal(e.action, 'club.clearances.read');
    assert.deepEqual(
      e.targets.map((t) => [t.type, t.id]),
      [['club', 'club-a']],
    );
    assert.deepEqual(Object.keys(e.counts ?? {}).sort(), ['incoming', 'outbound']);
  });

  test('the other personal-data GETs each write a read entry', async () => {
    for (const [path, action] of [
      ['/admin/registration-reviews', 'registration-reviews.read'],
      ['/admin/users', 'users.read'],
      ['/admin/doc-requests', 'doc-requests.read'],
      ['/integrations/medicoach/player-reviews', 'medicoach.player-reviews.read'],
      ['/integrations/medicoach/player-opt-outs', 'medicoach.player-opt-outs.read'],
      // club-a is in no veterans series: a 403, which is recorded like any refused read.
      ['/clubs/club-a/veterans-candidates?q=sip', 'club.veterans-candidates.read'],
      ['/clubs/club-a/veterans-requests', 'club.veterans-requests.read'],
      ['/clubs/club-a/veterans-affiliates', 'club.veterans-affiliates.read'],
      ['/admin/veterans-requests', 'veterans-requests.read'],
      ['/admin/club-signups', 'club-signups.read'],
    ] as const) {
      const res = await call('GET', path, path.startsWith('/clubs/') ? REP_A : ADMIN);
      assert.ok(res.status < 500, `${path} answered ${res.status}`);
      const e = (await newest())!;
      assert.equal(e.action, action, path);
      assert.equal(e.kind, 'read', path);
    }
  });

  test('the operator reps list writes an operator-only read entry with the rep count', async () => {
    const OPERATOR = devAuth('sub-op', 'op@test', [
      { tenantId: '*', role: 'operator', clubIds: [] },
    ]);
    const res = await app.request(`/platform/tenants/${T}/reps`, {
      headers: { 'x-dev-auth': OPERATOR },
    });
    assert.equal(res.status, 200);
    const e = (await newest())!;
    assert.equal(e.action, 'reps.read');
    assert.equal(e.kind, 'read');
    assert.equal(e.visibility, 'operator');
    assert.equal(typeof e.counts?.reps, 'number');
  });

  test('admin GET /clubs writes a clubs.read entry with the club count', async () => {
    assert.equal((await call('GET', '/clubs', ADMIN)).status, 200);
    const e = (await newest())!;
    assert.equal(e.action, 'clubs.read');
    assert.equal(e.kind, 'read');
    assert.deepEqual(e.counts, { clubs: 2 });
  });

  test('read entries keep the 2-year TTL', async () => {
    await call('GET', '/clubs', ADMIN);
    const e = (await newest())!;
    const days = (e.expiresAt - Date.parse(e.at) / 1000) / 86400;
    assert.ok(Math.abs(days - 730) < 1, `ttl ${days} days`);
  });

  // Review of #40: the audit wait never pushes a slow sign-in past Cognito's 5 s deadline.
  test('the sign-in audit wait is capped by what is left of the invocation', () => {
    assert.equal(preToken.signInAuditWaitMs(0), 1500);
    assert.equal(preToken.signInAuditWaitMs(2400), 1500);
    assert.equal(preToken.signInAuditWaitMs(3000), 1000);
    assert.equal(preToken.signInAuditWaitMs(4000), 0);
    assert.equal(preToken.signInAuditWaitMs(4800), 0);
  });

  test('a sign-in writes user.sign-in per membership tenant; a refresh writes nothing', async () => {
    const memberships = [
      { tenantId: T, role: 'rep' as const, clubIds: ['club-a'] },
      { tenantId: T, role: 'rep' as const, clubIds: ['club-b'] },
    ];
    assert.equal(
      preToken.signInAuditSets('sub-x', 'x@test', memberships, 'TokenGeneration_RefreshTokens')
        .length,
      0,
    );
    const sets = preToken.signInAuditSets(
      'sub-x',
      ' x@test ',
      memberships,
      'TokenGeneration_Authentication',
    );
    assert.equal(sets.length, 1, 'one entry per distinct tenant');
    for (const s of sets) await repo.putAuditEntry(s);
    const e = (await newest())!;
    assert.equal(e.action, 'user.sign-in');
    assert.equal(e.kind, 'read');
    assert.equal(e.visibility, 'tenant');
    assert.equal(e.actor.key, 'sub-x');
    assert.equal(e.actor.email, 'x@test');
    assert.equal(e.actor.via, 'sign-in');
    assert.deepEqual(e.targets, []);

    const op = preToken.signInAuditSets(
      'sub-op',
      'op@test',
      [{ tenantId: '*', role: 'operator', clubIds: [] }],
      'TokenGeneration_Authentication',
    );
    assert.equal(op[0].entry.visibility, 'operator');
    assert.equal(op[0].entry.actor.operator, true);
  });
});

describe('canaries', () => {
  test('a canary never reaches the roster response (admin reading the canary club)', async () => {
    const res = await call('GET', '/clubs/club-b/players', ADMIN);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), []);
    assert.deepEqual((await newest())?.counts, { players: 0 });
  });

  // Review of #40, item 1: the read is reported BEFORE the canary is filtered out.
  test('a roster read of a club holding a canary raises CanaryTouched (roster-read)', async () => {
    assert.equal((await call('GET', '/clubs/club-b/players', ADMIN)).status, 200);
    const touched = emf('CanaryTouched');
    assert.equal(touched.length, 1);
    assert.equal(touched[0].Where, 'roster-read');
    assert.ok(!JSON.stringify(lines).includes(canaryNk), 'the natural key is never logged');
  });

  test('a roster read with no canary raises no alarm', async () => {
    assert.equal((await call('GET', '/clubs/club-a/players', REP_A)).status, 200);
    assert.equal(emf('CanaryTouched').length, 0);
  });

  test('an unreadable canary config fails the roster read closed', async () => {
    canary.setCanaryLoaderForTests(async () => {
      throw new Error('ddb down');
    });
    const res = await call('GET', '/clubs/club-a/players', REP_A);
    assert.equal(res.status, 500);
  });

  test('a served copy survives a failed refresh (last known good)', async () => {
    let fail = false;
    canary.setCanaryLoaderForTests(async () => {
      if (fail) throw new Error('ddb down');
      return { keyTags: [canaryTag], decoyTenants: [T] };
    });
    const t0 = Date.now();
    assert.ok((await canary.canaryState(t0)).tags.has(canaryTag));
    fail = true;
    assert.ok((await canary.canaryState(t0 + canary.CANARY_CACHE_MS + 1)).tags.has(canaryTag));
  });

  test('a clearance request for a canary ID raises CanaryTouched and answers as before', async () => {
    const res = await call('POST', '/clubs/club-a/clearances', REP_A, {
      fromClubId: 'club-a-missing',
      idNumber: canaryId,
    });
    // The source club does not exist: the same 404 any other ID gets.
    assert.equal(res.status, 404);
    assert.equal(emf('ClearanceRequest').length, 1);
    const touched = emf('CanaryTouched');
    assert.equal(touched.length, 1);
    assert.equal(touched[0].Where, 'clearance-request');
    assert.ok(!JSON.stringify(lines).includes(canaryNk), 'the natural key is never logged');
  });

  // Review of #40: the optional detection key must never turn a malformed body into a 500.
  test('a clearance request with a non-string idNumber beside a natural key answers as before', async () => {
    const res = await call('POST', '/clubs/club-a/clearances', REP_A, {
      fromClubId: 'club-a-missing',
      playerNaturalKey: canaryNk,
      idNumber: 123,
    });
    assert.equal(res.status, 404);
    assert.equal(emf('CanaryTouched').length, 1, 'the natural key is still checked');
  });

  test('a clearance request for a real ID raises no canary alarm', async () => {
    await call('POST', '/clubs/club-a/clearances', REP_A, {
      fromClubId: 'club-b',
      idNumber: '0805145800084',
    });
    assert.equal(emf('ClearanceRequest').length, 1);
    assert.equal(emf('CanaryTouched').length, 0);
  });

  test('canary exclusion and send refusal', async () => {
    const rows = [{ naturalKey: canaryNk }, { naturalKey: 'real' }];
    assert.deepEqual(await canary.excludeCanaryPlayers(T, rows), [{ naturalKey: 'real' }]);
    assert.equal(await canary.canarySendRefused(T, canaryNk), true);
    assert.equal(await canary.canarySendRefused(T, 'real'), false);
    canary.setCanaryLoaderForTests(async () => {
      throw new Error('ddb down');
    });
    // Fails closed: unknown config ⇒ refuse the send, refuse to build the list.
    assert.equal(await canary.canarySendRefused(T, 'real'), true);
    assert.equal(await canary.canarySendDecision(T, 'real'), 'unavailable');
    await assert.rejects(canary.excludeCanaryPlayers(T, rows), {
      name: 'CanaryConfigUnavailableError',
    });
    // Detection fails open: no throw, no alarm.
    assert.equal(await canary.detectCanaryLookup('test', [canaryNk]), false);
  });
});

// Review of #40, item 4: the Lambda's own access line keeps the route without the raw path.
describe('request log', () => {
  let logged: string[] = [];
  let rl: typeof import('../src/request-log.js');
  before(async () => {
    rl = await import('../src/request-log.js');
  });
  beforeEach(() => {
    logged = [];
    rl.setRequestLogSinkForTests((l) => logged.push(l));
  });
  after(() => rl.setRequestLogSinkForTests(null));
  const only = () => {
    assert.equal(logged.length, 1);
    return JSON.parse(logged[0]) as Record<string, unknown>;
  };

  test('a refused probe logs the route pattern, the club id, the status and the sub', async () => {
    await call('GET', '/clubs/club-b/players', REP_A);
    const line = only();
    assert.equal(line.msg, 'request');
    assert.equal(line.method, 'GET');
    assert.equal(line.route, '/clubs/:id/players');
    assert.deepEqual(line.params, { id: 'club-b' });
    assert.equal(line.status, 403);
    assert.equal(line.sub, 'sub-rep-a');
    assert.equal(line.tenant, T);
    assert.equal(typeof line.requestId, 'string');
    assert.ok(!logged[0].includes('rep@test'), 'no email');
  });

  test('a link token never reaches the line', async () => {
    const token = 'tok-secret-abc.def';
    await app.request(`/captains-report-link/${token}`, { headers: { 'x-tenant': T } });
    const line = only();
    assert.equal(line.route, '/captains-report-link/:token');
    assert.equal(line.params, undefined);
    assert.ok(!logged[0].includes(token));
  });

  test('requestLogLine drops token, natural-key and redacted params', () => {
    const line = JSON.parse(
      rl.requestLogLine({
        method: 'POST',
        pattern: '/clubs/:id/players/:nk/id-doc/view-url',
        params: { id: 'c1', nk: 'abc123', reqToken: 'x', secret: 'y' },
        redact: ['secret'],
        status: 200,
        requestId: 'r1',
      }),
    ) as Record<string, unknown>;
    assert.deepEqual(line.params, { id: 'c1' });
    assert.equal(line.sub, null);
  });

  test('requestLogLine logs allowlisted params only', () => {
    const line = JSON.parse(
      rl.requestLogLine({
        method: 'GET',
        pattern: '/verify/:serial/:id/:mystery',
        params: { serial: 'CERT-1', id: 'c1', mystery: 'leak-me' },
        status: 200,
        requestId: 'r1',
      }),
    ) as Record<string, unknown>;
    assert.deepEqual(line.params, { id: 'c1' });
  });

  test('requestLogLine drops the entity id on the audit entity routes', () => {
    for (const pattern of [
      '/admin/audit/entity/:type/:id',
      '/platform/tenants/:slug/audit/entity/:type/:id',
    ]) {
      const raw = rl.requestLogLine({
        method: 'GET',
        pattern,
        params: { slug: 'dolphins', type: 'player', id: 'player-nk-value' },
        status: 200,
        requestId: 'r1',
      });
      const line = JSON.parse(raw) as { params: Record<string, string> };
      assert.equal(line.params.id, undefined, pattern);
      assert.equal(line.params.type, 'player');
      assert.ok(!raw.includes('player-nk-value'), pattern);
    }
    // The entry route's id is an audit entry id, not an entity id: still logged.
    const entry = JSON.parse(
      rl.requestLogLine({
        method: 'GET',
        pattern: '/admin/audit/entry/:at/:id',
        params: { at: '2026-12-01T00:00:00Z', id: 'e1' },
        status: 200,
        requestId: 'r1',
      }),
    ) as { params: Record<string, string> };
    assert.equal(entry.params.id, 'e1');
  });

  // Review of #40: an umpire's or scorer's id is a slug of their name (`u-jane-smith`).
  test('requestLogLine drops the official id on every umpire and scorer route', () => {
    for (const pattern of [
      '/umpires/:id',
      '/umpires/:id/approve',
      '/umpires/:id/erase-preview',
      '/scorers/:id',
      '/scorers/:id/merge',
    ]) {
      const raw = rl.requestLogLine({
        method: 'POST',
        pattern,
        params: { id: 'u-jane-smith' },
        status: 200,
        requestId: 'r1',
      });
      assert.ok(!raw.includes('jane'), pattern);
    }
    // A club id on another route is still logged; a param that only starts the same is not hit.
    const club = JSON.parse(
      rl.requestLogLine({
        method: 'GET',
        pattern: '/clubs/:id',
        params: { id: 'umzinto' },
        status: 200,
        requestId: 'r1',
      }),
    ) as { params: Record<string, string> };
    assert.equal(club.params.id, 'umzinto');
    const index = JSON.parse(
      rl.requestLogLine({
        method: 'POST',
        pattern: '/captains-reports/:id/umpires/:index/attribute',
        params: { id: 'rep-1', index: '0' },
        status: 200,
        requestId: 'r1',
      }),
    ) as { params: Record<string, string> };
    assert.deepEqual(index.params, { id: 'rep-1', index: '0' });
  });

  test('requestLogLine drops any sha256-shaped value whatever the param name', () => {
    const digest = 'a'.repeat(32) + '0123456789abcdef0123456789abcdef';
    const raw = rl.requestLogLine({
      method: 'GET',
      pattern: '/clubs/:id/teams/:teamId',
      params: { id: digest, teamId: digest.toUpperCase() },
      status: 404,
      requestId: 'r1',
    });
    const line = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(line.params, undefined);
    assert.ok(!raw.toLowerCase().includes(digest));
  });

  test('a real audit entity request never logs the requested id', async () => {
    const nk = 'f'.repeat(10) + 'not-hex-but-still-an-entity-id';
    await call('GET', `/admin/audit/entity/player/${nk}`, ADMIN);
    const line = only();
    assert.equal(line.route, '/admin/audit/entity/:type/:id');
    assert.ok(!logged[0].includes(nk));
  });

  test('an unmatched path logs no route and no path', async () => {
    await app.request('/no-such-route/0805145800084', { headers: { 'x-tenant': T } });
    const line = only();
    assert.equal(line.route, null);
    assert.ok(!logged[0].includes('0805145800084'));
  });
});

// Review of #40, item 8: read entries can be kept out of the change feed.
describe('audit feed kind filter', () => {
  test('kind=change hides reads, kind=read keeps only them, anything else is 400', async () => {
    await call('GET', '/clubs', ADMIN);
    const feed = async (q: string) => {
      const res = await call('GET', `/admin/audit${q}`, ADMIN);
      assert.equal(res.status, 200);
      return ((await res.json()) as { items: AuditEntry[] }).items;
    };
    const all = await feed('');
    assert.ok(all.some((e) => e.kind === 'read'));
    const changes = await feed('?kind=change');
    assert.ok(changes.every((e) => e.kind !== 'read'));
    const reads = await feed('?kind=read');
    assert.ok(reads.length > 0 && reads.every((e) => e.kind === 'read'));
    assert.equal((await call('GET', '/admin/audit?kind=views', ADMIN)).status, 400);

    const club = async (q: string) =>
      (
        (await (await call('GET', `/admin/audit/entity/club/club-b${q}`, ADMIN)).json()) as {
          items: AuditEntry[];
        }
      ).items;
    assert.ok((await club('')).some((e) => e.kind === 'read'));
    assert.ok((await club('?kind=change')).every((e) => e.kind !== 'read'));
  });
});

describe('registration lookup metric', () => {
  const register = async (idNumber: string) => {
    const rp = await import('../src/register-player.js');
    return rp.registerPlayerForClub(
      T,
      club('club-a', 'Aloe Strikers'),
      { firstName: 'Lwazi', lastName: 'New', idNumber },
      { registeredVia: 'link', tenantConfig: null, notifyClearanceOpened: async () => {} },
    );
  };

  test('a registration emits RegistrationLookup (Via) and no canary alarm for a real ID', async () => {
    const out = await register('0701015800082');
    assert.equal(out.outcome, 'created');
    const m = emf('RegistrationLookup');
    assert.equal(m.length, 1);
    assert.equal(m[0].Via, 'link');
    assert.equal(emf('CanaryTouched').length, 0);
  });

  test('a registration with a canary ID raises CanaryTouched and still registers as usual', async () => {
    // The canary sits at club-b in this tenant, so the lookup finds it and opens a clearance, as
    // it would for any player (the clearance notices are refused for a canary: see canary.ts).
    const out = await register(canaryId);
    assert.equal(out.outcome, 'clearance-opened');
    const touched = emf('CanaryTouched');
    assert.equal(touched.length, 1);
    assert.equal(touched[0].Where, 'registration:link');
    // …and that row is a canary too: it never shows on the roster.
    const roster = (await (await call('GET', '/clubs/club-a/players', REP_A)).json()) as Array<{
      naturalKey: string;
    }>;
    assert.ok(!roster.some((p) => p.naturalKey === canaryNk));
  });
});
