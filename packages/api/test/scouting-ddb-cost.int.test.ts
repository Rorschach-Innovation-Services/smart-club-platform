/**
 * COST GUARDRAIL, not a correctness test. It pins how many DynamoDB calls, items read and
 * read units each operator Scouting route (ADR 0025) spends, so a change that makes a route
 * read whole partitions or fan out unbounded fails here. It runs on dynalite, which has no
 * TransactWriteItems: the transaction paths AWS runs are covered by scouting-transact.test.ts
 * and scouting-races.test.ts, not here.
 *
 * DynamoDB cost of the operator Scouting routes, measured against dynalite on a
 * realistic tenant: 40 clubs × 50 players, 300 fixtures in 10 series, 120 results, 200
 * scorecards, 100 clearances, 300 uploaded files, 1,500 entries on one shared list.
 *
 * Every DynamoDBDocumentClient `send` is wrapped (the prototype, so the repo's own client is
 * counted without exporting it): per request we record the calls by command, the items read
 * (ScannedCount for a Query — what DynamoDB bills — and the items a Get/BatchGet returns), the
 * read capacity dynalite reports (ReturnConsumedCapacity is switched on for every read), the
 * bytes of the items that came back, and the most calls in flight at once.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DynamoDBDocumentClient, BatchWriteCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type {
  Club,
  PlayerClearance,
  Series,
  StoredFixtureScorecard,
  TenantConfig,
} from '../src/types.js';
import { dynaliteEnv, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = 4917; // unique
const TABLE = 'SmartClubScoutingCostTest';
dynaliteEnv(DDB_PORT, TABLE);

const T = 'scoutcost';
const CLUBS = 40;
const PLAYERS_PER_CLUB = 50;
const SERIES = 10;
const FIXTURES_PER_SERIES = 30;
const SCORECARDS = 200;
const FILES = 300;
const LIST_ENTRIES = 1_500;

const OPERATOR = Buffer.from(
  JSON.stringify({
    sub: 'op-1',
    email: 'operator@platform',
    memberships: [{ tenantId: '*', role: 'operator', clubIds: [] }],
  }),
).toString('base64');
const headers = { 'x-dev-auth': OPERATOR, 'content-type': 'application/json' };
const base = `/platform/tenants/${T}/scouting`;

// ── The spy ──

interface Cost {
  calls: Record<string, number>;
  itemsRead: number;
  rcu: number;
  bytesIn: number;
  maxInFlight: number;
  /** Queries with no ProjectionExpression (whole items read). */
  unprojected: number;
}
const READS = new Set(['GetCommand', 'QueryCommand', 'BatchGetCommand', 'ScanCommand']);
let cost: Cost = fresh();
let inFlight = 0;
function fresh(): Cost {
  return { calls: {}, itemsRead: 0, rcu: 0, bytesIn: 0, maxInFlight: 0, unprojected: 0 };
}
const totalCalls = (c: Cost) => Object.values(c.calls).reduce((a, b) => a + b, 0);

type Sendable = { constructor: { name: string }; input: Record<string, unknown> };
const proto = DynamoDBDocumentClient.prototype as unknown as {
  send: (cmd: Sendable, ...rest: unknown[]) => Promise<Record<string, unknown>>;
};
const realSend = proto.send;
proto.send = async function (this: unknown, cmd: Sendable, ...rest: unknown[]) {
  const name = cmd.constructor.name;
  if (READS.has(name)) cmd.input.ReturnConsumedCapacity = 'TOTAL';
  cost.calls[name] = (cost.calls[name] ?? 0) + 1;
  if (name === 'QueryCommand' && !cmd.input.ProjectionExpression) cost.unprojected++;
  inFlight++;
  cost.maxInFlight = Math.max(cost.maxInFlight, inFlight);
  try {
    const res = await realSend.call(this, cmd, ...rest);
    if (name === 'QueryCommand' || name === 'ScanCommand') {
      cost.itemsRead += Number(res.ScannedCount ?? res.Count ?? 0);
      cost.bytesIn += JSON.stringify(res.Items ?? []).length;
    } else if (name === 'GetCommand') {
      cost.itemsRead += res.Item ? 1 : 0;
      cost.bytesIn += res.Item ? JSON.stringify(res.Item).length : 0;
    } else if (name === 'BatchGetCommand') {
      for (const items of Object.values((res.Responses ?? {}) as Record<string, unknown[]>)) {
        cost.itemsRead += items.length;
        cost.bytesIn += JSON.stringify(items).length;
      }
    }
    const cc = res.ConsumedCapacity as
      | { CapacityUnits?: number }
      | Array<{ CapacityUnits?: number }>
      | undefined;
    if (READS.has(name))
      for (const c of Array.isArray(cc) ? cc : cc ? [cc] : []) cost.rcu += c.CapacityUnits ?? 0;
    return res;
  } finally {
    inFlight--;
  }
};

