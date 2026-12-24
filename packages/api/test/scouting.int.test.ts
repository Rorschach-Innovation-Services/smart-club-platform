/**
 * Integration tests for the operator Scouting routes (ADR 0025):
 *   - files: presign → PUT to the dev:local sink → commit → list (with a fetchable url) → delete
 *   - gates: tenant admin 403 (operator guard), flag off 403 scouting_disabled, unknown slug 404
 *   - commit: server-side sha256 (a client-sent one is ignored), duplicate content 409,
 *     another client's fileId 404 on delete, > 12 MB presign 400
 *   - settings: validation + round-trip
 *   - audit: upload / delete name the file (name, kind, summary counts; no contents) and a
 *     settings save records each changed field old → new, all operator-only
 *   - eraseTenantData drops the manifest, the shared lists, the settings and the stored CSVs;
 *     its dry run (planTenantErasure) counts the same keys and objects and changes nothing
 *   - source: each part's allowlist projection, no forbidden fields anywhere, multi-page cursors;
 *     register lists a player moving under an open clearance at the origin club
 *   - scorecard v2 (dots / perOver / balls): stored by the fetch and projected; ball batter /
 *     bowler orders resolved to names (penalty and off-ball wicket entries included), an
 *     unresolvable order drops the balls; malformed lists dropped; an oversized card is stored
 *     without balls; a v1 card is unchanged; erasure resolves to the placeholder name
 *   - shared lists: round trip, concurrent adds, idempotent remove, tracking status audited
 *     old → new, validation, list_full, gates, player erasure of entries naming the person
 *
 * Same harness as local-uploads.int.test.ts: in-process dynalite + the real Hono app via
 * app.request(), auth via the LOCAL_AUTH x-dev-auth bypass, LOCAL_UPLOADS_DIR set so uploads
 * go through the local sink (no S3 in tests).
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type {
  Club,
  PlayerClearance,
  PlayerRegistration,
  Series,
  StoredFixtureScorecard,
  TenantConfig,
} from '../src/types.js';

// Env must be set BEFORE importing repo/app — repo reads TABLE_NAME at module load.
// Port distinct from every other *.int.test.ts (highest in use before this file: 4907).
const DDB_PORT = 4915;
const TABLE = 'SmartClubScoutingTest';
process.env.TABLE_NAME = TABLE;
process.env.DYNAMO_ENDPOINT = `http://localhost:${DDB_PORT}`;
process.env.LOCAL_AUTH = '1';
process.env.STAGE = 'local';
process.env.USER_POOL_ID = 'test-pool';
process.env.AWS_REGION ??= 'localhost';
process.env.UPLOADS_BUCKET = 'test-uploads';
process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';
process.env.AWS_MAX_ATTEMPTS = '1';

const TENANT = 'scoutlions';
const OTHER = 'scoutother';
const FLAG_OFF = 'scoutoff';
const ERASE = 'scouterase';

/** A command as the document client's `send` receives it. */
type SentCommand = { constructor: { name: string }; input: Record<string, unknown> };

const devAuthAs = (sub: string, email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub, email, memberships })).toString('base64');
const OPERATOR = devAuthAs('op-1', 'operator@platform', [
  { tenantId: '*', role: 'operator', clubIds: [] },
]);
const TENANT_ADMIN = devAuthAs('admin-1', 'admin@lions', [
  { tenantId: TENANT, role: 'admin', clubIds: [] },
]);
const headers = (auth = OPERATOR) => ({ 'x-dev-auth': auth, 'content-type': 'application/json' });

const tenantConfig = (tenant: string, scouting: boolean): TenantConfig =>
  ({
    tenant,
    branding: {
      name: `${tenant} union`,
      title: `${tenant} Title`,
      logoUrl: '',
      colors: {},
      copy: {},
    },
    submissionDeadline: '2026-12-31',
    knownClubs: [],
    leagues: [{ key: 'premier', label: 'Premier League', group: 'Senior', district: 'All' }],
    districts: ['Test District'],
    features: { scouting },
  }) as unknown as TenantConfig;

const baseClub = (id: string, name: string): Club =>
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
    leagues: [],
    version: 1,
  }) as Club;

const player = (
  clubId: string,
  nk: string,
  first: string,
  last: string,
  extra: Partial<PlayerRegistration> = {},
): PlayerRegistration => ({
  naturalKey: nk,
  clubId,
  firstName: first,
  lastName: last,
  dob: '2007-03-14',
  cell: '0825550199',
  email: `${first.toLowerCase()}@example.test`,
  idNumber: nk,
  isMinor: false,
  consentAt: '2026-01-10T08:00:00.000Z',
  createdAt: '2026-01-10T08:00:00.000Z',
  ...extra,
});

const innings = (team: string) => ({
  battingTeamName: team,
  totalRuns: 150,
  wickets: 6,
  overs: '20.0',
  extras: { byes: 1, legByes: 2, wides: 5, noBalls: 1, penalties: 0, total: 9 },
  batters: [
    {
      order: 1,
      name: 'Thabo Nkosi',
      runs: 64,
      ballsFaced: 41,
      fours: 7,
      sixes: 2,
      strikeRate: 156.1,
      howOut: 'c Smith b Jones',
      dismissal: 'caught',
      playerRef: 'secret-player-ref',
    },
  ],
  bowlers: [
    {
      order: 1,
      name: 'Pieter Jones',
      overs: '4.0',
      maidens: 0,
      runsConceded: 28,
      wickets: 2,
      economy: 7,
      wides: 1,
      noBalls: 0,
    },
  ],
  fallOfWickets: [{ wicket: 1, runs: 40, overs: '5.2', batterName: 'Sam Smith' }],
});

const scorecard = (
  fixtureId: string,
  available: boolean,
  seriesId = 's1',
): StoredFixtureScorecard =>
  ({
    seriesId,
    fixtureId,
    medicoachMatchId: 'mm-secret-123',
    medicoachTournamentId: 'mt-secret-456',
    schemaVersion: 1,
    fetchedAt: '2026-10-04T10:00:00.000Z',
    available,
    ...(available ? { innings: [innings('Alpha CC'), innings('Beta CC')] } : {}),
    ...(fixtureId === 'f1' ? { sourceUrl: 'https://scores.example.test/match/1' } : {}),
  }) as StoredFixtureScorecard;

let uploadsDir: string;
let ddbServer: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');

const req = (url: string, init: RequestInit = {}) => app.request(url, init);
const base = (slug = TENANT) => `/platform/tenants/${slug}/scouting`;

/** presign + PUT to the local sink; returns the fileId. */
async function upload(
  slug: string,
  body: string,
  kind: 'pro' | 'results' | 'websports' = 'pro',
  name = 'cards.csv',
): Promise<string> {
  const pre = await req(`${base(slug)}/files/presign`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ kind, name, bytes: Buffer.byteLength(body) }),
  });
  assert.equal(pre.status, 200, await pre.clone().text());
  const { fileId, uploadUrl } = (await pre.json()) as { fileId: string; uploadUrl: string };
  const url = new URL(uploadUrl);
  // Browsers upload to the staging prefix; only a commit writes under `<slug>/scouting/`.
  assert.equal(url.pathname, `/local-uploads/local/scouting-pending/${slug}/${kind}/${fileId}.csv`);
  const put = await req(url.pathname, { method: 'PUT', body });
  assert.equal(put.status, 200);
  return fileId;
}

const commit = (slug: string, fileId: string, extra: Record<string, unknown> = {}) =>
  req(`${base(slug)}/files`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      fileId,
      kind: 'pro',
      name: 'cards.csv',
      summary: { matches: 3, withBalls: 2, from: '2026-09-01', to: '2026-10-01' },
      ...extra,
    }),
  });

