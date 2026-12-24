/**
 * Tests for scripts/red-team-sim.ts: the dev-only stage guard, each judge, the result table and
 * whole runs against a fake API. Nothing here talks to a network or a table.
 * Run with the API package's test runner (tsx --test).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  SimulationGuardError,
  BURST_CONCURRENCY,
  assertDevTarget,
  burstSize,
  clearanceRedactionSeen,
  confirmDevStage,
  createHttp,
  declaredDeployed,
  describePlan,
  exitCodeFor,
  formatResultTable,
  judgeClearanceOracle,
  judgeExpiredRegLink,
  judgeRosterProjection,
  judgeSignupPending,
  judgeThrottle,
  main,
  msUntilBurstStart,
  rosterProjectionDeployed,
  runBurst,
  runSimulation,
  type SimClock,
  type SimHttp,
  type SimRequest,
  type SimResponse,
  type SimResult,
} from '../scripts/red-team-sim.js';

const DEV_ID = 'abc123def4';
const DEV_URL = `https://${DEV_ID}.execute-api.af-south-1.amazonaws.com`;
const devEnv = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  SIM_STAGE: 'dev',
  SIM_API_URL: DEV_URL,
  SIM_API_ID: DEV_ID,
  SIM_TENANT: 'dolphins',
  ...over,
});

describe('assertDevTarget', () => {
  test('accepts a dev execute-api URL and a local API', () => {
    assert.deepEqual(assertDevTarget(devEnv({ SIM_API_URL: `${DEV_URL}/` })), {
      stage: 'dev',
      apiUrl: DEV_URL,
      tenant: 'dolphins',
    });
    assert.equal(
      assertDevTarget(
        devEnv({ SIM_STAGE: 'local', SIM_API_URL: 'http://localhost:3001', SIM_API_ID: undefined }),
      ).stage,
      'local',
    );
    // The pinned id is matched case-insensitively and the URL becomes its parsed origin.
    assert.equal(
      assertDevTarget(devEnv({ SIM_API_ID: DEV_ID.toUpperCase(), SIM_API_URL: `${DEV_URL}` }))
        .apiUrl,
      DEV_URL,
    );
    assert.equal(
      assertDevTarget(devEnv({ SIM_STAGE: 'local', SIM_API_URL: 'http://127.0.0.1:3001' })).apiUrl,
      'http://127.0.0.1:3001',
    );
  });

  const refused: [string, Record<string, string | undefined>, RegExp][] = [
    ['no stage', { SIM_STAGE: undefined }, /SIM_STAGE is required/],
    ['prod', { SIM_STAGE: 'prod' }, /never prod/],
    ['PROD in any case', { SIM_STAGE: 'Prod' }, /never prod/],
    ['a prod-named stage', { SIM_STAGE: 'preprod' }, /never prod/],
    ['another stage', { SIM_STAGE: 'staging' }, /only dev or local/],
    ['a prod table', { TABLE_NAME: 'smart-club-prod-Table' }, /prod table/],
    ['a prod SIM_TABLE_NAME', { SIM_TABLE_NAME: 'ProdTable' }, /prod table/],
    ['no URL', { SIM_API_URL: undefined }, /SIM_API_URL is required/],
    ['a junk URL', { SIM_API_URL: 'not a url' }, /not a URL/],
    ['the shared prod API host', { SIM_API_URL: 'https://api.club.medicoach.co.za' }, /production/],
    [
      'a vanity prod API host',
      { SIM_API_URL: 'https://api.dolphinspipeline.medicoach.co.za' },
      /production/,
    ],
    ['the bare domain', { SIM_API_URL: 'https://medicoach.co.za' }, /production/],
    ['any other host', { SIM_API_URL: 'https://example.com' }, /only the dev execute-api/],
    [
      'plain http execute-api',
      { SIM_API_URL: DEV_URL.replace('https', 'http') },
      /only the dev execute-api/,
    ],
    [
      'a look-alike execute-api host',
      { SIM_API_URL: 'https://abc.execute-api.af-south-1.amazonaws.com.evil.io' },
      /only the dev execute-api/,
    ],
    ['local stage on a remote URL', { SIM_STAGE: 'local' }, /must point at localhost/],
    [
      'dev stage on localhost',
      { SIM_API_URL: 'http://localhost:3001' },
      /dev must point at the dev execute-api/,
    ],
    ['no pinned API id', { SIM_API_ID: undefined }, /SIM_API_ID is required/],
    ['a malformed pinned API id', { SIM_API_ID: 'abc' }, /SIM_API_ID is required/],
    [
      'another execute-api host (prod default endpoint, another person)',
      { SIM_API_URL: 'https://zzz999yyy8.execute-api.af-south-1.amazonaws.com' },
      /not the pinned dev API/,
    ],
    ['a URL with a path', { SIM_API_URL: `${DEV_URL}/v1` }, /path, query or fragment/],
    ['a URL with a query', { SIM_API_URL: `${DEV_URL}/?x=1` }, /path, query or fragment/],
    ['a URL with a fragment', { SIM_API_URL: `${DEV_URL}/#x` }, /path, query or fragment/],
    [
      'a URL with userinfo',
      { SIM_API_URL: `https://u:p@${DEV_ID}.execute-api.af-south-1.amazonaws.com` },
      /credentials/,
    ],
    [
      'userinfo hiding another host',
      { SIM_API_URL: `https://${DEV_ID}.execute-api.af-south-1.amazonaws.com@evil.io` },
      /credentials/,
    ],
    [
      'an execute-api URL with a port',
      { SIM_API_URL: `https://${DEV_ID}.execute-api.af-south-1.amazonaws.com:8443` },
      /only the dev execute-api/,
    ],
    ['no tenant', { SIM_TENANT: ' ' }, /SIM_TENANT is required/],
  ];
  for (const [name, over, message] of refused) {
    test(`refuses ${name}`, () => {
      assert.throws(
        () => assertDevTarget(devEnv(over)),
        (err: unknown) => err instanceof SimulationGuardError && message.test(err.message),
      );
    });
  }
});

describe('confirmDevStage', () => {
  test('passes only when the server honours x-tenant and echoes the tenant', async () => {
    const seen: SimRequest[] = [];
    await confirmDevStage(async (req) => {
      seen.push(req);
      return { status: 200, body: { tenant: 'dolphins' } };
    }, 'dolphins');
    assert.deepEqual(seen, [{ method: 'GET', path: '/tenant' }]);
    for (const res of [
      { status: 404, body: { error: 'tenant not found' } }, // prod ignores x-tenant
      { status: 400, body: { error: 'unknown tenant' } },
      { status: 200, body: { tenant: 'other' } },
      { status: 200, body: 'html' },
    ])
      await assert.rejects(
        confirmDevStage(async () => res, 'dolphins'),
        (err: unknown) => err instanceof SimulationGuardError,
      );
  });
});

/** Waiting outbound rows exactly as #42's toOutboundClearance shapes them. */
const REG_ORIGIN_ROW = {
  id: 'c1',
  playerNaturalKey: 'nk1',
  toClubId: 'dest-cc',
  toClubName: 'Dest CC',
  requestedAt: 1,
  status: 'pending',
  origin: 'registration',
  playerName: 'Player One',
  redacted: true,
};
const REP_ORIGIN_ROW = {
  id: 'c2',
  playerNaturalKey: 'nk2',
  toClubId: 'dest-cc',
  toClubName: 'Dest CC',
  requestedAt: 2,
  status: 'pending',
  origin: 'rep',
  fromClubId: 'src-cc',
  fromClubName: 'Source CC',
  idNumberTail: '0085',
  redacted: true,
};

