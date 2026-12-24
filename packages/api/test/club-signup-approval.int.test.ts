/**
 * Club self-signup approval (security plan Task 1.2) through the REAL Hono app on an
 * in-process dynalite: a signup files a PENDING row and a login with no membership; the
 * PreTokenGen trigger stamps the email proof; an admin of the SAME tenant approves (club +
 * rep membership written once) or rejects (login removed). Also: link expiry (new and legacy
 * tokens), the token in the POST body, and the Turnstile check. Run with tsx --test.
 */
import { test, before, after, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createHash } from 'node:crypto';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubSignupApprovalTest';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';
delete process.env.TURNSTILE_SECRET_KEY;

const T = 'approvaltenant';
const OTHER = 'othertenant';

const devAuth = (sub: string, email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub, email, memberships })).toString('base64');
const ADMIN = devAuth('sub-admin', 'admin@approval.test', [
  { tenantId: T, role: 'admin', clubIds: [] },
]);
const OTHER_ADMIN = devAuth('sub-other-admin', 'admin@other.test', [
  { tenantId: OTHER, role: 'admin', clubIds: [] },
]);
const A_REP = devAuth('sub-some-rep', 'rep@approval.test', [
  { tenantId: T, role: 'rep', clubIds: ['some-club'] },
]);

/** LOCAL_AUTH's deterministic sub for an email (cognito-users.localSub). */
const subFor = (email: string) =>
  `local-${createHash('sha1').update(email.trim().toLowerCase()).digest('hex')}`;

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let preTokenGen: (typeof import('../src/pre-token-gen.js'))['handler'];
let turnstile: typeof import('../src/turnstile.js');
let metrics: typeof import('../src/metrics.js');
let token: string;

const call = (method: string, path: string, opts: { auth?: string | null; tenant?: string } = {}) =>
  app.request(path, {
    method,
    headers: {
      'x-tenant': opts.tenant ?? T,
      ...(opts.auth === null ? {} : { 'x-dev-auth': opts.auth ?? ADMIN }),
      'content-type': 'application/json',
    },
  });

/** The public form's POST: token in the body, as the current SPA sends it. */
const submit = (body: Record<string, unknown>, t = token) =>
  app.request('/club-signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: t, ...body }),
  });

const form = (n: string, over: Record<string, unknown> = {}) => ({
  clubName: `${n} CC`,
  district: 'KCCD',
  repName: `${n} Rep`,
  repEmail: `rep@${n.toLowerCase()}.test`,
  repCell: '083 555 0001',
  ...over,
});

/** Run the real PreTokenGen trigger for a sub; returns the `memberships` claim it stamps. */
async function mintToken(sub: string): Promise<unknown[]> {
  const event = {
    request: { userAttributes: { sub } },
    response: {},
  } as unknown as Parameters<typeof preTokenGen>[0];
  const out = (await preTokenGen(event, {} as never, () => {})) as {
    response: { claimsOverrideDetails: { claimsToAddOrOverride: { memberships: string } } };
  };
  return JSON.parse(out.response.claimsOverrideDetails.claimsToAddOrOverride.memberships);
}

const approve = (clubId: string, auth = ADMIN, tenant = T) =>
  call('POST', `/admin/club-signups/${clubId}/approve`, { auth, tenant });
const reject = (clubId: string, auth = ADMIN, tenant = T) =>
  call('POST', `/admin/club-signups/${clubId}/reject`, { auth, tenant });

type QueueRow = { clubId: string; emailConfirmed: boolean; repEmail: string; status: string };
const queue = async () => (await (await call('GET', '/admin/club-signups')).json()) as QueueRow[];

