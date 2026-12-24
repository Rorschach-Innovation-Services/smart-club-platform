/**
 * Canary sibling paths (review of #40): every roster read that returns rows to a caller goes
 * through `rosterForCaller`, which runs detection on the RAW rows before the canary is dropped.
 * For each path: the canary is detected (one `CanaryTouched` with that path's `Where`) and never
 * returned. Real Hono app + repo on an in-process dynalite.
 *
 * Paths: the club roster, the veterans finder, a veterans request naming the canary, the squad
 * roster behind squad links and the captain picker, the captain's-report forward picker, and the
 * admin player export.
 * The match monitor's path is covered in medicoach-live-monitor.int.test.ts.
 */
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { Club, PlayerRegistration } from '../src/types.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubCanarySiblingPaths';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const T = 'dolphins';
const devAuth = (sub: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub, email: `${sub}@test`, memberships })).toString('base64');
const ADMIN = devAuth('sub-admin', [{ tenantId: T, role: 'admin', clubIds: [] }]);
const REP_VETS = devAuth('sub-rep-vets', [{ tenantId: T, role: 'rep', clubIds: ['vets'] }]);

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
let squads: typeof import('../src/squad-requests.js');
let reports: typeof import('../src/captains-reports.js');
let veterans: typeof import('../src/veterans.js');

const club = (id: string, name: string): Club =>
  ({
    id,
    name,
    district: 'North',
    sub: '',
    chair: `Chair ${id}`,
    affiliation: 'complete',
    cqi: 0,
    docs: {},
    players: 0,
    teams: 1,
    women: 0,
    juniors: 0,
    color: '#123456',
    ground: {},
    leagues: [],
    version: 1,
  }) as Club;

const player = (clubId: string, first: string, last: string, idNumber: string) =>
  ({
    naturalKey: identity.playerNaturalKey({ idNumber }),
    clubId,
    firstName: first,
    lastName: last,
    dob: '1980-05-14',
    isMinor: false,
    idType: 'sa-id',
    idNumber,
    status: 'active',
    registeredVia: 'portal',
    email: `${first.toLowerCase()}@example.test`,
    cell: '+27820000000',
    version: 0,
    consentAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
  }) as PlayerRegistration;