before(async () => {
  uploadsDir = await mkdtemp(path.join(tmpdir(), 'scouting-test-'));
  process.env.LOCAL_UPLOADS_DIR = uploadsDir;

  const dynalite = (await import('dynalite')).default as (opts?: unknown) => Server;
  ddbServer = dynalite({ createTableMs: 0 });
  await new Promise<void>((resolve) => ddbServer.listen(DDB_PORT, resolve));

  const { DynamoDBClient, CreateTableCommand } = await import('@aws-sdk/client-dynamodb');
  const admin = new DynamoDBClient({
    endpoint: process.env.DYNAMO_ENDPOINT,
    region: 'localhost',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  await admin.send(
    new CreateTableCommand({
      TableName: TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
        { AttributeName: 'gsi1pk', AttributeType: 'S' },
        { AttributeName: 'gsi1sk', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [
            { AttributeName: 'gsi1pk', KeyType: 'HASH' },
            { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    }),
  );

  app = (await import('../src/index.js')).app;
  repo = await import('../src/repo.js');

  await repo.putTenantConfig(tenantConfig(TENANT, true));
  await repo.putTenantConfig(tenantConfig(OTHER, true));
  await repo.putTenantConfig(tenantConfig(FLAG_OFF, false));
  await repo.putTenantConfig(tenantConfig(ERASE, true));

  // ── Derived-source seed (TENANT) ──
  await repo.createClub(TENANT, baseClub('alpha', 'Alpha CC'));
  await repo.createClub(TENANT, baseClub('beta', 'Beta CC'));
  await repo.createPlayer(TENANT, player('alpha', '9001015009087', 'Thabo', 'Nkosi'));
  await repo.createPlayer(
    TENANT,
    player('alpha', '9101015009086', 'Gone', 'Away', { status: 'inactive' }),
  );
  await repo.createPlayer(
    TENANT,
    player('alpha', '9201015009085', 'Stub', 'Row', { placeholder: true }),
  );
  await repo.createPlayer(TENANT, player('beta', '9301015009084', 'Sipho', 'Dube'));
  const clearance: PlayerClearance = {
    id: 'clr1',
    playerNaturalKey: '9301015009084',
    playerName: 'Sipho Dube',
    idNumber: '9301015009084',
    fromClubId: 'beta',
    toClubId: 'alpha',
    fromClubName: 'Beta CC',
    toClubName: 'Alpha CC',
    requestedAt: '2026-11-02T09:30:00.000Z',
    requestedBy: 'rep@alpha.test',
    feesCleared: false,
    misconductCleared: false,
    status: 'pending',
  } as PlayerClearance;
  await repo.createClearance(TENANT, clearance);

  const series = {
    id: 's1',
    name: 'Premier League · T20 · Group 1',
    leagueKey: 'premier',
    maxOvers: 20,
    startDate: '2026-10-01',
    teams: ['alpha', 'beta'],
    participants: [
      { teamId: 'alpha', clubId: 'alpha', name: 'Alpha CC' },
      { teamId: 'beta', clubId: 'beta', name: 'Beta CC' },
    ],
    fixtures: [
      { id: 'f1', home: 'alpha', away: 'beta', date: '2026-10-03', venue: 'Alpha Oval' },
      { id: 'f2', home: 'beta', away: 'alpha', date: '2026-10-10' },
      { id: 'f3', home: 'tbd:final', away: 'alpha', date: '2026-10-17' },
      { id: 'f4', home: 'alpha', away: 'beta', date: '2026-10-24', status: 'cancelled' },
    ],
    released: true,
    releasedAt: '2026-09-01T00:00:00.000Z',
    version: 1,
  } as unknown as Series;
  await repo.putSeries(TENANT, series);
  await repo.putFixtureResultIfNewer(TENANT, {
    seriesId: 's1',
    fixtureId: 'f1',
    ref: 'ref-f1',
    orderAt: '2026-10-03T18:00:00.000Z',
    recordedAt: '2026-10-03T18:00:00.000Z',
    homeScore: '150/6',
    awayScore: '120/9',
    summary: 'Alpha CC won by 30 runs',
    winner: 'home',
    method: 'runs',
    noResult: false,
    resultSource: 'live',
    medicoachMatchId: 'mm-secret-123',
    medicoachTournamentId: 'mt-secret-456',
    medicoachMatchUrl: 'https://medicoach.example.test/m/1',
    storedAt: '2026-10-03T18:00:01.000Z',
  });
  await repo.putFixtureScorecard(TENANT, scorecard('f1', true));
  await repo.putFixtureScorecard(TENANT, scorecard('f2', false));
});

after(async () => {
  delete process.env.SCOUT_SOURCE_PAGE_BYTES;
  await new Promise<void>((resolve) => ddbServer.close(() => resolve()));
  await rm(uploadsDir, { recursive: true, force: true });
});

describe('scouting files', () => {
  test('operator round trip: presign → PUT → commit → list → fetch → delete', async () => {
    const csv = 'match,team\n1,Alpha\n';
    const fileId = await upload(TENANT, csv);
    const res = await commit(TENANT, fileId);
    assert.equal(res.status, 201, await res.clone().text());
    const file = (await res.json()) as Record<string, unknown>;
    assert.equal(file.fileId, fileId);
    assert.equal(file.bytes, Buffer.byteLength(csv));
    assert.equal(file.sha256, createHash('sha256').update(csv).digest('hex'));
    assert.equal(file.uploadedBy, 'operator@platform');
    assert.deepEqual(file.summary, {
      matches: 3,
      withBalls: 2,
      from: '2026-09-01',
      to: '2026-10-01',
    });
    assert.equal('objectKey' in file, false, 'the object key never leaves the server');
    // Promoted: the final object exists and the pending upload is gone.
    assert.equal(
      (
        await readFile(path.join(uploadsDir, TENANT, 'scouting', 'pro', `${fileId}.csv`))
      ).toString(),
      csv,
    );
    await assert.rejects(
      stat(path.join(uploadsDir, 'scouting-pending', TENANT, 'pro', `${fileId}.csv`)),
    );
    // Committing the same fileId again answers the stored file (200, nothing new).
    const again = await commit(TENANT, fileId, { name: 'renamed.csv' });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), file);

    const list = await req(`${base()}/files`, { headers: headers() });
    assert.equal(list.status, 200);
    const { files } = (await list.json()) as { files: Array<{ fileId: string; url: string }> };
    const listed = files.find((f) => f.fileId === fileId)!;
    assert.ok(listed, 'committed file is listed');
    const url = new URL(listed.url);
    assert.equal(url.pathname, `/local-uploads/local/${TENANT}/scouting/pro/${fileId}.csv`);
    const got = await req(`${url.pathname}${url.search}`);
    assert.equal(got.status, 200);
    assert.equal(await got.text(), csv);
    assert.equal(got.headers.get('content-type'), 'text/csv');

    const del = await req(`${base()}/files/${fileId}`, { method: 'DELETE', headers: headers() });
    assert.equal(del.status, 200);
    const after = (await (await req(`${base()}/files`, { headers: headers() })).json()) as {
      files: Array<{ fileId: string }>;
    };
    assert.equal(
      after.files.some((f) => f.fileId === fileId),
      false,
    );
    await assert.rejects(stat(path.join(uploadsDir, TENANT, 'scouting', 'pro', `${fileId}.csv`)));
  });

  test('the stored sha256 is computed from the object; a client-sent one is ignored', async () => {
    const csv = 'match,team\n2,Beta\n';
    const fileId = await upload(TENANT, csv);
    const res = await commit(TENANT, fileId, { sha256: 'f'.repeat(64), bytes: 1 });
    assert.equal(res.status, 201);
    const file = (await res.json()) as { sha256: string; bytes: number };
    assert.equal(file.sha256, createHash('sha256').update(csv).digest('hex'));
    assert.equal(file.bytes, Buffer.byteLength(csv));
    await req(`${base()}/files/${fileId}`, { method: 'DELETE', headers: headers() });
  });

  test('the same content again is a 409 duplicate naming the existing file', async () => {
    const csv = 'match,team\n3,Gamma\n';
    const first = await upload(TENANT, csv, 'pro', 'first.csv');
    assert.equal((await commit(TENANT, first, { name: 'first.csv' })).status, 201);
    const second = await upload(TENANT, csv, 'results', 'second.csv');
    const res = await commit(TENANT, second, { kind: 'results', name: 'second.csv' });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { code: string; existing: { fileId: string; name: string } };
    assert.equal(body.code, 'duplicate');
    assert.deepEqual(body.existing, { fileId: first, name: 'first.csv' });
    await req(`${base()}/files/${first}`, { method: 'DELETE', headers: headers() });
  });

  test("deleting another client's fileId is a 404 and leaves it in place", async () => {
    const fileId = await upload(OTHER, 'match\n4\n');
    assert.equal((await commit(OTHER, fileId)).status, 201);
    const res = await req(`${base(TENANT)}/files/${fileId}`, {
      method: 'DELETE',
      headers: headers(),
    });
    assert.equal(res.status, 404);
    assert.equal((await repo.listScoutFiles(OTHER)).length, 1);
  });

  test('commit without an uploaded object is a 400', async () => {
    const res = await commit(TENANT, 'AAAAAAAAAAAAAAAAAAAAAAAA');
    assert.equal(res.status, 400);
  });

  test('an empty or oversized upload is refused at commit (by its size) and removed', async () => {
    const pendingPath = (fileId: string) =>
      path.join(uploadsDir, 'scouting-pending', TENANT, 'pro', `${fileId}.csv`);
    // Presign refuses 0 bytes, but S3 (or the sink) can still be sent an empty body.
    const empty = 'EEEEEEEEEEEEEEEEEEEEEEEE';
    await mkdir(path.dirname(pendingPath(empty)), { recursive: true });
    await writeFile(pendingPath(empty), '');
    const res = await commit(TENANT, empty);
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /non-empty/);
    await assert.rejects(stat(pendingPath(empty)), 'the empty upload is removed');

    // Larger than the cap (written straight to the sink dir: its PUT route caps at 12 MB too).
    const big = 'BBBBBBBBBBBBBBBBBBBBBBBB';
    await mkdir(path.dirname(pendingPath(big)), { recursive: true });
    await writeFile(pendingPath(big), Buffer.alloc(12 * 1024 * 1024 + 1, 0x61));
    const res2 = await commit(TENANT, big);
    assert.equal(res2.status, 400);
    await assert.rejects(stat(pendingPath(big)), 'the oversized upload is removed');
    assert.equal(
      (await repo.listScoutFiles(TENANT)).some((f) => f.fileId === big || f.fileId === empty),
      false,
    );
  });

  test('a stored object that cannot be deleted: 503, the file stays listed, a retry succeeds', async () => {
    const fileId = await upload(TENANT, 'match,team\n7,Delta\n');
    assert.equal((await commit(TENANT, fileId)).status, 201);
    const finalPath = path.join(uploadsDir, TENANT, 'scouting', 'pro', `${fileId}.csv`);
    // A directory where the file was: unlink fails with something other than ENOENT.
    await rm(finalPath);
    await mkdir(finalPath);
    const del = () => req(`${base()}/files/${fileId}`, { method: 'DELETE', headers: headers() });
    const res = await del();
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { code: string }).code, 'storage_unavailable');
    assert.ok(
      (await repo.listScoutFiles(TENANT)).some((f) => f.fileId === fileId),
      'the manifest row is kept, so the delete can be retried',
    );
    await rm(finalPath, { recursive: true });
    // The object is already gone: the retry removes the row.
    assert.equal((await del()).status, 200);
    assert.equal(
      (await repo.listScoutFiles(TENANT)).some((f) => f.fileId === fileId),
      false,
    );
  });

  test('presign validates kind, name and size (> 12 MB is a 400)', async () => {
    const presign = (body: unknown) =>
      req(`${base()}/files/presign`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(body),
      });
    assert.equal(
      (await presign({ kind: 'pro', name: 'big.csv', bytes: 12 * 1024 * 1024 + 1 })).status,
      400,
    );
    assert.equal(
      (await presign({ kind: 'pro', name: 'ok.CSV', bytes: 12 * 1024 * 1024 })).status,
      200,
    );
    assert.equal((await presign({ kind: 'pro', name: 'cards.xlsx', bytes: 10 })).status, 400);
    assert.equal((await presign({ kind: 'balls', name: 'cards.csv', bytes: 10 })).status, 400);
    assert.equal((await presign({ kind: 'pro', name: 'cards.csv', bytes: 0 })).status, 400);
  });

  test('the S3 presigned PUT is valid for 120 s, to the pending key, bound to the size', async () => {
    // Outside the local sink (no LOCAL_UPLOADS_DIR) the route signs a real S3 URL; signing is
    // offline, so the test credentials are enough.
    const dir = process.env.LOCAL_UPLOADS_DIR;
    delete process.env.LOCAL_UPLOADS_DIR;
    try {
      const res = await req(`${base()}/files/presign`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ kind: 'results', name: 'r.csv', bytes: 1234 }),
      });
      assert.equal(res.status, 200, await res.clone().text());
      const { fileId, uploadUrl } = (await res.json()) as { fileId: string; uploadUrl: string };
      const url = new URL(uploadUrl);
      assert.equal(url.searchParams.get('X-Amz-Expires'), '120');
      assert.ok(
        decodeURIComponent(url.pathname).endsWith(
          `/scouting-pending/${TENANT}/results/${fileId}.csv`,
        ),
        url.pathname,
      );
      assert.match(url.searchParams.get('X-Amz-SignedHeaders') ?? '', /content-length/);
    } finally {
      process.env.LOCAL_UPLOADS_DIR = dir;
    }
  });
});