let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let keys: typeof import('../src/keys.js');
let ddbServer: Server;
let uploadsDir: string;
const report: Array<[string, Cost]> = [];

/** Run one request with the spy reset; record and return its cost. */
async function measure(
  label: string,
  run: () => Response | Promise<Response>,
): Promise<{ res: Response; cost: Cost }> {
  cost = fresh();
  const res = await run();
  const c = cost;
  cost = fresh();
  report.push([label, c]);
  return { res, cost: c };
}

const get = (url: string) => app.request(url, { headers });
const post = (url: string, body: unknown) =>
  app.request(url, { method: 'POST', headers, body: JSON.stringify(body) });

// ── Seed ──

const filler = (n: number) => 'x'.repeat(n);

const club = (i: number): Club =>
  ({
    id: `c${String(i).padStart(2, '0')}`,
    name: `Club ${String(i).padStart(2, '0')} CC`,
    district: 'Test District',
    sub: '',
    chair: 'Chair Person',
    affiliation: 'complete',
    cqi: 70,
    docs: {},
    players: PLAYERS_PER_CLUB,
    teams: 3,
    women: 10,
    juniors: 12,
    color: '#123456',
    ground: { name: 'Main Oval', address: `${i} Long Street, Johannesburg`, lat: -26.1, lon: 28 },
    leagues: ['premier'],
    // A real club item carries its committee, coaches and CQI answers: a few KB.
    exco: Array.from({ length: 8 }, (_, k) => ({
      role: `role-${k}`,
      name: `Exco Member ${k}`,
      email: `exco${k}@club${i}.test`,
      cell: '0825550100',
    })),
    coaches: Array.from({ length: 6 }, (_, k) => ({
      name: `Coach ${k}`,
      level: 'L2',
      email: `coach${k}@club${i}.test`,
    })),
    cqiAnswers: Object.fromEntries(Array.from({ length: 40 }, (_, k) => [`q${k}`, filler(40)])),
    version: 1,
  }) as unknown as Club;

const playerItem = (clubId: string, p: number) => {
  const nk = `${clubId}-${String(p).padStart(3, '0')}-9001015009087`;
  return {
    ...keys.playerKey(T, clubId, nk),
    naturalKey: nk,
    clubId,
    firstName: `First${p}`,
    lastName: `Last${clubId}`,
    dob: '2001-03-14',
    cell: '0825550199',
    email: `p${p}@${clubId}.test`,
    idNumber: nk,
    idType: 'sa_id',
    nationality: 'ZA',
    isMinor: false,
    consentAt: '2026-01-10T08:00:00.000Z',
    createdAt: '2026-01-10T08:00:00.000Z',
    ...(p % 25 === 0 ? { status: 'inactive' } : {}),
    // Personal data the register never needs: address, next of kin, medical, documents.
    address: `${p} Some Road, Suburb, City, 2000`,
    nextOfKin: { name: 'Parent Name', cell: '0825550111', relation: 'parent' },
    medical: filler(120),
    docMeta: {
      idDoc: { objectKey: `${T}/${clubId}/id-${nk}.pdf`, uploadedAt: '2026-01-10T08:00:00Z' },
    },
  };
};

