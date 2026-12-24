/**
 * Medicoach PLAYER sync (ADR 0019) end to end: a STUB medicoach on a free localhost port
 * answers `POST /integrations/smartclub/players` (verifying every signature with the contract
 * helper) while the REAL repo hooks, outbox, flush and Hono app run against an in-process
 * dynalite table.
 *
 *  - repo write hooks: nothing while the flag is off; one collapsed row per person; an older
 *    change never rewinds a newer one;
 *  - flush: the rebuilt desired state goes out signed; success / stale delete the row, but a
 *    change landing mid-flight survives; unmapped-team parks (and a parked row is not resent
 *    until retried); error / HTTP failure count attempts; needs-review becomes a review;
 *  - duplicate prevention: the same name + dob under two IDs holds BOTH; "distinct" pushes
 *    both and the pair is never flagged again;
 *  - erasure: club cleanup of a veterans club is a plain change (upsert with fewer teams),
 *    never an erase; POPIA erasure writes an erase tombstone and drops the person's review; a
 *    re-registration replaces the tombstone but the erase still goes out first; tenant
 *    erasure removes the outbox;
 *  - admin routes (status, reviews, resolve, retry), Sync now, the drain cap, the operator
 *    flag + coverage warnings, and the chair form's soft duplicate warning;
 *  - §11.6 Phase B (`features.syncRefV1Off`): no v1 player ref in any push, squad or prediction.
 */
import { test, before, after, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Club, PlayerRegistration, TenantConfig } from '../src/types.js';
import {
  dynaliteEnv,
  freePort,
  startDynalite,
  stopDynalite,
  withLocalUploads,
} from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubMedicoachPlayerSync';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const T = 'dolphins';
const SECRET = 'stub-shared-secret';
const devAuth = (email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub: email, email, memberships })).toString('base64');
const ADMIN = devAuth('admin@test', [{ tenantId: T, role: 'admin', clubIds: [] }]);
const REP_SOLO = devAuth('chair@solo.test', [{ tenantId: T, role: 'rep', clubIds: ['solo'] }]);
const OPERATOR = devAuth('operator@platform', [{ tenantId: '*', role: 'operator', clubIds: [] }]);
const headers = (auth = ADMIN) => ({
  'x-tenant': T,
  'x-dev-auth': auth,
  'content-type': 'application/json',
});

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let players: typeof import('../src/medicoach-sync/players.js');
let contract: typeof import('../src/medicoach-sync-contract.js');

// ── Stub medicoach ──
interface Entry {
  ref: string;
  op: string;
  changedAt: string;
  teamRefs?: string[];
  firstName?: string;
  resolution?: unknown;
  [k: string]: unknown;
}
let stub: Server;
let stubUrl = '';
const pushes: Array<{ verified: boolean; players: Entry[] }> = [];
type Answer = { status: string; [k: string]: unknown };
let answer: (e: Entry) => Answer = () => ({ status: 'created' });
let httpFail: number | null = null;
/** Answers a whole player push with this status + JSON body instead (§10 key refusals). */
let refuse: ((players: Entry[]) => { status: number; body: unknown } | null) | null = null;
/** Runs while a push is "in flight" (before the stub answers). */
let duringPush: (() => Promise<void>) | null = null;