describe('scouting gates', () => {
  const routes: Array<[string, string, unknown?]> = [
    ['POST', '/files/presign', { kind: 'pro', name: 'a.csv', bytes: 10 }],
    ['POST', '/files', { fileId: 'AAAAAAAAAAAAAAAAAAAAAAAA', kind: 'pro', name: 'a.csv' }],
    ['GET', '/files'],
    ['DELETE', '/files/AAAAAAAAAAAAAAAAAAAAAAAA'],
    ['GET', '/settings'],
    ['PUT', '/settings', { unions: [] }],
    ['GET', '/source?part=clubs'],
    ['GET', '/lists'],
    ['POST', '/lists/watchlist', { op: 'add', key: 'Gate Test|Hub' }],
  ];
  const call = (slug: string, auth: string, [method, p, body]: [string, string, unknown?]) =>
    req(`${base(slug)}${p}`, {
      method,
      headers: headers(auth),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  test('a tenant admin gets 403 on every scouting route', async () => {
    for (const r of routes) {
      const res = await call(TENANT, TENANT_ADMIN, r);
      assert.equal(res.status, 403, `${r[0]} ${r[1]}`);
    }
  });

  test('flag off: 403 scouting_disabled on every route', async () => {
    for (const r of routes) {
      const res = await call(FLAG_OFF, OPERATOR, r);
      assert.equal(res.status, 403, `${r[0]} ${r[1]}`);
      const body = (await res.json()) as { code: string };
      assert.equal(body.code, 'scouting_disabled');
    }
  });

  test('unknown client: 404 on every route', async () => {
    for (const r of routes) {
      const res = await call('nosuchclient', OPERATOR, r);
      assert.equal(res.status, 404, `${r[0]} ${r[1]}`);
    }
  });
});

describe('scouting settings', () => {
  test('defaults when nothing is stored', async () => {
    const res = await req(`${base(OTHER)}/settings`, { headers: headers() });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      unions: [],
      tierKeywords: { highSchool: [], premier: [] },
      schoolCompetitions: [],
      websportsMinLeagueGames: 10,
      version: 0,
    });
  });

  test('validation: bad franchise, too many unions, out-of-range games → 400', async () => {
    const put = (body: unknown) =>
      req(`${base()}/settings`, { method: 'PUT', headers: headers(), body: JSON.stringify(body) });
    for (const body of [
      { franchise: '<script>' },
      { franchise: 'x'.repeat(61) },
      { franchise: '-Lions' },
      { franchise: 'l' },
      { franchise: 42 },
      { unions: Array.from({ length: 21 }, (_, i) => `U${i}`) },
      { unions: ['x'.repeat(81)] },
      { tierKeywords: { highSchool: Array.from({ length: 31 }, () => 'a'), premier: [] } },
      { schoolCompetitions: [42] },
      { websportsMinLeagueGames: 0 },
      { websportsMinLeagueGames: 101 },
      { websportsMinLeagueGames: 2.5 },
    ]) {
      const res = await put(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      const err = (await res.json()) as { error: string };
      assert.ok(err.error.length > 0);
    }
  });

  test('round trip, unknown fields dropped', async () => {
    const settings = {
      franchise: 'lions',
      unions: ['Gauteng', 'Easterns'],
      tierKeywords: { highSchool: ['johnny waite'], premier: ['enza'] },
      schoolCompetitions: ['schools league'],
      websportsMinLeagueGames: 8,
    };
    const res = await req(`${base()}/settings`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ ...settings, evil: 'x' }),
    });
    assert.equal(res.status, 200);
    const { version, ...saved } = (await res.json()) as typeof settings & { version: number };
    assert.deepEqual(saved, settings);
    const got = await req(`${base()}/settings`, { headers: headers() });
    assert.deepEqual(await got.json(), { ...settings, version });
  });

  test('ifVersion: a stale write is a 409 settings_conflict and changes nothing', async () => {
    const slug = 'scoutcfgver';
    await repo.putTenantConfig(tenantConfig(slug, true));
    const put = (body: unknown) =>
      req(`${base(slug)}/settings`, {
        method: 'PUT',
        headers: headers(),
        body: JSON.stringify(body),
      });
    const read = async () =>
      (await (await req(`${base(slug)}/settings`, { headers: headers() })).json()) as {
        unions: string[];
        version: number;
      };
    assert.equal((await read()).version, 0);

    // Two operators read version 0; the first save lands, the second is refused.
    let res = await put({ unions: ['First'], ifVersion: 0 });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { version: number }).version, 1);
    res = await put({ unions: ['Second'], ifVersion: 0 });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { code: string; message: string };
    assert.equal(body.code, 'settings_conflict');
    assert.ok(body.message.length > 0);
    assert.deepEqual((await read()).unions, ['First']);

    // With the current version it lands; without ifVersion the last writer still wins.
    res = await put({ unions: ['Second'], ifVersion: 1 });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { version: number }).version, 2);
    res = await put({ unions: ['Third'] });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { version: number }).version, 3);
    const last = await read();
    assert.deepEqual(last.unions, ['Third']);
    assert.equal(last.version, 3);

    for (const ifVersion of [-1, 1.5, '3', null])
      assert.equal((await put({ unions: [], ifVersion })).status, 400, String(ifVersion));
  });

  describe('a save that changes nothing', () => {
    const slug = 'scoutcfgnoop';
    const put = (body: unknown) =>
      req(`${base(slug)}/settings`, {
        method: 'PUT',
        headers: headers(),
        body: JSON.stringify(body),
      });
    const read = async () =>
      (await (await req(`${base(slug)}/settings`, { headers: headers() })).json()) as {
        unions: string[];
        tierKeywords: { highSchool: string[]; premier: string[] };
        version: number;
      };
    /** How many settings-update audit entries the client's settings have. */
    const audited = async () => {
      const page = await req(
        `/platform/tenants/${slug}/audit/entity/scouting-settings/${slug}?limit=50`,
        { headers: headers() },
      );
      assert.equal(page.status, 200, await page.clone().text());
      const { items } = (await page.json()) as { items: Array<{ action: string }> };
      return items.filter((e) => e.action === 'scouting.settings-update').length;
    };
    const baseline = {
      franchise: 'lions',
      unions: ['Gauteng', 'Easterns'],
      tierKeywords: { highSchool: ['johnny waite', 'petrian'], premier: ['enza'] },
      schoolCompetitions: ['schools league', 'u19 schools'],
      websportsMinLeagueGames: 8,
    };

    before(async () => {
      await repo.putTenantConfig(tenantConfig(slug, true));
      const res = await put({ ...baseline, ifVersion: 0 });
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { version: number }).version, 1);
    });

    test('writes nothing and audits nothing; answers the stored settings and version', async () => {
      const entries = await audited();
      assert.equal(entries, 1);
      for (const body of [
        baseline,
        { ...baseline, ifVersion: 1 },
        // Normalised by validation: trimmed, whitespace-collapsed franchise, blank entries dropped.
        { ...baseline, franchise: '  lions ', unions: ['Gauteng', ' ', 'Easterns'] },
        // Keyword lists are matched as sets ("any of these words"): order and repeats don't count.
        {
          ...baseline,
          tierKeywords: { highSchool: ['petrian', 'johnny waite', 'petrian'], premier: ['enza'] },
          schoolCompetitions: ['u19 schools', 'schools league'],
        },
      ]) {
        const res = await put(body);
        assert.equal(res.status, 200, JSON.stringify(body));
        assert.deepEqual(await res.json(), { ...baseline, version: 1 }, JSON.stringify(body));
      }
      assert.equal((await read()).version, 1);
      assert.equal(await audited(), entries);
    });

    test('a stale ifVersion with the current values is a 200: nothing to conflict over', async () => {
      // Someone else moves the settings on to version 2.
      const moved = { ...baseline, websportsMinLeagueGames: 9 };
      let res = await put({ ...moved, ifVersion: 1 });
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { version: number }).version, 2);
      const entries = await audited();

      // A client still at version 1 saves exactly what is now stored: no conflict, no write.
      res = await put({ ...moved, ifVersion: 1 });
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(await res.json(), { ...moved, version: 2 });
      assert.equal((await read()).version, 2);
      assert.equal(await audited(), entries);

      // …but different values at a stale version are still refused.
      res = await put({ ...baseline, ifVersion: 1 });
      assert.equal(res.status, 409);
      assert.equal(((await res.json()) as { code: string }).code, 'settings_conflict');
      assert.equal((await read()).version, 2);
      assert.equal(await audited(), entries);
    });

    test('the union order is a change (the first union names the client)', async () => {
      const current = await read();
      const entries = await audited();
      const res = await put({
        ...baseline,
        websportsMinLeagueGames: 9,
        unions: ['Easterns', 'Gauteng'],
        ifVersion: current.version,
      });
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { version: number }).version, current.version + 1);
      assert.equal(await audited(), entries + 1);
    });
  });
});

