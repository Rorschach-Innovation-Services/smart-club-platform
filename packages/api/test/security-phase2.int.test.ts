/**
 * Security plan Phase 2 (Task 2.2: throttling, breadth, oracle removal, list projection) through
 * the REAL Hono app on an in-process dynalite:
 *
 * - Per-user limiter: under the limit passes, over it is 429 `rate-limited`, the next minute starts
 *   a fresh window, another person is unaffected, and a storage failure fails open with the metric.
 * - Read-breadth meter: shadow mode emits `ReadBreadthExceeded` and lets the read through; an
 *   in-scope read writes no marker; an out-of-scope read writes one per window; enforce mode (from
 *   the stored config row) refuses; a storage failure fails open with `ReadBreadthError`.
 * - Clearance oracle: `POST /clubs/:id/clearances` answers exactly `{status:'requested'}`, the
 *   destination's outbound list is redacted until the source accepts, the source still sees the
 *   request, and the per-rep daily cap refuses with 429.
 * - Public registration: a clearance outcome never names the previous club.
 * - Roster list projection per role, the player detail route's isolation, and the admin export.
 */
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { putRegLink } from './reg-link-helper.js';
import { acceptAnyUpload } from './upload-head-stub.js';
import type { Server } from 'node:http';
import type { Club, PlayerRegistration } from '../src/types.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubSecurityPhase2Test';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const T = 'dolphins';
const OTHER_T = 'lions';
const devAuth = (sub: string, email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub, email, memberships })).toString('base64');
const ADMIN = devAuth('sub-admin', 'admin@test', [{ tenantId: T, role: 'admin', clubIds: [] }]);
const REP_A = devAuth('sub-rep-a', 'repa@test', [
  { tenantId: T, role: 'rep', clubIds: ['club-a'] },
]);
const REP_B = devAuth('sub-rep-b', 'repb@test', [
  { tenantId: T, role: 'rep', clubIds: ['club-b'] },
]);
const OTHER_ADMIN = devAuth('sub-other', 'other@test', [
  { tenantId: OTHER_T, role: 'admin', clubIds: [] },
]);

const call = (method: string, path: string, auth: string | null, body?: unknown, tenant = T) =>
  app.request(path, {
    method,
    headers: {
      'x-tenant': tenant,
      'content-type': 'application/json',
      ...(auth ? { 'x-dev-auth': auth } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let metrics: typeof import('../src/metrics.js');
let identity: typeof import('../src/player-identity.js');
let limiter: typeof import('../src/user-rate-limit.js');
let breadth: typeof import('../src/read-breadth.js');

const club = (id: string, name: string, playerCount = 0): Club =>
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
    playerCount,
    teams: 1,
    women: 0,
    juniors: 0,
    color: '#123456',
    ground: { venue: `${name} Oval` },
    leagues: [],
    version: 1,
  }) as Club;

/** A full player row: every personal field the list must drop. */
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
    cell: '0821234567',
    email: `${first.toLowerCase()}@example.test`,
    postalAddress: '1 Long Street',
    guardianName: 'Guardian Person',
    race: 'African',
    gender: 'Female',
    team: 'premier',
    lastClub: 'Somewhere CC',
    idDocMeta: { objectKey: 'k', size: 1, contentType: 'image/png' },
    status: 'active',
    registeredVia: 'portal',
    version: 0,
    consentAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
  }) as PlayerRegistration;

const PII = [
  'idNumber',
  'dob',
  'cell',
  'email',
  'postalAddress',
  'guardianName',
  'race',
  'lastClub',
  'idDocMeta',
];

let lines: string[] = [];
const emf = (name: string) =>
  lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => name in r);

/** Every read-breadth item stored for one person (markers and counters). */
async function breadthItems(sub: string, tenant = T): Promise<Record<string, unknown>[]> {
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, QueryCommand } = await import('@aws-sdk/lib-dynamodb');
  const doc = DynamoDBDocumentClient.from(
    new DynamoDBClient({ endpoint: process.env.DYNAMO_ENDPOINT, region: 'localhost' }),
  );
  const out = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': `BREADTH#${tenant}#${sub}` },
    }),
  );
  return (out.Items ?? []) as Record<string, unknown>[];
}
const markers = async (sub: string) =>
  (await breadthItems(sub)).filter((i) => String(i.sk).startsWith('M#'));