function startStub(): Promise<void> {
  stub = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const check = contract.verifySignature({
        secret: SECRET,
        method: req.method ?? 'GET',
        pathAndQuery: req.url ?? '',
        body: raw,
        timestampHeader: req.headers['x-sync-timestamp'] as string | undefined,
        signatureHeader: req.headers['x-sync-signature'] as string | undefined,
      });
      if (!check.ok) return void res.writeHead(401).end('{}');
      if (req.method === 'GET') {
        const page = { version: 1, tenant: T, nextCursor: '0', hasMore: false, fixtures: [] };
        return void res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify(page));
      }
      const body = JSON.parse(raw) as { players?: Entry[]; changes?: unknown[] };
      if (req.url === contract.PLAYERS_PATH) {
        assert.ok(contract.PlayerPushRequestSchema.safeParse(body).success, 'request contract');
        pushes.push({ verified: check.ok, players: body.players! });
        if (duringPush) await duringPush();
        if (httpFail) return void res.writeHead(httpFail).end('{"error":"down"}');
        const refusal = refuse?.(body.players!);
        if (refusal)
          return void res
            .writeHead(refusal.status, { 'content-type': 'application/json' })
            .end(JSON.stringify(refusal.body));
        const results = body.players!.map((e) => ({ ref: e.ref, ...answer(e) }));
        return void res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ version: 1, results }));
      }
      return void res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ version: 1, results: [] }));
    });
  });
  return new Promise((resolve) =>
    stub.listen(0, '127.0.0.1', () => {
      stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

// ── Seed ──
const LEAGUES = [
  { key: 'premier', label: 'Premier', group: 'Senior', district: 'Test District' },
  {
    key: 'veterans-premier',
    label: 'Veterans Premier',
    group: 'Veterans',
    district: 'Test District',
  },
];
/**
 * Store the tenant's guarded sync ref switches as they would be after the gated script ran
 * (scripts/set-sync-ref-flags.ts): a raw write to the stored row, because every CONFIG save
 * carries these two from the stored row and refuses to change them (repo.putTenantConfig).
 * An absent key is removed.
 */
async function storeSyncRefFlags(
  tenant: string,
  flags: { syncRefV2Only?: boolean; syncRefV1Off?: boolean },
): Promise<void> {
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, UpdateCommand } = await import('@aws-sdk/lib-dynamodb');
  const { tenantConfigKey } = await import('../src/keys.js');
  const doc = DynamoDBDocumentClient.from(
    new DynamoDBClient({
      endpoint: process.env.DYNAMO_ENDPOINT,
      region: 'localhost',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }),
  );
  const sets: string[] = [];
  const removes: string[] = [];
  const values: Record<string, unknown> = {};
  for (const k of ['syncRefV2Only', 'syncRefV1Off'] as const) {
    if (flags[k] === undefined) removes.push(`features.${k}`);
    else {
      sets.push(`features.${k} = :${k}`);
      values[`:${k}`] = flags[k];
    }
  }
  await doc.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: tenantConfigKey(tenant),
      UpdateExpression: [
        sets.length ? `SET ${sets.join(', ')}` : '',
        removes.length ? `REMOVE ${removes.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join(' '),
      ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
    }),
  );
}

const config = (playerSync: boolean, extra: Partial<TenantConfig> = {}): TenantConfig =>
  ({
    tenant: T,
    branding: { name: 'Dolphins', title: 'Dolphins', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    leagues: LEAGUES,
    features: { medicoachSync: true },
    integrations: { medicoach: { playerSync } },
    ...extra,
  }) as unknown as TenantConfig;

const mkClub = (id: string, name: string, leagues: string[]): Club =>
  ({
    id,
    name,
    district: 'Test District',
    sub: '',
    chair: 'Chair',
    affiliation: 'not_started',
    cqi: 0,
    docs: {},
    players: 0,
    teams: 0,
    women: 0,
    juniors: 0,
    color: '#123456',
    ground: {},
    leagues,
    version: 1,
  }) as unknown as Club;

let seq = 0;
const mkPlayer = (over: Partial<PlayerRegistration> = {}): PlayerRegistration => {
  seq++;
  return {
    naturalKey: `nk-${String(seq).padStart(3, '0')}`,
    clubId: 'solo',
    firstName: 'Sipho',
    lastName: `Player${seq}`,
    dob: '1990-01-01',
    isMinor: false,
    status: 'active',
    team: 'premier',
    consentAt: '2026-05-01T00:00:00.000Z',
    createdAt: '2026-05-01T00:00:00.000Z',
    idType: 'sa-id',
    idNumber: `9001015${String(100000 + seq).slice(-6)}`,
    cell: '0821234567',
    registeredVia: 'portal',
    ...over,
  };
};

const ref = (nk: string) => `smartclub:${T}:player:${nk}`;
const team = (league: string, id: string) => `smartclub:${T}:team:${league}:${id}`;
const flush = (over: Partial<Parameters<typeof players.flushPlayerOutbox>[2]> = {}) =>
  players.flushPlayerOutbox(T, 'manual', { repo, url: stubUrl, secret: SECRET, ...over });
const rowOf = (nk: string) => repo.getPendingPlayerSync(T, nk);
const call = (method: string, url: string, body?: unknown, auth = ADMIN) =>
  app.request(url, {
    method,
    headers: headers(auth),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const later = (ms = 1000) => new Date(Date.now() + ms).toISOString();

async function clearPlayerSync(): Promise<void> {
  for (const r of await repo.listPendingPlayerSync(T))
    await repo.deletePendingPlayerSync(T, r.naturalKey);
  for (const r of await repo.listPlayerReviews(T)) await repo.deletePlayerReview(T, r.naturalKey);
  for (const c of await repo.listClubs(T))
    for (const p of await repo.listPlayers(T, c.id)) await repo.deletePlayer(T, p).catch(() => {});
  for (const r of await repo.listPendingPlayerSync(T))
    await repo.deletePendingPlayerSync(T, r.naturalKey);
}

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
  ({ app } = await import('../src/index.js'));
  players = await import('../src/medicoach-sync/players.js');
  contract = await import('../src/medicoach-sync-contract.js');
  await startStub();
  process.env.MEDICOACH_SYNC_URL = stubUrl;
  process.env.MEDICOACH_SYNC_SECRET = SECRET;
  await repo.putTenantConfig(config(false));
  await repo.createClub(T, mkClub('solo', 'Solo CC', ['premier']));
  await repo.createClub(T, mkClub('other', 'Other CC', ['premier']));
  await repo.createClub(T, mkClub('vets', 'Vets CC', ['veterans-premier']));
});

after(async () => {
  delete process.env.MEDICOACH_SYNC_URL;
  delete process.env.MEDICOACH_SYNC_SECRET;
  await new Promise<void>((resolve) => stub.close(() => resolve()));
  await stopDynalite(ddb);
});

beforeEach(() => {
  pushes.length = 0;
  answer = () => ({ status: 'created' });
  httpFail = null;
  refuse = null;
  duringPush = null;
});

describe('repo write hooks', () => {
  test('with the flag off a player write queues nothing', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    assert.equal((await repo.listPendingPlayerSync(T)).length, 0);
    await repo.putTenantConfig(config(true));
    await clearPlayerSync();
  });

  test('one row per person: repeated changes collapse, an older change never rewinds', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    const first = await rowOf(p.naturalKey);
    assert.ok(first);
    await new Promise((r) => setTimeout(r, 5));
    await repo.updatePlayer(T, 'solo', p.naturalKey, { cell: '0831112222' });
    const rows = (await repo.listPendingPlayerSync(T)).filter((r) => r.naturalKey === p.naturalKey);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].changedAt > first!.changedAt);
    await repo.putPendingPlayerSync(T, p.naturalKey, '2020-01-01T00:00:00.000Z');
    assert.equal((await rowOf(p.naturalKey))!.changedAt, rows[0].changedAt);
    // The row holds no personal data — key and timing only.
    assert.deepEqual(Object.keys(rows[0]).sort(), [
      'attempts',
      'changedAt',
      'enqueuedAt',
      'naturalKey',
    ]);
    await clearPlayerSync();
  });
});

describe('structure hook (club / series / season-run writes re-place the club)', () => {
  const pendingKeys = async () =>
    (await repo.listPendingPlayerSync(T)).map((r) => r.naturalKey).sort();
  const mkSeries = (id: string, clubIds: string[], extra: Record<string, unknown> = {}) =>
    ({
      id,
      name: `S ${id}`,
      leagueKey: 'premier',
      startDate: '2026-11-01',
      released: false,
      releasedAt: null,
      fixtures: [],
      teams: clubIds,
      participants: clubIds.map((c) => ({ teamId: c, clubId: c, name: c })),
      ...extra,
    }) as unknown as Parameters<typeof repo.putSeries>[1];

  /** Seeds solo with one active, one inactive and one placeholder row; returns the active nk. */
  async function seedSolo(): Promise<string> {
    const active = mkPlayer();
    await repo.createPlayer(T, active);
    await repo.createPlayer(T, mkPlayer({ status: 'inactive' }));
    await repo.createPlayer(T, mkPlayer({ placeholder: true }));
    for (const r of await repo.listPendingPlayerSync(T))
      await repo.deletePendingPlayerSync(T, r.naturalKey);
    return active.naturalKey;
  }

  test('club.leagues append enqueues the club’s ACTIVE players once (and nothing for others)', async () => {
    await repo.putTenantConfig(config(true));
    const nk = await seedSolo();
    const other = mkPlayer({ clubId: 'other' });
    await repo.createPlayer(T, other);
    await repo.deletePendingPlayerSync(T, other.naturalKey);
    const solo = (await repo.getClub(T, 'solo'))!;
    await repo.updateClub(
      T,
      'solo',
      { leagues: [...(solo.leagues ?? []), 'emcuD1'] },
      'a',
      later(),
    );
    assert.deepEqual(await pendingKeys(), [nk]);
    // A non-structure edit (a note-like field) queues nothing.
    for (const r of await repo.listPendingPlayerSync(T))
      await repo.deletePendingPlayerSync(T, r.naturalKey);
    await repo.updateClub(T, 'solo', { chair: 'New Chair' } as Partial<Club>, 'a', later());
    assert.deepEqual(await pendingKeys(), []);
    // Restore the club's leagues for the rest of the file.
    const now = (await repo.getClub(T, 'solo'))!;
    await repo.updateClub(T, 'solo', { leagues: ['premier'], version: now.version }, 'a', later());
    await clearPlayerSync();
  });

  test('a series creation enqueues its participants’ players once; a fixture-only edit nothing', async () => {
    await repo.putTenantConfig(config(true));
    const nk = await seedSolo();
    await repo.putSeriesIfVersion(T, mkSeries('s-hook-1', ['solo']), null);
    const rows = await repo.listPendingPlayerSync(T);
    assert.deepEqual(
      rows.map((r) => r.naturalKey),
      [nk],
      'one row per person',
    );
    for (const r of rows) await repo.deletePendingPlayerSync(T, r.naturalKey);
    await repo.updateSeries(T, 's-hook-1', { fixtures: [] });
    assert.deepEqual(await pendingKeys(), []);
    // A participant joining re-places only the joining club.
    const other = mkPlayer({ clubId: 'other' });
    await repo.createPlayer(T, other);
    await repo.deletePendingPlayerSync(T, other.naturalKey);
    const cur = (await repo.getSeries(T, 's-hook-1'))!;
    await repo.updateSeries(T, 's-hook-1', {
      participants: [
        ...(cur.participants ?? []),
        { teamId: 'other', clubId: 'other', name: 'other' },
      ],
    } as never);
    assert.deepEqual(await pendingKeys(), [other.naturalKey]);
    await repo.deleteSeries(T, 's-hook-1');
    await clearPlayerSync();
  });

  test('a season run moving league re-places the clubs of its series', async () => {
    await repo.putTenantConfig(config(true));
    const nk = await seedSolo();
    await repo.putSeries(T, mkSeries('s-hook-2', ['solo'], { seasonRunId: 'run-hook' }));
    await repo.deletePendingPlayerSync(T, nk);
    const run = {
      id: 'run-hook',
      leagueKey: 'premier',
      seasonLabel: '2027/28',
      structureSnapshot: {},
      calendarSnapshot: {},
      stages: [],
      version: 1,
    } as unknown as Parameters<typeof repo.putSeasonRun>[1];
    await repo.putSeasonRun(T, run);
    assert.deepEqual(await pendingKeys(), [nk], 'a new run re-places its series’ clubs');
    await repo.deletePendingPlayerSync(T, nk);
    await repo.updateSeasonRun(T, 'run-hook', { seasonLabel: '2027/28 (b)' });
    assert.deepEqual(await pendingKeys(), [], 'a label edit moves nothing');
    await repo.deleteSeasonRun(T, 'run-hook');
    await repo.deleteSeries(T, 's-hook-2');
    await clearPlayerSync();
  });

  test('with the player sync off a structure write queues nothing', async () => {
    await repo.putTenantConfig(config(false));
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    await repo.putSeriesIfVersion(T, mkSeries('s-hook-3', ['solo']), null);
    const solo = (await repo.getClub(T, 'solo'))!;
    await repo.updateClub(T, 'solo', { leagues: [...(solo.leagues ?? []), 'x'] }, 'a', later());
    assert.deepEqual(await pendingKeys(), []);
    const now = (await repo.getClub(T, 'solo'))!;
    await repo.updateClub(T, 'solo', { leagues: ['premier'], version: now.version }, 'a', later());
    await repo.deleteSeries(T, 's-hook-3');
    await repo.putTenantConfig(config(true));
    await clearPlayerSync();
  });
});

describe('the flag check behind every player write', () => {
  test('a caller-supplied config is used as-is (no read): flag on in it, off in the table', async () => {
    await repo.putTenantConfig(config(false));
    const p = mkPlayer();
    await repo.createPlayer(T, p); // off in the table → nothing
    assert.equal(await rowOf(p.naturalKey), null);
    const queued = await repo.recordPlayerSyncChange(T, p.naturalKey, { config: config(true) });
    assert.equal(queued, 1);
    assert.ok(await rowOf(p.naturalKey));
    // A config write in this process is seen at once (the short flag cache is invalidated).
    await repo.putTenantConfig(config(true));
    const q = mkPlayer();
    await repo.createPlayer(T, q);
    assert.ok(await rowOf(q.naturalKey));
    await clearPlayerSync();
  });
});

describe('flush', () => {
  test('pushes the rebuilt desired state, signed; created deletes the row', async () => {
    const p = mkPlayer({ email: ' Sipho@Example.COM ', guardianName: 'Thandi' });
    await repo.createPlayer(T, p);
    const sum = await flush();
    assert.equal(sum.status, 'ok');
    assert.equal(sum.counts.created, 1);
    assert.equal(pushes.length, 1);
    assert.ok(pushes[0].verified);
    const e = pushes[0].players[0];
    assert.equal(e.ref, ref(p.naturalKey));
    assert.equal(e.op, 'upsert');
    assert.deepEqual(e.teamRefs, [team('premier', 'solo')]);
    assert.equal(e.institutionRef, `smartclub:${T}:club:solo`);
    assert.equal(e.email, 'sipho@example.com');
    assert.equal(e.idNumber, undefined, 'never the raw ID number');
    assert.equal(await rowOf(p.naturalKey), null);
    const logs = await repo.listSyncLogs(T, 5);
    assert.equal(logs[0].kind, 'player-push');
    assert.equal(logs[0].playerPush?.created, 1);
    await clearPlayerSync();
  });

  test('a change that lands while the push is in flight is NOT deleted', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    const next = later();
    duringPush = () => repo.putPendingPlayerSync(T, p.naturalKey, next);
    await flush();
    assert.equal((await rowOf(p.naturalKey))?.changedAt, next);
    await clearPlayerSync();
  });

  test('stale is success: the row is deleted', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    answer = () => ({ status: 'stale' });
    const sum = await flush();
    assert.equal(sum.counts.stale, 1);
    assert.equal(await rowOf(p.naturalKey), null);
    await clearPlayerSync();
  });

  test('unmapped-team parks the row; a parked row is not resent until retried', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    answer = () => ({ status: 'unmapped-team', missingTeamRefs: [team('premier', 'solo')] });
    const first = await flush();
    assert.equal(first.counts.parked, 1);
    const row = await rowOf(p.naturalKey);
    assert.equal(row?.parked, true);
    assert.deepEqual(row?.missingTeamRefs, [team('premier', 'solo')]);

    const second = await flush();
    assert.equal(second.status, 'empty');
    assert.equal(pushes.length, 1, 'parked rows never resend PII every run');

    const status = (await (await call('GET', '/integrations/medicoach/status')).json()) as {
      players: { parked: number; missingTeamRefs: string[] };
      attention: { playersParked: number; total: number };
    };
    assert.equal(status.players.parked, 1);
    assert.deepEqual(status.players.missingTeamRefs, [team('premier', 'solo')]);
    assert.equal(status.attention.playersParked, 1);
    assert.ok(status.attention.total >= 1);

    const retry = await call('POST', '/integrations/medicoach/players/retry', { scope: 'parked' });
    assert.deepEqual(await retry.json(), { requeued: 1 });
    const queued = (await (await call('GET', '/integrations/medicoach/status')).json()) as {
      players: { parked: number; queued: number };
      attention: { playersParked: number };
    };
    assert.deepEqual([queued.players.parked, queued.players.queued], [0, 1]);
    assert.equal(queued.attention.playersParked, 0);
    answer = () => ({ status: 'linked' });
    const third = await flush();
    assert.equal(third.counts.linked, 1);
    assert.equal(await rowOf(p.naturalKey), null);
    await clearPlayerSync();
  });

  test('error and HTTP failures count attempts and keep the row', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    answer = () => ({ status: 'error', message: 'team locked' });
    await flush();
    assert.equal((await rowOf(p.naturalKey))?.attempts, 1);
    httpFail = 503;
    const sum = await flush();
    // A request that never reached medicoach is not a rejection: counted apart, still queued.
    assert.equal(sum.counts.errors, 0);
    assert.equal(sum.counts.unreached, 1);
    const row = await rowOf(p.naturalKey);
    assert.equal(row?.attempts, 2);
    assert.equal(row?.lastError, 'medicoach answered HTTP 503');
    await clearPlayerSync();
  });

  test('inactive person → remove; erase never comes from a rebuild', async () => {
    const p = mkPlayer({ status: 'inactive' });
    await repo.createPlayer(T, p);
    answer = () => ({ status: 'removed' });
    await flush();
    assert.deepEqual(pushes[0].players[0], {
      ref: ref(p.naturalKey),
      op: 'remove',
      changedAt: pushes[0].players[0].changedAt,
    });
    await clearPlayerSync();
  });

  test('the drain cap leaves the rest for the next run', async () => {
    for (let i = 0; i < 3; i++) await repo.createPlayer(T, mkPlayer({ lastName: `Cap${i}` }));
    const first = await flush({ maxRows: 2 });
    assert.equal(first.counts.sent, 2);
    assert.equal(first.deferred, 1);
    assert.equal((await repo.listPendingPlayerSync(T)).length, 1);
    const second = await flush({ maxRows: 2 });
    assert.equal(second.counts.sent, 1);
    await clearPlayerSync();
  });

  test('dry run (no secret): nothing sent, nothing written', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    const sum = await flush({ secret: '' });
    assert.equal(sum.status, 'dry-run');
    assert.equal(pushes.length, 0);
    assert.equal((await rowOf(p.naturalKey))?.attempts, 0);
    await clearPlayerSync();
  });
});

describe('reviews', () => {
  test('needs-review → review row; link to a candidate rides on the next push', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    answer = () => ({
      status: 'needs-review',
      message: 'name+dob match at a different institution',
      candidates: [
        { playerId: 'pl_1', name: 'Sipho X', dob: '1990-01-01', institutionName: 'Umzinto CC' },
      ],
    });
    const sum = await flush();
    assert.equal(sum.counts.needsReview, 1);
    assert.equal(await rowOf(p.naturalKey), null);

    const list = (await (
      await call('GET', '/integrations/medicoach/player-reviews')
    ).json()) as Array<{
      naturalKey: string;
      reason: string;
      candidates: Array<Record<string, unknown>>;
    }>;
    assert.equal(list.length, 1);
    assert.equal(list[0].reason, 'medicoach-needs-review');
    assert.equal(list[0].candidates[0].playerId, 'pl_1');

    const url = `/integrations/medicoach/player-reviews/${p.naturalKey}/resolve`;
    assert.equal(
      (await call('POST', url, { action: 'link', medicoachPlayerId: 'pl_other' })).status,
      400,
    );
    assert.equal(
      (await call('POST', url, { action: 'create', acknowledgedCandidates: [] })).status,
      400,
    );
    assert.equal((await call('POST', url, { action: 'distinct' })).status, 400);
    // The decision is sent at once (only this person), not left for the cron.
    answer = () => ({ status: 'linked' });
    pushes.length = 0;
    const ok = await call('POST', url, { action: 'link', medicoachPlayerId: 'pl_1' });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { status: 'sent', sent: 1, queued: 0, review: 0 });
    assert.equal(await repo.getPlayerReview(T, p.naturalKey), null);
    assert.equal(pushes.length, 1);
    assert.deepEqual(
      pushes[0].players.map((e) => e.ref),
      [ref(p.naturalKey)],
    );
    assert.deepEqual(pushes[0].players[0].resolution, { action: 'link', playerId: 'pl_1' });
    assert.equal(await rowOf(p.naturalKey), null);
    await clearPlayerSync();
  });

  test('a decision medicoach cannot take right now stays queued (visible) for the cron', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    answer = () => ({
      status: 'needs-review',
      candidates: [{ playerId: 'pl_q', name: 'Q', dob: null, institutionName: null }],
    });
    await flush();
    httpFail = 503;
    const res = await call(
      'POST',
      `/integrations/medicoach/player-reviews/${p.naturalKey}/resolve`,
      { action: 'create', acknowledgedCandidates: ['pl_q'] },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'queued', sent: 0, queued: 1, review: 0 });
    const row = await rowOf(p.naturalKey);
    assert.ok(row?.requeuedAt, 'marked queued');
    const status = (await (await call('GET', '/integrations/medicoach/status')).json()) as {
      players: { queued: number };
    };
    assert.equal(status.players.queued, 1);
    httpFail = null;
    answer = () => ({ status: 'created' });
    await flush();
    assert.equal(await rowOf(p.naturalKey), null, 'gone once medicoach accepts it');
    await clearPlayerSync();
  });

  test('a slow medicoach: the instant send gives up at the short interactive timeout → queued', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    answer = () => ({
      status: 'needs-review',
      candidates: [{ playerId: 'pl_s', name: 'S', dob: null, institutionName: null }],
    });
    await flush();
    process.env.MEDICOACH_RESOLVE_TIMEOUT_MS = '300';
    duringPush = () => new Promise((r) => setTimeout(r, 1500)); // slower than 300 ms, far below 25 s
    answer = () => ({ status: 'linked' });
    try {
      const started = Date.now();
      const res = await call(
        'POST',
        `/integrations/medicoach/player-reviews/${p.naturalKey}/resolve`,
        { action: 'link', medicoachPlayerId: 'pl_s' },
      );
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: 'queued', sent: 0, queued: 1, review: 0 });
      assert.ok(Date.now() - started < 1500, 'did not wait for the slow medicoach');
      const row = await rowOf(p.naturalKey);
      assert.equal(row?.lastError, 'medicoach unreachable: TimeoutError');
      assert.deepEqual(row?.resolution, { action: 'link', playerId: 'pl_s' });
    } finally {
      delete process.env.MEDICOACH_RESOLVE_TIMEOUT_MS;
      duringPush = null;
      await new Promise((r) => setTimeout(r, 1300)); // let the stub's slow answer drain
    }
    // The cron (25 s timeout) sends it.
    await flush();
    assert.equal(await rowOf(p.naturalKey), null);
    await clearPlayerSync();
  });

  test('dismiss drops the review and the queued change', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    answer = () => ({ status: 'needs-review', candidates: [] });
    await flush();
    await repo.putPendingPlayerSync(T, p.naturalKey, later());
    const res = await call(
      'POST',
      `/integrations/medicoach/player-reviews/${p.naturalKey}/resolve`,
      {
        action: 'dismiss',
      },
    );
    assert.equal(res.status, 200);
    assert.equal(await repo.getPlayerReview(T, p.naturalKey), null);
    assert.equal(await rowOf(p.naturalKey), null);
    await clearPlayerSync();
  });
});

describe('duplicate prevention (smart club side)', () => {
  test('same name + dob under two IDs holds BOTH; distinct pushes both and never re-flags', async () => {
    const a = mkPlayer({ firstName: 'Thabo', lastName: 'Nkosi', dob: '2004-04-04' });
    const b = mkPlayer({
      firstName: 'thabo',
      lastName: 'NKOSI',
      dob: '2004-04-04',
      clubId: 'other',
    });
    await repo.createPlayer(T, a);
    await repo.createPlayer(T, b);
    const sum = await flush();
    assert.equal(sum.counts.possibleDuplicates, 2);
    assert.equal(pushes.length, 0, 'neither is pushed');
    const reviewA = await repo.getPlayerReview(T, a.naturalKey);
    assert.equal(reviewA?.reason, 'smartclub-possible-duplicate');
    assert.equal(reviewA?.candidates[0].institutionName, 'Other CC');
    assert.ok(await repo.getPlayerReview(T, b.naturalKey));

    const list = (await (
      await call('GET', '/integrations/medicoach/player-reviews')
    ).json()) as Array<{
      candidates: Array<Record<string, unknown>>;
    }>;
    for (const r of list)
      for (const c of r.candidates)
        assert.equal(c.naturalKey, undefined, 'natural keys stay server-side');

    const res = await call(
      'POST',
      `/integrations/medicoach/player-reviews/${a.naturalKey}/resolve`,
      {
        action: 'distinct',
      },
    );
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await repo.getPlayerReview(T, a.naturalKey), null);
    assert.equal(
      await repo.getPlayerReview(T, b.naturalKey),
      null,
      "the other side's review settles too",
    );
    // Both were sent at once by the resolve itself.
    assert.deepEqual(await res.json(), { status: 'sent', sent: 2, queued: 0, review: 0 });
    assert.deepEqual(
      pushes[0].players.map((e) => e.ref).sort(),
      [ref(a.naturalKey), ref(b.naturalKey)].sort(),
    );

    // A later change to either is never flagged again for that pair.
    await repo.updatePlayer(T, 'solo', a.naturalKey, { cell: '0839998888' });
    const again = await flush();
    assert.equal(again.counts.possibleDuplicates, 0);
    assert.equal(again.counts.created, 1);
    await clearPlayerSync();
  });
});

describe('canaries in the sync (review of #40)', () => {
  test('a canary twin (same name and dob) is never a duplicate candidate: the real player is sent', async () => {
    const decoy = mkPlayer({ firstName: 'Sipho', lastName: 'Dlamini', dob: '2011-06-06' });
    const real = mkPlayer({
      firstName: 'Sipho',
      lastName: 'Dlamini',
      dob: '2011-06-06',
      clubId: 'other',
    });
    await repo.createCanaryPlayer(T, decoy); // never queued, like the seeding CLI's rows
    await repo.createPlayer(T, real);
    const isCanary = (nk: string | undefined) => nk === decoy.naturalKey;
    const sum = await flush({ canaryClassifier: async () => isCanary });
    assert.equal(sum.counts.possibleDuplicates, 0);
    assert.equal(sum.counts.created, 1);
    assert.equal(await repo.getPlayerReview(T, real.naturalKey), null);
    assert.deepEqual(
      pushes.at(-1)!.players.map((e) => e.ref),
      [ref(real.naturalKey)],
    );
    await clearPlayerSync();
  });

  test('an unreadable canary config fails the flush closed: nothing is sent, rows wait', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    const before = pushes.length;
    await assert.rejects(
      flush({
        canaryClassifier: async () => {
          throw new Error('canary config unavailable');
        },
      }),
    );
    assert.equal(pushes.length, before);
    assert.ok(await rowOf(p.naturalKey), 'the row is still queued');
    await clearPlayerSync();
  });
});

describe('review resolutions survive the guard', () => {
  test('a name+dob twin appearing after a link resolution never discards it', async () => {
    const a = mkPlayer({ firstName: 'Lindo', lastName: 'Zulu', dob: '2003-03-03' });
    await repo.createPlayer(T, a);
    await repo.putPendingPlayerSync(T, a.naturalKey, later(), {
      resolution: { action: 'link', playerId: 'pl_7' },
    });
    await repo.createPlayer(
      T,
      mkPlayer({ firstName: 'Lindo', lastName: 'Zulu', dob: '2003-03-03', clubId: 'other' }),
    );
    answer = () => ({ status: 'linked' });
    await flush();
    const sentA = pushes.flatMap((p) => p.players).find((e) => e.ref === ref(a.naturalKey));
    assert.deepEqual(sentA?.resolution, { action: 'link', playerId: 'pl_7' });
    assert.equal(await repo.getPlayerReview(T, a.naturalKey), null);
    await clearPlayerSync();
  });
});

describe('projected roster reads', () => {
  test('the name+dob index read carries no ID number or contact details', async () => {
    const p = mkPlayer({ email: 'x@y.test' });
    await repo.createPlayer(T, p);
    const rows = await repo.listPlayerNameDobRows(T, 'solo');
    const mine = rows.find((r) => r.naturalKey === p.naturalKey)!;
    assert.deepEqual(Object.keys(mine).sort(), ['dob', 'firstName', 'lastName', 'naturalKey']);
    await clearPlayerSync();
  });
});

describe('erasure', () => {
  test('erasing a VETERANS club is a plain change: upsert with fewer teams, never erase', async () => {
    const p = mkPlayer({ veteransClubId: 'vets', veteransClub: 'Vets CC' });
    await repo.createPlayer(T, p);
    await flush();
    assert.deepEqual(pushes[0].players[0].teamRefs, [
      team('premier', 'solo'),
      team('veterans-premier', 'vets'),
    ]);
    await repo.putVeteransAffiliation(T, {
      naturalKey: p.naturalKey,
      playerName: 'Sipho',
      veteransClubId: 'vets',
      primaryClubId: 'solo',
      primaryClubName: 'Solo CC',
      createdAt: '2026-05-01T00:00:00.000Z',
      source: 'admin',
    });
    await repo.eraseClubData(T, (await repo.getClub(T, 'vets'))!);
    const row = await rowOf(p.naturalKey);
    assert.ok(row);
    assert.equal(row.op, undefined, 'never a tombstone');
    answer = () => ({ status: 'updated' });
    await flush();
    const e = pushes.at(-1)!.players[0];
    assert.equal(e.op, 'upsert');
    assert.deepEqual(e.teamRefs, [team('premier', 'solo')]);
    assert.equal(e.veteransInstitutionRef, undefined);
    await repo.createClub(T, mkClub('vets', 'Vets CC', ['veterans-premier']));
    await clearPlayerSync();
  });

  test('POPIA erasure: erase tombstone + review dropped; a re-registration still erases first', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    await repo.putPlayerReview(T, {
      naturalKey: p.naturalKey,
      reason: 'medicoach-needs-review',
      detectedAt: new Date().toISOString(),
      playerName: 'Sipho',
      dob: '1990-01-01',
      clubName: 'Solo CC',
      candidates: [{ playerId: 'pl_9', name: 'Sipho', dob: null, institutionName: null }],
    });
    await repo.erasePlayerData(T, p.naturalKey, { by: 'admin@test' });
    assert.equal((await rowOf(p.naturalKey))?.op, 'erase');
    assert.equal(await repo.getPlayerReview(T, p.naturalKey), null);

    // Re-registered before the erase went out: the tombstone is replaced, the erase is owed.
    await new Promise((r) => setTimeout(r, 5));
    await repo.createPlayer(T, { ...p, createdAt: new Date().toISOString() });
    const row = await rowOf(p.naturalKey);
    assert.equal(row?.op, undefined);
    assert.equal(row?.eraseFirst, true);

    answer = (e) => ({ status: e.op === 'erase' ? 'erased' : 'created' });
    await flush();
    assert.equal(pushes.at(-1)!.players[0].op, 'erase');
    assert.ok(await rowOf(p.naturalKey), 'kept for the upsert');
    await flush();
    assert.equal(pushes.at(-1)!.players[0].op, 'upsert');
    assert.equal(await rowOf(p.naturalKey), null);
    await clearPlayerSync();
  });

  test('a tombstone that flushes alone pushes erase and is deleted', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    await repo.erasePlayerData(T, p.naturalKey, { by: 'admin@test' });
    answer = () => ({ status: 'erased' });
    const sum = await flush();
    assert.equal(sum.counts.erased, 1);
    assert.deepEqual(Object.keys(pushes[0].players[0]).sort(), ['changedAt', 'op', 'ref']);
    assert.equal(await rowOf(p.naturalKey), null);
  });

  test('tenant erasure removes the player outbox', async () => {
    const t2 = 'erasable';
    await repo.putTenantConfig({ ...config(true), tenant: t2 } as TenantConfig);
    await repo.createClub(t2, mkClub('solo', 'Solo CC', ['premier']));
    await repo.createPlayer(t2, mkPlayer());
    assert.equal((await repo.listPendingPlayerSync(t2)).length, 1);
    await withLocalUploads(() => repo.eraseTenantData(t2));
    assert.equal((await repo.listPendingPlayerSync(t2)).length, 0);
  });
});

describe('sync key refusals (contract §10)', () => {
  const scopeRefusal = { status: 403, body: { error: 'no', code: 'SYNC_KEY_SCOPE_FORBIDDEN' } };
  const prevBatch = process.env.MEDICOACH_SYNC_BATCH_SIZE;
  const withBatchSize = async (n: number, run: () => Promise<void>) => {
    process.env.MEDICOACH_SYNC_BATCH_SIZE = String(n);
    try {
      await run();
    } finally {
      if (prevBatch === undefined) delete process.env.MEDICOACH_SYNC_BATCH_SIZE;
      else process.env.MEDICOACH_SYNC_BATCH_SIZE = prevBatch;
    }
  };

  test('one operation per batch: a key without erase refuses the erase, never the upserts', async () => {
    const erased = mkPlayer();
    await repo.createPlayer(T, erased);
    await repo.erasePlayerData(T, erased.naturalKey, { by: 'admin@test' });
    const gone = mkPlayer({ status: 'inactive' });
    await repo.createPlayer(T, gone);
    const fresh = [mkPlayer(), mkPlayer()];
    for (const p of fresh) await repo.createPlayer(T, p);
    // Medicoach's documented example key: push + remove + read-live, no erase.
    refuse = (entries) => (entries.some((e) => e.op === 'erase') ? scopeRefusal : null);
    answer = (e) => ({ status: e.op === 'remove' ? 'removed' : 'created' });

    const sum = await flush();
    // Every request carries one operation, the erase first.
    assert.deepEqual(
      pushes.map((p) => [...new Set(p.players.map((e) => e.op))]),
      [['erase'], ['remove'], ['upsert']],
    );
    assert.equal(sum.counts.created, 2);
    assert.equal(sum.counts.removed, 1);
    for (const p of [...fresh, gone]) assert.equal(await rowOf(p.naturalKey), null);
    const owed = await rowOf(erased.naturalKey);
    assert.equal(owed?.op, 'erase');
    assert.equal(owed?.lastError, 'medicoach answered HTTP 403 SYNC_KEY_SCOPE_FORBIDDEN');
    await clearPlayerSync();
  });

  test('a scope refusal stops that operation only: later erase batches are not sent', async () => {
    await withBatchSize(1, async () => {
      const erasing = [mkPlayer(), mkPlayer(), mkPlayer()];
      for (const p of erasing) {
        await repo.createPlayer(T, p);
        await repo.erasePlayerData(T, p.naturalKey, { by: 'admin@test' });
      }
      const fresh = [mkPlayer(), mkPlayer()];
      for (const p of fresh) await repo.createPlayer(T, p);
      refuse = (entries) => (entries.some((e) => e.op === 'erase') ? scopeRefusal : null);

      const sum = await flush();
      const ops = pushes.map((p) => p.players.map((e) => e.op).join());
      assert.deepEqual(ops, ['erase', 'upsert', 'upsert']);
      assert.equal(sum.counts.sent, 3);
      assert.equal(sum.counts.created, 2);
      // Every erase stays owed, with the reason, the unsent ones included.
      for (const p of erasing) {
        const row = await rowOf(p.naturalKey);
        assert.equal(row?.op, 'erase');
        assert.equal(row?.lastError, 'medicoach answered HTTP 403 SYNC_KEY_SCOPE_FORBIDDEN');
      }
    });
    await clearPlayerSync();
  });

  for (const [label, refusal, expected, parkedFor] of [
    [
      'a tenant refusal',
      { status: 403, body: { error: { code: 'SYNC_KEY_TENANT_FORBIDDEN' } } },
      'medicoach answered HTTP 403 SYNC_KEY_TENANT_FORBIDDEN',
      // A key refusal is permanent until the key is fixed: parked for the operator.
      'sync-key-forbidden',
    ],
    // A 401 may be a rotation in flight: queued, tried again next run.
    ['a 401 (signature or key)', { status: 401, body: {} }, 'medicoach answered HTTP 401', null],
  ] as const) {
    test(`${label} stops the whole flush after one request`, async () => {
      await withBatchSize(1, async () => {
        const people = [mkPlayer(), mkPlayer(), mkPlayer({ status: 'inactive' })];
        for (const p of people) await repo.createPlayer(T, p);
        refuse = () => refusal;
        const sum = await flush();
        assert.equal(pushes.length, 1);
        assert.equal(sum.counts.sent, 1);
        assert.equal(parkedFor ? sum.counts.blocked : sum.counts.unreached, 3);
        for (const p of people) {
          const row = await rowOf(p.naturalKey);
          assert.equal(row?.lastError, expected);
          assert.equal(row?.parked ?? false, parkedFor !== null);
          assert.equal(row?.parkedReason, parkedFor ?? undefined);
        }
        if (parkedFor) {
          // Not resent next run (no retry storm); the status shows them as blocked, not as
          // waiting for a team; a new change to the person un-parks it.
          await flush();
          assert.equal(pushes.length, 1);
          const status = (await (await call('GET', '/integrations/medicoach/status')).json()) as {
            players: { parked: number; blocked: number; blockedError?: string };
            attention: { playersParked: number; playersBlocked: number; total: number };
          };
          assert.deepEqual(
            [status.players.parked, status.players.blocked, status.players.blockedError],
            [0, 3, expected],
          );
          // Attention splits them the same way: on hold, not waiting for a team.
          assert.equal(status.attention.playersParked, 0);
          assert.equal(status.attention.playersBlocked, 3);
          assert.ok(status.attention.total >= 3);
          // Parked for an operator is a failed run (no errors, no unreached rows here).
          const [log] = await repo.listSyncLogs(T, 1);
          assert.equal(log.kind, 'player-push');
          assert.equal(log.outcome, 'error');
          assert.equal(log.playerPush?.blocked, 3);
          await repo.putPendingPlayerSync(T, people[0].naturalKey, later());
          const reset = await rowOf(people[0].naturalKey);
          assert.equal(reset?.parked, undefined);
          assert.equal(reset?.parkedReason, undefined);
        }
      });
      await clearPlayerSync();
    });
  }

  test('any other failure (a 503) still tries the next batch', async () => {
    await withBatchSize(1, async () => {
      for (let i = 0; i < 2; i++) await repo.createPlayer(T, mkPlayer());
      httpFail = 503;
      await flush();
      assert.equal(pushes.length, 2);
    });
    await clearPlayerSync();
  });
});

describe('sync ref v2: acknowledged dual-write gates v2-only (contract §11)', () => {
  const PEPPER = { kid: 'p1', secret: 'pepper-secret-0123456789abcdef-xyz' };
  let v2: typeof import('../src/sync-ref-v2.js');
  let identity: typeof import('../src/player-identity.js');
  // The deployed pepper too, so player writes stamp `syncRefV2Key` (and an erase tombstone
  // keeps it), as on a stage. Restored after this block: later tests expect v1-only entries.
  const prevPepper = process.env.SYNC_REF_PEPPER;
  before(async () => {
    v2 = await import('../src/sync-ref-v2.js');
    identity = await import('../src/player-identity.js');
    process.env.SYNC_REF_PEPPER = `${PEPPER.kid}:${PEPPER.secret}`;
  });
  after(() => {
    if (prevPepper === undefined) delete process.env.SYNC_REF_PEPPER;
    else process.env.SYNC_REF_PEPPER = prevPepper;
  });
  /** A player whose natural key really is the hash of its identity (a key is derivable). */
  const mkReal = (over: Partial<PlayerRegistration> = {}): PlayerRegistration => {
    const p = mkPlayer(over);
    return { ...p, naturalKey: identity.playerNaturalKey(p) };
  };
  const keyOf = (p: PlayerRegistration) => v2.syncRefV2Key(identity.playerIdentity(p), PEPPER);
  const v2Ref = (p: PlayerRegistration) => `smartclub:${T}:player:${keyOf(p)}`;
  const v2OnlyConfig = async (on: boolean) => {
    await repo.putTenantConfig(config(true, { features: { medicoachSync: true } }));
    await storeSyncRefFlags(T, on ? { syncRefV2Only: true } : {});
  };
  const cleanup = async () => {
    for (const nk of (await repo.listPlayerSyncRefV2Acks(T)).keys())
      await repo.deletePlayerSyncRefV2Ack(T, nk);
    await clearPlayerSync();
    await repo.putTenantConfig(config(true));
    await storeSyncRefFlags(T, {});
  };
  const lastEntry = () => pushes.at(-1)!.players[0];

  test('v2-only: first push is dual-write; only an acknowledged person goes v2-only', async () => {
    await v2OnlyConfig(true);
    const p = mkReal();
    const held = mkReal();
    await repo.createPlayer(T, p);
    await repo.createPlayer(T, held);
    // An `error` answer acknowledges nothing (contract §11.2): that person must keep getting
    // both refs. (Any other answer, needs-review included, would acknowledge.)
    answer = (e) =>
      e.ref === ref(held.naturalKey) || e.ref === v2Ref(held)
        ? { status: 'error', message: 'could not apply; retry later' }
        : { status: 'created' };
    await flush({ pepper: PEPPER });
    const first = new Map(pushes[0].players.map((e) => [e.ref, e]));
    assert.equal(first.get(ref(p.naturalKey))?.refV2, v2Ref(p), 'dual-write despite v2-only');
    assert.equal(first.get(ref(held.naturalKey))?.refV2, v2Ref(held));
    const acks = await repo.listPlayerSyncRefV2Acks(T);
    assert.equal(acks.get(p.naturalKey)?.syncRefV2Key, keyOf(p));
    assert.equal(acks.has(held.naturalKey), false);

    // Acknowledged ⇒ the v2 ref alone; never acknowledged ⇒ still both.
    await repo.updatePlayer(T, p.clubId, p.naturalKey, { cell: '0827654321' }, undefined);
    await repo.putPendingPlayerSync(T, held.naturalKey, later());
    answer = () => ({ status: 'updated' });
    await flush({ pepper: PEPPER });
    const second = pushes.at(-1)!.players;
    const pe = second.find((e) => e.ref === v2Ref(p));
    assert.ok(pe, 'acknowledged person sent by the v2 ref');
    assert.equal('refV2' in pe!, false);
    const he = second.find((e) => e.ref === ref(held.naturalKey));
    assert.equal(he?.refV2, v2Ref(held));
    await cleanup();
  });

  test('v2-only with the pepper unset holds the push: nothing sent, loud, rows kept', async () => {
    await v2OnlyConfig(true);
    const p = mkReal();
    await repo.createPlayer(T, p);
    const prev = v2.setSyncRefProblemReporter(() => undefined);
    try {
      const sum = await flush({ pepper: null });
      assert.equal(sum.status, 'held');
      assert.equal(pushes.length, 0);
      assert.ok(await rowOf(p.naturalKey), 'still queued');
      const [log] = await repo.listSyncLogs(T, 1);
      assert.equal(log.outcome, 'error');
      assert.equal(log.error, players.SYNC_REF_V2_HELD_ERROR);
      assert.match(log.message ?? '', /on hold.*SyncRefPepper/);
    } finally {
      v2.setSyncRefProblemReporter(prev);
    }
    await cleanup();
  });

  test('rollback: switched back to dual-write with no pepper, an acknowledged person keeps refV2', async () => {
    await v2OnlyConfig(true);
    const p = mkReal();
    await repo.createPlayer(T, p);
    await flush({ pepper: PEPPER });
    assert.ok((await repo.listPlayerSyncRefV2Acks(T)).has(p.naturalKey));
    await v2OnlyConfig(false);
    await repo.putPendingPlayerSync(T, p.naturalKey, later());
    answer = () => ({ status: 'unchanged' });
    const prev = v2.setSyncRefProblemReporter(() => undefined);
    try {
      await flush({ pepper: null });
    } finally {
      v2.setSyncRefProblemReporter(prev);
    }
    assert.deepEqual([lastEntry().ref, lastEntry().refV2], [ref(p.naturalKey), v2Ref(p)]);
    await cleanup();
  });

  test('erasure: acknowledged ⇒ v2-only erase, then the acknowledgement goes; unacknowledged ⇒ both', async () => {
    await v2OnlyConfig(true);
    const acked = mkReal();
    await repo.createPlayer(T, acked);
    await flush({ pepper: PEPPER });
    const fresh = mkReal();
    await repo.createPlayer(T, fresh);
    await repo.deletePendingPlayerSync(T, fresh.naturalKey); // never pushed: no acknowledgement
    await repo.erasePlayerData(T, acked.naturalKey, { by: 'admin@test' });
    await repo.erasePlayerData(T, fresh.naturalKey, { by: 'admin@test' });
    answer = () => ({ status: 'erased' });
    await flush({ pepper: PEPPER });
    const erases = pushes.at(-1)!.players;
    assert.deepEqual(
      erases.find((e) => e.ref === v2Ref(acked)),
      {
        ref: v2Ref(acked),
        op: 'erase',
        changedAt: erases.find((e) => e.ref === v2Ref(acked))!.changedAt,
      },
    );
    assert.equal(erases.find((e) => e.ref === ref(fresh.naturalKey))?.refV2, v2Ref(fresh));
    assert.equal((await repo.listPlayerSyncRefV2Acks(T)).size, 0, 'erased: acknowledgement gone');
    await cleanup();
  });

  test('--all re-push covers removed people; --verify passes only once all are acknowledged', async () => {
    await clearPlayerSync(); // only this test's people in the tenant
    await v2OnlyConfig(false);
    const active = mkReal();
    const inactive = mkReal({ status: 'inactive' });
    for (const p of [active, inactive]) {
      await repo.createPlayer(T, p);
      await repo.deletePendingPlayerSync(T, p.naturalKey);
    }
    const enqueue = await import('../src/medicoach-sync/enqueue-players.js');
    const backfill = await import('../scripts/backfill-sync-ref-v2.js');
    const snap = await players.loadPlayerSyncSnapshot(repo, T, {
      config: (await repo.getTenantConfig(T))!,
    });
    const plan = enqueue.planBackfill(snap);
    assert.ok(plan.everyone.includes(inactive.naturalKey), '--all includes the inactive person');
    assert.equal(plan.eligible.includes(inactive.naturalKey), false);

    // Stamp keys for real (conditional write), then verify: keys present, nobody acknowledged.
    const lines: string[] = [];
    const run = (apply: boolean, verify: boolean) =>
      backfill.runSyncRefV2Backfill(
        { stage: 'dev', tenant: T, verify },
        {
          repo,
          pepper: { pepper: PEPPER, problem: null },
          apply,
          stage: 'dev',
          log: (l) => lines.push(l),
        },
      );
    assert.equal(await run(true, true), 1);
    assert.match(lines.join('\n'), /medicoach has not acknowledged/);

    await repo.recordPlayerSyncChange(T, plan.everyone, {
      config: (await repo.getTenantConfig(T))!,
    });
    answer = (e) => ({ status: e.op === 'remove' ? 'removed' : 'created' });
    await flush({ pepper: PEPPER });
    const sentInactive = pushes
      .flatMap((p) => p.players)
      .find((e) => e.ref === ref(inactive.naturalKey));
    assert.equal(sentInactive?.op, 'remove');
    assert.equal(sentInactive?.refV2, v2Ref(inactive));
    lines.length = 0;
    assert.equal(await run(false, true), 0, lines.join('\n'));
    await cleanup();
  });

  test('the backfill write is conditional on the real table', async () => {
    const p = mkReal();
    delete process.env.SYNC_REF_PEPPER; // a row written before the pepper: no key yet
    await repo.createPlayer(T, p);
    process.env.SYNC_REF_PEPPER = `${PEPPER.kid}:${PEPPER.secret}`;
    const key = keyOf(p);
    assert.equal(await repo.setPlayerSyncRefV2KeyIfAbsent(T, p.clubId, p.naturalKey, key), true);
    assert.equal(
      await repo.setPlayerSyncRefV2KeyIfAbsent(
        T,
        p.clubId,
        p.naturalKey,
        'v2.p9.' + 'a'.repeat(64),
      ),
      false,
      'a row that has a key is never overwritten',
    );
    assert.equal(
      (await repo.listPlayers(T, p.clubId)).find((r) => r.naturalKey === p.naturalKey)
        ?.syncRefV2Key,
      key,
    );
    assert.equal(
      await repo.setPlayerSyncRefV2KeyIfAbsent(T, p.clubId, 'f'.repeat(64), key),
      false,
      'a missing row is not created',
    );
    await cleanup();
  });

  test('squads go v2 only for acknowledged people; a v2 captainRef maps back', async () => {
    const squads = await import('../src/medicoach-sync/squads.js');
    const captains = await import('../src/captains-reports.js');
    const p = mkReal();
    await repo.putPlayerSyncRefV2Ack(T, {
      naturalKey: p.naturalKey,
      syncRefV2Key: keyOf(p),
      ackedAt: new Date().toISOString(),
    });
    const acks = await repo.listPlayerSyncRefV2Acks(T);
    const on = squads.squadPlayerRef(T, true, acks);
    assert.equal(on(p.naturalKey), v2Ref(p));
    assert.equal(on('f'.repeat(64)), ref('f'.repeat(64)), 'unacknowledged ⇒ v1');
    assert.equal(squads.squadPlayerRef(T, false, acks)(p.naturalKey), ref(p.naturalKey));

    assert.equal(await captains.captainRefNaturalKey(repo, ref(p.naturalKey), T), p.naturalKey);
    assert.equal(await captains.captainRefNaturalKey(repo, v2Ref(p), T), p.naturalKey);
    assert.equal(
      await captains.captainRefNaturalKey(repo, `smartclub:${T}:player:v2.p1.${'0'.repeat(64)}`, T),
      null,
    );
    assert.equal(
      await captains.captainRefNaturalKey(repo, `smartclub:other:player:${p.naturalKey}`, T),
      null,
    );
    await cleanup();
  });
});

describe('§11.2 own-row: Send with v2 ref only (admin action)', () => {
  const PEPPER = { kid: 'p1', secret: 'pepper-secret-0123456789abcdef-xyz' };
  let v2: typeof import('../src/sync-ref-v2.js');
  let identity: typeof import('../src/player-identity.js');
  const prevPepper = process.env.SYNC_REF_PEPPER;
  // Medicoach's own messages (players service ensureRefAlias, c36dbf26a), byte for byte.
  const OWN_ROW =
    "REF_ALIAS_REFUSED: own-row: refV2 has its own medicoach mapping; send this person's v2 ref as ref; not applied";
  const LEGACY_OWN_ROW =
    "REF_ALIAS_REFUSED: refV2 has its own medicoach mapping; send this person's v2 ref as ref; not applied";
  const CONFLICT =
    'REF_ALIAS_REFUSED: conflict: refV2 is already the alias of another ref; not applied';
  const NOT_V1 = 'REF_ALIAS_REFUSED: ref-not-v1: ref must be the v1 ref when refV2 is sent';
  const OTHER_T = 'lions';
  const OTHER_ADMIN = devAuth('admin@lions.test', [
    { tenantId: OTHER_T, role: 'admin', clubIds: [] },
  ]);
  let alerts: Array<{ event: string; line: string; tenant: string }> = [];
  let prevReporter: ReturnType<typeof players.setPlayerPushRefusalReporter>;
  before(async () => {
    v2 = await import('../src/sync-ref-v2.js');
    identity = await import('../src/player-identity.js');
    process.env.SYNC_REF_PEPPER = `${PEPPER.kid}:${PEPPER.secret}`;
    await repo.putTenantConfig({ ...config(true), tenant: OTHER_T } as TenantConfig);
  });
  after(() => {
    if (prevPepper === undefined) delete process.env.SYNC_REF_PEPPER;
    else process.env.SYNC_REF_PEPPER = prevPepper;
  });
  beforeEach(() => {
    alerts = [];
    prevReporter = players.setPlayerPushRefusalReporter((_l, event, tenant, line) =>
      alerts.push({ event, tenant, line }),
    );
  });
  const restoreReporter = () => players.setPlayerPushRefusalReporter(prevReporter);
  const mkReal = (over: Partial<PlayerRegistration> = {}): PlayerRegistration => {
    const p = mkPlayer(over);
    return { ...p, naturalKey: identity.playerNaturalKey(p) };
  };
  const keyOf = (p: PlayerRegistration) => v2.syncRefV2Key(identity.playerIdentity(p), PEPPER);
  const v2Ref = (p: PlayerRegistration) => `smartclub:${T}:player:${keyOf(p)}`;
  const cleanup = async () => {
    restoreReporter();
    for (const nk of (await repo.listPlayerSyncV2OnlyMarks(T)).keys())
      await repo.deletePlayerSyncV2OnlyMark(T, nk);
    for (const nk of (await repo.listPlayerSyncRefV2Acks(T)).keys())
      await repo.deletePlayerSyncRefV2Ack(T, nk);
    await clearPlayerSync();
    await repo.putTenantConfig(config(true));
    await storeSyncRefFlags(T, {});
  };
  /** A person medicoach refused the alias of with `message` (dual-write entries only). */
  const refused = async (message: string, over: Partial<PlayerRegistration> = {}) => {
    await repo.putTenantConfig(config(true));
    const p = mkReal(over);
    await repo.createPlayer(T, p);
    answer = (e) => (e.refV2 ? { status: 'error', message } : { status: 'updated' });
    await flush({ pepper: PEPPER });
    const row = await rowOf(p.naturalKey);
    assert.equal(row?.parkedReason, 'ref-alias-refused');
    return p;
  };
  const sendV2Only = (nk: string, auth = ADMIN) =>
    call(
      'POST',
      `/integrations/medicoach/players/${encodeURIComponent(nk)}/send-v2-only`,
      undefined,
      auth,
    );

  test('the refusal stores the refused v2 key; the list names the reason and the action', async () => {
    const own = await refused(OWN_ROW);
    assert.equal((await rowOf(own.naturalKey))?.refusedRefV2Key, keyOf(own));
    const conflict = await refused(CONFLICT);
    const list = (await (
      await call('GET', '/integrations/medicoach/players/alias-refused')
    ).json()) as Array<{
      naturalKey: string;
      reason: string;
      canSendV2Only: boolean;
      name: string;
    }>;
    const byNk = new Map(list.map((r) => [r.naturalKey, r]));
    assert.deepEqual(
      [byNk.get(own.naturalKey)?.reason, byNk.get(own.naturalKey)?.canSendV2Only],
      ['own-row', true],
    );
    assert.deepEqual(
      [byNk.get(conflict.naturalKey)?.reason, byNk.get(conflict.naturalKey)?.canSendV2Only],
      ['conflict', false],
    );
    assert.equal(byNk.get(own.naturalKey)?.name, `${own.firstName} ${own.lastName}`);
    const rep = await call(
      'GET',
      '/integrations/medicoach/players/alias-refused',
      undefined,
      REP_SOLO,
    );
    assert.equal(rep.status, 403);
    await cleanup();
  });

  test('tenancy and roles: only an admin of the tenant; another tenant cannot reach the row', async () => {
    const p = await refused(OWN_ROW);
    // Unauthenticated, wrong role, platform operator (no tenant membership), other tenant's admin.
    const anon = await app.request(`/integrations/medicoach/players/${p.naturalKey}/send-v2-only`, {
      method: 'POST',
      headers: { 'x-tenant': T },
    });
    assert.equal(anon.status, 401);
    assert.equal((await sendV2Only(p.naturalKey, REP_SOLO)).status, 403);
    assert.equal((await sendV2Only(p.naturalKey, OPERATOR)).status, 403);
    assert.equal((await sendV2Only(p.naturalKey, OTHER_ADMIN)).status, 403);
    // The other tenant's admin on their own tenant: T's row is not theirs.
    const cross = await app.request(
      `/integrations/medicoach/players/${p.naturalKey}/send-v2-only`,
      { method: 'POST', headers: { ...headers(OTHER_ADMIN), 'x-tenant': OTHER_T } },
    );
    assert.equal(cross.status, 404);
    // Nothing changed for T: still parked, no mark, nothing sent, nothing reported.
    assert.equal((await rowOf(p.naturalKey))?.parked, true);
    assert.equal((await repo.listPlayerSyncV2OnlyMarks(T)).size, 0);
    assert.equal((await repo.listPlayerSyncV2OnlyMarks(OTHER_T)).size, 0);
    assert.equal(alerts.filter((a) => a.event === players.V2_ONLY_BY_ADMIN_EVENT).length, 0);
    await cleanup();
  });

  test('refused for any row that is not an own-row refusal; never automatic', async () => {
    for (const message of [CONFLICT, NOT_V1, 'REF_ALIAS_REFUSED: something new; not applied']) {
      const p = await refused(message);
      const res = await sendV2Only(p.naturalKey);
      assert.equal(res.status, 409, message);
      assert.equal((await rowOf(p.naturalKey))?.parked, true);
    }
    // A plain unmapped-team park, a live row and an unknown person.
    await repo.putTenantConfig(config(true));
    const team = mkReal();
    await repo.createPlayer(T, team);
    answer = () => ({ status: 'unmapped-team', missingTeamRefs: [] });
    await flush({ pepper: PEPPER });
    assert.equal((await sendV2Only(team.naturalKey)).status, 409);
    const live = mkReal();
    await repo.createPlayer(T, live);
    assert.equal((await sendV2Only(live.naturalKey)).status, 409);
    assert.equal((await sendV2Only('f'.repeat(64))).status, 404);
    // No refusal ever marks anyone by itself.
    assert.equal((await repo.listPlayerSyncV2OnlyMarks(T)).size, 0);
    await cleanup();
  });

  for (const [label, message] of [
    ['own-row', OWN_ROW],
    ['the legacy own-row message (older medicoach)', LEGACY_OWN_ROW],
  ] as const)
    test(`${label}: marked (who, when), un-parked and sent at once with the v2 ref only`, async () => {
      const p = await refused(message);
      pushes.length = 0;
      answer = () => ({ status: 'updated' });
      const res = await sendV2Only(p.naturalKey);
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(await res.json(), { status: 'sent', sent: 1, queued: 0, review: 0 });
      const entry = pushes.at(-1)!.players[0];
      assert.equal(entry.ref, v2Ref(p));
      assert.equal('refV2' in entry, false, 'no refV2');
      assert.equal(entry.op, 'upsert');
      const mark = (await repo.listPlayerSyncV2OnlyMarks(T)).get(p.naturalKey);
      assert.equal(mark?.syncRefV2Key, keyOf(p));
      assert.equal(mark?.by, 'admin@test');
      assert.ok(mark?.at && !Number.isNaN(Date.parse(mark.at)));
      assert.equal(await rowOf(p.naturalKey), null);
      // Loud, with counts only: never the natural key, a ref or an ID number.
      const loud = alerts.filter((a) => a.event === players.V2_ONLY_BY_ADMIN_EVENT);
      assert.equal(loud.length, 1);
      assert.equal(loud[0].tenant, T);
      for (const secret of [p.naturalKey, keyOf(p), p.idNumber])
        assert.ok(!loud[0].line.includes(secret as string));
      // Every later op of that person goes out v2-only too (contract §11.2: every op).
      await repo.updatePlayer(T, p.clubId, p.naturalKey, { cell: '0827654321' }, undefined);
      await flush({ pepper: PEPPER });
      const next = pushes.at(-1)!.players[0];
      assert.deepEqual([next.ref, 'refV2' in next], [v2Ref(p), false]);
      await cleanup();
    });

  test('erase (POPIA) of a held own-row person: recorded, held, then sent v2-only once marked', async () => {
    const p = await refused(OWN_ROW);
    const before = (await rowOf(p.naturalKey))!;
    // Erased while held: the tombstone keeps the park (a new change never releases it).
    await repo.erasePlayerData(T, p.naturalKey, { by: 'admin@test' });
    const tomb = await rowOf(p.naturalKey);
    assert.deepEqual(
      [tomb?.op, tomb?.parked, tomb?.parkedReason, tomb?.lastError, tomb?.refusedRefV2Key],
      ['erase', true, 'ref-alias-refused', OWN_ROW, keyOf(p)],
    );
    assert.ok(tomb?.changedWhileParkedAt);
    assert.ok(tomb!.changedAt > before.changedAt);
    pushes.length = 0;
    await flush({ pepper: PEPPER });
    assert.equal(pushes.length, 0, 'held: nothing sent by itself');
    const list = (await (
      await call('GET', '/integrations/medicoach/players/alias-refused')
    ).json()) as Array<{ naturalKey: string; op: string; newerChangeWaiting: boolean }>;
    const listed = list.find((r) => r.naturalKey === p.naturalKey);
    assert.deepEqual([listed?.op, listed?.newerChangeWaiting], ['erase', true]);

    answer = (e) => (e.refV2 ? { status: 'error', message: OWN_ROW } : { status: 'erased' });
    const res = await sendV2Only(p.naturalKey);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(((await res.json()) as { status: string }).status, 'sent');
    const erase = pushes.at(-1)!.players[0];
    assert.deepEqual([erase.op, erase.ref, 'refV2' in erase], ['erase', v2Ref(p), false]);
    // Applied: the tombstone is gone, and so is the mark (it names the person).
    assert.equal(await rowOf(p.naturalKey), null);
    assert.equal((await repo.listPlayerSyncV2OnlyMarks(T)).has(p.naturalKey), false);
    await cleanup();
  });

  test('an erase refused own-row (dual-write tombstone) is sent v2-only once marked', async () => {
    await repo.putTenantConfig(config(true));
    const p = mkReal();
    await repo.createPlayer(T, p);
    answer = () => ({ status: 'created' });
    await flush({ pepper: PEPPER });
    await repo.erasePlayerData(T, p.naturalKey, { by: 'admin@test' });
    pushes.length = 0;
    answer = (e) => (e.refV2 ? { status: 'error', message: OWN_ROW } : { status: 'erased' });
    await flush({ pepper: PEPPER });
    assert.deepEqual([pushes[0].players[0].op, pushes[0].players[0].refV2], ['erase', v2Ref(p)]);
    assert.equal((await rowOf(p.naturalKey))?.parkedReason, 'ref-alias-refused');
    await sendV2Only(p.naturalKey);
    const erase = pushes.at(-1)!.players[0];
    assert.deepEqual([erase.op, erase.ref, 'refV2' in erase], ['erase', v2Ref(p), false]);
    assert.equal(await rowOf(p.naturalKey), null);
    await cleanup();
  });

  for (const [label, message] of [
    ['conflict', CONFLICT],
    ['a bare prefix', 'REF_ALIAS_REFUSED: refV2 is already the alias of another ref; not applied'],
    ['own-row', OWN_ROW],
    ['the legacy own-row message', LEGACY_OWN_ROW],
    ['ref-not-v1', NOT_V1],
  ] as const)
    test(`${label}: a new change never un-parks the row; it is recorded and waits`, async () => {
      const p = await refused(message);
      const before = (await rowOf(p.naturalKey))!;
      // An older change is a no-op, as for any row.
      await repo.putPendingPlayerSync(T, p.naturalKey, '2020-01-01T00:00:00.000Z');
      assert.equal((await rowOf(p.naturalKey))?.changedWhileParkedAt, undefined);
      // A newer one (a real player edit through the repo hook) is recorded, still held.
      await repo.updatePlayer(T, p.clubId, p.naturalKey, { cell: '0827654321' }, undefined);
      const held = (await rowOf(p.naturalKey))!;
      assert.deepEqual(
        [held.parked, held.parkedReason, held.lastError, held.parkedAt, held.refusedRefV2Key],
        [true, 'ref-alias-refused', message, before.parkedAt, keyOf(p)],
      );
      assert.ok(held.changedAt > before.changedAt, 'the newer change is the one to send');
      assert.equal(held.changedWhileParkedAt, held.changedAt);
      assert.equal(held.requeuedAt, undefined, 'not queued');
      pushes.length = 0;
      await flush({ pepper: PEPPER });
      assert.equal(pushes.length, 0, 'held: nothing sent');
      // A review resolution does not release it either.
      await repo.putPendingPlayerSync(T, p.naturalKey, later(5000), {
        resolution: { action: 'link', playerId: 'mc-1' },
      });
      assert.equal((await rowOf(p.naturalKey))?.parked, true);
      await cleanup();
    });

  test('Retry after the repoint releases a held conflict: the latest change goes out dual-write', async () => {
    const p = await refused(CONFLICT);
    await repo.updatePlayer(T, p.clubId, p.naturalKey, { cell: '0827654321' }, undefined);
    const held = (await rowOf(p.naturalKey))!;
    const retry = await call('POST', '/integrations/medicoach/players/retry', { scope: 'parked' });
    assert.deepEqual(await retry.json(), { requeued: 1 });
    const released = (await rowOf(p.naturalKey))!;
    assert.deepEqual(
      [released.parked, released.changedWhileParkedAt, released.changedAt],
      [undefined, undefined, held.changedAt],
    );
    pushes.length = 0;
    answer = () => ({ status: 'updated' });
    await flush({ pepper: PEPPER });
    const e = pushes[0].players[0];
    assert.deepEqual(
      [e.ref, e.refV2, e.cell, e.changedAt],
      [ref(p.naturalKey), v2Ref(p), '0827654321', held.changedAt],
    );
    assert.equal(await rowOf(p.naturalKey), null);
    await cleanup();
  });

  test('a conflict erased while held keeps the erase; a re-registration keeps it first', async () => {
    const p = await refused(CONFLICT);
    await repo.erasePlayerData(T, p.naturalKey, { by: 'admin@test' });
    assert.deepEqual(
      [(await rowOf(p.naturalKey))?.op, (await rowOf(p.naturalKey))?.parked],
      ['erase', true],
    );
    // The person registers again before medicoach fixed the alias: still held, erase owed first.
    await repo.putPendingPlayerSync(T, p.naturalKey, later(10_000));
    const again = (await rowOf(p.naturalKey))!;
    assert.deepEqual(
      [again.op, again.eraseFirst, again.parked, again.parkedReason],
      [undefined, true, true, 'ref-alias-refused'],
    );
    pushes.length = 0;
    await flush({ pepper: PEPPER });
    assert.equal(pushes.length, 0);
    // Retry (after the repoint): the erase goes first, dual-write.
    await call('POST', '/integrations/medicoach/players/retry', { scope: 'parked' });
    answer = (e) => ({ status: e.op === 'erase' ? 'erased' : 'created' });
    await flush({ pepper: PEPPER });
    assert.equal(pushes[0].players[0].op, 'erase');
    assert.equal(pushes[0].players[0].refV2, v2Ref(p));
    await cleanup();
  });

  test('own-row: a change made while held goes out, v2-only, when the admin releases it', async () => {
    const p = await refused(OWN_ROW);
    await repo.updatePlayer(T, p.clubId, p.naturalKey, { cell: '0827654321' }, undefined);
    pushes.length = 0;
    answer = () => ({ status: 'updated' });
    await sendV2Only(p.naturalKey);
    const e = pushes.at(-1)!.players[0];
    assert.deepEqual([e.ref, 'refV2' in e, e.cell], [v2Ref(p), false, '0827654321']);
    assert.equal(await rowOf(p.naturalKey), null);
    await cleanup();
  });

  test('other parks are unchanged: a new change still releases an unmapped-team row', async () => {
    await repo.putTenantConfig(config(true));
    const p = mkReal();
    await repo.createPlayer(T, p);
    answer = () => ({ status: 'unmapped-team', missingTeamRefs: [] });
    await flush({ pepper: PEPPER });
    assert.equal((await rowOf(p.naturalKey))?.parked, true);
    await repo.putPendingPlayerSync(T, p.naturalKey, later());
    assert.equal((await rowOf(p.naturalKey))?.parked, undefined);
    await cleanup();
  });

  test('a send that fails leaves the person marked and queued; the cron sends v2-only', async () => {
    const p = await refused(OWN_ROW);
    httpFail = 503;
    const res = await sendV2Only(p.naturalKey);
    assert.equal(((await res.json()) as { status: string }).status, 'queued');
    assert.ok((await repo.listPlayerSyncV2OnlyMarks(T)).has(p.naturalKey));
    assert.equal((await rowOf(p.naturalKey))?.parked, undefined);
    httpFail = null;
    answer = () => ({ status: 'updated' });
    await flush({ pepper: PEPPER });
    const last = pushes.at(-1)!.players[0];
    assert.deepEqual([last.ref, 'refV2' in last], [v2Ref(p), false]);
    assert.equal(await rowOf(p.naturalKey), null);
    await cleanup();
  });

  test('Retry releases everything but own-row: conflict, bare and ref-not-v1, dual-write', async () => {
    const own = await refused(OWN_ROW);
    const notV1 = await refused(NOT_V1);
    const conflict = await refused(CONFLICT);
    const bare = await refused(
      'REF_ALIAS_REFUSED: refV2 is already the alias of another ref; not applied',
    );
    const retry = await call('POST', '/integrations/medicoach/players/retry', { scope: 'parked' });
    assert.deepEqual(await retry.json(), { requeued: 3 });
    assert.equal((await rowOf(own.naturalKey))?.parked, true, 'own-row has its own action');
    for (const p of [notV1, conflict, bare]) {
      const row = await rowOf(p.naturalKey);
      assert.deepEqual([row?.parked, row?.resendDualWrite], [undefined, true]);
    }
    assert.equal((await rowOf(own.naturalKey))?.resendDualWrite, undefined);
    // Each goes out dual-write: the v1 ref as `ref`, the v2 ref as `refV2`.
    pushes.length = 0;
    answer = () => ({ status: 'updated' });
    await flush({ pepper: PEPPER });
    const sent = new Map(pushes.flatMap((x) => x.players).map((e) => [e.ref, e]));
    assert.equal(sent.size, 3);
    for (const p of [notV1, conflict, bare])
      assert.equal(sent.get(ref(p.naturalKey))?.refV2, v2Ref(p));
    await cleanup();
  });

  test('ref-not-v1 after the Smart Club fix: Retry resends the latest change dual-write, even acknowledged on a v2-only tenant', async () => {
    const p = await refused(NOT_V1);
    // Held through a newer change.
    await repo.updatePlayer(T, p.clubId, p.naturalKey, { cell: '0827654321' }, undefined);
    assert.equal((await rowOf(p.naturalKey))?.parked, true);
    // An acknowledgement under this key on a v2-only tenant would normally mean v2-only.
    await repo.putPlayerSyncRefV2Ack(T, {
      naturalKey: p.naturalKey,
      syncRefV2Key: keyOf(p),
      ackedAt: '2026-12-20T00:00:00.000Z',
    });
    await repo.putTenantConfig(config(true, { features: { medicoachSync: true } }));
    await storeSyncRefFlags(T, { syncRefV2Only: true });
    await call('POST', '/integrations/medicoach/players/retry', { scope: 'parked' });
    pushes.length = 0;
    answer = () => ({ status: 'updated' });
    await flush({ pepper: PEPPER });
    const e = pushes[0].players[0];
    assert.deepEqual(
      [e.ref, e.refV2, e.cell],
      [ref(p.naturalKey), v2Ref(p), '0827654321'],
      'dual-write with the v1 ref as ref',
    );
    assert.equal(await rowOf(p.naturalKey), null);
    await cleanup();
  });

  test('refused again after the release: parked again, the dual-write stamp cleared', async () => {
    const p = await refused(NOT_V1);
    await call('POST', '/integrations/medicoach/players/retry', { scope: 'parked' });
    assert.equal((await rowOf(p.naturalKey))?.resendDualWrite, true);
    answer = (e) => (e.refV2 ? { status: 'error', message: NOT_V1 } : { status: 'updated' });
    await flush({ pepper: PEPPER });
    const row = await rowOf(p.naturalKey);
    assert.deepEqual(
      [row?.parked, row?.parkedReason, row?.resendDualWrite],
      [true, 'ref-alias-refused', undefined],
    );
    await cleanup();
  });
});

describe('admin + operator surface', () => {
  test('Sync now flushes the player outbox after the schedule outbox', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    const res = await call('POST', '/integrations/medicoach/sync-now');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { playerPush?: { counts: { created: number } } };
    assert.equal(body.playerPush?.counts.created, 1);
    assert.equal(await rowOf(p.naturalKey), null);
    await clearPlayerSync();
  });

  test('Sync now sends one batch of 50 and reports the rest; the cron keeps the 500 cap', async () => {
    const { playerFlushCap, PLAYER_FLUSH_MAX_PER_RUN } = players;
    assert.equal(playerFlushCap('manual'), 50);
    assert.equal(playerFlushCap('cron'), PLAYER_FLUSH_MAX_PER_RUN);
    assert.equal(PLAYER_FLUSH_MAX_PER_RUN, 500);
    const at = new Date().toISOString();
    for (let i = 0; i < 51; i++)
      await repo.putPendingPlayerSync(T, `nk-slice-${String(i).padStart(3, '0')}`, at);
    answer = () => ({ status: 'removed' });
    const res = await call('POST', '/integrations/medicoach/sync-now');
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      playerPush: { deferred: number; counts: { sent: number } };
    };
    assert.equal(body.playerPush.counts.sent, 50);
    assert.equal(body.playerPush.deferred, 1);
    assert.equal(
      pushes.reduce((n, p) => n + p.players.length, 0),
      50,
    );

    // The cron run (same code path, trigger 'cron') takes the rest under the 500 cap.
    const { runTenantSync } = await import('../src/medicoach-sync/run.js');
    const cron = await runTenantSync(T, 'cron', { repo, url: stubUrl, secret: SECRET });
    assert.equal(cron.playerPush?.counts.sent, 1);
    assert.equal(cron.playerPush?.deferred, 0);
    await clearPlayerSync();
  });

  test('status counts pending, stuck and reviews (no natural keys)', async () => {
    const p = mkPlayer();
    await repo.createPlayer(T, p);
    for (let i = 0; i < 5; i++)
      await repo.markPendingPlayerSyncFailed(
        T,
        p.naturalKey,
        (await rowOf(p.naturalKey))!.changedAt,
        'medicoach answered HTTP 500',
        new Date().toISOString(),
      );
    const status = (await (await call('GET', '/integrations/medicoach/status')).json()) as {
      players: Record<string, unknown>;
    };
    assert.equal(status.players.enabled, true);
    assert.equal(status.players.pending, 1);
    assert.equal(status.players.stuck, 1);
    assert.equal(status.players.reviews, 0);
    assert.ok(!JSON.stringify(status).includes(p.naturalKey));
    const retry = await call('POST', '/integrations/medicoach/players/retry', { scope: 'stuck' });
    assert.deepEqual(await retry.json(), { requeued: 1 });
    assert.equal((await rowOf(p.naturalKey))?.attempts, 0);
    await clearPlayerSync();
  });

  test('operator: playerSync needs medicoachSync; switching it on warns about team coverage', async () => {
    const put = (body: unknown) =>
      app.request(`/platform/tenants/${T}`, {
        method: 'PUT',
        headers: { 'x-dev-auth': OPERATOR, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    await repo.putTenantConfig(config(false));
    const refused = await put({
      features: { medicoachSync: false },
      integrations: { medicoach: { playerSync: true } },
    });
    assert.equal(refused.status, 400);
    const bad = await put({ integrations: { medicoach: { playerSync: 'yes' } } });
    assert.equal(bad.status, 400);
    await repo.createPlayer(T, mkPlayer());
    const on = await put({ integrations: { medicoach: { playerSync: true } } });
    assert.equal(on.status, 200);
    const body = (await on.json()) as TenantConfig & { warnings?: string[] };
    assert.equal(body.integrations?.medicoach?.playerSync, true);
    assert.ok(body.warnings?.some((w) => w.includes('No medicoach bundle export')));
    // A goLiveDate-only save keeps the player sync on.
    const keep = await put({ integrations: { medicoach: { goLiveDate: '2026-10-01' } } });
    const kept = (await keep.json()) as TenantConfig;
    assert.deepEqual(kept.integrations?.medicoach, { goLiveDate: '2026-10-01', playerSync: true });
    // An empty integrations object or a null medicoach block keeps it on too.
    for (const integrations of [{}, { medicoach: null }]) {
      const r = await put({ integrations });
      assert.equal(r.status, 200);
      assert.equal(((await r.json()) as TenantConfig).integrations?.medicoach?.playerSync, true);
    }
    // Only an explicit false switches it off.
    const off = await put({ integrations: { medicoach: { playerSync: false } } });
    assert.equal(((await off.json()) as TenantConfig).integrations?.medicoach?.playerSync, false);
    await repo.putTenantConfig(config(true));
    await clearPlayerSync();
  });

  test('chair add-player warns about a possible existing registration elsewhere', async () => {
    await repo.createPlayer(
      T,
      mkPlayer({ clubId: 'other', firstName: 'Lwazi', lastName: 'Dube', dob: '1995-04-04' }),
    );
    const res = await app.request('/clubs/solo/players', {
      method: 'POST',
      headers: headers(REP_SOLO),
      body: JSON.stringify({
        firstName: 'Lwazi',
        lastName: 'Dube',
        idNumber: validSaId('1995-04-04', 7),
        race: 'African',
        gender: 'Male',
        nationality: 'South African',
        cell: '0821234567',
        team: 'premier',
        district: 'Test District',
      }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    // A rep gets the warning without the club's name (security plan Task 2.2): naming it would
    // make a name + date of birth a lookup of where that person is registered.
    const body = (await res.json()) as { possibleExistingAt?: string[]; possibleExisting?: true };
    assert.equal(body.possibleExistingAt, undefined);
    assert.equal(body.possibleExisting, true);
    // An admin is told the club.
    const asAdmin = await app.request('/clubs/solo/players', {
      method: 'POST',
      headers: headers(ADMIN),
      body: JSON.stringify({
        firstName: 'Lwazi',
        lastName: 'Dube',
        idNumber: validSaId('1995-04-04', 8),
        race: 'African',
        gender: 'Male',
        nationality: 'South African',
        cell: '0821234567',
        team: 'premier',
        district: 'Test District',
      }),
    });
    assert.equal(asAdmin.status, 201, await asAdmin.clone().text());
    const adminBody = (await asAdmin.json()) as { possibleExistingAt?: string[] };
    // Both same-name rows: the original at Other CC and the rep's own registration at Solo CC.
    assert.deepEqual(adminBody.possibleExistingAt, ['Other CC', 'Solo CC']);
    await clearPlayerSync();
  });
});

describe('§11.6 Phase B: features.syncRefV1Off (no v1 player ref leaves Smart Club)', () => {
  const PEPPER = { kid: 'p1', secret: 'pepper-secret-0123456789abcdef-xyz' };
  let v2: typeof import('../src/sync-ref-v2.js');
  let identity: typeof import('../src/player-identity.js');
  const prevPepper = process.env.SYNC_REF_PEPPER;
  const OTHER_T = 'sharks';
  const NOT_V1 = 'REF_ALIAS_REFUSED: ref-not-v1: ref must be the v1 ref when refV2 is sent';
  // Medicoach's message (ref-v1-switch.ts refV1RefusedMessage), byte for byte.
  const V1_REFUSED =
    'REF_V1_REFUSED: v1 player refs are refused for this tenant; send the v2 ref as ref, with no refV2; not applied';
  let alerts: Array<{ event: string; line: string; tenant: string }> = [];
  let prevReporter: ReturnType<typeof players.setPlayerPushRefusalReporter>;
  before(async () => {
    v2 = await import('../src/sync-ref-v2.js');
    identity = await import('../src/player-identity.js');
    process.env.SYNC_REF_PEPPER = `${PEPPER.kid}:${PEPPER.secret}`;
    // Isolation: another tenant switching v1 off changes nothing for this one.
    await repo.putTenantConfig({
      ...config(true),
      tenant: OTHER_T,
      features: { medicoachSync: true },
    } as TenantConfig);
    await storeSyncRefFlags(OTHER_T, { syncRefV2Only: true, syncRefV1Off: true });
  });
  after(() => {
    if (prevPepper === undefined) delete process.env.SYNC_REF_PEPPER;
    else process.env.SYNC_REF_PEPPER = prevPepper;
  });
  beforeEach(() => {
    alerts = [];
    prevReporter = players.setPlayerPushRefusalReporter((_l, event, tenant, line) =>
      alerts.push({ event, tenant, line }),
    );
  });
  const mkReal = (over: Partial<PlayerRegistration> = {}): PlayerRegistration => {
    const p = mkPlayer(over);
    return { ...p, naturalKey: identity.playerNaturalKey(p) };
  };
  const keyOf = (p: PlayerRegistration) => v2.syncRefV2Key(identity.playerIdentity(p), PEPPER);
  const v2Ref = (p: PlayerRegistration) => `smartclub:${T}:player:${keyOf(p)}`;
  const v1OffConfig = async (on: boolean, extra: { syncRefV2Only?: boolean } = {}) => {
    await repo.putTenantConfig(config(true, { features: { medicoachSync: true } }));
    await storeSyncRefFlags(T, { ...extra, ...(on ? { syncRefV1Off: true } : {}) });
  };
  const cleanup = async () => {
    players.setPlayerPushRefusalReporter(prevReporter);
    for (const nk of (await repo.listPlayerSyncV2OnlyMarks(T)).keys())
      await repo.deletePlayerSyncV2OnlyMark(T, nk);
    for (const nk of (await repo.listPlayerSyncRefV2Acks(T)).keys())
      await repo.deletePlayerSyncRefV2Ack(T, nk);
    await clearPlayerSync();
    await repo.putTenantConfig(config(true));
    await storeSyncRefFlags(T, {});
  };
  /** Every entry sent: a v2 ref as `ref`, and never a `refV2` (so never a v1 ref). */
  const assertNoV1Sent = () => {
    const sent = pushes.flatMap((p) => p.players);
    assert.ok(sent.length > 0, 'something was sent');
    for (const e of sent) {
      assert.match(e.ref, new RegExp(`^smartclub:${T}:player:v2\\.`), 'v2 ref as ref');
      assert.equal('refV2' in e, false, 'no dual-write');
    }
  };
  const OPT_OUT = (naturalKey: string) => ({
    naturalKey,
    reason: 'other' as const,
    by: 'admin@test',
    at: '2026-12-20T00:00:00.000Z',
  });
  const ack = (p: PlayerRegistration) =>
    repo.putPlayerSyncRefV2Ack(T, {
      naturalKey: p.naturalKey,
      syncRefV2Key: keyOf(p),
      ackedAt: '2026-12-20T00:00:00.000Z',
    });

  test('switch absent: dual-write as today; another tenant with v1 off changes nothing here', async () => {
    await clearPlayerSync();
    await v1OffConfig(false);
    const p = mkReal();
    await repo.createPlayer(T, p);
    await flush({ pepper: PEPPER });
    const e = pushes[0].players[0];
    assert.deepEqual([e.ref, e.refV2], [ref(p.naturalKey), v2Ref(p)]);
    assert.equal((await repo.listPlayerSyncV2OnlyMarks(T)).size, 0, 'no system mark');
    assert.equal((await repo.getTenantConfig(OTHER_T))?.features?.syncRefV1Off, true);
    await cleanup();
  });

  test('v1 off: acknowledged, marked and new people all go v2-only; a first v2 push leaves a system mark', async () => {
    await clearPlayerSync();
    await v1OffConfig(true);
    const acked = mkReal();
    const marked = mkReal();
    const fresh = mkReal();
    for (const p of [acked, marked, fresh]) await repo.createPlayer(T, p);
    await ack(acked);
    await repo.putPlayerSyncV2OnlyMark(T, {
      naturalKey: marked.naturalKey,
      syncRefV2Key: keyOf(marked),
      by: 'admin@test',
      at: '2026-12-20T00:00:00.000Z',
    });
    await flush({ pepper: PEPPER });
    assertNoV1Sent();
    assert.deepEqual(
      new Set(pushes.flatMap((p) => p.players).map((e) => e.ref)),
      new Set([v2Ref(acked), v2Ref(marked), v2Ref(fresh)]),
    );
    for (const p of [acked, marked, fresh]) assert.equal(await rowOf(p.naturalKey), null);
    const marks = await repo.listPlayerSyncV2OnlyMarks(T);
    assert.deepEqual(
      [marks.get(fresh.naturalKey)?.by, marks.get(fresh.naturalKey)?.syncRefV2Key],
      [players.PHASE_B_V2_ONLY_MARK_BY, keyOf(fresh)],
      'the new person is marked by the system',
    );
    assert.equal(marks.get(marked.naturalKey)?.by, 'admin@test', "an admin's mark is kept");
    assert.equal(marks.has(acked.naturalKey), false, 'acknowledged: no mark needed');
    // A system mark is not an admin's choice (the panel's count of admin sends).
    assert.equal(
      players.applyV2OnlyMark({ key: keyOf(fresh), v2Only: false }, marks.get(fresh.naturalKey))
        .byAdmin,
      false,
    );

    // Rollback of the Smart Club switch: the marked new person stays v2-only (medicoach may know
    // them by the v2 ref alone), never a dual-write it would refuse.
    await v1OffConfig(false);
    await repo.updatePlayer(T, fresh.clubId, fresh.naturalKey, { cell: '0827654321' }, undefined);
    pushes.length = 0;
    answer = () => ({ status: 'updated' });
    await flush({ pepper: PEPPER });
    const e = pushes[0].players.find((x) => x.cell === '0827654321');
    assert.deepEqual([e?.ref, e && 'refV2' in e], [v2Ref(fresh), false]);
    await cleanup();
  });

  test('v1 off: an error answer leaves no mark; REF_V2_UNALIASED is a plain failure, never a dual-write resend', async () => {
    await clearPlayerSync();
    await v1OffConfig(true);
    const p = mkReal();
    await repo.createPlayer(T, p);
    answer = () => ({
      status: 'error',
      message: 'REF_V2_UNALIASED: no alias holds this v2 ref; not applied',
    });
    await flush({ pepper: PEPPER });
    assert.equal(pushes.length, 1, 'no resend batch');
    assertNoV1Sent();
    const row = await rowOf(p.naturalKey);
    assert.deepEqual([row?.attempts, row?.parked, row?.resendDualWrite], [1, undefined, undefined]);
    assert.equal((await repo.listPlayerSyncV2OnlyMarks(T)).has(p.naturalKey), false);
    await cleanup();
  });

  test('switch mismatch: medicoach refuses v1 while ours is off ⇒ retried and loud, never parked', async () => {
    await clearPlayerSync();
    await v1OffConfig(false);
    const p = mkReal();
    await repo.createPlayer(T, p);
    answer = () => ({ status: 'error', message: V1_REFUSED });
    await flush({ pepper: PEPPER });
    const row = await rowOf(p.naturalKey);
    assert.deepEqual([row?.attempts, row?.parked], [1, undefined]);
    assert.match(row?.lastError ?? '', /^REF_V1_REFUSED:/);
    assert.ok(
      alerts.some((a) => a.event === players.REF_V1_REFUSED_EVENT && a.tenant === T),
      JSON.stringify(alerts),
    );
    assert.equal(
      alerts.find((a) => a.event === players.REF_V1_REFUSED_EVENT)?.line.includes(p.naturalKey),
      false,
    );
    // Switched on here too: the same change goes out v2-only and lands.
    await v1OffConfig(true);
    pushes.length = 0;
    answer = () => ({ status: 'created' });
    await flush({ pepper: PEPPER });
    assertNoV1Sent();
    assert.equal(await rowOf(p.naturalKey), null);
    await cleanup();
  });

  test('v1 off: a row waiting for a dual-write resend is held unsent and loud; no pepper holds the push', async () => {
    await clearPlayerSync();
    await v1OffConfig(false);
    const p = mkReal();
    await repo.createPlayer(T, p);
    answer = (e) => (e.refV2 ? { status: 'error', message: NOT_V1 } : { status: 'updated' });
    await flush({ pepper: PEPPER });
    await call('POST', '/integrations/medicoach/players/retry', { scope: 'parked' });
    assert.equal((await rowOf(p.naturalKey))?.resendDualWrite, true);

    await v1OffConfig(true);
    pushes.length = 0;
    await flush({ pepper: PEPPER });
    assert.equal(pushes.length, 0, 'nothing sent: it needs a v1 ref');
    const kept = await rowOf(p.naturalKey);
    assert.equal(kept?.resendDualWrite, true, 'kept, unchanged');
    assert.match(
      kept?.lastError ?? '',
      /^V1_OFF_HELD: held, not sent: this change needs a dual-write/,
    );
    assert.equal(kept?.attempts, 0, 'a hold is not an attempt');
    const held = alerts.find((a) => a.event === players.V1_OFF_HELD_EVENT);
    assert.equal(held?.tenant, T);
    assert.match(held?.line ?? '', /1 player change\(s\) held unsent/);

    const q = mkReal();
    await repo.createPlayer(T, q);
    const prev = v2.setSyncRefProblemReporter(() => undefined);
    try {
      const sum = await flush({ pepper: null });
      assert.equal(sum.status, 'held');
      assert.equal(pushes.length, 0);
      const [log] = await repo.listSyncLogs(T, 1);
      assert.equal(log.error, players.SYNC_REF_V2_HELD_ERROR);
      assert.match(log.message ?? '', /on hold.*SyncRefPepper/);
    } finally {
      v2.setSyncRefProblemReporter(prev);
    }
    await cleanup();
  });

  test('erase with v1 off: v2-only, and the system mark goes with the person', async () => {
    await clearPlayerSync();
    await v1OffConfig(true);
    const p = mkReal();
    await repo.createPlayer(T, p);
    await flush({ pepper: PEPPER });
    assert.ok((await repo.listPlayerSyncV2OnlyMarks(T)).has(p.naturalKey));
    await repo.erasePlayerData(T, p.naturalKey, { by: 'admin@test' });
    pushes.length = 0;
    answer = () => ({ status: 'erased' });
    await flush({ pepper: PEPPER });
    assertNoV1Sent();
    assert.deepEqual(
      pushes[0].players.map((e) => [e.ref, e.op]),
      [[v2Ref(p), 'erase']],
    );
    assert.equal((await repo.listPlayerSyncV2OnlyMarks(T)).has(p.naturalKey), false);
    await cleanup();
  });

  test('conflict → Retry → v1 off → erase: nothing sent, the erase is held with a visible reason', async () => {
    await clearPlayerSync();
    await v1OffConfig(false);
    const p = mkReal();
    await repo.createPlayer(T, p);
    answer = (e) =>
      e.refV2
        ? {
            status: 'error',
            message:
              'REF_ALIAS_REFUSED: conflict: refV2 is already the alias of another ref; not applied',
          }
        : { status: 'updated' };
    await flush({ pepper: PEPPER });
    await call('POST', '/integrations/medicoach/players/retry', { scope: 'parked' });
    assert.equal((await rowOf(p.naturalKey))?.resendDualWrite, true);
    await v1OffConfig(true);
    await repo.erasePlayerData(T, p.naturalKey, { by: 'admin@test' });
    const tomb = await rowOf(p.naturalKey);
    assert.deepEqual(
      [tomb?.op, tomb?.resendDualWrite],
      ['erase', true],
      'the stamp survives the erase',
    );
    pushes.length = 0;
    answer = () => ({ status: 'erased' });
    await flush({ pepper: PEPPER });
    assert.equal(pushes.length, 0, 'never sent under the current key (the conflicted alias)');
    const held = await rowOf(p.naturalKey);
    assert.equal(held?.op, 'erase');
    assert.match(held?.lastError ?? '', /^V1_OFF_HELD:/);
    assert.ok(alerts.some((a) => a.event === players.V1_OFF_HELD_EVENT));
    await cleanup();
  });

  test('v1 off: an erase of a person medicoach never acknowledged is parked erase-unaliased, not sent', async () => {
    await clearPlayerSync();
    await v1OffConfig(false);
    const p = mkReal();
    await repo.createPlayer(T, p);
    await repo.deletePendingPlayerSync(T, p.naturalKey); // never pushed: no ack, no mark
    await v1OffConfig(true);
    await repo.erasePlayerData(T, p.naturalKey, { by: 'admin@test' });
    await flush({ pepper: PEPPER });
    assert.equal(pushes.length, 0);
    const row = await rowOf(p.naturalKey);
    assert.deepEqual([row?.op, row?.parked, row?.parkedReason], ['erase', true, 'erase-unaliased']);
    assert.match(row?.lastError ?? '', /^V1_OFF_HELD: erase held, not sent/);
    // Parked: a later flush does not retry it by itself.
    await flush({ pepper: PEPPER });
    assert.equal(pushes.length, 0);
    await cleanup();
  });

  test('v1 off: an erase answered REF_V2_UNALIASED is parked erase-unaliased (never retried forever)', async () => {
    await clearPlayerSync();
    await v1OffConfig(true);
    const p = mkReal();
    await repo.createPlayer(T, p);
    await repo.deletePendingPlayerSync(T, p.naturalKey);
    await ack(p);
    await repo.erasePlayerData(T, p.naturalKey, { by: 'admin@test' });
    answer = () => ({
      status: 'error',
      message: 'REF_V2_UNALIASED: no alias holds this v2 ref; not applied',
    });
    await flush({ pepper: PEPPER });
    assertNoV1Sent();
    assert.equal(pushes.length, 1, 'no resend');
    const row = await rowOf(p.naturalKey);
    assert.deepEqual([row?.parked, row?.parkedReason], [true, 'erase-unaliased']);
    assert.match(row?.lastError ?? '', /REF_V2_UNALIASED/);
    assert.equal(
      (await repo.listPlayerSyncRefV2Acks(T)).has(p.naturalKey),
      false,
      'ack disproved: removed',
    );
    pushes.length = 0;
    await flush({ pepper: PEPPER });
    assert.equal(pushes.length, 0, 'parked: not resent by itself');
    // The Phase B gate fails on the stuck erase, even were the ack still there.
    await ack(p);
    const backfill = await import('../scripts/backfill-sync-ref-v2.js');
    const lines: string[] = [];
    const code = await backfill.runSyncRefV2Backfill(
      { stage: 'dev', tenant: T, verify: true, phaseB: true },
      {
        repo,
        pepper: { pepper: PEPPER, problem: null },
        apply: false,
        stage: 'dev',
        log: (l) => lines.push(l),
      },
    );
    assert.equal(code, 1);
    assert.match(lines.join('\n'), /1 owed erase\(s\) with no acknowledged or marked v2 ref/);
    await cleanup();
  });

  test('squads with v1 off: acknowledged or marked ⇒ v2 ref; anyone else a name-only guest, never the captain', async () => {
    const squads = await import('../src/medicoach-sync/squads.js');
    const acked = mkReal();
    const marked = mkReal();
    const none = mkReal();
    const acks = new Map([[acked.naturalKey, { syncRefV2Key: keyOf(acked) }]]);
    const marks = new Map([[marked.naturalKey, { syncRefV2Key: keyOf(marked) }]]);
    const on = squads.squadPlayerRef(T, false, acks, { marks });
    assert.equal(on(acked.naturalKey), v2Ref(acked));
    assert.equal(on(marked.naturalKey), v2Ref(marked));
    assert.equal(on(none.naturalKey), null, 'never the v1 ref');
    // A malformed stored key is not a v2 ref.
    const bad = squads.squadPlayerRef(
      T,
      false,
      new Map([[none.naturalKey, { syncRefV2Key: 'x' }]]),
      {
        marks: new Map(),
      },
    );
    assert.equal(bad(none.naturalKey), null);

    const req = {
      fixtureRef: `smartclub:${T}:fixture:s1:f1`,
      side: 'home',
      selection: {
        players: [
          { key: acked.naturalKey, name: 'A Acked' },
          { key: none.naturalKey, name: 'N None' },
        ],
        guests: [{ name: 'G Guest' }],
        captainKey: none.naturalKey,
      },
    } as unknown as import('../src/types.js').SquadRequest;
    let noRef = 0;
    const body = squads.fixtureSquadBody(
      T,
      req,
      { op: 'upsert', submittedAt: '2026-12-20T08:00:00.000Z' },
      on,
      (n) => (noRef += n),
    );
    assert.equal(body.op, 'upsert');
    assert.deepEqual(body.players, [{ ref: v2Ref(acked), name: 'A Acked' }]);
    assert.deepEqual(body.guests, [{ name: 'N None' }, { name: 'G Guest' }]);
    assert.equal('captainRef' in body, false, 'a captain with no v2 ref is left out');
    assert.equal(noRef, 1);
    assert.equal(JSON.stringify(body).includes(none.naturalKey), false, 'no v1 ref anywhere');

    // Switch off: unchanged (v1 for everyone not acknowledged on a v2-only tenant).
    const off = squads.squadPlayerRef(T, false, acks);
    assert.equal(off(none.naturalKey), ref(none.naturalKey));
    const offBody = squads.fixtureSquadBody(
      T,
      req,
      { op: 'upsert', submittedAt: '2026-12-20T08:00:00.000Z' },
      off,
    );
    assert.equal((offBody as { captainRef?: string }).captainRef, ref(none.naturalKey));
  });

  test('prediction with v1 off: v2-only entries; a person with no v2 key is left out and counted', async () => {
    await clearPlayerSync();
    await v1OffConfig(true);
    const acked = mkReal();
    const fresh = mkReal();
    for (const p of [acked, fresh]) {
      await repo.createPlayer(T, p);
      await repo.deletePendingPlayerSync(T, p.naturalKey);
    }
    await ack(acked);
    const enqueue = await import('../src/medicoach-sync/enqueue-players.js');
    const snap = await players.loadPlayerSyncSnapshot(repo, T, {
      config: (await repo.getTenantConfig(T))!,
    });
    const plan = enqueue.planBackfill(snap);
    const acks = await repo.listPlayerSyncRefV2Acks(T);
    const at = new Date().toISOString();
    const on = enqueue.predictionEntries(T, snap, plan, at, PEPPER, acks, new Map());
    assert.deepEqual(new Set(on.entries.map((e) => e.ref)), new Set([v2Ref(acked), v2Ref(fresh)]));
    assert.ok(on.entries.every((e) => !('refV2' in e)));
    assert.equal(on.noV2Key, 0);
    // No pepper: the acknowledged key still goes; the new person cannot be sent without v1.
    const noPepper = enqueue.predictionEntries(T, snap, plan, at, null, acks, new Map());
    assert.deepEqual(
      noPepper.entries.map((e) => e.ref),
      [v2Ref(acked)],
    );
    assert.equal(noPepper.noV2Key, 1);
    // Switch off: unchanged (dual-write for the new person).
    await v1OffConfig(false);
    const snapOff = await players.loadPlayerSyncSnapshot(repo, T, {
      config: (await repo.getTenantConfig(T))!,
    });
    const off = enqueue.predictionEntries(T, snapOff, plan, at, PEPPER, acks, new Map());
    assert.equal(off.entries.find((e) => e.ref === ref(fresh.naturalKey))?.refV2, v2Ref(fresh));
    await cleanup();
  });

  test('backfill --verify --phase-b: a mark counts as reached; an alias-refused or resend row fails it', async () => {
    const backfill = await import('../scripts/backfill-sync-ref-v2.js');
    assert.throws(
      () => backfill.parseRefV2BackfillArgs(['--stage', 'dev', '--tenant', T, '--phase-b']),
      /--phase-b needs --verify/,
    );
    assert.equal(
      backfill.parseRefV2BackfillArgs(['--stage', 'dev', '--tenant', T, '--verify', '--phase-b'])
        .phaseB,
      true,
    );
    await clearPlayerSync();
    await v1OffConfig(false);
    const acked = mkReal();
    const marked = mkReal();
    for (const p of [acked, marked]) {
      await repo.createPlayer(T, p);
      await repo.deletePendingPlayerSync(T, p.naturalKey);
    }
    await ack(acked);
    await repo.putPlayerSyncV2OnlyMark(T, {
      naturalKey: marked.naturalKey,
      syncRefV2Key: keyOf(marked),
      by: players.PHASE_B_V2_ONLY_MARK_BY,
      at: '2026-12-20T00:00:00.000Z',
    });
    const lines: string[] = [];
    const run = (phaseB: boolean) =>
      backfill.runSyncRefV2Backfill(
        { stage: 'dev', tenant: T, verify: true, phaseB },
        {
          repo,
          pepper: { pepper: PEPPER, problem: null },
          apply: false,
          stage: 'dev',
          log: (l) => lines.push(l),
        },
      );
    assert.equal(await run(false), 1, 'the step-4 gate still wants an acknowledgement');
    lines.length = 0;
    assert.equal(await run(true), 0, lines.join('\n'));
    assert.match(lines.join('\n'), /acknowledged or holds a v2-only mark for 2 of 2/);

    // A person parked for an alias refusal cannot be sent once v1 is off: the gate fails.
    const refused = mkReal();
    await repo.createPlayer(T, refused);
    answer = (e) => (e.refV2 ? { status: 'error', message: NOT_V1 } : { status: 'updated' });
    await flush({ pepper: PEPPER });
    assert.equal((await rowOf(refused.naturalKey))?.parkedReason, 'ref-alias-refused');
    await ack(refused);
    lines.length = 0;
    assert.equal(await run(true), 1);
    assert.match(lines.join('\n'), /1 outbox row\(s\) need a dual-write/);
    // Released for a resend (Retry): still failing until it lands.
    await call('POST', '/integrations/medicoach/players/retry', { scope: 'parked' });
    assert.equal((await rowOf(refused.naturalKey))?.resendDualWrite, true);
    lines.length = 0;
    assert.equal(await run(true), 1);
    answer = () => ({ status: 'updated' });
    await flush({ pepper: PEPPER });
    lines.length = 0;
    assert.equal(await run(true), 0, lines.join('\n'));

    // An owed erase for a person nobody acknowledged or marked is undeliverable: fails.
    const unreached = mkReal();
    await repo.createPlayer(T, unreached);
    await repo.deletePendingPlayerSync(T, unreached.naturalKey);
    await repo.erasePlayerData(T, unreached.naturalKey, { by: 'admin@test' });
    lines.length = 0;
    assert.equal(await run(true), 1);
    assert.match(lines.join('\n'), /1 owed erase\(s\) with no acknowledged or marked v2 ref/);
    await repo.deletePendingPlayerSync(T, unreached.naturalKey);
    lines.length = 0;
    assert.equal(await run(true), 0, lines.join('\n'));

    // An opted-out person with no acknowledgement or mark is counted and fails, never skipped.
    const optedOut = mkReal();
    await repo.createPlayer(T, optedOut);
    await repo.deletePendingPlayerSync(T, optedOut.naturalKey);
    await repo.putPlayerSyncOptOut(T, OPT_OUT(optedOut.naturalKey));
    lines.length = 0;
    assert.equal(await run(true), 1);
    assert.match(lines.join('\n'), /1 opted-out person\(s\) with no acknowledged or marked v2 ref/);
    await ack(optedOut);
    lines.length = 0;
    assert.equal(await run(true), 0, lines.join('\n'));
    await repo.deletePlayerSyncOptOut(T, optedOut.naturalKey);
    await cleanup();
  });
});

// ── Luhn-valid RSA ids (chair-register.test.ts's helper) ──
function validSaId(dobIso: string, n = 0): string {
  const [y, m, d] = dobIso.split('-');
  const twelve = `${y.slice(2)}${m}${d}${String(n).padStart(4, '0')}08`;
  let sum = 0;
  let alt = true;
  for (let i = twelve.length - 1; i >= 0; i--) {
    let digit = twelve.charCodeAt(i) - 48;
    if (alt) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    alt = !alt;
  }
  return twelve + String((10 - (sum % 10)) % 10);
}