describe('scouting audit entries', () => {
  type Change = { field: string; from?: unknown; to?: unknown; masked?: true };
  type Head = { type: string; id: string; label?: string; op: string };
  type Entry = {
    id: string;
    at: string;
    action: string;
    visibility: string;
    targets: Head[];
  };
  type Detail = { targets: Array<{ type: string; id: string; changes: Change[] }> };

  /** The newest entry with `action` in one record's operator history, with its detail. */
  async function latestFor(type: string, id: string, action: string) {
    const page = await req(
      `/platform/tenants/${TENANT}/audit/entity/${type}/${encodeURIComponent(id)}?limit=50`,
      { headers: headers() },
    );
    assert.equal(page.status, 200, await page.clone().text());
    const { items } = (await page.json()) as { items: Entry[] };
    const entry = items.find((e) => e.action === action);
    assert.ok(entry, `${action} in ${JSON.stringify(items.map((e) => e.action))}`);
    const one = await req(
      `/platform/tenants/${TENANT}/audit/entry/${encodeURIComponent(entry.at)}/${entry.id}`,
      { headers: headers() },
    );
    assert.equal(one.status, 200, await one.clone().text());
    const { detail } = (await one.json()) as { detail: Detail | null };
    const changes = detail?.targets.find((t) => t.type === type && t.id === id)?.changes ?? [];
    return { entry, changes, detailText: JSON.stringify(detail) };
  }
  const byField = (cs: Change[]) => Object.fromEntries(cs.map((c) => [c.field, c]));

  test('upload and delete name the file, its kind and summary counts (never its contents)', async () => {
    const csv = 'match,team\n9,Audit\n';
    const fileId = await upload(TENANT, csv, 'pro', 'audit-cards.csv');
    assert.equal((await commit(TENANT, fileId, { name: 'audit-cards.csv' })).status, 201);

    const up = await latestFor('scouting-file', fileId, 'scouting.file-upload');
    assert.equal(up.entry.visibility, 'operator');
    assert.deepEqual(up.entry.targets, [
      { type: 'scouting-file', id: fileId, label: 'audit-cards.csv', op: 'create', changeCount: 6 },
    ]);
    assert.deepEqual(byField(up.changes), {
      name: { field: 'name', to: 'audit-cards.csv' },
      kind: { field: 'kind', to: 'Professional' },
      'summary.matches': { field: 'summary.matches', to: 3 },
      'summary.withBalls': { field: 'summary.withBalls', to: 2 },
      'summary.from': { field: 'summary.from', to: '2026-09-01' },
      'summary.to': { field: 'summary.to', to: '2026-10-01' },
    });
    const sha = createHash('sha256').update(csv).digest('hex');
    assert.ok(!up.detailText.includes(sha), 'no hash in the entry');
    assert.ok(!up.detailText.includes('Audit'), 'no file contents in the entry');
    assert.ok(!up.detailText.includes('local/'), 'no object key in the entry');

    const del = await req(`${base()}/files/${fileId}`, { method: 'DELETE', headers: headers() });
    assert.equal(del.status, 200);
    const gone = await latestFor('scouting-file', fileId, 'scouting.file-delete');
    assert.equal(gone.entry.visibility, 'operator');
    assert.equal(gone.entry.targets[0].op, 'delete');
    assert.equal(gone.entry.targets[0].label, 'audit-cards.csv');
    assert.deepEqual(byField(gone.changes).name, { field: 'name', from: 'audit-cards.csv' });
    assert.deepEqual(byField(gone.changes).kind, { field: 'kind', from: 'Professional' });
  });

  test('settings: each changed field old → new; unchanged fields are not recorded', async () => {
    const put = (body: unknown) =>
      req(`${base()}/settings`, { method: 'PUT', headers: headers(), body: JSON.stringify(body) });
    const baseline = {
      franchise: 'lions',
      unions: ['Gauteng', 'Easterns'],
      tierKeywords: { highSchool: ['johnny waite'], premier: ['enza'] },
      schoolCompetitions: ['schools league'],
      websportsMinLeagueGames: 8,
    };
    assert.equal((await put(baseline)).status, 200);
    const next = {
      ...baseline,
      franchise: 'titans',
      unions: ['Gauteng'],
      tierKeywords: { highSchool: ['johnny waite', 'petrian'], premier: ['enza'] },
      websportsMinLeagueGames: 12,
    };
    assert.equal((await put(next)).status, 200);

    const { entry, changes } = await latestFor(
      'scouting-settings',
      TENANT,
      'scouting.settings-update',
    );
    assert.equal(entry.visibility, 'operator');
    assert.equal(entry.targets[0].label, `${TENANT} union`);
    assert.equal(entry.targets[0].op, 'update');
    assert.deepEqual(byField(changes), {
      franchise: { field: 'franchise', from: 'lions', to: 'titans' },
      unions: { field: 'unions', from: ['Gauteng', 'Easterns'], to: ['Gauteng'] },
      'tierKeywords.highSchool': {
        field: 'tierKeywords.highSchool',
        from: ['johnny waite'],
        to: ['johnny waite', 'petrian'],
      },
      websportsMinLeagueGames: { field: 'websportsMinLeagueGames', from: 8, to: 12 },
    });
  });
});

describe('eraseTenantData', () => {
  test('removes the manifest, the shared lists, the settings and the stored CSVs', async () => {
    const fileId = await upload(ERASE, 'match\n5\n', 'websports', 'ws.csv');
    assert.equal((await commit(ERASE, fileId, { kind: 'websports', name: 'ws.csv' })).status, 201);
    const put = await req(`${base(ERASE)}/settings`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ franchise: 'erasers', unions: ['Erase Union'] }),
    });
    assert.equal(put.status, 200);
    for (const [list, body] of [
      ['watchlist', { op: 'add', key: 'Erase Watch|Hub' }],
      ['tracking', { op: 'add', key: 'Erase Track|Club', status: 'tracked' }],
    ] as const) {
      const res = await req(`${base(ERASE)}/lists/${list}`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 201);
    }
    assert.equal((await repo.listScoutListEntries(ERASE)).length, 2);
    const filePath = path.join(uploadsDir, ERASE, 'scouting', 'websports', `${fileId}.csv`);
    await stat(filePath); // present before
    // An upload never committed: only the staging prefix holds it.
    const pendingId = await upload(ERASE, 'match\n6\n', 'pro', 'pending.csv');
    const pendingPath = path.join(uploadsDir, 'scouting-pending', ERASE, 'pro', `${pendingId}.csv`);
    await stat(pendingPath);
    const otherPending = await upload(OTHER, 'match\n6\n', 'pro', 'pending.csv');

    await repo.eraseTenantData(ERASE);

    assert.deepEqual(await repo.listScoutFiles(ERASE), []);
    assert.deepEqual(await repo.listScoutListEntries(ERASE), []);
    const settings = await repo.getScoutSettings(ERASE);
    assert.equal(settings.franchise, undefined);
    assert.deepEqual(settings.unions, []);
    await assert.rejects(stat(filePath));
    await assert.rejects(stat(path.join(uploadsDir, ERASE, 'scouting')));
    await assert.rejects(stat(pendingPath));
    await assert.rejects(stat(path.join(uploadsDir, 'scouting-pending', ERASE)));
    await stat(path.join(uploadsDir, 'scouting-pending', OTHER, 'pro', `${otherPending}.csv`));
    // Another client's files are untouched.
    assert.equal((await repo.listScoutFiles(OTHER)).length, 1);
  });
});