let nkA = '';
let nkB = '';

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  app = (await import('../src/index.js')).app;
  // No S3 here: the registration submit's ID-document HEAD answers from the stub.
  (await import('../src/index.js')).setUploadHeadForTests(acceptAnyUpload);
  repo = await import('../src/repo.js');
  metrics = await import('../src/metrics.js');
  identity = await import('../src/player-identity.js');
  limiter = await import('../src/user-rate-limit.js');
  breadth = await import('../src/read-breadth.js');
  const seed = await import('../src/seed-core.js');
  await seed.seedTenantConfig(T);
  await seed.seedTenantConfig(OTHER_T);
  await repo.createClub(T, club('club-a', 'Aloe Strikers', 1));
  await repo.createClub(T, club('club-b', 'Baobab Rovers', 1));
  await repo.createClub(OTHER_T, club('club-x', 'Elsewhere CC'));
  const a = player('club-a', 'Thandi', 'Alpha', '0805145800084');
  const b = player('club-b', 'Sipho', 'Bravo', '0703125800087');
  nkA = a.naturalKey;
  nkB = b.naturalKey;
  await repo.createPlayer(T, a);
  await repo.createPlayer(T, b);
});

after(() => {
  metrics.setMetricSinkForTests(null);
  limiter.setUserRateLimitForTests();
  limiter.setRateLimitClockForTests(null);
  breadth.resetReadBreadthForTests();
  return stopDynalite(ddb);
});

beforeEach(() => {
  lines = [];
  metrics.setMetricSinkForTests((l) => lines.push(l));
  limiter.setUserRateLimitForTests();
  limiter.setRateLimitClockForTests(null);
  breadth.resetReadBreadthForTests();
});

describe('per-user limiter', () => {
  test('under the limit passes; over it is 429; the next minute is a fresh window', async () => {
    let now = Date.UTC(2026, 11, 20, 10, 0, 5);
    limiter.setRateLimitClockForTests(() => now);
    limiter.setUserRateLimitForTests({ limit: 3, localAuth: true });
    const who = devAuth('sub-limit-1', 'l1@test', [
      { tenantId: T, role: 'rep', clubIds: ['club-a'] },
    ]);
    for (let i = 0; i < 3; i++) assert.equal((await call('GET', '/clubs/club-a', who)).status, 200);
    const over = await call('GET', '/clubs/club-a', who);
    assert.equal(over.status, 429);
    assert.equal(((await over.json()) as { code?: string }).code, 'rate-limited');
    assert.equal(emf('UserRateLimited').length, 1);
    // A different person shares nothing with the first one's window.
    const other = devAuth('sub-limit-2', 'l2@test', [
      { tenantId: T, role: 'rep', clubIds: ['club-a'] },
    ]);
    assert.equal((await call('GET', '/clubs/club-a', other)).status, 200);
    // Window rollover: the next minute starts at zero.
    now += 60_000;
    assert.equal((await call('GET', '/clubs/club-a', who)).status, 200);
  });

  test('a storage failure fails open with UserRateLimitError', async () => {
    limiter.setUserRateLimitForTests({
      limit: 1,
      localAuth: true,
      bump: async () => {
        throw new Error('ddb down');
      },
    });
    const who = devAuth('sub-limit-3', 'l3@test', [
      { tenantId: T, role: 'rep', clubIds: ['club-a'] },
    ]);
    assert.equal((await call('GET', '/clubs/club-a', who)).status, 200);
    assert.equal((await call('GET', '/clubs/club-a', who)).status, 200);
    assert.equal(emf('UserRateLimitError').length, 2);
  });

  test('an unauthenticated request is refused before any counting', async () => {
    limiter.setUserRateLimitForTests({ limit: 1, localAuth: true });
    assert.equal((await call('GET', '/clubs/club-a', null)).status, 401);
  });
});