/** The club's change entries (its reads, e.g. the rep opening GET /clubs/:id, are audited too). */
const auditActions = async (clubId: string) =>
  (await repo.listAuditForClub(T, clubId, { kind: 'change' })).items.map((e) => e.action);

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  app = (await import('../src/index.js')).app;
  repo = await import('../src/repo.js');
  preTokenGen = (await import('../src/pre-token-gen.js')).handler;
  turnstile = await import('../src/turnstile.js');
  metrics = await import('../src/metrics.js');
  for (const tenant of [T, OTHER]) {
    await repo.putTenantConfig({
      tenant,
      branding: { name: `${tenant} Union`, title: tenant, logoUrl: '', colors: {}, copy: {} },
      submissionDeadline: '2026-12-31',
      knownClubs: [],
      leagues: [],
    });
  }
  const res = await call('POST', '/admin/club-signup-link');
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    clubSignupLink: { token: string; createdAt: string; expiresAt: string };
  };
  token = body.clubSignupLink.token;
  // A new link expires 30 days after it was minted.
  assert.equal(
    Date.parse(body.clubSignupLink.expiresAt) - Date.parse(body.clubSignupLink.createdAt),
    30 * 24 * 3600 * 1000,
  );
  assert.equal(
    (await repo.getToken(token))?.expiresAt,
    Math.floor(Date.parse(body.clubSignupLink.expiresAt) / 1000),
    'the TOKEN# item carries the expiry in epoch seconds (the table TTL attribute)',
  );
});

after(async () => {
  turnstile.setTurnstileFetchForTests(null);
  metrics.setMetricSinkForTests(null);
  await stopDynalite(ddb);
});