const scorecard = (i: number): StoredFixtureScorecard => {
  const s = `s${i % SERIES}`;
  const f = `f${Math.floor(i / SERIES)}`;
  const available = i % 4 !== 3; // 150 available, 50 not
  const inn = (team: string) => ({
    battingTeamName: team,
    totalRuns: 150,
    wickets: 6,
    overs: '20.0',
    extras: { byes: 1, legByes: 2, wides: 5, noBalls: 1, penalties: 0, total: 9 },
    batters: Array.from({ length: 11 }, (_, k) => ({
      order: k + 1,
      name: `Batter ${k}`,
      runs: 10,
      ballsFaced: 9,
      fours: 1,
      sixes: 0,
      strikeRate: 111.1,
      howOut: 'c X b Y',
      playerRef: `ref-${k}`,
    })),
    bowlers: Array.from({ length: 6 }, (_, k) => ({
      order: k + 1,
      name: `Bowler ${k}`,
      overs: '4.0',
      maidens: 0,
      runsConceded: 28,
      wickets: 1,
      economy: 7,
      wides: 1,
      noBalls: 0,
    })),
    fallOfWickets: [{ wicket: 1, runs: 40, overs: '5.2', batterName: 'Batter 0' }],
  });
  return {
    seriesId: s,
    fixtureId: f,
    medicoachMatchId: `mm-${i}`,
    medicoachTournamentId: 'mt-1',
    schemaVersion: 1,
    fetchedAt: '2026-10-04T10:00:00.000Z',
    available,
    ...(available ? { innings: [inn('Home CC'), inn('Away CC')] } : {}),
  } as StoredFixtureScorecard;
};

/** A client of our own for seeding and checks (its calls happen outside measured requests). */
const rawClient = () =>
  DynamoDBDocumentClient.from(
    new DynamoDBClient({
      endpoint: process.env.DYNAMO_ENDPOINT,
      region: 'localhost',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }),
  );

/** The SCOUTSHA# claim for `sha` in T's manifest partition, or null. */
async function shaClaim(sha: string): Promise<Record<string, unknown> | null> {
  const res = await rawClient().send(
    new GetCommand({ TableName: TABLE, Key: keys.scoutShaKey(T, sha) }),
  );
  return res.Item ?? null;
}

async function rawBatchPut(raw: DynamoDBDocumentClient, items: Record<string, unknown>[]) {
  for (let i = 0; i < items.length; i += 25) {
    const res = await raw.send(
      new BatchWriteCommand({
        RequestItems: { [TABLE]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) },
      }),
    );
    assert.equal(Object.keys(res.UnprocessedItems ?? {}).length, 0);
  }
}