describe('tenant erasure dry run (planTenantErasure / erase-tenant --dry-run)', () => {
  const PLAN = 'scouterplan';

  test('erase-tenant flags: --dry-run or --confirm, never both, never neither', async () => {
    const { parseEraseArgs } = await import('../src/tenant-erasure.js');
    assert.deepEqual(parseEraseArgs(['lions', '--dry-run']), { tenant: 'lions', mode: 'dry-run' });
    assert.deepEqual(parseEraseArgs(['--confirm', 'lions']), { tenant: 'lions', mode: 'confirm' });
    for (const argv of [
      ['lions'],
      ['lions', '--dry-run', '--confirm'],
      ['lions', '--force'],
      [],
      ['--dry-run'],
      ['lions', 'titans', '--confirm'],
    ])
      assert.ok('error' in parseEraseArgs(argv), JSON.stringify(argv));
    const neither = parseEraseArgs(['lions']);
    assert.ok(
      'error' in neither && /--confirm/.test(neither.error) && /--dry-run/.test(neither.error),
    );
  });

  test('the plan counts every partition and prefix, changes nothing, and matches the erasure', async () => {
    const { planMemberErasure, formatErasurePlan, maskEmail, eraseMembers } =
      await import('../src/tenant-erasure.js');
    await repo.putTenantConfig(tenantConfig(PLAN, true));
    // Scouting: one saved file (manifest row + SCOUTSHA# claim), one upload never committed,
    // settings, and two list entries (each list also keeps a COUNT# row).
    const saved = await upload(PLAN, 'match\n7\n', 'results', 'saved.csv');
    assert.equal((await commit(PLAN, saved, { kind: 'results', name: 'saved.csv' })).status, 201);
    const pending = await upload(PLAN, 'match\n8\n', 'pro', 'pending.csv');
    const settings = await req(`${base(PLAN)}/settings`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ franchise: 'planners', unions: ['Plan Union'] }),
    });
    assert.equal(settings.status, 200);
    for (const [list, body] of [
      ['watchlist', { op: 'add', key: 'Plan Watch|Hub' }],
      ['tracking', { op: 'add', key: 'Plan Track|Club', status: 'tracked' }],
    ] as const) {
      const res = await req(`${base(PLAN)}/lists/${list}`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 201);
    }
    // Members: one belongs to this tenant only, one to another tenant too.
    await repo.putUser({
      sub: 'plan-only',
      email: 'only.member@plan.test',
      memberships: [{ tenantId: PLAN, role: 'admin', clubIds: [] }],
      onboardingSeen: {},
    });
    await repo.putUser({
      sub: 'plan-multi',
      email: 'multi.member@other.test',
      memberships: [
        { tenantId: PLAN, role: 'rep', clubIds: [] },
        { tenantId: OTHER, role: 'rep', clubIds: [] },
      ],
      onboardingSeen: {},
    });

    const snapshot = async () => ({
      config: await repo.getTenantConfig(PLAN),
      files: await repo.listScoutFiles(PLAN),
      lists: await repo.listScoutListEntries(PLAN),
      settings: await repo.getScoutSettingsVersioned(PLAN),
      users: [await repo.getUser('plan-only'), await repo.getUser('plan-multi')],
      tenantUsers: await repo.listTenantUsers(PLAN),
    });
    const before = await snapshot();
    const savedPath = path.join(uploadsDir, PLAN, 'scouting', 'results', `${saved}.csv`);
    const pendingPath = path.join(uploadsDir, 'scouting-pending', PLAN, 'pro', `${pending}.csv`);

    const plan = await repo.planTenantErasure(PLAN);
    const members = await planMemberErasure(PLAN);

    // Nothing changed: the rows, the users, both objects, and a second plan reads the same.
    assert.deepEqual(await snapshot(), before);
    await stat(savedPath);
    await stat(pendingPath);
    assert.deepEqual(await repo.planTenantErasure(PLAN), plan);

    const group = (name: string) => plan.groups.find((g) => g.group === name)?.items;
    assert.equal(plan.configFound, true);
    assert.equal(group('tenant config'), 1);
    assert.equal(group('scouting files (SCOUTFILE)'), 2);
    assert.equal(group('scouting lists (SCOUTLIST)'), 4);
    assert.equal(group('scouting settings (SCOUTCFG)'), 1);
    // The member step removes the user markers before eraseTenantData runs, so the plan
    // reports them apart from the table-items total (the real run prints them the same way).
    assert.equal(plan.userMarkers, 2);
    assert.equal(group('user markers'), undefined);
    assert.ok((group('audit trail') ?? 0) > 0, 'the saves above were audited');
    assert.equal(
      plan.groups.reduce((n, g) => n + g.items, 0),
      plan.items,
    );
    assert.deepEqual(plan.prefixes, [
      { prefix: `${PLAN}/scouting/`, objects: 1 },
      { prefix: `scouting-pending/${PLAN}/`, objects: 1 },
      // The whole tenant prefix (it holds the scouting file above too) and the amendment backups.
      { prefix: `${PLAN}/`, objects: 1 },
      { prefix: `_backups/fixture-amendments/${PLAN}/`, objects: 0 },
      // Public link uploads not yet submitted (register-player.ts PUBLIC_UPLOAD_STAGING_PREFIX).
      { prefix: `staging/${PLAN}/`, objects: 0 },
    ]);
    assert.deepEqual(members.map((m) => [m.sub, m.action]).sort(), [
      ['plan-multi', 'remove-membership'],
      ['plan-only', 'delete-account'],
    ]);

    const report = formatErasurePlan(plan, members);
    assert.equal(maskEmail('only.member@plan.test'), 'o***@plan.test');
    assert.match(report, /DRY RUN/);
    assert.match(report, /o\*\*\*@plan\.test/);
    assert.match(report, /m\*\*\*@other\.test/);
    assert.ok(!report.includes('only.member'), 'emails are masked');
    assert.match(report, /scouting settings \(SCOUTCFG\): 1/);
    assert.match(report, new RegExp(`scouting-pending/${PLAN}/: 1`));
    assert.match(report, new RegExp(`table items: ${plan.items}\\n`));
    assert.match(report, /user links removed by the member step: 2/);

    // The real run, in the CLI's order: the member step, then the table. Its printed
    // "<items> items + <links> user link(s)" equals the plan's two figures.
    await eraseMembers(members, async () => {});
    assert.equal(members.length, plan.userMarkers);
    assert.equal(await repo.eraseTenantData(PLAN), plan.items);
    await assert.rejects(stat(savedPath));
    await assert.rejects(stat(pendingPath));
    assert.deepEqual(await repo.listScoutFiles(PLAN), []);
    assert.deepEqual(await repo.listScoutListEntries(PLAN), []);
    assert.equal((await repo.getScoutSettingsVersioned(PLAN)).version, 0);
    assert.equal(await repo.getTenantConfig(PLAN), null);
    const afterwards = await repo.planTenantErasure(PLAN);
    assert.equal(afterwards.configFound, false);
    // Nothing is left to erase: the config is counted only while it exists.
    assert.equal(afterwards.items, 0);
    assert.deepEqual(afterwards.groups, []);
    assert.deepEqual(
      afterwards.prefixes.map((p) => p.objects),
      [0, 0, 0, 0, 0],
    );
  });

  test('a slug with no tenant plans nothing to erase', async () => {
    const plan = await repo.planTenantErasure('scouternever');
    assert.equal(plan.configFound, false);
    assert.equal(plan.items, 0);
    assert.deepEqual(plan.groups, []);
    assert.equal(plan.signupTokens, 0);
    assert.equal(await repo.eraseTenantData('scouternever'), 0);
  });

  /**
   * Run `body` with the document client's `send` wrapped: `hook` sees every command (with the
   * real send) and may answer it instead. Commands sent while the hook runs go straight through.
   */
  async function withSendHook<T>(
    hook: (cmd: SentCommand, send: () => Promise<unknown>) => Promise<unknown>,
    body: () => Promise<T>,
  ): Promise<T> {
    const proto = DynamoDBDocumentClient.prototype as unknown as {
      send: (this: unknown, cmd: SentCommand) => Promise<unknown>;
    };
    const realSend = proto.send;
    let inHook = false;
    proto.send = async function (this: unknown, cmd: SentCommand) {
      const send = () => realSend.call(this, cmd);
      if (inHook) return send();
      inHook = true;
      try {
        return await hook(cmd, send);
      } finally {
        inHook = false;
      }
    };
    try {
      return await body();
    } finally {
      proto.send = realSend;
    }
  }

  test('signup links die before the erasure reads what to delete', async () => {
    // The public club signup is gated only by the token. A signup that lands after the
    // erasure has listed the clubs would leave its club, rep and markers behind, so the
    // tokens must already be gone when the first listing query runs.
    const SIGNUP = 'scoutersignup';
    await repo.putTenantConfig(tenantConfig(SIGNUP, true));
    const token = `erase-signup-token-${SIGNUP}`;
    const createdAt = '2026-12-01T00:00:00.000Z';
    await repo.putSignupToken(token, SIGNUP, createdAt);
    await repo.updateClubSignupLink(SIGNUP, { token, createdAt });
    assert.equal((await repo.planTenantErasure(SIGNUP)).signupTokens, 1);

    let lateSignup: Response | undefined;
    await withSendHook(
      async (cmd, send) => {
        const out = await send();
        if (!lateSignup && cmd.constructor.name === 'QueryCommand')
          lateSignup = await req(`/club-signup?t=${token}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              clubName: 'Late Signup CC',
              district: 'Test District',
              repName: 'Late Chair',
              repEmail: 'late.chair@example.test',
            }),
          });
        return out;
      },
      () => repo.eraseTenantData(SIGNUP),
    );

    assert.ok(lateSignup, 'the erasure ran a listing query');
    assert.equal(lateSignup.status, 404, await lateSignup.clone().text());
    assert.equal(await repo.getToken(token), null);
    assert.deepEqual(await repo.listClubs(SIGNUP), [], 'no club outlives the erasure');
    assert.deepEqual(await repo.listTenantUsers(SIGNUP), []);
  });

  test('a settings row the partition query misses is still deleted', async () => {
    const LATE = 'scouterlate';
    await repo.putTenantConfig(tenantConfig(LATE, true));
    const put = await req(`${base(LATE)}/settings`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ franchise: 'latecomers', unions: ['Late Union'] }),
    });
    assert.equal(put.status, 200);
    assert.equal((await repo.getScoutSettingsVersioned(LATE)).version, 1);

    // The settings partition is read by a Query; answer it as a stale read that has not
    // seen the row yet.
    const { scoutSettingsKey } = await import('../src/keys.js');
    const settingsPk = scoutSettingsKey(LATE).pk;
    await withSendHook(
      async (cmd, send) => {
        const values = (cmd.input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
        if (cmd.constructor.name === 'QueryCommand' && values[':p'] === settingsPk)
          return { Items: [] };
        return send();
      },
      () => repo.eraseTenantData(LATE),
    );

    assert.equal((await repo.getScoutSettingsVersioned(LATE)).version, 0);
    assert.equal((await repo.getScoutSettings(LATE)).franchise, undefined);
  });
});

describe('scouting source', () => {
  const FORBIDDEN_KEYS = [
    'idNumber',
    'naturalKey',
    'playerNaturalKey',
    'email',
    'cell',
    'phone',
    'dob',
    'medicoachMatchId',
    'medicoachTournamentId',
    'medicoachMatchUrl',
    'playerRef',
    'captainRef',
    'requestedBy',
  ];
  const FORBIDDEN_VALUES = [
    '9001015009087',
    '9301015009084',
    '0825550199',
    '@example.test',
    '2007-03-14',
    'mm-secret-123',
    'mt-secret-456',
    'secret-player-ref',
    'rep@alpha.test',
  ];

  async function allPages(
    part: string,
    slug = TENANT,
  ): Promise<{ items: unknown[]; pages: number }> {
    const items: unknown[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = await req(
        `${base(slug)}/source?part=${part}${cursor ? `&cursor=${cursor}` : ''}`,
        { headers: headers() },
      );
      assert.equal(res.status, 200, await res.clone().text());
      const page = (await res.json()) as { part: string; items: unknown[]; next?: string };
      assert.equal(page.part, part);
      items.push(...page.items);
      cursor = page.next;
      pages++;
      assert.ok(pages < 50, 'paging terminates');
    } while (cursor);
    return { items, pages };
  }

  test('client', async () => {
    const { items } = await allPages('client');
    assert.deepEqual(items, [{ slug: TENANT, name: `${TENANT} union` }]);
  });

  test('clubs', async () => {
    const { items } = await allPages('clubs');
    assert.deepEqual(
      (items as Array<{ id: string }>).sort((a, b) => a.id.localeCompare(b.id)),
      [
        { id: 'alpha', name: 'Alpha CC' },
        { id: 'beta', name: 'Beta CC' },
      ],
    );
  });

  test('fixtures: flattened, result joined, slot and cancelled fixtures skipped', async () => {
    const { items } = await allPages('fixtures');
    assert.deepEqual(items, [
      {
        seriesId: 's1',
        seriesName: 'Premier League · T20 · Group 1',
        fixtureId: 'f1',
        date: '2026-10-03',
        homeName: 'Alpha CC',
        awayName: 'Beta CC',
        result: {
          homeScore: '150/6',
          awayScore: '120/9',
          summary: 'Alpha CC won by 30 runs',
          winner: 'home',
          method: 'runs',
          noResult: false,
        },
        leagueName: 'Premier League',
        division: 'Group 1',
        venue: 'Alpha Oval',
        homeClubId: 'alpha',
        awayClubId: 'beta',
        maxOvers: 20,
      },
      {
        seriesId: 's1',
        seriesName: 'Premier League · T20 · Group 1',
        fixtureId: 'f2',
        date: '2026-10-10',
        homeName: 'Beta CC',
        awayName: 'Alpha CC',
        result: null,
        leagueName: 'Premier League',
        division: 'Group 1',
        homeClubId: 'beta',
        awayClubId: 'alpha',
        maxOvers: 20,
      },
    ]);
  });

  test('scorecards: available ones only, allowlisted', async () => {
    const { items } = await allPages('scorecards');
    assert.equal(items.length, 1);
    const card = items[0] as {
      seriesId: string;
      fixtureId: string;
      fetchedAt: string;
      sourceUrl?: string;
      innings: Array<{ battingTeamName: string; batters: Array<Record<string, unknown>> }>;
    };
    assert.equal(card.fixtureId, 'f1');
    assert.equal(card.sourceUrl, 'https://scores.example.test/match/1');
    assert.equal(card.innings.length, 2);
    assert.equal(card.innings[0].battingTeamName, 'Alpha CC');
    assert.deepEqual(Object.keys(card).sort(), [
      'fetchedAt',
      'fixtureId',
      'innings',
      'seriesId',
      'sourceUrl',
    ]);
    assert.deepEqual(card.innings[0].batters[0], {
      order: 1,
      name: 'Thabo Nkosi',
      runs: 64,
      ballsFaced: 41,
      fours: 7,
      sixes: 2,
      strikeRate: 156.1,
      howOut: 'c Smith b Jones',
      dismissal: 'caught',
    });
  });

  test('register: active rows, and a player moving under an open clearance at the origin', async () => {
    const { items } = await allPages('register');
    // Inactive and placeholder rows are left out. Sipho's row at Beta is clearance-pending (the
    // seeded clearance flipped it): still registered there, moving to Alpha.
    assert.deepEqual(items, [
      { name: 'Thabo Nkosi', club: 'Alpha CC', since: '2026-01-10' },
      {
        name: 'Sipho Dube',
        club: 'Beta CC',
        since: '2026-01-10',
        status: 'clearance-pending',
        pendingTo: 'Alpha CC',
      },
    ]);
  });

  test('register: the pending arrival at the destination and a stray pending row are left out', async () => {
    const slug = 'scoutpending';
    await repo.putTenantConfig(tenantConfig(slug, true));
    await repo.createClub(slug, baseClub('orig', 'Origin CC'));
    await repo.createClub(slug, baseClub('dest', 'Destination CC'));
    const nk = '9601015009082';
    await repo.createPlayer(slug, player('orig', nk, 'Moving', 'Player'));
    await repo.createClearance(slug, {
      id: 'clr-move',
      playerNaturalKey: nk,
      playerName: 'Moving Player',
      idNumber: nk,
      fromClubId: 'orig',
      toClubId: 'dest',
      fromClubName: 'Origin CC',
      toClubName: 'Destination CC',
      requestedAt: '2026-11-05T09:30:00.000Z',
      requestedBy: 'rep@dest.test',
      feesCleared: false,
      misconductCleared: false,
      status: 'pending',
    } as PlayerClearance);
    // The arrival row a public registration writes up front at the destination.
    await repo.createPlayer(
      slug,
      player('dest', nk, 'Moving', 'Player', { status: 'clearance-pending' }),
    );
    // A clearance-pending row with no open clearance from its club (state unknown): left out.
    await repo.createPlayer(
      slug,
      player('dest', '9701015009081', 'Stray', 'Pending', { status: 'clearance-pending' }),
    );
    const { items } = await allPages('register', slug);
    assert.deepEqual(items, [
      {
        name: 'Moving Player',
        club: 'Origin CC',
        since: '2026-01-10',
        status: 'clearance-pending',
        pendingTo: 'Destination CC',
      },
    ]);
  });

  test('register: an erased player is absent', async () => {
    await repo.createPlayer(TENANT, player('beta', '9401015009083', 'Erase', 'Me'));
    let names = ((await allPages('register')).items as Array<{ name: string }>).map((e) => e.name);
    assert.ok(names.includes('Erase Me'));
    await repo.erasePlayerData(TENANT, '9401015009083', { by: 'operator@platform' });
    names = ((await allPages('register')).items as Array<{ name: string }>).map((e) => e.name);
    assert.equal(names.includes('Erase Me'), false);
  });

  test('clearances', async () => {
    const { items } = await allPages('clearances');
    assert.deepEqual(items, [
      {
        name: 'Sipho Dube',
        from: 'Beta CC',
        to: 'Alpha CC',
        date: '2026-11-02',
        status: 'pending',
      },
    ]);
  });

  test('no forbidden field or value appears in any part', async () => {
    for (const part of ['client', 'clubs', 'fixtures', 'scorecards', 'register', 'clearances']) {
      const json = JSON.stringify((await allPages(part)).items);
      for (const k of FORBIDDEN_KEYS)
        assert.equal(json.includes(`"${k}"`), false, `${part} carries key ${k}`);
      for (const v of FORBIDDEN_VALUES)
        assert.equal(json.includes(v), false, `${part} carries value ${v}`);
    }
  });

  test('unknown part or a bad cursor is a 400', async () => {
    assert.equal((await req(`${base()}/source?part=players`, { headers: headers() })).status, 400);
    assert.equal((await req(`${base()}/source`, { headers: headers() })).status, 400);
    assert.equal(
      (await req(`${base()}/source?part=clubs&cursor=not-a-cursor`, { headers: headers() })).status,
      400,
    );
    // A cursor minted for one part is refused by another.
    const fixturesCursor = Buffer.from(JSON.stringify({ p: 'fixtures', o: 1 })).toString(
      'base64url',
    );
    assert.equal(
      (await req(`${base()}/source?part=clubs&cursor=${fixturesCursor}`, { headers: headers() }))
        .status,
      400,
    );
    // A forged sk (not a scorecard key, or on a part that pages by offset) is refused before it
    // can reach DynamoDB as an ExclusiveStartKey (a ValidationException, i.e. a 500).
    const cursorOf = (c: unknown) => Buffer.from(JSON.stringify(c)).toString('base64url');
    for (const [part, c] of [
      ['scorecards', { p: 'scorecards', sk: 'TENANT#other#CLUB' }],
      ['scorecards', { p: 'scorecards', sk: '' }],
      ['clubs', { p: 'clubs', sk: 'FIXSCORECARD#s1#f1' }],
    ] as const)
      assert.equal(
        (await req(`${base()}/source?part=${part}&cursor=${cursorOf(c)}`, { headers: headers() }))
          .status,
        400,
        JSON.stringify(c),
      );
    // A real scorecard sk still resumes.
    const ok = await req(
      `${base()}/source?part=scorecards&cursor=${cursorOf({ p: 'scorecards', sk: 'FIXSCORECARD#s1#f0' })}`,
      { headers: headers() },
    );
    assert.equal(ok.status, 200);
  });

  test('multi-page cursors (small page budget) return every item exactly once', async () => {
    // A tenant of its own, so the other tests' counts stay put.
    const slug = 'scoutpages';
    await repo.putTenantConfig(tenantConfig(slug, true));
    await repo.createClub(slug, baseClub('alpha', 'Alpha CC'));
    for (let i = 0; i < 7; i++) {
      await repo.createPlayer(slug, player('alpha', `95010150090${10 + i}`, `P${i}`, 'Pager'));
      await repo.putFixtureScorecard(slug, scorecard(`f${10 + i}`, true));
    }
    await repo.putFixtureScorecard(slug, scorecard('f99', false));
    process.env.SCOUT_SOURCE_PAGE_BYTES = '300';
    try {
      const reg = await allPages('register', slug);
      assert.equal(reg.items.length, 7);
      assert.ok(reg.pages > 1, `register paged (${reg.pages})`);
      assert.equal(new Set(reg.items.map((e) => (e as { name: string }).name)).size, 7);

      const cards = await allPages('scorecards', slug);
      assert.equal(cards.pages, 7, 'one oversized card per page');
      assert.deepEqual(
        cards.items.map((c) => (c as { fixtureId: string }).fixtureId).sort(),
        Array.from({ length: 7 }, (_, i) => `f${10 + i}`).sort(),
      );
    } finally {
      delete process.env.SCOUT_SOURCE_PAGE_BYTES;
    }
    const whole = await allPages('scorecards', slug);
    assert.equal(whole.pages, 1);
    assert.equal(whole.items.length, 7);
  });
});

describe('scorecard v2 (dots, perOver, balls)', () => {
  const SLUG = 'scoutv2';
  type Inn = {
    batters: Array<Record<string, unknown>>;
    bowlers: Array<Record<string, unknown>>;
    perOver?: unknown;
    balls?: unknown;
  };
  /** A delivery as Medicoach sends it: batter 1 (Thabo Nkosi), bowler 1 (Pieter Jones). */
  const ball = (over: number, n: number): unknown[] => [
    over,
    n,
    1,
    1,
    n % 4,
    n === 6 ? 'wd' : '',
    n === 6 ? 1 : 0,
    0,
    n % 4 ? n % 8 : -1,
  ];
  const v2Innings = (team: string, balls: unknown[][]) => {
    const inn = innings(team) as unknown as Inn & Record<string, unknown>;
    const { playerRef: _ref, ...bat } = inn.batters[0];
    return {
      ...inn,
      batters: [{ ...bat, dots: 17 }],
      bowlers: [{ ...inn.bowlers[0], dots: 11 }],
      perOver: [
        [1, 6, 0],
        [2, 11, 1],
      ],
      balls,
    };
  };
  const logs: string[] = [];
  /** Fetch `body` as medicoach's answer for match `mm-<fixtureId>` and store it. */
  async function fetchCard(fixtureId: string, body: unknown) {
    const { fetchAndStoreScorecard } = await import('../src/medicoach-sync/scorecard-fetch.js');
    const fakeFetch = (async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    return fetchAndStoreScorecard(
      {
        repo,
        url: 'https://medicoach.example.test',
        secret: 'test-secret',
        fetch: fakeFetch,
        log: (l) => logs.push(l),
      },
      SLUG,
      's1',
      fixtureId,
      `mm-${fixtureId}`,
      'mt-1',
    );
  }
  async function projected(fixtureId: string) {
    const res = await req(`${base(SLUG)}/source?part=scorecards`, { headers: headers() });
    assert.equal(res.status, 200);
    const { items } = (await res.json()) as {
      items: Array<{ fixtureId: string; innings: Inn[] }>;
    };
    const card = items.find((c) => c.fixtureId === fixtureId);
    assert.ok(card, `card ${fixtureId} projected`);
    return card;
  }

  before(async () => {
    await repo.putTenantConfig(tenantConfig(SLUG, true));
  });

  /** `ball(...)` with the orders resolved to the names the projection sends. */
  const named = (b: unknown[]): unknown[] => [
    b[0],
    b[1],
    b[2] === 1 ? 'Thabo Nkosi' : '',
    b[3] === 1 ? 'Pieter Jones' : '',
    ...b.slice(4),
  ];

  test('a v2 card is stored as sent and projected with dots, perOver and balls', async () => {
    const penalty = [0, 3, 0, 0, 0, 'pen', 5, 0, -1];
    const offBallWicket = [0, 4, 1, 0, 0, '', 0, 1, -1];
    const balls = [ball(0, 1), ball(0, 2), penalty, offBallWicket, ball(0, 6)];
    const body = {
      available: true,
      matchId: 'mm-v2',
      innings: [v2Innings('Alpha CC', balls)],
    };
    assert.equal(await fetchCard('v2', body), 'stored');
    const stored = (await repo.getFixtureScorecard(SLUG, 's1', 'v2'))!;
    assert.deepEqual(stored.innings![0].balls, balls);
    assert.equal(stored.innings![0].batters[0].dots, 17);

    const inn = (await projected('v2')).innings[0];
    assert.equal(inn.batters[0].dots, 17);
    assert.equal(inn.bowlers[0].dots, 11);
    assert.deepEqual(inn.perOver, [
      [1, 6, 0],
      [2, 11, 1],
    ]);
    // Orders → that innings' names, server-side; non-delivery entries keep bowler ''.
    assert.deepEqual(inn.balls, [
      named(ball(0, 1)),
      named(ball(0, 2)),
      [0, 3, '', '', 0, 'pen', 5, 0, -1],
      [0, 4, 'Thabo Nkosi', '', 0, '', 0, 1, -1],
      named(ball(0, 6)),
    ]);
  });

  test('a ball whose order resolves to no (or two) batters / bowlers drops the balls only', async () => {
    const put = async (fixtureId: string, inn: ReturnType<typeof v2Innings>) =>
      repo.putFixtureScorecard(SLUG, {
        ...scorecard(fixtureId, true, 's1'),
        innings: [inn],
      } as unknown as StoredFixtureScorecard);
    // Bowler 2 is not in bowlers[].
    await put('unres', v2Innings('Alpha CC', [ball(0, 1), [0, 2, 1, 2, 0, '', 0, 0, -1]]));
    // Batter order 1 listed twice: ambiguous, never guessed.
    const dup = v2Innings('Alpha CC', [ball(0, 1)]);
    const twin = { ...dup.batters[0], name: 'Other' } as (typeof dup.batters)[number];
    await put('dup', { ...dup, batters: [dup.batters[0], twin] });
    for (const id of ['unres', 'dup']) {
      const got = (await projected(id)).innings[0];
      assert.equal('balls' in got, false, id);
      assert.deepEqual(got.perOver, [
        [1, 6, 0],
        [2, 11, 1],
      ]);
      assert.equal(got.batters[0].dots, 17);
    }
  });

  test('a v1 card (no v2 fields) parses, stores and projects unchanged', async () => {
    const inn = innings('Beta CC') as unknown as Record<string, unknown> & Inn;
    const { playerRef: _ref, ...bat } = inn.batters[0];
    const body = { available: true, matchId: 'mm-v1', innings: [{ ...inn, batters: [bat] }] };
    assert.equal(await fetchCard('v1', body), 'stored');
    const got = (await projected('v1')).innings[0];
    for (const k of ['perOver', 'balls']) assert.equal(k in got, false, k);
    assert.equal('dots' in got.batters[0], false);
    assert.equal('dots' in got.bowlers[0], false);
  });

  test('a malformed balls list is dropped alone: the card is stored without it', async () => {
    const body = {
      available: true,
      matchId: 'mm-bad',
      innings: [{ ...v2Innings('Alpha CC', [[0, 0, 'A', 'B', 1, '', 0, 0, 3]]) }],
    };
    assert.equal(await fetchCard('bad', body), 'stored');
    const bad = (await repo.getFixtureScorecard(SLUG, 's1', 'bad'))!.innings![0];
    assert.equal('balls' in bad, false);
    assert.deepEqual(bad.batters, body.innings[0].batters);
    // Names in the batter / bowler slots (an older build; orders only) are dropped the same way.
    const named = {
      available: true,
      matchId: 'mm-named',
      innings: [v2Innings('Alpha CC', [[0, 1, 'Thabo Nkosi', 'Pieter Jones', 1, '', 0, 0, 3]])],
    };
    assert.equal(await fetchCard('named', named), 'stored');
    const got = (await repo.getFixtureScorecard(SLUG, 's1', 'named'))!.innings![0];
    assert.equal('balls' in got, false);
    assert.deepEqual(got.batters, named.innings[0].batters);
    assert.deepEqual(got.bowlers, named.innings[0].bowlers);
    assert.deepEqual(got.perOver, named.innings[0].perOver);
  });

  test('projection drops malformed stored dots / perOver / balls (absent, never a partial list)', async () => {
    const inn = v2Innings('Alpha CC', [ball(0, 1), [0, 2, 'A', 'B', 1, 'zz', 0, 0, 3]]);
    await repo.putFixtureScorecard(SLUG, {
      ...scorecard('junk', true, 's1'),
      innings: [
        {
          ...inn,
          batters: [{ ...inn.batters[0], dots: -1 }],
          bowlers: [{ ...inn.bowlers[0], dots: 2.5 }],
          perOver: [
            [1, 6, 0],
            [0, 1],
          ],
        },
      ],
    } as unknown as StoredFixtureScorecard);
    const got = (await projected('junk')).innings[0];
    assert.equal('dots' in got.batters[0], false);
    assert.equal('dots' in got.bowlers[0], false);
    assert.equal('perOver' in got, false);
    assert.equal('balls' in got, false);
  });

  test('an oversized card is stored without balls (dots and perOver kept) and logged', async () => {
    const { SCORECARD_ITEM_MAX_BYTES } = await import('../src/medicoach-sync/scorecard-fetch.js');
    const balls: unknown[][] = [];
    for (let o = 0; balls.length < 20000; o++) for (let n = 1; n <= 6; n++) balls.push(ball(o, n));
    const body = { available: true, matchId: 'mm-big', innings: [v2Innings('Alpha CC', balls)] };
    assert.ok(Buffer.byteLength(JSON.stringify(body)) > SCORECARD_ITEM_MAX_BYTES);
    logs.length = 0;
    assert.equal(await fetchCard('big', body), 'stored');
    const stored = (await repo.getFixtureScorecard(SLUG, 's1', 'big'))!;
    assert.equal(stored.innings![0].balls, undefined);
    assert.equal(stored.innings![0].bowlers[0].dots, 11);
    assert.deepEqual(stored.innings![0].perOver, [
      [1, 6, 0],
      [2, 11, 1],
    ]);
    assert.ok(Buffer.byteLength(JSON.stringify(stored)) <= SCORECARD_ITEM_MAX_BYTES);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /stored without balls/);
    assert.equal(logs[0].includes('Thabo'), false, 'no player name in the log');
  });

  test('player erasure: ball orders resolve to the placeholder; legacy ball names are scrubbed', async () => {
    // A dev-only row from before the order shape: names in the batter / bowler slots.
    const legacy = v2Innings('Alpha CC', []);
    await repo.putFixtureScorecard(SLUG, {
      ...scorecard('legacy', true, 's1'),
      innings: [{ ...legacy, balls: [[0, 1, 'Thabo Nkosi', 'Pieter Jones', 4, '', 0, 0, 2]] }],
    } as unknown as StoredFixtureScorecard);
    const before = (await repo.getFixtureScorecard(SLUG, 's1', 'v2'))!.innings![0].balls;

    await repo.createClub(SLUG, baseClub('alpha', 'Alpha CC'));
    await repo.createPlayer(SLUG, player('alpha', '9801015009080', 'Thabo', 'Nkosi'));
    await repo.erasePlayerData(SLUG, '9801015009080', { by: 'operator@platform' });

    const stored = (await repo.getFixtureScorecard(SLUG, 's1', 'v2'))!;
    assert.equal(stored.innings![0].batters[0].name, repo.ERASED_NAME);
    assert.deepEqual(stored.innings![0].balls, before, 'orders are not names: left as they are');
    assert.equal(JSON.stringify(stored).includes('Thabo'), false);
    const batters = (await projected('v2')).innings[0].balls as unknown[][];
    const faced = batters.filter((b) => b[2] !== '').map((b) => b[2]);
    assert.ok(faced.length > 0);
    assert.ok(faced.every((n) => n === repo.ERASED_NAME));

    const old = (await repo.getFixtureScorecard(SLUG, 's1', 'legacy'))!;
    assert.deepEqual(old.innings![0].balls, [
      [0, 1, repo.ERASED_NAME, 'Pieter Jones', 4, '', 0, 0, 2],
    ]);
    assert.equal(JSON.stringify(old).includes('Thabo'), false);
  });
});

describe('scouting settings: franchise phrases', () => {
  const put = (franchise: unknown) =>
    req(`${base(OTHER)}/settings`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ franchise }),
    });

  test('phrases are accepted, trimmed and whitespace-collapsed', async () => {
    for (const [sent, kept] of [
      ['Western Province', 'Western Province'],
      ['DP World Lions', 'DP World Lions'],
      ['lions', 'lions'],
      ['  Boland   Rocks ', 'Boland Rocks'],
      ["St. George's-Park", "St. George's-Park"],
      ['Éclair 11', 'Éclair 11'],
      ['x'.repeat(60), 'x'.repeat(60)],
    ]) {
      const res = await put(sent);
      assert.equal(res.status, 200, sent);
      assert.equal(((await res.json()) as { franchise?: string }).franchise, kept);
    }
  });

  test('markup, 61 characters and a leading symbol are refused', async () => {
    for (const bad of ['<script>', 'x'.repeat(61), '-Lions', 'L', 'Lions!']) {
      const res = await put(bad);
      assert.equal(res.status, 400, bad);
    }
  });

  test('blank (empty or spaces) clears it', async () => {
    assert.equal((await put('Lions')).status, 200);
    const res = await put('   ');
    assert.equal(res.status, 200);
    assert.equal('franchise' in ((await res.json()) as object), false);
  });
});

describe('shared scouting lists', () => {
  const SLUG = 'scoutlists';
  const OP2 = devAuthAs('op-2', 'second@platform', [
    { tenantId: '*', role: 'operator', clubIds: [] },
  ]);
  type Entry = { list: string; key: string; status?: string; at: string; by: string };
  const change = (list: string, body: unknown, auth = OPERATOR, slug = SLUG) =>
    req(`${base(slug)}/lists/${list}`, {
      method: 'POST',
      headers: headers(auth),
      body: JSON.stringify(body),
    });
  const entries = async (slug = SLUG) => {
    const res = await req(`${base(slug)}/lists`, { headers: headers() });
    assert.equal(res.status, 200);
    return ((await res.json()) as { entries: Entry[] }).entries;
  };
  async function history(id: string, slug = SLUG) {
    const res = await req(
      `/platform/tenants/${slug}/audit/entity/scouting-list/${encodeURIComponent(id)}?limit=50`,
      { headers: headers() },
    );
    assert.equal(res.status, 200, await res.clone().text());
    return (
      (await res.json()) as {
        items: Array<{
          id: string;
          at: string;
          action: string;
          visibility: string;
          targets: Array<{ type: string; id: string; label?: string; op: string }>;
        }>;
      }
    ).items;
  }
  async function changesOf(at: string, id: string, slug = SLUG) {
    const res = await req(`/platform/tenants/${slug}/audit/entry/${encodeURIComponent(at)}/${id}`, {
      headers: headers(),
    });
    assert.equal(res.status, 200);
    const { detail } = (await res.json()) as {
      detail: { targets: Array<{ changes: unknown[] }> } | null;
    };
    return detail?.targets[0]?.changes ?? [];
  }

  before(async () => {
    await repo.putTenantConfig(tenantConfig(SLUG, true));
  });

  test('round trip: add to each list, read back, by = operator email', async () => {
    let res = await change('watchlist', { op: 'add', key: 'Thabo Nkosi|Gauteng' });
    assert.equal(res.status, 201);
    const added = (await res.json()) as Entry;
    assert.equal(added.list, 'watchlist');
    assert.equal(added.key, 'Thabo Nkosi|Gauteng');
    assert.equal(added.by, 'operator@platform');
    assert.equal('status' in added, false);
    assert.ok(!Number.isNaN(Date.parse(added.at)));
    res = await change('shortlist', { op: 'add', key: 'school:st-johns' });
    assert.equal(res.status, 201);
    res = await change('tracking', { op: 'add', key: 'Sipho Dube|Lions', status: 'tracked' });
    assert.equal(res.status, 201);
    assert.equal(((await res.json()) as Entry).status, 'tracked');

    const got = await entries();
    assert.deepEqual(
      got.map((e) => [e.list, e.key, e.status ?? null]),
      [
        ['shortlist', 'school:st-johns', null],
        ['tracking', 'Sipho Dube|Lions', 'tracked'],
        ['watchlist', 'Thabo Nkosi|Gauteng', null],
      ],
    );
    for (const e of got)
      for (const k of Object.keys(e))
        assert.ok(['list', 'key', 'status', 'at', 'by'].includes(k), `unexpected field ${k}`);
    // Adding again changes nothing (same entry back, same `at`).
    res = await change('watchlist', { op: 'add', key: 'Thabo Nkosi|Gauteng' });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as Entry).at, added.at);
    // Another client sees none of it.
    assert.deepEqual(await entries(OTHER), []);
  });

  test('two operators adding at once: both entries survive', async () => {
    const [a, b] = await Promise.all([
      change('watchlist', { op: 'add', key: 'Concurrent One|Hub' }),
      change('watchlist', { op: 'add', key: 'Concurrent Two|Hub' }, OP2),
    ]);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    const got = await entries();
    const one = got.find((e) => e.key === 'Concurrent One|Hub');
    const two = got.find((e) => e.key === 'Concurrent Two|Hub');
    assert.equal(one?.by, 'operator@platform');
    assert.equal(two?.by, 'second@platform');
  });

  test('remove is idempotent and audited once', async () => {
    assert.equal((await change('shortlist', { op: 'add', key: 'club:gone' })).status, 201);
    for (let i = 0; i < 2; i++) {
      const res = await change('shortlist', { op: 'remove', key: 'club:gone' });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { removed: 'club:gone' });
    }
    assert.equal(
      (await entries()).some((e) => e.key === 'club:gone'),
      false,
    );
    const items = await history('shortlist:club:gone');
    assert.deepEqual(
      items.map((e) => [e.action, e.targets[0].op]),
      [
        ['scouting.list-change', 'delete'],
        ['scouting.list-change', 'create'],
      ],
    );
    // Removing a key that was never there is fine too.
    const res = await change('watchlist', { op: 'remove', key: 'Never|There' });
    assert.deepEqual(await res.json(), { removed: 'Never|There' });
  });

  test('a tracking status change is audited old → new, operator-only', async () => {
    const key = 'Status Change|Lions';
    assert.equal((await change('tracking', { op: 'add', key, status: 'tracked' })).status, 201);
    const res = await change('tracking', { op: 'add', key, status: 'called-up' }, OP2);
    assert.equal(res.status, 200);
    const updated = (await res.json()) as Entry;
    assert.equal(updated.status, 'called-up');
    assert.equal(updated.by, 'second@platform');
    assert.equal((await change('tracking', { op: 'remove', key })).status, 200);

    const items = await history(`tracking:${key}`);
    assert.deepEqual(
      items.map((e) => e.targets[0].op),
      ['delete', 'update', 'create'],
    );
    for (const e of items) {
      assert.equal(e.visibility, 'operator');
      assert.equal(e.action, 'scouting.list-change');
      assert.equal(e.targets[0].type, 'scouting-list');
      assert.equal(e.targets[0].label, key);
    }
    const [del, upd, add] = items;
    assert.deepEqual(await changesOf(add.at, add.id), [{ field: 'status', to: 'Tracking' }]);
    assert.deepEqual(await changesOf(upd.at, upd.id), [
      { field: 'status', from: 'Tracking', to: 'Called up' },
    ]);
    assert.deepEqual(await changesOf(del.at, del.id), [{ field: 'status', from: 'Called up' }]);
  });

  test('validation errors are 400s', async () => {
    const cases: Array<[string, unknown]> = [
      ['nosuchlist', { op: 'add', key: 'x' }],
      ['watchlist', null],
      ['watchlist', { op: 'toggle', key: 'x' }],
      ['watchlist', { op: 'add', key: '' }],
      ['watchlist', { op: 'add', key: '   ' }],
      ['watchlist', { op: 'add', key: 42 }],
      ['watchlist', { op: 'add', key: 'k'.repeat(201) }],
      ['watchlist', { op: 'add', key: 'x', status: 'tracked' }],
      ['shortlist', { op: 'add', key: 'x', status: 'tracked' }],
      ['tracking', { op: 'add', key: 'x' }],
      ['tracking', { op: 'add', key: 'x', status: 'signed' }],
    ];
    for (const [list, body] of cases) {
      const res = await change(list, body);
      assert.equal(res.status, 400, `${list} ${JSON.stringify(body)}`);
      assert.ok(((await res.json()) as { error: string }).error.length > 0);
    }
    // 200 characters exactly is fine.
    assert.equal((await change('watchlist', { op: 'add', key: 'k'.repeat(200) })).status, 201);
  });

  test('a full list refuses a new key (409 list_full) but still updates and removes', async () => {
    const slug = 'scoutfull';
    await repo.putTenantConfig(tenantConfig(slug, true));
    const at = '2026-12-01T00:00:00.000Z';
    const keys = Array.from({ length: 2000 }, (_, i) => `Player ${i}|Hub`);
    for (let i = 0; i < keys.length; i += 100)
      await Promise.all(
        keys
          .slice(i, i + 100)
          .map((key) =>
            repo.addScoutListEntry(
              slug,
              { list: 'tracking', key, status: 'tracked', at, by: 'seed' },
              2000,
            ),
          ),
      );
    const res = await change(
      'tracking',
      { op: 'add', key: 'One More|Hub', status: 'tracked' },
      OPERATOR,
      slug,
    );
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code: string }).code, 'list_full');
    // Updating an entry already there is not an addition.
    const upd = await change(
      'tracking',
      { op: 'add', key: keys[0], status: 'called-up' },
      OPERATOR,
      slug,
    );
    assert.equal(upd.status, 200);
    // Other lists have their own room.
    assert.equal(
      (await change('watchlist', { op: 'add', key: 'One More|Hub' }, OPERATOR, slug)).status,
      201,
    );
    // Remove one, and the new key fits.
    assert.equal(
      (await change('tracking', { op: 'remove', key: keys[1] }, OPERATOR, slug)).status,
      200,
    );
    const again = await change(
      'tracking',
      { op: 'add', key: 'One More|Hub', status: 'tracked' },
      OPERATOR,
      slug,
    );
    assert.equal(again.status, 201);
  });

  test('player erasure removes watchlist / tracking entries naming the person and scrubs their audit', async () => {
    const nk = '9901015009089';
    await repo.createClub(SLUG, baseClub('alpha', 'Alpha CC'));
    await repo.createPlayer(SLUG, player('alpha', nk, 'Lerato', 'Mokoena'));
    const longKey = `Lerato Mokoena|${'h'.repeat(185)}`; // audit id over 200 bytes: hashed sk
    for (const [list, body] of [
      ['watchlist', { op: 'add', key: 'Lerato Mokoena|Gauteng' }],
      ['watchlist', { op: 'add', key: longKey }],
      ['tracking', { op: 'add', key: 'lerato  MOKOENA|Lions', status: 'tracked' }],
      ['watchlist', { op: 'add', key: 'Old Hub|Lerato Mokoena' }],
      // Kept: a longer name, and the shortlist (club keys).
      ['watchlist', { op: 'add', key: 'Lerato Mokoenaville|Gauteng' }],
      ['shortlist', { op: 'add', key: 'Lerato Mokoena|club' }],
    ] as const)
      assert.equal((await change(list, body)).status, 201, `${list} ${body.key}`);
    // Removed before the erasure: only the audit trail still names it.
    assert.equal(
      (await change('watchlist', { op: 'remove', key: 'Old Hub|Lerato Mokoena' })).status,
      200,
    );
    assert.equal((await history('watchlist:Lerato Mokoena|Gauteng')).length, 1);

    // One entry naming the person both as a player and in a watchlist target: both erasure
    // passes scrub it, and it counts once.
    const a = await import('../src/audit.js');
    const scope = a.newAuditScope({
      tenant: SLUG,
      actor: { kind: 'user', key: 'op-1', sub: 'op-1', email: 'operator@platform', via: 'console' },
    });
    a.runAudited(scope, () => {
      a.auditTarget({ type: 'player', id: nk, label: 'Lerato Mokoena', op: 'update' });
      a.auditTarget({
        type: 'scouting-list',
        id: 'watchlist:Lerato Mokoena|Gauteng',
        label: 'Lerato Mokoena|Gauteng',
        op: 'update',
      });
    });
    await repo.putAuditEntry(a.buildEntry(scope, { status: 200 }));

    const counts = await repo.erasePlayerData(SLUG, nk, { by: 'operator@platform' });
    assert.equal(counts?.scoutListEntries, 3);
    // Four list adds and one removal naming the person, plus the seeded entry: six, not seven.
    assert.equal(counts?.auditEntries, 6, JSON.stringify(counts));

    const left = (await entries()).map((e) => `${e.list}:${e.key}`);
    for (const gone of [
      'watchlist:Lerato Mokoena|Gauteng',
      `watchlist:${longKey}`,
      'tracking:lerato  MOKOENA|Lions',
    ])
      assert.equal(left.includes(gone), false, gone);
    assert.ok(left.includes('watchlist:Lerato Mokoenaville|Gauteng'));
    assert.ok(left.includes('shortlist:Lerato Mokoena|club'));
    // Each list's stored count still matches its entries (the erasure decremented them).
    const all = await entries();
    for (const list of ['watchlist', 'shortlist', 'tracking'] as const)
      assert.equal(
        await repo.getScoutListCount(SLUG, list),
        all.filter((e) => e.list === list).length,
        `${list} count`,
      );

    // No pointer is left under the person's keys, and no audit entry names them any more
    // (the kept entries' own keys aside).
    for (const id of [
      'watchlist:Lerato Mokoena|Gauteng',
      `watchlist:${longKey}`,
      'tracking:lerato  MOKOENA|Lions',
      'watchlist:Old Hub|Lerato Mokoena',
    ])
      assert.deepEqual(await history(id), [], id);
    const feed = await req(`/platform/tenants/${SLUG}/audit?limit=200`, { headers: headers() });
    assert.equal(feed.status, 200);
    const text = JSON.stringify(await feed.json())
      .replaceAll('Lerato Mokoenaville', '')
      .replaceAll('Lerato Mokoena|club', '');
    assert.equal(/lerato\s+mokoena/i.test(text), false, 'feed still names the person');
    // A re-run finds nothing more.
    assert.equal(await repo.erasePlayerData(SLUG, nk, { by: 'operator@platform' }), null);
  });
});
