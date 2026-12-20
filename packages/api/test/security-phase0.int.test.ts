/**
 * Security plan Phase 0 (detection) through the REAL Hono app on an in-process dynalite:
 *
 * - Read audit (ADR 0023): `GET /clubs/:id/players` and admin `GET /clubs` write one `kind: 'read'`
 *   entry with counts and no player values; a refused read writes nothing; a sign-in writes a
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
const REP_A = devAuth('sub-rep-a', 'rep@test', [
  { tenantId: T, role: 'club', clubIds: ['club-a'] },
]);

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
  await repo.putCanaryConfig({ naturalKeys: [canaryNk], updatedAt: '2026-12-20T00:00:00.000Z' });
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

  test('a refused roster read (another club) writes no entry', async () => {
    const before = await newest();
    assert.equal((await call('GET', '/clubs/club-b/players', REP_A)).status, 403);
    assert.equal((await newest())?.id, before?.id);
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

  test('a sign-in writes user.sign-in per membership tenant; a refresh writes nothing', async () => {
    const memberships = [
      { tenantId: T, role: 'club' as const, clubIds: ['club-a'] },
      { tenantId: T, role: 'club' as const, clubIds: ['club-b'] },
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
      return { naturalKeys: [canaryNk] };
    });
    const t0 = Date.now();
    assert.ok((await canary.canaryNaturalKeys(t0)).has(canaryNk));
    fail = true;
    assert.ok((await canary.canaryNaturalKeys(t0 + canary.CANARY_CACHE_MS + 1)).has(canaryNk));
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
    assert.deepEqual(await canary.excludeCanaryPlayers(rows), [{ naturalKey: 'real' }]);
    assert.equal(await canary.canarySendRefused(canaryNk), true);
    assert.equal(await canary.canarySendRefused('real'), false);
    canary.setCanaryLoaderForTests(async () => {
      throw new Error('ddb down');
    });
    // Fails closed: unknown config ⇒ refuse the send, refuse to build the list.
    assert.equal(await canary.canarySendRefused('real'), true);
    await assert.rejects(canary.excludeCanaryPlayers(rows), {
      name: 'CanaryConfigUnavailableError',
    });
    // Detection fails open: no throw, no alarm.
    assert.equal(await canary.detectCanaryLookup('test', [canaryNk]), false);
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