before(async () => {
  uploadsDir = await mkdtemp(path.join(tmpdir(), 'scouting-cost-'));
  process.env.LOCAL_UPLOADS_DIR = uploadsDir;
  ddbServer = await startDynalite(DDB_PORT, TABLE);
  app = (await import('../src/index.js')).app;
  repo = await import('../src/repo.js');
  keys = await import('../src/keys.js');
  // The scouting GETs are audited reads: one entry write per request, the audit's own cost
  // (pinned by the audit tests). Stubbed here so these numbers stay the route's own reads.
  (await import('../src/audit-middleware.js')).setAuditWriterForTests(async () => {});
  const raw = rawClient();

  await repo.putTenantConfig({
    tenant: T,
    branding: { name: 'Cost Union', title: 'Cost', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-31',
    knownClubs: [],
    leagues: [{ key: 'premier', label: 'Premier League', group: 'Senior', district: 'All' }],
    districts: ['Test District'],
    features: { scouting: true },
  } as unknown as TenantConfig);

  const clubs = Array.from({ length: CLUBS }, (_, i) => club(i));
  for (const c of clubs) await repo.createClub(T, c);
  const players: Record<string, unknown>[] = [];
  for (const c of clubs)
    for (let p = 0; p < PLAYERS_PER_CLUB; p++) players.push(playerItem(c.id, p));
  await rawBatchPut(raw, players);

  for (let s = 0; s < SERIES; s++) {
    const fixtures = Array.from({ length: FIXTURES_PER_SERIES }, (_, f) => ({
      id: `f${f}`,
      home: clubs[(s * 3 + f) % CLUBS].id,
      away: clubs[(s * 3 + f + 1) % CLUBS].id,
      date: `2026-10-${String((f % 28) + 1).padStart(2, '0')}`,
      venue: 'Main Oval',
      time: '10:00',
      // What a real fixture also carries and the source never reads.
      umpires: ['Umpire One', 'Umpire Two'],
      notes: filler(80),
      medicoachRef: `mc-${s}-${f}`,
    }));
    await repo.putSeries(T, {
      id: `s${s}`,
      name: `Premier League · T20 · Group ${s}`,
      leagueKey: 'premier',
      maxOvers: 20,
      startDate: '2026-10-01',
      teams: clubs.map((c) => c.id),
      participants: clubs.map((c) => ({ teamId: c.id, clubId: c.id, name: c.name })),
      fixtures,
      released: true,
      releasedAt: '2026-09-01T00:00:00.000Z',
      rules: filler(400),
      version: 1,
    } as unknown as Series);
  }
  for (let i = 0; i < 120; i++)
    await repo.putFixtureResultIfNewer(T, {
      seriesId: `s${i % SERIES}`,
      fixtureId: `f${Math.floor(i / SERIES)}`,
      ref: `ref-${i}`,
      orderAt: '2026-10-03T18:00:00.000Z',
      recordedAt: '2026-10-03T18:00:00.000Z',
      homeScore: '150/6',
      awayScore: '120/9',
      summary: 'Home won by 30 runs',
      winner: 'home',
      method: 'runs',
      noResult: false,
      resultSource: 'live',
      medicoachMatchId: `mm-${i}`,
      medicoachTournamentId: 'mt-1',
      medicoachMatchUrl: 'https://medicoach.example.test/m/1',
      storedAt: '2026-10-03T18:00:01.000Z',
    });
  for (let i = 0; i < SCORECARDS; i++) await repo.putFixtureScorecard(T, scorecard(i));
  for (let i = 0; i < 100; i++) {
    const from = clubs[i % CLUBS];
    const to = clubs[(i + 1) % CLUBS];
    await repo.createClearance(T, {
      id: `clr${i}`,
      playerNaturalKey: `${from.id}-${String(i % PLAYERS_PER_CLUB).padStart(3, '0')}-9001015009087`,
      playerName: `First${i} Last${from.id}`,
      idNumber: '9001015009087',
      fromClubId: from.id,
      toClubId: to.id,
      fromClubName: from.name,
      toClubName: to.name,
      requestedAt: '2026-11-02T09:30:00.000Z',
      requestedBy: 'rep@club.test',
      feesCleared: false,
      misconductCleared: false,
      status: i % 3 === 0 ? 'pending' : 'approved',
    } as PlayerClearance);
  }
  await seedFilesAndList(raw);
});

after(async () => {
  proto.send = realSend;
  const rows = report.map(([label, c]) => ({
    op: label,
    calls: totalCalls(c),
    byCommand: Object.entries(c.calls)
      .map(([k, v]) => `${k.replace('Command', '')}×${v}`)
      .join(' '),
    itemsRead: c.itemsRead,
    rcu: Math.round(c.rcu * 10) / 10,
    kbIn: Math.round(c.bytesIn / 102.4) / 10,
    maxInFlight: c.maxInFlight,
  }));
  // SCOUT_DDB_COST=1 prints the per-request table (the numbers in the ADR 0025 notes).
  if (process.env.SCOUT_DDB_COST)
    console.log(`\nScouting DynamoDB cost\n${JSON.stringify(rows, null, 1)}`);
  await stopDynalite(ddbServer);
  await rm(uploadsDir, { recursive: true, force: true });
});

/** Manifest rows (each with its SCOUTSHA# claim) and list entries (with the list's count), raw. */
async function seedFilesAndList(raw: DynamoDBDocumentClient) {
  const files = Array.from({ length: FILES }, (_, i) => {
    const fileId = `seedfile${String(i).padStart(10, '0')}`;
    return {
      ...keys.scoutFileKey(T, 'pro', fileId),
      fileId,
      kind: 'pro',
      name: `seed-${i}.csv`,
      bytes: 1000,
      sha256: String(i).padStart(64, '0'),
      summary: { matches: 3, withBalls: 2, from: '2026-09-01', to: '2026-10-01' },
      uploadedAt: '2026-11-01T00:00:00.000Z',
      uploadedBy: 'operator@platform',
      objectKey: `local/${T}/scouting/pro/${fileId}.csv`,
    };
  });
  await rawBatchPut(raw, files);
  await rawBatchPut(
    raw,
    files.map((f) => ({ ...keys.scoutShaKey(T, f.sha256), fileId: f.fileId, name: f.name })),
  );
  const entries = Array.from({ length: LIST_ENTRIES }, (_, i) => ({
    ...keys.scoutListKey(T, 'watchlist', `Player ${i}|Hub`),
    list: 'watchlist',
    key: `Player ${i}|Hub`,
    at: '2026-11-01T00:00:00.000Z',
    by: 'operator@platform',
  }));
  await rawBatchPut(raw, [
    ...entries,
    { ...keys.scoutListCountKey(T, 'watchlist'), n: LIST_ENTRIES },
  ]);
}

async function uploadCsv(body: string): Promise<string> {
  const pre = await post(`${base}/files/presign`, {
    kind: 'pro',
    name: 'new.csv',
    bytes: Buffer.byteLength(body),
  });
  const { fileId, uploadUrl } = (await pre.json()) as { fileId: string; uploadUrl: string };
  const put = await app.request(new URL(uploadUrl).pathname, { method: 'PUT', body });
  assert.equal(put.status, 200);
  return fileId;
}
const commitBody = (fileId: string) => ({
  fileId,
  kind: 'pro',
  name: 'new.csv',
  summary: { matches: 3, withBalls: 2, from: '2026-09-01', to: '2026-10-01' },
});

const queries = (c: Cost) => c.calls.QueryCommand ?? 0;

/**
 * A part built the way it was before the projected reads: whole items through the general
 * repo lists. The projected route must answer exactly this.
 */
async function unprojected(part: string): Promise<unknown[]> {
  const src = await import('../src/scouting-source.js');
  const cfg = (await repo.getTenantConfig(T))!;
  switch (part) {
    case 'clubs':
      return (await repo.listClubs(T)).map(src.toSourceClub);
    case 'clearances':
      return (await repo.listAllClearances(T)).map(src.toSourceClearance);
    case 'fixtures': {
      const runs = await repo.listSeasonRuns(T);
      return src.toSourceFixtures(
        await repo.listSeries(T),
        await repo.listFixtureResults(T),
        await repo.listClubs(T),
        new Map(runs.map((r) => [r.id, r.leagueKey])),
        cfg,
      );
    }
    case 'register': {
      const open = src.openOutboundClearances(await repo.listAllClearances(T));
      const out: unknown[] = [];
      for (const club of await repo.listClubs(T))
        out.push(...src.toSourceRegister(club, await repo.listPlayers(T, club.id), open));
      return out;
    }
  }
  throw new Error(part);
}

describe('scouting DynamoDB cost: source parts', () => {
  test('client: the gate read only', async () => {
    const { res, cost: c } = await measure('source client', () =>
      get(`${base}/source?part=client`),
    );
    assert.equal(res.status, 200);
    assert.equal(totalCalls(c), 1);
  });

  for (const part of ['clubs', 'fixtures', 'clearances', 'scorecards']) {
    test(`${part}: every Query is projected`, async () => {
      const { res, cost: c } = await measure(`source ${part}`, () =>
        get(`${base}/source?part=${part}`),
      );
      assert.equal(res.status, 200, await res.clone().text());
      assert.ok(queries(c) > 0);
      assert.equal(c.unprojected, 0, `${part}: a Query read whole items`);
      const page = (await res.json()) as { items: unknown[]; next?: string };
      assert.equal(page.next, undefined, `${part} fits one page`);
      if (part !== 'scorecards')
        assert.deepEqual(page.items, await unprojected(part), `${part}: projected ≠ whole-item`);
    });
  }

  test('fixtures: the four reads run together', async () => {
    const { cost: c } = await measure('source fixtures (2)', () =>
      get(`${base}/source?part=fixtures`),
    );
    assert.equal(totalCalls(c), 5); // gate + series, results, clubs, season runs
    assert.equal(c.maxInFlight, 4);
  });

  test('register: one projected Query per club, in parallel, bounded', async () => {
    const started = performance.now();
    const { res, cost: c } = await measure('source register', () =>
      get(`${base}/source?part=register`),
    );
    const ms = performance.now() - started;
    assert.equal(res.status, 200);
    const page = (await res.json()) as { items: unknown[]; next?: string };
    assert.equal(page.next, undefined);
    assert.ok(page.items.length > CLUBS * (PLAYERS_PER_CLUB - 5));
    assert.deepEqual(page.items, await unprojected('register'), 'projected ≠ whole-item');
    // The gate, clubs, clearances, then one Query per club partition (no page spills over).
    assert.ok(totalCalls(c) <= CLUBS + 3, `${totalCalls(c)} calls`);
    assert.equal(c.unprojected, 0, 'a roster Query read whole player items');
    assert.ok(c.maxInFlight >= 4 && c.maxInFlight <= 8, `max in flight ${c.maxInFlight}`);
    // Projected: what crosses the wire is a fraction of the ~1.6 MB of whole player items.
    assert.ok(c.bytesIn < 400 * 1024, `${c.bytesIn} bytes in`);
    assert.ok(ms < 10_000);
  });
});

describe('scouting DynamoDB cost: files', () => {
  test('commit at 300 files: point reads and one write set, no manifest read', async () => {
    const fileId = await uploadCsv('match,team\n1,new\n');
    const { res, cost: c } = await measure('commit (300 files)', () =>
      post(`${base}/files`, commitBody(fileId)),
    );
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(queries(c), 0);
    assert.ok(c.itemsRead <= 2, `${c.itemsRead} items read`);

    // The same fileId again: idempotent, still no manifest read.
    const again = await measure('re-commit same fileId', () =>
      post(`${base}/files`, commitBody(fileId)),
    );
    assert.equal(again.res.status, 200);
    assert.equal(queries(again.cost), 0);
  });

  test('a duplicate at 300 files: one claim write and one read of the claim', async () => {
    const fileId = await uploadCsv('match,team\n1,new\n');
    const { res, cost: c } = await measure('commit duplicate (300 files)', () =>
      post(`${base}/files`, commitBody(fileId)),
    );
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code: string }).code, 'duplicate');
    assert.equal(queries(c), 0);
    assert.ok(c.itemsRead <= 3, `${c.itemsRead} items read`);
  });

  test('the manifest is listed by one Query, the sha claims are not read', async () => {
    const { res, cost: c } = await measure('GET files', () => get(`${base}/files`));
    assert.equal(res.status, 200);
    const { files } = (await res.json()) as { files: unknown[] };
    assert.equal(files.length, FILES + 1);
    assert.equal(totalCalls(c), 2); // gate + one Query: presigning is local, nothing per file
    assert.equal(c.itemsRead, FILES + 1 + 1); // the rows + the CONFIG row
  });

  test('delete finds the row by key, not by reading the manifest', async () => {
    const { res, cost: c } = await measure('DELETE file', () =>
      app.request(`${base}/files/seedfile0000000007`, { method: 'DELETE', headers }),
    );
    assert.equal(res.status, 200);
    assert.equal(queries(c), 0);
    // Its sha is free again: the same bytes commit as a new file.
    const sha = String(7).padStart(64, '0');
    assert.equal(await shaClaim(sha), null);
  });

  test('two concurrent commits of the same bytes: exactly one 201 and one 409', async () => {
    const csv = 'match,team\nrace,same\n';
    const [a, b] = [await uploadCsv(csv), await uploadCsv(csv)];
    const results = await Promise.all([
      post(`${base}/files`, commitBody(a)),
      post(`${base}/files`, commitBody(b)),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    const loser = results[0].status === 409 ? results[0] : results[1];
    const winnerId = results[0].status === 201 ? a : b;
    const body = (await loser.json()) as { code: string; existing: { fileId: string } };
    assert.equal(body.code, 'duplicate');
    assert.equal(body.existing.fileId, winnerId);
    const listed = (
      (await (await get(`${base}/files`)).json()) as { files: Array<{ fileId: string }> }
    ).files;
    assert.equal(listed.filter((f) => f.fileId === a || f.fileId === b).length, 1);

    // Deleting the winner frees the content.
    const del = await app.request(`${base}/files/${winnerId}`, { method: 'DELETE', headers });
    assert.equal(del.status, 200);
    const c = await uploadCsv(csv);
    assert.equal((await post(`${base}/files`, commitBody(c))).status, 201);
  });
});