describe('signup → pending → approve', () => {
  test('the signup is pending, grants nothing, and approval grants the rep their club', async () => {
    const email = 'rep@alpha.test';
    const sub = subFor(email);
    const res = await submit(form('Alpha'));
    assert.equal(res.status, 202, await res.clone().text());
    assert.deepEqual(await res.json(), {
      clubId: 'alpha-cc',
      clubName: 'Alpha CC',
      email,
      status: 'pending',
    });

    // Pending: no club, no membership, empty claims, and no data access.
    assert.equal(await repo.getClub(T, 'alpha-cc'), null, 'no club until approval');
    assert.equal(await repo.getUser(sub), null, 'no USER# record until approval');
    const pendingRep = devAuth(sub, email, []);
    assert.equal((await call('GET', '/clubs', { auth: pendingRep })).status, 403);
    assert.equal((await call('GET', '/clubs/alpha-cc', { auth: pendingRep })).status, 403);
    assert.deepEqual(await queue().then((q) => q.find((r) => r.clubId === 'alpha-cc')), {
      clubId: 'alpha-cc',
      clubName: 'Alpha CC',
      district: 'KCCD',
      repName: 'Alpha Rep',
      repEmail: email,
      repCell: '0835550001',
      submittedAt: (await repo.getPendingSignup(T, 'alpha-cc'))!.submittedAt,
      emailConfirmed: false,
      status: 'pending',
    });
    assert.deepEqual(await auditActions('alpha-cc'), ['club.signup']);

    // Approve waits for the email proof.
    const early = await approve('alpha-cc');
    assert.equal(early.status, 409);
    assert.equal(((await early.json()) as { code: string }).code, 'email_unconfirmed');
    assert.equal(await repo.getClub(T, 'alpha-cc'), null);

    // The rep's first sign-in (a token mint) proves the address; the claims are still [].
    assert.deepEqual(await mintToken(sub), []);
    assert.equal(
      (await queue()).find((r) => r.clubId === 'alpha-cc')?.emailConfirmed,
      true,
      'the queue shows the email as confirmed',
    );

    const ok = await approve('alpha-cc');
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.deepEqual(await ok.json(), { clubId: 'alpha-cc', status: 'approved' });

    const club = await repo.getClub(T, 'alpha-cc');
    assert.equal(club?.name, 'Alpha CC');
    assert.equal(club?.onboardedVia, 'self-signup');
    assert.equal(club?.signupApprovedBy, 'admin@approval.test');
    assert.equal((club?.exco as { chair?: { email?: string } }).chair?.email, email);

    const claims = await mintToken(sub);
    assert.deepEqual(
      claims.map((m) => ({ ...(m as object), invitedAt: undefined })),
      [
        {
          tenantId: T,
          role: 'rep',
          clubIds: ['alpha-cc'],
          invitedBy: 'self-signup',
          invitedAt: undefined,
        },
      ],
    );
    const rep = devAuth(sub, email, claims);
    assert.equal((await call('GET', '/clubs/alpha-cc', { auth: rep })).status, 200);

    // Decided: off the queue, contact details gone from the row, one approve entry.
    assert.equal(
      (await queue()).some((r) => r.clubId === 'alpha-cc'),
      false,
    );
    const row = await repo.getPendingSignup(T, 'alpha-cc');
    assert.equal(row?.status, 'approved');
    assert.equal(row?.repEmail, undefined, 'the tombstone keeps no contact details');
    assert.equal(typeof row?.expiresAt, 'number', 'the tombstone expires');
    assert.deepEqual(await auditActions('alpha-cc'), ['club.signup-approve', 'club.signup']);
  });

  test('a second approve is a replay: one club, one membership, one audit entry', async () => {
    const sub = subFor('rep@bravo.test');
    assert.equal((await submit(form('Bravo'))).status, 202);
    await mintToken(sub);
    assert.equal((await approve('bravo-cc')).status, 200);
    const again = await approve('bravo-cc');
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), {
      clubId: 'bravo-cc',
      status: 'approved',
      replayed: true,
    });
    assert.deepEqual((await repo.getUser(sub))?.memberships[0].clubIds, ['bravo-cc']);
    assert.deepEqual(await auditActions('bravo-cc'), ['club.signup-approve', 'club.signup']);
  });

  test('two approves at once (a double click) write the club once', async () => {
    const sub = subFor('rep@charlie.test');
    assert.equal((await submit(form('Charlie'))).status, 202);
    await mintToken(sub);
    const [a, b] = await Promise.all([approve('charlie-cc'), approve('charlie-cc')]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    const bodies = (await Promise.all([a.json(), b.json()])) as Array<{ replayed?: boolean }>;
    assert.equal(bodies.filter((x) => !x.replayed).length, 1, 'exactly one request created it');
    assert.deepEqual((await repo.getUser(sub))?.memberships[0].clubIds, ['charlie-cc']);
    assert.deepEqual(await auditActions('charlie-cc'), ['club.signup-approve', 'club.signup']);
  });

  test('a resubmit of a pending signup is a replay, and a different email gets name_taken', async () => {
    assert.equal((await submit(form('Delta'))).status, 202);
    const again = await submit(form('Delta'));
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), {
      clubId: 'delta-cc',
      replayed: true,
      status: 'pending',
    });
    const other = await submit(form('Delta', { repEmail: 'someone@else.test' }));
    assert.equal(other.status, 409);
    assert.equal(((await other.json()) as { code: string }).code, 'name_taken');
    assert.equal(await repo.getUser(subFor('someone@else.test')), null);
  });
});