describe('read-breadth meter', () => {
  test('an in-scope roster read writes a counter but no marker', async () => {
    const logs: string[] = [];
    breadth.resetReadBreadthForTests({ log: (l) => logs.push(l) });
    const res = await call('GET', '/clubs/club-a/players', REP_A);
    assert.equal(res.status, 200);
    assert.deepEqual(await markers('sub-rep-a'), []);
    const counters = (await breadthItems('sub-rep-a')).filter((i) => String(i.sk).startsWith('C#'));
    assert.equal(counters.length, 1);
    const line = logs.map((l) => JSON.parse(l)).find((r) => r.msg === 'read-breadth');
    assert.equal(line?.inScope, 1);
    assert.equal(line?.outOfScope, 0);
    assert.equal(line?.route, '/clubs/:id/players');
    assert.ok(!logs.join('\n').includes(nkA), 'no player key in the log');
  });

  test('an out-of-scope read writes one marker per window, and a re-read adds none', async () => {
    // An admin's veterans-style read is in scope; force an out-of-scope read through the meter
    // directly with a rep context, as the veterans finder does for players at other clubs.
    const rep = devAuth('sub-oos', 'oos@test', [{ tenantId: T, role: 'rep', clubIds: ['club-a'] }]);
    const { Hono } = await import('hono');
    const auth = await import('../src/auth.js');
    const probe = new Hono<import('../src/auth.js').HonoEnv>();
    probe.use('*', auth.authenticate, auth.requireTenantMembership);
    probe.get('/probe', async (c) => {
      await breadth.notePlayersRead(c, [{ clubId: 'club-b', naturalKey: nkB }]);
      return c.json({ ok: true });
    });
    probe.onError((err, c) =>
      c.json(
        { code: (err as { code?: string }).code },
        ((err as { status?: number }).status ?? 500) as 500,
      ),
    );
    const hit = () => probe.request('/probe', { headers: { 'x-tenant': T, 'x-dev-auth': rep } });
    assert.equal((await hit()).status, 200);
    const first = await markers('sub-oos');
    assert.equal(first.length, 3, 'hour, day and week markers');
    assert.ok(first.every((m) => typeof m.expiresAt === 'number'));
    assert.equal((await hit()).status, 200);
    assert.equal((await markers('sub-oos')).length, 3, 'the same player is never counted twice');
    const counter = (await breadthItems('sub-oos')).find((i) => String(i.sk).startsWith('C#'))!;
    const outTotals = Object.entries(counter).filter(([k]) => k.startsWith('out_'));
    assert.equal(outTotals.length, 3);
    assert.ok(outTotals.every(([, v]) => v === 1));
  });

  test('shadow mode: over a threshold emits the metric and still answers 200', async () => {
    await repo.putReadBreadthConfig({
      mode: 'shadow',
      thresholds: { in: { h: { multiple: 0, floor: 0 } } },
    });
    breadth.resetReadBreadthForTests();
    const res = await call('GET', '/clubs/club-a/players', REP_A);
    assert.equal(res.status, 200);
    const hits = emf('ReadBreadthExceeded');
    assert.ok(hits.some((h) => h.scope === 'in' && h.window === 'h'));
  });

  test('enforce mode (stored row): over a threshold refuses with 429', async () => {
    await repo.putReadBreadthConfig({
      mode: 'enforce',
      thresholds: { in: { h: { multiple: 0, floor: 0 } } },
    });
    breadth.resetReadBreadthForTests();
    const res = await call('GET', '/clubs/club-b/players', REP_B);
    assert.equal(res.status, 429);
    assert.equal(((await res.json()) as { code?: string }).code, 'read-breadth-exceeded');
    await repo.putReadBreadthConfig({ mode: 'shadow' });
  });

  test('a storage failure fails open with ReadBreadthError', async () => {
    breadth.resetReadBreadthForTests({
      store: {
        getReadBreadthConfig: async () => {
          throw new Error('ddb down');
        },
        addReadBreadthCounts: async () => {
          throw new Error('ddb down');
        },
      },
    });
    const res = await call('GET', '/clubs/club-a/players', REP_A);
    assert.equal(res.status, 200);
    const errs = emf('ReadBreadthError');
    assert.ok(errs.some((e) => e.stage === 'config'));
    assert.ok(errs.some((e) => e.stage === 'flush'));
  });
});

describe('roster list projection', () => {
  for (const [label, auth, clubId] of [
    ['admin', ADMIN, 'club-a'],
    ['rep of the club', REP_A, 'club-a'],
  ] as const) {
    test(`${label}: name, team and status only; no personal fields`, async () => {
      const res = await call('GET', `/clubs/${clubId}/players`, auth);
      assert.equal(res.status, 200);
      const rows = (await res.json()) as Record<string, unknown>[];
      assert.equal(rows.length, 1);
      const r = rows[0];
      assert.equal(r.firstName, 'Thandi');
      assert.equal(r.team, 'premier');
      assert.equal(r.status, 'active');
      assert.equal(r.hasIdDoc, true);
      assert.equal(r.hasContact, true);
      for (const f of PII) assert.ok(!(f in r), `${f} must not be in the list`);
    });
  }

  test('a rep of another club is refused the list (403)', async () => {
    assert.equal((await call('GET', '/clubs/club-a/players', REP_B)).status, 403);
  });
});