let canaryNk = '';
let realNk = '';
let lines: string[] = [];
const touches = () =>
  lines
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((r) => 'CanaryTouched' in r)
    .map((r) => r.Where);

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  app = (await import('../src/index.js')).app;
  repo = await import('../src/repo.js');
  canary = await import('../src/canary.js');
  metrics = await import('../src/metrics.js');
  identity = await import('../src/player-identity.js');
  squads = await import('../src/squad-requests.js');
  reports = await import('../src/captains-reports.js');
  veterans = await import('../src/veterans.js');
  const seed = await import('../src/seed-core.js');
  await seed.seedTenantConfig(T);
  await repo.createClub(T, club('vets', 'Vets United CC'));
  await repo.createClub(T, club('pri', 'Glenwood CC'));
  // A released veterans series with both clubs: the veterans finder gate opens for `vets`.
  await repo.putSeries(T, {
    id: 's-vets-1',
    name: 'Veterans League · Round 1',
    leagueKey: 'veterans',
    startDate: '2026-06-01',
    teams: ['vets', 'pri'],
    participants: [
      { teamId: 'vets', clubId: 'vets', name: 'Vets United CC' },
      { teamId: 'pri', clubId: 'pri', name: 'Glenwood CC' },
    ],
    fixtures: [],
    approved: true,
    approvedAt: '2026-05-01T00:00:00.000Z',
    released: true,
    releasedAt: '2026-05-15T00:00:00.000Z',
    version: 1,
  } as never);
  const real = player('pri', 'Sipho', 'Realname', '8001015800085');
  realNk = real.naturalKey;
  await repo.createPlayer(T, real);
  const canaryId = canary.makeCanarySaId({ year: 1979, month: 3, day: 21 }, () => 3);
  canaryNk = identity.playerNaturalKey({ idNumber: canaryId });
  await repo.createCanaryPlayer(T, player('pri', 'Sipho', 'Decoy', canaryId));
  // This suite's tenant is the declared decoy tenant (exclusion runs in decoy tenants only).
  const secret = (await import('../src/env.js')).canaryKeySecret()!;
  await repo.putCanaryConfig(
    {
      keyTags: [canary.canaryKeyTag(secret, canaryNk)],
      decoyTenants: [T],
      version: 1,
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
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

describe('canary sibling paths: detected on the raw rows, never returned', () => {
  test('the club roster', async () => {
    const res = await call('GET', '/clubs/pri/players', ADMIN);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes('Realname'));
    assert.ok(!text.includes('Decoy') && !text.includes(canaryNk));
    assert.deepEqual(touches(), ['roster-read']);
  });

  test('the veterans finder', async () => {
    const res = await call('GET', '/clubs/vets/veterans-candidates?q=sipho', REP_VETS);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes('Realname'), 'the real namesake is still found');
    assert.ok(!text.includes('Decoy'));
    assert.deepEqual(touches(), ['veterans-candidates']);
  });

  test('a veterans request naming the canary: detected, and the canary cannot be requested', async () => {
    const res = await call('POST', '/clubs/vets/veterans-requests', REP_VETS, {
      primaryClubId: 'pri',
      candidateId: veterans.candidateHandle(T, 'pri', canaryNk),
    });
    assert.equal(res.status, 404);
    assert.deepEqual(touches(), ['veterans-request']);
    assert.equal(
      (await repo.listVeteransRequestsForPrimary(T, 'pri')).filter(
        (r) => r.playerNaturalKey === canaryNk,
      ).length,
      0,
    );
  });

  test('the squad roster (squad links) and the captain picker built on it', async () => {
    const roster = await squads.squadRoster(repo, T, { id: 'sq-1', clubId: 'pri' }, 'secret');
    assert.deepEqual(
      roster.map((e) => e.key),
      [realNk],
    );
    assert.deepEqual(touches(), ['squad-roster']);
    lines = [];
    const picker = await squads.captainCandidates(repo, T, 'pri', 'pri', 'secret');
    assert.ok(picker.every((e) => e.key !== canaryNk && !e.name.includes('Decoy')));
    assert.deepEqual(touches(), ['squad-roster']);
  });

  test("the captain's-report forward picker", async () => {
    const report = { id: 'cr-1', clubId: 'pri' } as Parameters<typeof reports.forwardCandidates>[2];
    const candidates = await reports.forwardCandidates(repo, T, report, 'secret');
    assert.deepEqual(
      candidates.map((c) => c.name),
      ['Sipho Realname'],
    );
    assert.deepEqual(touches(), ['captains-report-forward']);
  });

  test('the admin player export', async () => {
    const res = await call('GET', '/admin/clubs/pri/players/export', ADMIN);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes('Realname'));
    assert.ok(!text.includes('Decoy') && !text.includes(canaryNk));
    assert.deepEqual(touches(), ['player-export']);
  });

  test('a roster with no canary raises no alarm', async () => {
    assert.equal((await call('GET', '/clubs/vets/players', ADMIN)).status, 200);
    assert.deepEqual(touches(), []);
  });

  test('rosterForCaller fails closed when the canary config cannot be read', async () => {
    canary.resetCanaryCache();
    canary.setCanaryLoaderForTests(async () => {
      throw new Error('ddb down');
    });
    await assert.rejects(
      canary.rosterForCaller('roster-read', [{ naturalKey: realNk }], { tenant: T }),
      canary.CanaryConfigUnavailableError,
    );
    canary.setCanaryLoaderForTests(null);
    canary.resetCanaryCache();
  });
});