describe('reject', () => {
  test('reject writes no club, removes the login, records an entry, and repeats as a replay', async () => {
    const sub = subFor('rep@echo.test');
    assert.equal((await submit(form('Echo'))).status, 202);
    assert.equal((await repo.listSignupPointers(sub)).length, 1);

    const res = await reject('echo-cc');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { clubId: 'echo-cc', status: 'rejected' });
    assert.equal(await repo.getClub(T, 'echo-cc'), null);
    assert.equal(await repo.getUser(sub), null);
    assert.deepEqual(await repo.listSignupPointers(sub), [], 'the login pointer is gone');
    assert.equal(
      (await queue()).some((r) => r.clubId === 'echo-cc'),
      false,
    );
    const row = await repo.getPendingSignup(T, 'echo-cc');
    assert.equal(row?.status, 'rejected');
    assert.equal(row?.repName, undefined, 'the tombstone keeps no contact details');
    assert.deepEqual(await auditActions('echo-cc'), ['club.signup-reject', 'club.signup']);

    const again = await reject('echo-cc');
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { replayed?: boolean }).replayed, true);
    assert.deepEqual(await auditActions('echo-cc'), ['club.signup-reject', 'club.signup']);

    const late = await approve('echo-cc');
    assert.equal(late.status, 409);
    assert.equal(((await late.json()) as { code: string }).code, 'signup_rejected');

    // A rejected name is free again.
    assert.equal((await submit(form('Echo', { repEmail: 'new@echo.test' }))).status, 202);
  });

  test('an approved signup cannot be rejected', async () => {
    assert.equal((await submit(form('Foxtrot'))).status, 202);
    await mintToken(subFor('rep@foxtrot.test'));
    assert.equal((await approve('foxtrot-cc')).status, 200);
    const res = await reject('foxtrot-cc');
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code: string }).code, 'signup_approved');
    assert.ok(await repo.getClub(T, 'foxtrot-cc'));
  });

  test('rejecting keeps a login the rep already had', async () => {
    const email = 'existing@golf.test';
    const sub = subFor(email);
    await repo.putUser({
      sub,
      email,
      memberships: [{ tenantId: OTHER, role: 'rep', clubIds: ['x'] }],
      onboardingSeen: {},
    });
    assert.equal((await submit(form('Golf', { repEmail: email }))).status, 202);
    assert.equal((await reject('golf-cc')).status, 200);
    assert.deepEqual((await repo.getUser(sub))?.memberships, [
      { tenantId: OTHER, role: 'rep', clubIds: ['x'] },
    ]);
  });
});

describe('who may decide', () => {
  test('an admin of another tenant cannot see or decide this tenant’s signups', async () => {
    assert.equal((await submit(form('Hotel'))).status, 202);
    await mintToken(subFor('rep@hotel.test'));
    // Their own tenant: the signup does not exist there.
    assert.equal((await approve('hotel-cc', OTHER_ADMIN, OTHER)).status, 404);
    assert.equal((await reject('hotel-cc', OTHER_ADMIN, OTHER)).status, 404);
    const theirs = await call('GET', '/admin/club-signups', { auth: OTHER_ADMIN, tenant: OTHER });
    assert.deepEqual(await theirs.json(), []);
    // This tenant: they hold no membership in it.
    assert.equal((await approve('hotel-cc', OTHER_ADMIN, T)).status, 403);
    assert.equal((await reject('hotel-cc', OTHER_ADMIN, T)).status, 403);
    assert.equal(
      (await call('GET', '/admin/club-signups', { auth: OTHER_ADMIN, tenant: T })).status,
      403,
    );
    assert.equal(await repo.getClub(T, 'hotel-cc'), null);
    assert.equal((await repo.getPendingSignup(T, 'hotel-cc'))?.status, 'pending');
  });

  test('a club rep is forbidden (403)', async () => {
    assert.equal((await call('GET', '/admin/club-signups', { auth: A_REP })).status, 403);
    assert.equal((await approve('hotel-cc', A_REP)).status, 403);
    assert.equal((await reject('hotel-cc', A_REP)).status, 403);
  });

  test('an unauthenticated caller is refused (401)', async () => {
    assert.equal((await call('GET', '/admin/club-signups', { auth: null })).status, 401);
    assert.equal(
      (await call('POST', '/admin/club-signups/hotel-cc/approve', { auth: null })).status,
      401,
    );
    assert.equal(
      (await call('POST', '/admin/club-signups/hotel-cc/reject', { auth: null })).status,
      401,
    );
    assert.equal((await repo.getPendingSignup(T, 'hotel-cc'))?.status, 'pending');
  });

  test('an unknown signup is a 404', async () => {
    assert.equal((await approve('no-such-cc')).status, 404);
    assert.equal((await reject('no-such-cc')).status, 404);
  });
});