describe('player detail route', () => {
  test('the owning club rep and an admin get the full row', async () => {
    for (const auth of [REP_A, ADMIN]) {
      const res = await call('GET', `/clubs/club-a/players/${nkA}`, auth);
      assert.equal(res.status, 200);
      const p = (await res.json()) as Record<string, unknown>;
      assert.equal(p.idNumber, '0805145800084');
      assert.equal(p.dob, '2008-05-14');
      assert.equal(p.guardianName, 'Guardian Person');
    }
  });

  test('isolation: other club 403, other tenant refused, unauthenticated 401, unknown 404', async () => {
    assert.equal((await call('GET', `/clubs/club-a/players/${nkA}`, REP_B)).status, 403);
    const cross = await call('GET', `/clubs/club-a/players/${nkA}`, OTHER_ADMIN);
    assert.ok([403, 404].includes(cross.status), `other tenant got ${cross.status}`);
    const crossOwn = await call(
      'GET',
      `/clubs/club-a/players/${nkA}`,
      OTHER_ADMIN,
      undefined,
      OTHER_T,
    );
    assert.equal(crossOwn.status, 404, 'the key does not exist in the other tenant');
    assert.equal((await call('GET', `/clubs/club-a/players/${nkA}`, null)).status, 401);
    assert.equal((await call('GET', `/clubs/club-a/players/not-a-key`, REP_A)).status, 404);
  });

  test('a rep does not see the previous club of a player mid-transfer in', async () => {
    const p = { ...player('club-a', 'Mid', 'Move', '0101015800085'), status: 'clearance-pending' };
    await repo.createPlayer(T, p as PlayerRegistration);
    const rep = (await (
      await call('GET', `/clubs/club-a/players/${p.naturalKey}`, REP_A)
    ).json()) as Record<string, unknown>;
    assert.ok(!('lastClub' in rep));
    const admin = (await (
      await call('GET', `/clubs/club-a/players/${p.naturalKey}`, ADMIN)
    ).json()) as Record<string, unknown>;
    assert.equal(admin.lastClub, 'Somewhere CC');
  });
});

describe('admin player export', () => {
  test('admin gets full rows; a rep is refused', async () => {
    const res = await call('GET', '/admin/clubs/club-a/players/export', ADMIN);
    assert.equal(res.status, 200);
    const rows = (await res.json()) as Record<string, unknown>[];
    assert.ok(rows.some((r) => r.idNumber === '0805145800084'));
    assert.equal((await call('GET', '/admin/clubs/club-a/players/export', REP_A)).status, 403);
    assert.equal((await call('GET', '/admin/clubs/nope/players/export', ADMIN)).status, 404);
  });

  test('the daily export allowance refuses with 429 once used up', async () => {
    limiter.setUserRateLimitForTests({
      bump: async (_sub, bucket) => !bucket.startsWith('EXPORT#'),
    });
    const res = await call('GET', '/admin/clubs/club-a/players/export', ADMIN);
    assert.equal(res.status, 429);
    assert.equal(((await res.json()) as { code?: string }).code, 'export-daily-limit');
  });
});

describe('clearance oracle removal', () => {
  test('a request answers only {status:"requested"}; outbound is redacted; source sees it', async () => {
    const res = await call('POST', '/clubs/club-a/clearances', REP_A, {
      fromClubId: 'club-b',
      idNumber: '0703125800087',
    });
    assert.equal(res.status, 201);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { status: 'requested' });
    for (const leak of ['Sipho', 'Bravo', '0703125800087', 'premier', 'Baobab']) {
      assert.ok(!text.includes(leak), `response leaks ${leak}`);
    }
    const dst = (await (await call('GET', '/clubs/club-a/clearances', REP_A)).json()) as {
      outbound: Record<string, unknown>[];
    };
    const out = dst.outbound[0];
    assert.equal(out.redacted, true);
    assert.ok(!('playerName' in out));
    assert.ok(!('idNumber' in out));
    assert.ok(!('team' in out));
    const src = (await (await call('GET', '/clubs/club-b/clearances', REP_B)).json()) as {
      incoming: { playerName?: string }[];
    };
    assert.equal(src.incoming[0]?.playerName, 'Sipho Bravo');
  });

  test('the per-rep daily clearance cap refuses with 429', async () => {
    const rep = devAuth('sub-clr-cap', 'cap@test', [
      { tenantId: T, role: 'rep', clubIds: ['club-a'] },
    ]);
    let last = 0;
    for (let i = 0; i < 21; i++) {
      // Bodies that fail validation still use the allowance: a probe that 404s pays for it.
      last = (await call('POST', '/clubs/club-a/clearances', rep, { fromClubId: 'club-b' })).status;
    }
    assert.equal(last, 429);
  });
});