describe('scouting DynamoDB cost: shared lists', () => {
  test('add at 1,500 entries: no COUNT query, the count row moves with the entry', async () => {
    const { res, cost: c } = await measure('list add (1,500)', () =>
      post(`${base}/lists/watchlist`, { op: 'add', key: 'New Player|Hub' }),
    );
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(queries(c), 0);
    assert.ok(c.itemsRead <= 2, `${c.itemsRead} items read`);
    assert.equal(await repo.getScoutListCount(T, 'watchlist'), LIST_ENTRIES + 1);
  });

  test('re-adding the same key changes nothing, and costs no write to the count', async () => {
    const { res, cost: c } = await measure('list re-add (1,501)', () =>
      post(`${base}/lists/watchlist`, { op: 'add', key: 'New Player|Hub' }),
    );
    assert.equal(res.status, 200);
    assert.equal(c.calls.UpdateCommand ?? 0, 0);
    assert.equal(await repo.getScoutListCount(T, 'watchlist'), LIST_ENTRIES + 1);
  });

  test('remove decrements the count; a second remove is a no-op', async () => {
    const { res, cost: c } = await measure('list remove (1,501)', () =>
      post(`${base}/lists/watchlist`, { op: 'remove', key: 'New Player|Hub' }),
    );
    assert.equal(res.status, 200);
    assert.equal(queries(c), 0);
    assert.equal(await repo.getScoutListCount(T, 'watchlist'), LIST_ENTRIES);
    const again = await post(`${base}/lists/watchlist`, { op: 'remove', key: 'New Player|Hub' });
    assert.equal(again.status, 200);
    assert.equal(await repo.getScoutListCount(T, 'watchlist'), LIST_ENTRIES);
  });

  test('GET lists: one Query, the count rows are not listed', async () => {
    const { res, cost: c } = await measure('GET lists', () => get(`${base}/lists`));
    assert.equal(res.status, 200);
    const { entries } = (await res.json()) as { entries: Array<{ list: string }> };
    assert.equal(entries.length, LIST_ENTRIES);
    assert.equal(totalCalls(c), 2);
  });

  test('two concurrent adds at 1,999: exactly one 201 and one 409 list_full', async () => {
    const raw = rawClient();
    const seeded = Array.from({ length: 1_999 }, (_, i) => ({
      ...keys.scoutListKey(T, 'shortlist', `Club ${i}`),
      list: 'shortlist',
      key: `Club ${i}`,
      at: '2026-11-01T00:00:00.000Z',
      by: 'seed',
    }));
    await rawBatchPut(raw, [...seeded, { ...keys.scoutListCountKey(T, 'shortlist'), n: 1_999 }]);
    const results = await Promise.all([
      post(`${base}/lists/shortlist`, { op: 'add', key: 'Racer A' }),
      post(`${base}/lists/shortlist`, { op: 'add', key: 'Racer B' }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    const loser = results.find((r) => r.status === 409)!;
    assert.equal(((await loser.json()) as { code: string }).code, 'list_full');
    assert.equal(await repo.getScoutListCount(T, 'shortlist'), 2_000);
    const { entries } = (await (await get(`${base}/lists`)).json()) as {
      entries: Array<{ list: string }>;
    };
    assert.equal(entries.filter((e) => e.list === 'shortlist').length, 2_000);
  });
});

describe('in-memory parts fit one page for a big client', () => {
  // 60 clubs, 4,000 players, 1,500 fixtures, 600 clearances, through the real projections.
  test('register, fixtures, clearances and clubs are each one page', async () => {
    const {
      toSourceRegister,
      toSourceFixtures,
      toSourceClearance,
      toSourceClub,
      pageInMemory,
      sourcePageBytes,
    } = await import('../src/scouting-source.js');
    const clubs = Array.from({ length: 60 }, (_, i) => ({
      id: `club-${i}`,
      name: `Some Longer Club Name ${i} Cricket Club`,
    }));
    const register = clubs.flatMap((club, i) =>
      toSourceRegister(
        club,
        Array.from({ length: 67 }, (_, p) => ({
          naturalKey: `${i}-${p}`,
          firstName: `Firstname${p}`,
          lastName: `Surname-Doublebarrel${i}`,
          createdAt: '2026-01-10T08:00:00.000Z',
        })),
      ),
    );
    const series = Array.from({ length: 30 }, (_, s) => ({
      id: `series-${s}`,
      name: `Premier League Division One · T20 · Group ${s}`,
      teams: clubs.map((c) => c.id),
      participants: clubs.map((c) => ({ teamId: c.id, clubId: c.id, name: c.name })),
      leagueKey: 'premier',
      maxOvers: 50,
      fixtures: Array.from({ length: 50 }, (_, f) => ({
        id: `fixture-${f}`,
        home: clubs[f % 60].id,
        away: clubs[(f + 1) % 60].id,
        date: '2026-10-03',
        venue: 'A Ground With A Long Name, Somewhere',
      })),
    }));
    const results = series.flatMap((s) =>
      s.fixtures.map((f) => ({
        seriesId: s.id,
        fixtureId: f.id,
        recordedAt: '2026-10-03T18:00:00.000Z',
        homeScore: '250/7',
        awayScore: '249/9',
        summary: 'Some Longer Club Name 1 Cricket Club won by 3 wickets',
        winner: 'home' as const,
        method: 'wickets',
        noResult: false,
      })),
    );
    const fixtures = toSourceFixtures(series, results, clubs, new Map(), {
      leagues: [{ key: 'premier', label: 'Premier League' }],
    } as unknown as TenantConfig);
    const clearances = Array.from({ length: 600 }, (_, i) =>
      toSourceClearance({
        playerName: `Firstname${i} Surname-Doublebarrel`,
        playerNaturalKey: `${i}`,
        fromClubId: 'a',
        fromClubName: clubs[i % 60].name,
        toClubName: clubs[(i + 1) % 60].name,
        requestedAt: '2026-11-02T09:30:00.000Z',
        status: 'approved',
      }),
    );
    assert.equal(register.length, 4_020);
    assert.equal(fixtures.length, 1_500);
    const sizes: Record<string, number> = {};
    for (const [part, items] of [
      ['register', register],
      ['fixtures', fixtures],
      ['clearances', clearances],
      ['clubs', clubs.map(toSourceClub)],
    ] as const) {
      const page = pageInMemory(part, items as unknown[], null);
      assert.equal(page.next, undefined, `${part} needs a second page`);
      sizes[part] = Buffer.byteLength(JSON.stringify(page));
    }
    // Each is under a third of the 3.5 MB page (fixtures, the largest, ~0.8 MB): a second
    // in-memory page is a fallback for a far bigger client, not the normal path.
    for (const [part, bytes] of Object.entries(sizes))
      assert.ok(bytes < sourcePageBytes() / 3, `${part}: ${bytes} bytes`);
    if (process.env.SCOUT_DDB_COST) console.log('big-client page bytes', sizes);
  });
});