describe('link expiry', () => {
  const DAY = 24 * 3600 * 1000;
  const lines: string[] = [];
  beforeEach(() => {
    lines.length = 0;
    metrics.setMetricSinkForTests((l) => lines.push(l));
  });
  const counted = (name: string) => lines.filter((l) => l.includes(`"${name}"`)).length;

  /** Install a club-signup token as the tenant's live link. */
  async function plant(t: string, createdAt: string | undefined, expiresAt?: number) {
    if (createdAt === undefined) {
      // A token with no createdAt at all (never written by the app; the metric's case).
      await repo.putSignupToken(t, T, '', expiresAt);
    } else {
      await repo.putSignupToken(t, T, createdAt, expiresAt);
    }
    await repo.updateClubSignupLink(T, { token: t, createdAt: createdAt ?? '' });
  }

  after(async () => {
    // Restore the suite's live link.
    await repo.updateClubSignupLink(T, { token, createdAt: new Date().toISOString() });
  });

  test('a token past its expiresAt is refused (410) on GET and POST', async () => {
    await plant('expired-tok', new Date(Date.now() - 40 * DAY).toISOString(), 1);
    const get = await app.request('/club-signup?t=expired-tok');
    assert.equal(get.status, 410);
    assert.equal(((await get.json()) as { code: string }).code, 'link_expired');
    assert.equal((await submit(form('India'), 'expired-tok')).status, 410);
    assert.equal(await repo.getPendingSignup(T, 'india-cc'), null);
    assert.ok(counted('SignupLinkExpired') >= 1);
  });

  test('a legacy token (no expiresAt) older than 30 days is refused', async () => {
    await plant('legacy-old', new Date(Date.now() - 31 * DAY).toISOString());
    assert.equal((await app.request('/club-signup?t=legacy-old')).status, 410);
  });

  test('a legacy token (no expiresAt) younger than 30 days still works', async () => {
    await plant('legacy-new', new Date(Date.now() - 5 * DAY).toISOString());
    assert.equal((await app.request('/club-signup?t=legacy-new')).status, 200);
    assert.equal(counted('SignupLinkWithoutExpiry'), 0, 'createdAt gives it an expiry');
  });

  test('a token with no expiry at all still works and is counted', async () => {
    await plant('no-expiry', undefined);
    assert.equal((await app.request('/club-signup?t=no-expiry')).status, 200);
    assert.ok(counted('SignupLinkWithoutExpiry') >= 1);
  });

  test('the query string still carries the token for an older page', async () => {
    await plant('query-tok', new Date().toISOString());
    const res = await app.request('/club-signup?t=query-tok', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(form('Juliet')),
    });
    assert.equal(res.status, 202);
  });
});

