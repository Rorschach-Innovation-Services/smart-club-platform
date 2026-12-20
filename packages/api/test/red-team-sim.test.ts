/**
 * Tests for scripts/red-team-sim.ts: the dev-only stage guard, each judge, the result table and
 * whole runs against a fake API. Nothing here talks to a network or a table.
 * Run with the API package's test runner (tsx --test).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  SimulationGuardError,
  assertDevTarget,
  burstSize,
  createHttp,
  exitCodeFor,
  formatResultTable,
  judgeClearanceOracle,
  judgeExpiredRegLink,
  judgeRosterProjection,
  judgeSignupPending,
  judgeThrottle,
  rosterProjectionDeployed,
  runSimulation,
  type SimHttp,
  type SimRequest,
  type SimResponse,
  type SimResult,
} from '../scripts/red-team-sim.js';

const DEV_URL = 'https://abc123def4.execute-api.af-south-1.amazonaws.com';
const devEnv = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  SIM_STAGE: 'dev',
  SIM_API_URL: DEV_URL,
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
      assertDevTarget(devEnv({ SIM_STAGE: 'local', SIM_API_URL: 'http://localhost:3001' })).stage,
      'local',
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
    ['any other host', { SIM_API_URL: 'https://example.com' }, /only an execute-api/],
    [
      'plain http execute-api',
      { SIM_API_URL: DEV_URL.replace('https', 'http') },
      /only an execute-api/,
    ],
    [
      'a look-alike execute-api host',
      { SIM_API_URL: 'https://abc.execute-api.af-south-1.amazonaws.com.evil.io' },
      /only an execute-api/,
    ],
    ['local stage on a remote URL', { SIM_STAGE: 'local' }, /must point at localhost/],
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
      judgeClearanceOracle(
        ok({ outbound: [{ id: 'c1', status: 'pending', redacted: true, idNumberTail: '1234' }] }),
      ).outcome,
      'PASS',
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
              hardened
                ? { id: 'c1', status: 'pending', redacted: true }
                : { id: 'c1', status: 'pending', playerName: 'P', fromClubName: 'Src' },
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
    const rows = await runSimulation(fullEnv, http);
    assert.deepEqual(
      rows.map((r) => r.outcome),
      ['SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP'],
    );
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

  test('a hardened stage passes every row; the only POST is the signup replay', async () => {
    const { http, calls } = fakeApi(true);
    const rows = await runSimulation(fullEnv, http);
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
    // The burst stops at the first refusal (batches of 20: 40 sent, the 31st refused).
    assert.equal(calls.filter((c) => c.path === '/me').length, 40);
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
    const rows = await runSimulation(fullEnv, leaky);
    assert.equal(rows[2].outcome, 'FAIL');
    assert.equal(exitCodeFor(rows), 1);
  });

  test('without seeded accounts or links every row asks for them and nothing is sent', async () => {
    const calls: SimRequest[] = [];
    const rows = await runSimulation(devEnv(), async (req) => {
      calls.push(req);
      return { status: 200, body: null };
    });
    assert.deepEqual(
      rows.map((r) => r.outcome),
      ['MANUAL', 'MANUAL', 'MANUAL', 'MANUAL', 'MANUAL'],
    );
    assert.equal(calls.length, 0);
  });
});
