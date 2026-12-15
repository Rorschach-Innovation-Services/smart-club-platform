/**
 * Integration tests for the operator Scouting routes (ADR 0025):
 *   - files: presign → PUT to the dev:local sink → commit → list (with a fetchable url) → delete
 *   - gates: tenant admin 403 (operator guard), flag off 403 scouting_disabled, unknown slug 404
 *   - commit: server-side sha256 (a client-sent one is ignored), duplicate content 409,
 *     another client's fileId 404 on delete, > 12 MB presign 400
 *   - settings: validation + round-trip
 *   - audit: upload / delete name the file (name, kind, summary counts; no contents) and a
 *     settings save records each changed field old → new, all operator-only
 *   - eraseTenantData drops the manifest, the settings and the stored CSVs
 *   - source: each part's allowlist projection, no forbidden fields anywhere, multi-page cursors
 *
 * Same harness as local-uploads.int.test.ts: in-process dynalite + the real Hono app via
 * app.request(), auth via the LOCAL_AUTH x-dev-auth bypass, LOCAL_UPLOADS_DIR set so uploads
 * go through the local sink (no S3 in tests).
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
  assert.equal(url.pathname, `/local-uploads/local/${slug}/scouting/${kind}/${fileId}.csv`);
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
    });
  });

  test('validation: bad franchise, too many unions, out-of-range games → 400', async () => {
    const put = (body: unknown) =>
      req(`${base()}/settings`, { method: 'PUT', headers: headers(), body: JSON.stringify(body) });
    for (const body of [
      { franchise: 'Lions' },
      { franchise: 'two words' },
      { franchise: 'l' },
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
    const got = await req(`${base()}/settings`, { headers: headers() });
    assert.deepEqual(await got.json(), settings);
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
  test('removes the manifest, the settings and the stored CSVs', async () => {
    const fileId = await upload(ERASE, 'match\n5\n', 'websports', 'ws.csv');
    assert.equal((await commit(ERASE, fileId, { kind: 'websports', name: 'ws.csv' })).status, 201);
    const put = await req(`${base(ERASE)}/settings`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ franchise: 'erasers', unions: ['Erase Union'] }),
    });
    assert.equal(put.status, 200);
    const filePath = path.join(uploadsDir, ERASE, 'scouting', 'websports', `${fileId}.csv`);
    await stat(filePath); // present before

    await repo.eraseTenantData(ERASE);

    assert.deepEqual(await repo.listScoutFiles(ERASE), []);
    const settings = await repo.getScoutSettings(ERASE);
    assert.equal(settings.franchise, undefined);
    assert.deepEqual(settings.unions, []);
    await assert.rejects(stat(filePath));
    await assert.rejects(stat(path.join(uploadsDir, ERASE, 'scouting')));
    // Another client's files are untouched.
    assert.equal((await repo.listScoutFiles(OTHER)).length, 1);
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

  test('register: active registrations only (inactive, placeholder and pending rows left out)', async () => {
    const { items } = await allPages('register');
    // Sipho's row is clearance-pending (the clearance below flipped it), so not listed.
    assert.deepEqual(items, [{ name: 'Thabo Nkosi', club: 'Alpha CC', since: '2026-01-10' }]);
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