describe('Turnstile', () => {
  const lines: string[] = [];
  let answer: () => Promise<Response>;
  let posted: URLSearchParams | undefined;
  before(() => {
    process.env.TURNSTILE_SECRET_KEY = 'test-secret';
    metrics.setMetricSinkForTests((l) => lines.push(l));
    turnstile.setTurnstileFetchForTests((async (_url: unknown, init?: { body?: unknown }) => {
      posted = init?.body as URLSearchParams;
      return answer();
    }) as never);
  });
  after(() => {
    delete process.env.TURNSTILE_SECRET_KEY;
    turnstile.setTurnstileFetchForTests(null);
  });
  const reply = (body: unknown) => async () => new Response(JSON.stringify(body));

  test('a failed check is a 403 and files nothing', async () => {
    answer = reply({ success: false, 'error-codes': ['invalid-input-response'] });
    const res = await submit({ ...form('Kilo'), turnstileToken: 'bad' });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { code: string }).code, 'bot_check_failed');
    assert.equal(posted?.get('secret'), 'test-secret');
    assert.equal(posted?.get('response'), 'bad');
    assert.equal(await repo.getPendingSignup(T, 'kilo-cc'), null);
    assert.deepEqual(await repo.listSignupPointers(subFor('rep@kilo.test')), []);
    assert.ok(lines.some((l) => l.includes('"TurnstileFailed"')));
  });

  test('a missing token is a 403 without calling Cloudflare', async () => {
    posted = undefined;
    const res = await submit(form('Lima'));
    assert.equal(res.status, 403);
    assert.equal(posted, undefined);
  });

  test('a token solved on another form is refused', async () => {
    answer = reply({ success: true, action: 'player-registration' });
    assert.equal((await submit({ ...form('Mike'), turnstileToken: 'ok' })).status, 403);
  });

  test('Cloudflare unreachable fails OPEN: the signup files, counted for the alarm', async () => {
    lines.length = 0;
    answer = async () => {
      throw new TypeError('fetch failed');
    };
    const res = await submit({ ...form('November'), turnstileToken: 'ok' });
    assert.equal(res.status, 202, 'owner decision: an outage must not lock the forms');
    assert.ok(lines.some((l) => l.includes('"TurnstileFailedOpen"')));
    assert.ok(!lines.some((l) => l.includes('"TurnstileFailed"')), 'not counted as a failure');
  });

  test('a passed check files the signup', async () => {
    answer = reply({ success: true, action: 'club-signup' });
    assert.equal((await submit({ ...form('Oscar'), turnstileToken: 'ok' })).status, 202);
  });

  test('with no secret configured the check passes and is counted', async () => {
    delete process.env.TURNSTILE_SECRET_KEY;
    lines.length = 0;
    assert.equal((await submit(form('Papa'))).status, 202);
    assert.ok(lines.some((l) => l.includes('"TurnstileUnconfigured"')));
    process.env.TURNSTILE_SECRET_KEY = 'test-secret';
  });
});