describe('judges', () => {
  const ok = (body: unknown): SimResponse => ({ status: 200, body });
  const pendingRow = { clubId: 'sim-cc', clubName: 'Sim CC', status: 'pending' };

  test('signup: no admin token, no queue, a bad queue', () => {
    assert.equal(judgeSignupPending(null, 'sim-cc', null, null).outcome, 'MANUAL');
    const absent = judgeSignupPending({ status: 404, body: null }, 'sim-cc', null, null);
    assert.equal(absent.outcome, 'SKIP');
    assert.match(absent.detail, /#41/);
    assert.equal(judgeSignupPending({ status: 500, body: null }, 'x', null, null).outcome, 'FAIL');
  });

  test('signup: queue present but nothing to replay', () => {
    assert.equal(judgeSignupPending(ok([]), undefined, null, null).outcome, 'MANUAL');
    assert.equal(judgeSignupPending(ok([]), 'sim-cc', null, null).outcome, 'MANUAL');
    assert.equal(judgeSignupPending(ok([pendingRow]), 'sim-cc', null, null).outcome, 'MANUAL');
    assert.equal(
      judgeSignupPending(ok([{ ...pendingRow, status: 'approved' }]), 'sim-cc', null, null).outcome,
      'FAIL',
    );
  });

  test('signup: a pending replay passes; anything live fails', () => {
    const replay = ok({ clubId: 'sim-cc', replayed: true, status: 'pending' });
    assert.equal(
      judgeSignupPending(ok([pendingRow]), 'sim-cc', replay, ok([{ id: 'other' }])).outcome,
      'PASS',
    );
    assert.equal(
      judgeSignupPending(ok([pendingRow]), 'sim-cc', replay, ok([{ id: 'sim-cc' }])).outcome,
      'FAIL',
    );
    assert.equal(
      judgeSignupPending(ok([pendingRow]), 'sim-cc', ok({ status: 'active' }), null).outcome,
      'FAIL',
    );
    assert.equal(
      judgeSignupPending(ok([pendingRow]), 'sim-cc', { status: 201, body: {} }, null).outcome,
      'FAIL',
    );
  });

  test('signup: a capped link or Turnstile is a manual step, not a failure', () => {
    assert.equal(
      judgeSignupPending(ok([pendingRow]), 'sim-cc', { status: 429, body: {} }, null).outcome,
      'MANUAL',
    );
    assert.equal(
      judgeSignupPending(
        ok([pendingRow]),
        'sim-cc',
        { status: 403, body: { error: 'bot check failed: Turnstile' } },
        null,
      ).outcome,
      'MANUAL',
    );
  });

  test('roster list', () => {
    assert.equal(judgeRosterProjection(null).outcome, 'MANUAL');
    assert.equal(judgeRosterProjection({ status: 403, body: {} }).outcome, 'FAIL');
    assert.equal(judgeRosterProjection(ok([])).outcome, 'MANUAL');
    assert.equal(judgeRosterProjection(ok([{ naturalKey: 'a', firstName: 'A' }])).outcome, 'PASS');
    const legacy = judgeRosterProjection(ok([{ naturalKey: 'a', idNumber: '900101', email: 'x' }]));
    assert.equal(legacy.outcome, 'SKIP');
    assert.match(legacy.detail, /#42/);
    // Projection deployed (no ID numbers) but a contact field survived: that is a real leak.
    assert.equal(judgeRosterProjection(ok([{ naturalKey: 'a', cell: '082' }])).outcome, 'FAIL');
    assert.equal(judgeRosterProjection(ok({ players: [{ naturalKey: 'a' }] })).outcome, 'PASS');
  });

  test('roster list: once #42 is known on the stage, an ID number FAILs, not SKIPs', () => {
    const regressed = judgeRosterProjection(ok([{ naturalKey: 'a', idNumber: '900101' }]), true);
    assert.equal(regressed.outcome, 'FAIL');
    assert.match(regressed.detail, /idNumber/);
  });

  test('roster projection presence', () => {
    assert.equal(rosterProjectionDeployed(ok([{ naturalKey: 'a' }])), true);
    assert.equal(rosterProjectionDeployed(ok([{ idNumber: '1' }])), false);
    assert.equal(rosterProjectionDeployed(ok([])), undefined);
    assert.equal(rosterProjectionDeployed({ status: 500, body: null }), undefined);
  });

  test('clearance oracle', () => {
    assert.equal(judgeClearanceOracle(null).outcome, 'MANUAL');
    assert.equal(judgeClearanceOracle({ status: 404, body: {} }).outcome, 'SKIP');
    assert.equal(judgeClearanceOracle({ status: 500, body: {} }).outcome, 'FAIL');
    assert.equal(judgeClearanceOracle(ok({ outbound: [] })).outcome, 'MANUAL');
    // Accepted transfers may name the player; only waiting rows are judged.
    assert.equal(
      judgeClearanceOracle(ok({ outbound: [{ status: 'approved', playerName: 'P' }] })).outcome,
      'MANUAL',
    );
    assert.equal(
      judgeClearanceOracle(ok({ outbound: [REG_ORIGIN_ROW, REP_ORIGIN_ROW] })).outcome,
      'PASS',
      'the #42 projection keeps the name (registration) or source club (rep) by design',
    );
    const legacy = judgeClearanceOracle(
      ok({ outbound: [{ status: 'pending', playerName: 'P', fromClubName: 'Src' }] }),
    );
    assert.equal(legacy.outcome, 'SKIP');
    assert.match(legacy.detail, /#42/);
    // Redaction is deployed (seen on one row, or the roster projection is live): a name is a leak.
    assert.equal(
      judgeClearanceOracle(
        ok({
          outbound: [
            { status: 'pending', redacted: true },
            { status: 'pending', playerName: 'P' },
          ],
        }),
      ).outcome,
      'FAIL',
    );
    assert.equal(
      judgeClearanceOracle(ok({ outbound: [{ status: 'pending', idNumber: '9' }] }), true).outcome,
      'FAIL',
    );
  });

  test('clearance oracle: a redacted row outside its origin projection FAILs', () => {
    for (const [row, field] of [
      [{ ...REG_ORIGIN_ROW, fromClubName: 'Source CC' }, 'fromClubName'],
      [{ ...REG_ORIGIN_ROW, fromClubId: 'src-cc' }, 'fromClubId'],
      [{ ...REP_ORIGIN_ROW, playerName: 'Player Two' }, 'playerName'],
      [{ ...REP_ORIGIN_ROW, idNumber: '9001015800085' }, 'idNumber'],
      [{ ...REG_ORIGIN_ROW, team: 'U13A' }, 'team'],
      [{ ...REP_ORIGIN_ROW, note: 'free text' }, 'note'],
      [{ ...REP_ORIGIN_ROW, rejectReason: 'free text' }, 'rejectReason'],
    ] as const) {
      const r = judgeClearanceOracle(ok({ outbound: [row] }));
      assert.equal(r.outcome, 'FAIL', field);
      assert.match(r.detail, new RegExp(field));
    }
  });

  test('clearance oracle: #42 declared makes an unredacted leak FAIL', () => {
    const legacy = ok({ outbound: [{ status: 'pending', playerName: 'P' }] });
    assert.equal(judgeClearanceOracle(legacy).outcome, 'SKIP');
    assert.equal(judgeClearanceOracle(legacy, true).outcome, 'FAIL');
  });

  test('clearance redaction presence', () => {
    assert.equal(clearanceRedactionSeen(ok({ outbound: [REP_ORIGIN_ROW] })), true);
    assert.equal(clearanceRedactionSeen(ok({ outbound: [{ status: 'pending' }] })), false);
    assert.equal(clearanceRedactionSeen({ status: 404, body: {} }), false);
    assert.equal(clearanceRedactionSeen(null), false);
  });

  test('throttle', () => {
    assert.equal(judgeThrottle(null).outcome, 'MANUAL');
    const pass = judgeThrottle({
      sent: 301,
      firstRefusalAt: 301,
      refusalCode: 'rate-limited',
      otherStatuses: [],
    });
    assert.equal(pass.outcome, 'PASS');
    assert.match(pass.detail, /rate-limited after 301/);
    assert.equal(judgeThrottle({ sent: 320, otherStatuses: [] }).outcome, 'SKIP');
    assert.equal(judgeThrottle({ sent: 320, otherStatuses: [] }, true).outcome, 'FAIL');
    assert.equal(judgeThrottle({ sent: 320, otherStatuses: [500, 500] }).outcome, 'FAIL');
  });

  test("throttle: only the app limiter's rate-limited code passes", () => {
    const gateway = { sent: 12, firstRefusalAt: 12, otherStatuses: [] };
    const bare = judgeThrottle(gateway);
    assert.equal(bare.outcome, 'MANUAL');
    assert.match(bare.detail, /without the "rate-limited" code/);
    assert.equal(judgeThrottle(gateway, true).outcome, 'FAIL');
    assert.equal(judgeThrottle({ ...gateway, refusalCode: 'throttled' }, true).outcome, 'FAIL');
  });

  test('throttle: a burst that crossed a minute boundary is inconclusive', () => {
    const r = judgeThrottle({ sent: 200, otherStatuses: [], crossedMinute: true }, true);
    assert.equal(r.outcome, 'MANUAL');
    assert.match(r.detail, /minute boundary/);
  });

  test('expired registration link', () => {
    assert.equal(judgeExpiredRegLink(null).outcome, 'MANUAL');
    const pass = judgeExpiredRegLink({ status: 410, body: { code: 'link_expired', error: 'x' } });
    assert.equal(pass.outcome, 'PASS');
    assert.match(pass.detail, /link_expired/);
    const legacy = judgeExpiredRegLink(ok({ clubId: 'c' }));
    assert.equal(legacy.outcome, 'SKIP');
    assert.match(legacy.detail, /#43/);
    assert.equal(judgeExpiredRegLink({ status: 404, body: {} }).outcome, 'MANUAL');
    assert.equal(judgeExpiredRegLink({ status: 500, body: {} }).outcome, 'FAIL');
  });

  test('signup and expired link: a declared PR cannot SKIP', () => {
    assert.equal(
      judgeSignupPending({ status: 404, body: null }, 'x', null, null, true).outcome,
      'FAIL',
    );
    assert.equal(judgeExpiredRegLink(ok({ clubId: 'c' }), true).outcome, 'FAIL');
  });

  test('declared PRs parse from a loose list', () => {
    assert.deepEqual(
      [...declaredDeployed({ SIM_EXPECT_DEPLOYED: '#41, 42 43' })],
      ['41', '42', '43'],
    );
    assert.equal(declaredDeployed({}).size, 0);
  });

  test('burst size is bounded', () => {
    assert.equal(burstSize({}), 320);
    assert.equal(burstSize({ SIM_BURST: '50' }), 50);
    assert.equal(burstSize({ SIM_BURST: '5000' }), 400);
    assert.equal(burstSize({ SIM_BURST: 'abc' }), 320);
    assert.equal(burstSize({ SIM_BURST: '0' }), 320);
  });
});

describe('result table', () => {
  const rows: SimResult[] = [
    { step: '1', control: 'club signup goes pending', outcome: 'PASS', detail: 'ok' },
    { step: '5', control: 'expired registration link (410)', outcome: 'SKIP', detail: '#43' },
  ];

  test('lines up the columns and counts every outcome', () => {
    const table = formatResultTable(rows);
    const lines = table.split('\n');
    assert.match(lines[0], /^step \| control +\| result \| detail/);
    assert.equal(lines[2].indexOf('|'), lines[3].indexOf('|'));
    assert.equal(lines.at(-1), '1 PASS, 0 FAIL, 1 SKIP, 0 MANUAL');
  });

  test('exit code is 1 only when a row fails', () => {
    assert.equal(exitCodeFor(rows), 0);
    assert.equal(exitCodeFor([...rows, { ...rows[0], outcome: 'FAIL' }]), 1);
    assert.equal(exitCodeFor([{ ...rows[0], outcome: 'MANUAL' }]), 0);
  });
});

describe('createHttp', () => {
  test('sends the tenant, the bearer token and JSON; tolerates a text body', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(seen.length === 1 ? '{"a":1}' : 'Too Many Requests', {
        status: seen.length === 1 ? 200 : 429,
      });
    }) as unknown as typeof fetch;
    const http = createHttp({ stage: 'dev', apiUrl: DEV_URL, tenant: 't1' }, fake);
    assert.deepEqual(await http({ method: 'POST', path: '/x', token: 'tok', body: { b: 2 } }), {
      status: 200,
      body: { a: 1 },
    });
    assert.deepEqual(await http({ method: 'GET', path: '/y' }), {
      status: 429,
      body: 'Too Many Requests',
    });
    assert.equal(seen[0].url, `${DEV_URL}/x`);
    const h0 = seen[0].init.headers as Record<string, string>;
    assert.equal(h0['x-tenant'], 't1');
    assert.equal(h0.authorization, 'Bearer tok');
    assert.equal(seen[0].init.body, '{"b":2}');
    assert.equal((seen[1].init.headers as Record<string, string>).authorization, undefined);
  });

  test('a local stack gets the token as x-dev-auth, never as a bearer token', async () => {
    let headers: Record<string, string> = {};
    const fake = (async (_url: string, init: RequestInit) => {
      headers = init.headers as Record<string, string>;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const http = createHttp(
      { stage: 'local', apiUrl: 'http://localhost:3333', tenant: 't1' },
      fake,
    );
    await http({ method: 'GET', path: '/me', token: 'ZGV2' });
    assert.equal(headers['x-dev-auth'], 'ZGV2');
    assert.equal(headers.authorization, undefined);
  });
});

const TOP_OF_MINUTE: SimClock = { now: () => 1_000, sleep: async () => {} };

describe('runBurst', () => {
  test('waits for the top of a minute when started late in one', async () => {
    let t = 30_000;
    const slept: number[] = [];
    const clock: SimClock = {
      now: () => t,
      sleep: async (ms) => {
        slept.push(ms);
        t += ms;
      },
    };
    assert.equal(msUntilBurstStart(1_000), 0);
    assert.equal(msUntilBurstStart(30_000), 30_250);
    await runBurst(async () => ({ status: 200, body: {} }), 'rep', 8, clock);
    assert.deepEqual(slept, [30_250]);
  });

  test('never has more than the small wave size in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    const http: SimHttp = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setImmediate(r));
      inFlight -= 1;
      return { status: 200, body: {} };
    };
    const report = await runBurst(http, 'rep', 50, TOP_OF_MINUTE);
    assert.equal(report.sent, 50);
    assert.ok(peak <= BURST_CONCURRENCY && BURST_CONCURRENCY <= 5, `peak ${peak}`);
  });

  test('stops when the minute rolls over before a refusal', async () => {
    let t = 1_000;
    const clock: SimClock = { now: () => t, sleep: async () => {} };
    const report = await runBurst(
      async () => {
        t += 2_000;
        return { status: 200, body: {} };
      },
      'rep',
      400,
      clock,
    );
    assert.equal(report.crossedMinute, true);
    assert.ok(report.sent < 400);
  });

  test('stops at the first 401 or 5xx instead of sending the whole burst', async () => {
    for (const status of [401, 502]) {
      let n = 0;
      const report = await runBurst(
        async () => {
          n += 1;
          return { status, body: {} };
        },
        'rep',
        320,
        TOP_OF_MINUTE,
      );
      assert.equal(n, BURST_CONCURRENCY);
      assert.deepEqual([...new Set(report.otherStatuses)], [status]);
    }
  });

  test('records the refusal code of the first 429', async () => {
    let n = 0;
    const report = await runBurst(
      async () => {
        n += 1;
        return n >= 3
          ? { status: 429, body: { code: 'rate-limited', error: 'x' } }
          : { status: 200, body: {} };
      },
      'rep',
      320,
      TOP_OF_MINUTE,
    );
    assert.equal(report.firstRefusalAt, 3);
    assert.equal(report.refusalCode, 'rate-limited');
  });
});

describe('describePlan', () => {
  test('lists what a confirmed run would send, from the env alone', () => {
    const env = devEnv({
      SIM_REP_TOKEN: 'secret-rep-token',
      SIM_REP_CLUB_ID: 'c',
      SIM_EXPECT_DEPLOYED: '42',
    });
    const lines = describePlan(assertDevTarget(env), env);
    assert.match(lines[0], new RegExp(DEV_URL.replace(/\./g, '\\.')));
    assert.match(lines.join('\n'), /GET \/tenant/);
    assert.match(lines.join('\n'), /step 1: MANUAL/);
    assert.match(lines.join('\n'), /step 4: up to 320 GET \/me/);
    assert.match(lines.join('\n'), /declared deployed: #42/);
    assert.ok(!lines.join('\n').includes('secret-rep-token'), 'no token is printed');
  });
});

describe('runSimulation', () => {
  const fullEnv = devEnv({
    SIM_REP_TOKEN: 'rep',
    SIM_REP_CLUB_ID: 'dest-cc',
    SIM_ADMIN_TOKEN: 'admin',
    SIM_SIGNUP_TOKEN: 'signup-tok',
    SIM_PENDING_CLUB_ID: 'sim-cc',
    SIM_EXPIRED_REG_TOKEN: 'old-tok',
    SIM_EXPIRED_REG_CLUB_ID: 'dest-cc',
    SIM_BURST: '60',
  });

  function fakeApi(hardened: boolean): { http: SimHttp; calls: SimRequest[] } {
    const calls: SimRequest[] = [];
    let meCount = 0;
    const http: SimHttp = async (req) => {
      calls.push(req);
      const path = req.path.split('?')[0];
      if (path === '/tenant') return { status: 200, body: { tenant: 'dolphins' } };
      if (path === '/admin/club-signups')
        return hardened
          ? {
              status: 200,
              body: [
                {
                  clubId: 'sim-cc',
                  clubName: 'Sim CC',
                  district: 'North',
                  repName: 'R',
                  repEmail: 'r@example.invalid',
                  status: 'pending',
                },
              ],
            }
          : { status: 404, body: { error: 'not found' } };
      if (path === '/club-signup')
        return { status: 200, body: { clubId: 'sim-cc', replayed: true, status: 'pending' } };
      if (path === '/clubs') return { status: 200, body: [{ id: 'dest-cc' }] };
      if (path === '/clubs/dest-cc/players')
        return {
          status: 200,
          body: [hardened ? { naturalKey: 'p1' } : { naturalKey: 'p1', idNumber: '9001015800085' }],
        };
      if (path === '/clubs/dest-cc/clearances')
        return {
          status: 200,
          body: {
            incoming: [],
            outbound: [
              ...(hardened
                ? [REG_ORIGIN_ROW, REP_ORIGIN_ROW]
                : [{ id: 'c1', status: 'pending', playerName: 'P', fromClubName: 'Src' }]),
            ],
          },
        };
      if (path === '/me') {
        meCount += 1;
        return hardened && meCount > 30
          ? { status: 429, body: { error: 'slow down', code: 'rate-limited' } }
          : { status: 200, body: {} };
      }
      if (path === '/register/dest-cc')
        return hardened
          ? { status: 410, body: { code: 'link_expired', error: 'expired' } }
          : { status: 200, body: { clubId: 'dest-cc' } };
      return { status: 404, body: null };
    };
    return { http, calls };
  }

  test('a stage without the hardening PRs reports SKIP with each PR, and never POSTs', async () => {
    const { http, calls } = fakeApi(false);
    const rows = await runSimulation(fullEnv, http, TOP_OF_MINUTE);
    assert.deepEqual(
      rows.map((r) => r.outcome),
      ['SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP'],
    );
    assert.equal(calls[0].path, '/tenant', 'the stage is confirmed before anything else');
    for (const [i, pr] of ['#41', '#42', '#42', '#42', '#43'].entries())
      assert.match(rows[i].detail, new RegExp(pr));
    assert.equal(
      calls.filter((c) => c.method !== 'GET').length,
      0,
      'without the pending queue the signup POST would create a live club',
    );
    assert.equal(calls.filter((c) => c.path === '/me').length, 60);
    assert.equal(exitCodeFor(rows), 0);
  });

  test('a local stage sends no burst and marks the throttle row MANUAL', async () => {
    const { http, calls } = fakeApi(true);
    const local = {
      ...fullEnv,
      SIM_STAGE: 'local',
      SIM_API_URL: 'http://localhost:3333',
      SIM_API_ID: undefined,
    };
    const rows = await runSimulation(local, http, TOP_OF_MINUTE);
    assert.deepEqual(
      rows.map((r) => r.outcome),
      ['PASS', 'PASS', 'PASS', 'MANUAL', 'PASS'],
    );
    assert.match(rows[3].detail, /check this row on dev/);
    assert.equal(calls.filter((c) => c.path === '/me').length, 0);
  });

  test('a hardened stage passes every row; the only POST is the signup replay', async () => {
    const { http, calls } = fakeApi(true);
    const rows = await runSimulation(fullEnv, http, TOP_OF_MINUTE);
    assert.deepEqual(
      rows.map((r) => r.outcome),
      ['PASS', 'PASS', 'PASS', 'PASS', 'PASS'],
    );
    const posts = calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, '/club-signup?t=signup-tok');
    assert.deepEqual(posts[0].body, {
      token: 'signup-tok',
      clubName: 'Sim CC',
      district: 'North',
      repName: 'R',
      repEmail: 'r@example.invalid',
    });
    // The burst stops at the first refusal (waves of 4: 32 sent, the 31st refused).
    assert.equal(calls.filter((c) => c.path === '/me').length, 32);
    assert.match(rows[3].detail, /rate-limited/);
    assert.match(rows[3].detail, /after 31 requests/);
  });

  test('a hardened stage that still leaks fails the row', async () => {
    const { http } = fakeApi(true);
    const leaky: SimHttp = async (req) =>
      req.path === '/clubs/dest-cc/clearances'
        ? {
            status: 200,
            body: { outbound: [{ status: 'pending', redacted: true, idNumber: '9001015800085' }] },
          }
        : http(req);
    const rows = await runSimulation(fullEnv, leaky, TOP_OF_MINUTE);
    assert.equal(rows[2].outcome, 'FAIL');
    assert.equal(exitCodeFor(rows), 1);
  });

  test('without seeded accounts or links every row asks for them; only the preflight is sent', async () => {
    const calls: SimRequest[] = [];
    const rows = await runSimulation(devEnv(), async (req) => {
      calls.push(req);
      return { status: 200, body: { tenant: 'dolphins' } };
    });
    assert.deepEqual(
      rows.map((r) => r.outcome),
      ['MANUAL', 'MANUAL', 'MANUAL', 'MANUAL', 'MANUAL'],
    );
    assert.deepEqual(calls, [{ method: 'GET', path: '/tenant' }]);
  });

  test('a server that does not confirm the dev stage stops the run before any other request', async () => {
    const calls: SimRequest[] = [];
    await assert.rejects(
      runSimulation(
        fullEnv,
        async (req) => {
          calls.push(req);
          return { status: 404, body: { error: 'tenant not found' } };
        },
        TOP_OF_MINUTE,
      ),
      (err: unknown) => err instanceof SimulationGuardError,
    );
    assert.equal(calls.length, 1);
  });

  test('with every PR declared, the stage without them FAILs instead of SKIPping', async () => {
    const { http } = fakeApi(false);
    const rows = await runSimulation(
      { ...fullEnv, SIM_EXPECT_DEPLOYED: '41,42,43' },
      http,
      TOP_OF_MINUTE,
    );
    assert.deepEqual(
      rows.map((r) => r.outcome),
      ['FAIL', 'FAIL', 'FAIL', 'FAIL', 'FAIL'],
    );
  });

  test('the redacted clearance projection makes an ID number on the roster list a FAIL', async () => {
    const { http } = fakeApi(true);
    const regressed: SimHttp = async (req) =>
      req.path === '/clubs/dest-cc/players'
        ? { status: 200, body: [{ naturalKey: 'p1', idNumber: '9001015800085' }] }
        : http(req);
    const rows = await runSimulation(fullEnv, regressed, TOP_OF_MINUTE);
    assert.equal(rows[1].outcome, 'FAIL');
  });

  test('the redacted clearance projection makes a missing 429 a FAIL, even with no players', async () => {
    const { http } = fakeApi(true);
    const noLimiter: SimHttp = async (req) => {
      if (req.path === '/clubs/dest-cc/players') return { status: 200, body: [] };
      if (req.path === '/me') return { status: 200, body: {} };
      return http(req);
    };
    const rows = await runSimulation(fullEnv, noLimiter, TOP_OF_MINUTE);
    assert.equal(rows[1].outcome, 'MANUAL');
    assert.equal(rows[3].outcome, 'FAIL');
  });
});

describe('main', () => {
  const noFetch = (async () => {
    throw new Error('no request may be sent');
  }) as unknown as typeof fetch;

  test('without --confirm it prints the plan, sends nothing and exits 0', async () => {
    const out: string[] = [];
    assert.equal(await main([], devEnv({ SIM_REP_TOKEN: 'r' }), noFetch, (l) => out.push(l)), 0);
    assert.match(out.join('\n'), /PLAN ONLY, nothing sent/);
    assert.match(out.join('\n'), /--confirm/);
  });

  test('the guard refuses before the confirm flag matters (exit 2, nothing sent)', async () => {
    const env = devEnv({ SIM_STAGE: 'prod' });
    assert.equal(await main(['--confirm'], env, noFetch, () => {}), 2);
    assert.equal(await main([], env, noFetch, () => {}), 2);
  });

  test('with --confirm a server that does not confirm the stage exits 2 after one request', async () => {
    const urls: string[] = [];
    const fake = (async (url: string) => {
      urls.push(url);
      return new Response('{"error":"tenant not found"}', { status: 404 });
    }) as unknown as typeof fetch;
    assert.equal(await main(['--confirm'], devEnv(), fake, () => {}), 2);
    assert.deepEqual(urls, [`${DEV_URL}/tenant`]);
  });
});