describe('mutating routes return the role-shaped player row', () => {
  // A rep of the owning club, on a row that is mid-transfer INTO that club: every mutating route
  // that answers with the player must hide where it is coming from, exactly as the detail route.
  test('id-doc PATCH and veterans-club PUT/DELETE hide lastClub from a rep while pending', async () => {
    const p = {
      ...player('club-a', 'Pending', 'Mover', '9912315800089'),
      status: 'clearance-pending',
      idDocMeta: undefined,
    } as unknown as PlayerRegistration;
    await repo.createPlayer(T, p);
    const nk = p.naturalKey;
    const routes: Array<[string, string, unknown]> = [
      [
        'PATCH',
        `/clubs/club-a/players/${nk}/id-doc`,
        { objectKey: 'local/dolphins/club-a/doc.png', size: 10, contentType: 'image/png' },
      ],
      ['PUT', `/clubs/club-a/players/${nk}/veterans-club`, { veteransClubId: 'club-b' }],
      ['DELETE', `/clubs/club-a/players/${nk}/veterans-club`, undefined],
    ];
    for (const [method, path, body] of routes) {
      const res = await call(method, path, REP_A, body);
      const text = await res.text();
      assert.equal(res.status, 200, `${method} ${path}: ${text}`);
      const row = JSON.parse(text) as Record<string, unknown>;
      assert.equal(row.naturalKey, nk);
      assert.ok(!('lastClub' in row), `${method} ${path} leaks lastClub to a rep`);
      assert.ok(!text.includes('Somewhere CC'), `${method} ${path} names the source club`);
    }
    // The admin gets the whole row from the same routes.
    const admin = await call('PUT', `/clubs/club-a/players/${nk}/veterans-club`, ADMIN, {
      veteransClubId: 'club-b',
    });
    assert.equal(((await admin.json()) as { lastClub?: string }).lastClub, 'Somewhere CC');
  });

  test('a rep of another club is refused the mutating routes (403), so gets no row at all', async () => {
    for (const [method, path, body] of [
      ['PUT', `/clubs/club-a/players/${nkA}/veterans-club`, { veteransClubId: 'club-b' }],
      ['DELETE', `/clubs/club-a/players/${nkA}/veterans-club`, undefined],
      ['PATCH', `/clubs/club-a/players/${nkA}/id-doc`, { objectKey: 'local/x.png', size: 1 }],
    ] as const) {
      assert.equal((await call(method, path, REP_B, body)).status, 403, `${method} ${path}`);
    }
  });

  test('playerResponse: admin whole row, owning rep detail, any other caller the list row', async () => {
    const { playerResponse } = await import('../src/player-projection.js');
    const row = {
      ...player('club-a', 'Shape', 'Check', '0202025800081'),
      status: 'clearance-pending',
    } as PlayerRegistration;
    const admin = playerResponse(row, { role: 'admin', clubIds: [] }) as Record<string, unknown>;
    assert.equal(admin.lastClub, 'Somewhere CC');
    assert.equal(admin.idNumber, '0202025800081');
    const owner = playerResponse(row, { role: 'rep', clubIds: ['club-a'] }) as Record<
      string,
      unknown
    >;
    assert.equal(owner.idNumber, '0202025800081');
    assert.ok(!('lastClub' in owner));
    const other = playerResponse(row, { role: 'rep', clubIds: ['club-b'] }) as Record<
      string,
      unknown
    >;
    for (const f of PII) assert.ok(!(f in other), `${f} reaches a rep of another club`);
    assert.equal(other.hasIdDoc, true);
  });
});