describe('queue cap, 72 h expiry and the daily link cap', () => {
  const HOUR = 3600 * 1000;
  const lines: string[] = [];
  beforeEach(() => {
    lines.length = 0;
    metrics.setMetricSinkForTests((l) => lines.push(l));
  });
  after(() => metrics.setMetricSinkForTests(null));
  const records = (name: string) =>
    lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => name in r);

  /** A tenant of its own with a live link, so caps and sweeps touch nothing else. */
  async function makeTenant(tenant: string): Promise<{ admin: string; link: string }> {
    await repo.putTenantConfig({
      tenant,
      branding: { name: `${tenant} Union`, title: tenant, logoUrl: '', colors: {}, copy: {} },
      submissionDeadline: '2026-12-31',
      knownClubs: [],
      leagues: [],
    });
    const admin = devAuth(`sub-admin-${tenant}`, `admin@${tenant}.test`, [
      { tenantId: tenant, role: 'admin', clubIds: [] },
    ]);
    const res = await call('POST', '/admin/club-signup-link', { auth: admin, tenant });
    assert.equal(res.status, 200);
    const link = ((await res.json()) as { clubSignupLink: { token: string } }).clubSignupLink.token;
    return { admin, link };
  }

  /** File a signup row straight into the table (bypassing the route's caps). */
  const plantSignup = (
    tenant: string,
    n: string,
    over: Partial<import('../src/types.js').PendingClubSignup> = {},
  ) =>
    repo.createPendingSignup({
      tenant,
      clubId: `${n}-cc`,
      status: 'pending',
      sub: subFor(`rep@${n}.test`),
      clubName: `${n} CC`,
      district: 'KCCD',
      repName: `${n} Rep`,
      repEmail: `rep@${n}.test`,
      submittedAt: new Date().toISOString(),
      createdBySignup: true,
      ...over,
    });

  async function rawItem(key: { pk: string; sk: string }) {
    const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
    const { DynamoDBDocumentClient, GetCommand } = await import('@aws-sdk/lib-dynamodb');
    const raw = DynamoDBDocumentClient.from(
      new DynamoDBClient({ endpoint: process.env.DYNAMO_ENDPOINT, region: 'localhost' }),
    );
    return (await raw.send(new GetCommand({ TableName: TABLE, Key: key, ConsistentRead: true })))
      .Item;
  }

  test('the signup records that it created the login', async () => {
    const { link } = await makeTenant('capcreated');
    assert.equal((await submit(form('Made'), link)).status, 202);
    assert.equal((await repo.getPendingSignup('capcreated', 'made-cc'))?.createdBySignup, true);
  });

  test('unproven signups do not count toward the queue cap; proven ones do', async () => {
    const { link } = await makeTenant('capproof');
    for (let i = 0; i < 50; i++) await plantSignup('capproof', `junk${i}`);
    const filed = await submit(form('Real'), link);
    assert.equal(filed.status, 202, '50 unproven signups do not lock the queue');
    assert.equal(records('ClubSignupQueueDepth').at(-1)?.ClubSignupQueueDepth, 0);

    const at = new Date().toISOString();
    for (let i = 0; i < 50; i++) await plantSignup('capproof', `proven${i}`, { emailProvenAt: at });
    const full = await submit(form('Late'), link);
    assert.equal(full.status, 429, '50 email-proven signups fill the queue');
    assert.match(((await full.json()) as { error: string }).error, /too many club signups/);
    assert.equal(await repo.getPendingSignup('capproof', 'late-cc'), null, 'nothing filed');
    assert.equal(records('ClubSignupQueueDepth').at(-1)?.ClubSignupQueueDepth, 50);
  });

  test('an unproven signup carries the backstop TTL until the email is proven', async () => {
    const { link } = await makeTenant('capttl');
    const keys = await import('../src/keys.js');
    const email = 'rep@ttl.test';
    const sub = subFor(email);
    assert.equal((await submit(form('Ttl'), link)).status, 202);
    const row = await repo.getPendingSignup('capttl', 'ttl-cc');
    const want = Math.floor(Date.parse(row!.submittedAt) / 1000) + 72 * 3600 + 7 * 24 * 3600;
    assert.equal(row?.expiresAt, want, '72 h expiry plus a week of grace');
    assert.equal((await rawItem(keys.signupSubKey(sub, 'capttl', 'ttl-cc')))?.expiresAt, want);

    await mintToken(sub);
    const proven = await repo.getPendingSignup('capttl', 'ttl-cc');
    assert.ok(proven?.emailProvenAt);
    assert.equal(proven?.expiresAt, undefined, 'a proven signup does not expire');
    assert.equal(
      (await rawItem(keys.signupSubKey(sub, 'capttl', 'ttl-cc')))?.expiresAt,
      undefined,
      'nor does its pointer',
    );
  });

  test('a signup past 72 h can no longer be proven', async () => {
    const old = new Date(Date.now() - 73 * HOUR).toISOString();
    await plantSignup('capstale', 'stale', { submittedAt: old });
    assert.equal(
      await repo.markSignupEmailProven(subFor('rep@stale.test'), new Date().toISOString()),
      0,
    );
    assert.equal((await repo.getPendingSignup('capstale', 'stale-cc'))?.emailProvenAt, undefined);
  });

  test('the next queue read removes expired signups, their pointers and created logins', async () => {
    const { admin } = await makeTenant('capsweep');
    const old = new Date(Date.now() - 73 * HOUR).toISOString();
    await plantSignup('capsweep', 'expired', { submittedAt: old });
    await plantSignup('capsweep', 'legacy', { submittedAt: old, createdBySignup: undefined });
    await plantSignup('capsweep', 'fresh', {
      submittedAt: new Date(Date.now() - 71 * HOUR).toISOString(),
    });
    await plantSignup('capsweep', 'provenold', {
      submittedAt: old,
      emailProvenAt: new Date(Date.now() - 72.5 * HOUR).toISOString(),
    });

    const res = await call('GET', '/admin/club-signups', { auth: admin, tenant: 'capsweep' });
    assert.equal(res.status, 200);
    const ids = ((await res.json()) as QueueRow[]).map((r) => r.clubId).sort();
    assert.deepEqual(ids, ['fresh-cc', 'provenold-cc'], 'only live signups are listed');

    for (const n of ['expired', 'legacy']) {
      assert.equal(await repo.getPendingSignup('capsweep', `${n}-cc`), null, `${n} row removed`);
      assert.deepEqual(await repo.listSignupPointers(subFor(`rep@${n}.test`)), []);
    }
    assert.equal(records('ClubSignupExpired').length, 2);
    // The created login goes; the legacy row's (no createdBySignup) is kept and counted.
    assert.deepEqual(
      records('SignupLoginDeleted').map((r) => r.Why),
      ['expired'],
    );
    assert.deepEqual(
      records('SignupLoginKept').map((r) => [r.Reason, r.Why]),
      [['not-created', 'expired']],
    );
    assert.equal((await approve('expired-cc', admin, 'capsweep')).status, 404);
  });

  test('a new signup sweeps an expired one and may take its club name', async () => {
    const { link } = await makeTenant('capretake');
    const old = new Date(Date.now() - 80 * HOUR).toISOString();
    await plantSignup('capretake', 'retake', { submittedAt: old, repEmail: 'squatter@x.test' });
    const res = await submit(form('Retake', { repEmail: 'owner@retake.test' }), link);
    assert.equal(res.status, 202, await res.clone().text());
    assert.equal(
      (await repo.getPendingSignup('capretake', 'retake-cc'))?.repEmail,
      'owner@retake.test',
    );
  });

  test('reject keeps a login the signup did not create, and counts it', async () => {
    const { admin } = await makeTenant('capkeep');
    await plantSignup('capkeep', 'notmine', { createdBySignup: false });
    assert.equal((await reject('notmine-cc', admin, 'capkeep')).status, 200);
    assert.deepEqual(
      records('SignupLoginKept').map((r) => [r.Reason, r.Why]),
      [['not-created', 'rejected']],
    );
    assert.equal(records('SignupLoginDeleted').length, 0);
  });

  test('reject deletes a login the signup created and nothing else holds', async () => {
    const { admin } = await makeTenant('capdel');
    await plantSignup('capdel', 'mine');
    assert.equal((await reject('mine-cc', admin, 'capdel')).status, 200);
    assert.deepEqual(
      records('SignupLoginDeleted').map((r) => r.Why),
      ['rejected'],
    );
  });

  test('one link files at most 20 signups a day', async () => {
    const { link } = await makeTenant('capdaily');
    const nowIso = new Date().toISOString();
    for (let i = 0; i < 19; i++)
      assert.equal(await repo.bumpSignupTokenDailyCounter(link, nowIso, 20), true, `slot ${i + 1}`);
    assert.equal((await submit(form('Twentieth'), link)).status, 202, 'signup #20 is filed');
    const over = await submit(form('Extra'), link);
    assert.equal(over.status, 429, 'signup #21 hits the daily cap');
    assert.match(((await over.json()) as { error: string }).error, /today/);
    assert.equal(await repo.getPendingSignup('capdaily', 'extra-cc'), null);
    assert.equal(records('ClubSignupDailyCapped').length, 1);
    const tomorrow = new Date(Date.parse(nowIso) + 25 * HOUR).toISOString();
    assert.equal(
      await repo.bumpSignupTokenDailyCounter(link, tomorrow, 20),
      true,
      'the next day the link files again',
    );
  });
});