describe('outbound clearance allowlist', () => {
  const pending = (over: Record<string, unknown>) =>
    ({
      id: 'cl-1',
      playerNaturalKey: 'nk-1',
      playerName: 'Source Roster Name',
      idNumber: '0805145800084',
      team: 'premier',
      fromClubId: 'club-b',
      toClubId: 'club-a',
      fromClubName: 'Baobab Rovers',
      toClubName: 'Aloe Strikers',
      requestedAt: '2026-12-01T00:00:00.000Z',
      requestedBy: 'rep@test',
      note: 'free text naming Baobab',
      feesCleared: true,
      misconductCleared: false,
      status: 'pending',
      clubApprovedAt: null,
      adminOverrideAt: null,
      rejectReason: 'a reason',
      overrideReason: 'an override reason',
      fromClubDirectory: false,
      version: 3,
      ...over,
    }) as unknown as import('../src/types.js').PlayerClearance;

  test('a rep-initiated request: exactly the allowlist plus the chosen club and ID tail', async () => {
    const { toOutboundClearance } = await import('../src/player-projection.js');
    const view = toOutboundClearance(pending({})) as Record<string, unknown>;
    assert.deepEqual(Object.keys(view).sort(), [
      'fromClubId',
      'fromClubName',
      'id',
      'idNumberTail',
      'playerNaturalKey',
      'redacted',
      'requestedAt',
      'status',
      'toClubId',
      'toClubName',
    ]);
    assert.equal(view.idNumberTail, '0084');
  });

  test('a rejected registration-origin clearance: allowlist plus the typed name; no club, no text', async () => {
    const { toOutboundClearance } = await import('../src/player-projection.js');
    const view = toOutboundClearance(
      pending({
        origin: 'registration',
        status: 'rejected',
        rejectedAt: '2026-12-02T00:00:00.000Z',
        rejectOutcome: 'moved-to-source',
        reopenedAt: '2026-12-01T12:00:00.000Z',
      }),
    ) as Record<string, unknown>;
    assert.deepEqual(Object.keys(view).sort(), [
      'id',
      'origin',
      'playerName',
      'playerNaturalKey',
      'redacted',
      'rejectOutcome',
      'rejectedAt',
      'reopenedAt',
      'requestedAt',
      'status',
      'toClubId',
      'toClubName',
    ]);
  });

  test('an accepted clearance is returned whole', async () => {
    const { toOutboundClearance } = await import('../src/player-projection.js');
    const view = toOutboundClearance(pending({ status: 'approved' })) as Record<string, unknown>;
    assert.equal(view.fromClubName, 'Baobab Rovers');
    assert.equal(view.note, 'free text naming Baobab');
    assert.equal(view.redacted, undefined);
  });
});

describe('public registration lookup', () => {
  test('a clearance outcome says clearance required and names no club', async () => {
    const prev = player('club-b', 'Lerato', 'Moved', '9001015800086');
    await repo.createPlayer(T, prev);
    await putRegLink(repo, 'p2-link-token', T, 'club-a', '2026-06-01T00:00:00.000Z');
    const teamKey = ((await repo.getTenantConfig(T))?.leagues ?? [])[0]?.key ?? '';
    const up = await app.request('/register/club-a/id-doc/upload-url?t=p2-link-token', {
      method: 'POST',
      headers: { 'x-tenant': T },
      body: JSON.stringify({ contentType: 'image/png' }),
    });
    assert.equal(up.status, 200);
    const objectKey = ((await up.json()) as { objectKey: string }).objectKey;
    const res = await app.request('/register/club-a?t=p2-link-token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tenant': T },
      body: JSON.stringify({
        firstName: 'Lerato',
        lastName: 'Moved',
        idType: 'sa-id',
        idNumber: '9001015800086',
        dob: '1990-01-01',
        nationality: 'South African',
        race: 'African',
        gender: 'Female',
        cell: '0821110000',
        team: teamKey,
        district: 'Ethekwini',
        lastClubId: 'club-b',
        idDocMeta: { objectKey, size: 100, contentType: 'image/png' },
      }),
    });
    const text = await res.text();
    assert.equal(res.status, 201, text);
    assert.deepEqual(JSON.parse(text), { ok: true, clearanceRequired: true });
    assert.ok(!text.includes('Baobab'), 'the previous club is not named');
  });
});
