/**
 * Player document requests (admin "Request ID document" → `/d/<token>` upload page):
 *   - link tokens: round-trip, expiry, tampering, and domain separation from squad tokens;
 *   - skip rules + status aggregation (minor, no contact, cell-only while the template is
 *     pending), through the real admin route against in-process dynalite (dry-run senders);
 *   - idempotent re-send: the same idempotencyKey never sends twice; a new key extends the
 *     pending request (same id, later expiry) instead of minting another;
 *   - the public GET's terminal states (invalid / expired / completed / player gone);
 *   - completion: the staleness guard (a doc that arrived another way wins), the replaced
 *     object is deleted only AFTER the conditional write, one retry on a version conflict;
 *   - the console PATCH id-doc completes a pending request;
 *   - erasure (player, club, tenant) sweeps DOCREQ#, DOCREQLINK# and the NOTIFY#docreq# ledger.
 *
 * Run with the API package's test runner (tsx --test).
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  dynaliteEnv,
  freePort,
  startDynalite,
  stopDynalite,
  withLocalUploads,
} from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubDocRequestsTest';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const TENANT = 'docreq';
const SECRET = 'local-dev-captains-report-link-secret'; // env.ts LOCAL_AUTH fallback

type Repo = typeof import('../src/repo.js');
type DocReqs = typeof import('../src/doc-requests.js');
type Club = import('../src/types.js').Club;
type PlayerRegistration = import('../src/types.js').PlayerRegistration;
type TenantConfig = import('../src/types.js').TenantConfig;

const devAuth = (email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub: `sub-${email}`, email, memberships })).toString('base64');
const ADMIN = devAuth('admin@union.test', [{ tenantId: TENANT, role: 'admin', clubIds: [] }]);
const REP = devAuth('rep@alpha.test', [{ tenantId: TENANT, role: 'rep', clubIds: ['alpha'] }]);
const headers = (auth: string) => ({
  'x-tenant': TENANT,
  'x-dev-auth': auth,
  'content-type': 'application/json',
});

let ddbServer: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: Repo;
let dr: DocReqs;

const mkClub = (id: string, name: string): Club =>
  ({
    id,
    name,
    district: 'Test District',
    sub: `sub-${id}`,
    chair: 'Chair',
    affiliation: 'complete',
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

let seq = 0;
const mkPlayer = (clubId: string, extra: Partial<PlayerRegistration> = {}): PlayerRegistration => {
  seq++;
  return {
    naturalKey: `nk-${seq}`,
    clubId,
    firstName: `First${seq}`,
    lastName: `Last${seq}`,
    dob: '1994-02-02',
    isMinor: false,
    status: 'active',
    consentAt: '2026-05-01T00:00:00.000Z',
    createdAt: '2026-05-01T00:00:00.000Z',
    ...extra,
  } as PlayerRegistration;
};

const sendRequest = (players: PlayerRegistration[], idempotencyKey: string) =>
  app.request('/admin/doc-requests', {
    method: 'POST',
    headers: headers(ADMIN),
    body: JSON.stringify({
      players: players.map((p) => ({ clubId: p.clubId, naturalKey: p.naturalKey })),
      docKey: 'idDoc',
      idempotencyKey,
    }),
  });

const tokenFor = async (p: PlayerRegistration, e?: number) => {
  const req = await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc');
  assert.ok(req, 'a request exists');
  return dr.signDocRequestLinkToken(
    { t: TENANT, q: req.requestId, e: e ?? Math.floor(Date.parse(req.linkExpiresAt) / 1000) },
    SECRET,
  );
};

before(async () => {
  ddbServer = await startDynalite(DDB_PORT, TABLE);
  ({ app } = await import('../src/index.js'));
  repo = await import('../src/repo.js');
  dr = await import('../src/doc-requests.js');
  await repo.putTenantConfig({
    tenant: TENANT,
    branding: { name: 'Doc Union', title: 'Doc Union', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
  } as unknown as TenantConfig);
  await repo.createClub(TENANT, mkClub('alpha', 'Alpha CC'));
  await repo.createClub(TENANT, mkClub('beta', 'Beta CC'));
});

after(async () => {
  await stopDynalite(ddbServer);
});

describe('link tokens', () => {
  test('round-trip, expiry and tampering', () => {
    const now = Date.parse('2026-11-05T10:00:00Z');
    const e = Math.floor(now / 1000) + 60;
    const tok = dr.signDocRequestLinkToken({ t: 'x', q: 'req-1', e }, 's3cret');
    const ok = dr.verifyDocRequestLinkToken(tok, 's3cret', now);
    assert.deepEqual(ok, { ok: true, payload: { t: 'x', q: 'req-1', e } });
    // Valid AT e, expired after.
    assert.equal(dr.verifyDocRequestLinkToken(tok, 's3cret', e * 1000).ok, true);
    assert.deepEqual(dr.verifyDocRequestLinkToken(tok, 's3cret', e * 1000 + 1000), {
      ok: false,
      reason: 'expired',
    });
    // Wrong secret, tampered payload, extra segment.
    assert.deepEqual(dr.verifyDocRequestLinkToken(tok, 'other', now), {
      ok: false,
      reason: 'invalid',
    });
    const [payload, sig] = tok.split('.');
    const forged = Buffer.from(JSON.stringify({ t: 'x', q: 'req-2', e })).toString('base64url');
    assert.equal(dr.verifyDocRequestLinkToken(`${forged}.${sig}`, 's3cret', now).ok, false);
    assert.equal(dr.verifyDocRequestLinkToken(`${payload}.${sig}.x`, 's3cret', now).ok, false);
  });

  test('a squad-link token with the same payload never verifies (prefix separation)', async () => {
    const { signSquadLinkToken } = await import('../src/squad-requests.js');
    const e = Math.floor(Date.now() / 1000) + 60;
    const squad = signSquadLinkToken({ t: 'x', r: 'm', q: 'req-1', e }, 's3cret');
    assert.equal(dr.verifyDocRequestLinkToken(squad, 's3cret', Date.now()).ok, false);
  });
});

describe('token hygiene', () => {
  test('/d/ and /doc-request-link/ tokens are scrubbed for Sentry', async () => {
    const { scrubReportTokens } = await import('../src/instrument.js');
    assert.equal(scrubReportTokens('https://x.test/d/abc.def?x=1'), 'https://x.test/d/[token]?x=1');
    assert.equal(
      scrubReportTokens('/doc-request-link/abc.def/complete'),
      '/doc-request-link/[token]/complete',
    );
  });
});

describe('skip rules + aggregation', () => {
  const hasCell = (c: string | undefined) => !!c && c.length >= 9;
  test('minor, no contact, cell-only while WhatsApp is unusable', () => {
    assert.equal(
      dr.docRequestSkipReason({ isMinor: true, email: 'a@b.co' }, true, hasCell),
      'skipped_minor',
    );
    assert.equal(dr.docRequestSkipReason({ isMinor: false }, true, hasCell), 'skipped_no_contact');
    assert.equal(
      dr.docRequestSkipReason({ isMinor: false, cell: '0821234567' }, false, hasCell),
      'skipped_whatsapp_unavailable',
    );
    assert.equal(
      dr.docRequestSkipReason({ isMinor: false, cell: '0821234567' }, true, hasCell),
      null,
    );
    assert.equal(
      dr.docRequestSkipReason({ isMinor: false, email: 'a@b.co' }, false, hasCell),
      null,
    );
  });

  test('any sent ⇒ sent; template-gated skip ⇒ whatsapp unavailable; else failed', () => {
    const P = 'template-pending';
    assert.equal(
      dr.aggregateDocRequestStatus(
        [
          { channel: 'email', status: 'sent' },
          { channel: 'whatsapp', status: 'failed' },
        ],
        P,
      ),
      'sent',
    );
    assert.equal(
      dr.aggregateDocRequestStatus(
        [
          { channel: 'email', status: 'skipped' },
          { channel: 'whatsapp', status: 'skipped', error: P },
        ],
        P,
      ),
      'skipped_whatsapp_unavailable',
    );
    assert.equal(
      dr.aggregateDocRequestStatus([{ channel: 'email', status: 'skipped' }], P),
      'skipped_no_contact',
    );
    assert.equal(
      dr.aggregateDocRequestStatus(
        [
          { channel: 'email', status: 'failed' },
          { channel: 'whatsapp', status: 'skipped', error: P },
        ],
        P,
      ),
      'failed',
    );
  });
});

describe('admin send route', () => {
  const reachable = mkPlayer('alpha', { email: 'reach@example.com', cell: '0821234567' });
  const minor = mkPlayer('alpha', { isMinor: true, email: 'kid@example.com' });
  const noContact = mkPlayer('alpha');
  const cellOnly = mkPlayer('alpha', { cell: '0827654321' });

  before(async () => {
    for (const p of [reachable, minor, noContact, cellOnly]) await repo.createPlayer(TENANT, p);
  });

  test('rejects non-admins', async () => {
    const res = await app.request('/admin/doc-requests', {
      method: 'POST',
      headers: headers(REP),
      body: JSON.stringify({ players: [], idempotencyKey: 'abcdefgh1' }),
    });
    assert.equal(res.status, 403);
  });

  test('reports per-player outcomes and creates requests only for the reachable', async () => {
    const res = await sendRequest([reachable, minor, noContact, cellOnly], 'idem-key-0001');
    assert.equal(res.status, 200);
    const { results } = (await res.json()) as {
      results: Array<{ displayName: string; status: string }>;
    };
    // The template is registered, so a cell-only player is reachable over WhatsApp
    // (dry-run in tests reports the send as sent).
    assert.deepEqual(
      results.map((r) => r.status),
      ['sent', 'skipped_minor', 'skipped_no_contact', 'sent'],
    );
    assert.equal(results[0].displayName, `${reachable.firstName} ${reachable.lastName}`);
    assert.ok(!JSON.stringify(results).includes(reachable.naturalKey), 'no natural keys served');
    const req = await repo.getDocRequest(TENANT, reachable.naturalKey, 'idDoc');
    assert.equal(req?.status, 'pending');
    assert.equal(req?.docName, 'ID document');
    assert.ok(!JSON.stringify(req?.lastSendResults).includes('reach@example.com'));
    for (const p of [minor, noContact])
      assert.equal(await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc'), null);
    assert.equal(
      (await repo.getDocRequest(TENANT, cellOnly.naturalKey, 'idDoc'))?.status,
      'pending',
    );
    const link = await repo.getDocRequestLink(TENANT, req!.requestId);
    assert.equal(link?.naturalKey, reachable.naturalKey);
  });

  test('the same idempotencyKey never sends twice; a new key extends the pending request', async () => {
    const before1 = await repo.getDocRequest(TENANT, reachable.naturalKey, 'idDoc');
    const replay = await sendRequest([reachable], 'idem-key-0001');
    assert.equal(replay.status, 200);
    const after1 = await repo.getDocRequest(TENANT, reachable.naturalKey, 'idDoc');
    assert.equal(after1?.lastSentAt, before1?.lastSentAt, 'a replay sends nothing');
    assert.equal(after1?.linkExpiresAt, before1?.linkExpiresAt, 'a replay does not extend');

    await new Promise((r) => setTimeout(r, 5));
    const resend = await sendRequest([reachable], 'idem-key-0002');
    assert.equal(resend.status, 200);
    const after2 = await repo.getDocRequest(TENANT, reachable.naturalKey, 'idDoc');
    assert.equal(after2?.requestId, before1?.requestId, 'same request, re-signed');
    assert.equal(after2?.createdAt, before1?.createdAt);
    assert.ok(after2!.linkExpiresAt > before1!.linkExpiresAt, 'expiry extended');
    // The ledger holds one row per (request, key).
    assert.equal(
      await repo.claimDocRequestNotify(TENANT, before1!.requestId, 'idem-key-0002'),
      false,
    );
  });

  // Review of #40: an unreadable canary config is not a missing player. The request is refused
  // before anything is claimed or sent, so a retry sends normally.
  test('an unreadable canary config refuses the send (503), never "not found"', async () => {
    const canary = await import('../src/canary.js');
    canary.setCanaryLoaderForTests(async () => {
      throw new Error('ddb down');
    });
    try {
      const res = await sendRequest([reachable], 'idem-key-canary-1');
      assert.equal(res.status, 503);
      assert.equal(
        await repo.claimDocRequestNotify(
          TENANT,
          (await repo.getDocRequest(TENANT, reachable.naturalKey, 'idDoc'))!.requestId,
          'idem-key-canary-1',
        ),
        true,
        'nothing was claimed under that key',
      );
    } finally {
      canary.setCanaryLoaderForTests(null);
    }
  });

  test('the indicator list serves pending requests', async () => {
    const res = await app.request('/admin/doc-requests', { headers: headers(ADMIN) });
    const list = (await res.json()) as Array<{ naturalKey: string; status: string }>;
    assert.ok(list.some((r) => r.naturalKey === reachable.naturalKey && r.status === 'pending'));
  });
});

describe('legacy link cutoff and a malformed keyring (the real /doc-request-link route)', () => {
  const KEYS_ENV = 'DOC_REQUEST_LINK_KEYS';
  const GOOD_RING = `k1:${'a'.repeat(40)}`;
  const setRing = (raw: string | undefined) => {
    if (raw === undefined) delete process.env[KEYS_ENV];
    else process.env[KEYS_ENV] = raw;
  };
  const legacyLinkFor = async () => {
    const p = mkPlayer('alpha', { email: `legacy-${seq}@example.com` });
    await repo.createPlayer(TENANT, p);
    const res = await app.request('/admin/doc-requests/link', {
      method: 'POST',
      headers: headers(ADMIN),
      body: JSON.stringify({ clubId: p.clubId, naturalKey: p.naturalKey }),
    });
    assert.equal(res.status, 200);
    const token = ((await res.json()) as { url: string }).url.split('/d/')[1];
    assert.equal(token.split('.').length, 2, 'no keyring yet: a legacy two-part link');
    return token;
  };
  const open = (token: string) => app.request(`/doc-request-link/${token}`);
  const past = new Date(Date.now() - 60_000).toISOString();

  after(async () => {
    setRing(undefined);
    await repo.putLinkLegacyConfig({ refuseLegacyAfter: {}, updatedAt: new Date().toISOString() });
  });

  test('a stored cutoff refuses legacy links of its kind once a keyring is set', async () => {
    const token = await legacyLinkFor();
    // Cutoff stored, but no keyring: every new link is still legacy, so the switch must not bite.
    await repo.putLinkLegacyConfig({ refuseLegacyAfter: { docreq: past }, updatedAt: past });
    assert.equal((await open(token)).status, 200);

    setRing(GOOD_RING);
    assert.equal((await open(token)).status, 404, 'keyed kind + passed cutoff: refused');

    // Another kind's cutoff leaves this kind alone; clearing it restores the link.
    await repo.putLinkLegacyConfig({ refuseLegacyAfter: { squad: past }, updatedAt: past });
    assert.equal((await open(token)).status, 200);
    const future = new Date(Date.now() + 86_400_000).toISOString();
    await repo.putLinkLegacyConfig({ refuseLegacyAfter: { docreq: future }, updatedAt: past });
    assert.equal((await open(token)).status, 200, 'a cutoff still ahead refuses nothing');
    setRing(undefined);
  });

  test('a malformed keyring degrades opening links instead of 500ing', async () => {
    await repo.putLinkLegacyConfig({ refuseLegacyAfter: {}, updatedAt: past });
    const legacy = await legacyLinkFor();
    const payload = JSON.parse(Buffer.from(legacy.split('.')[0], 'base64url').toString('utf8'));
    const keys = await import('../src/link-keys.js');
    const keyed = dr.signDocRequestLinkToken(
      payload,
      SECRET,
      keys.parseLinkKeys(GOOD_RING, 'docreq'),
    );

    setRing('not-a-keyring');
    try {
      assert.equal((await open(legacy)).status, 200, 'a legacy link still opens');
      assert.equal(
        (await open(keyed)).status,
        404,
        'no key is trusted, so a keyed link is invalid',
      );
      // Sending still refuses loudly: the typo must be fixed, never fall back to the shared key.
      assert.throws(() => keys.linkKeyring('docreq'), keys.LinkKeyConfigError);
    } finally {
      setRing(undefined);
    }
  });
});

describe('admin copy-link route', () => {
  const copy = (p: { clubId: string; naturalKey: string }, docKey?: string) =>
    app.request('/admin/doc-requests/link', {
      method: 'POST',
      headers: headers(ADMIN),
      body: JSON.stringify({ clubId: p.clubId, naturalKey: p.naturalKey, docKey }),
    });
  const copied = async (p: PlayerRegistration) => {
    const res = await copy(p);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = (await res.json()) as { url: string; linkExpiresAt: string };
    assert.match(body.url, /\/d\//);
    return { ...body, token: body.url.split('/d/')[1] };
  };
  const resolve = (token: string) => app.request(`/doc-request-link/${token}`);

  test('copies a plain player link: pending request, resolvable token, no send', async () => {
    const p = mkPlayer('alpha', { email: 'copy@example.com', cell: '0821110000' });
    await repo.createPlayer(TENANT, p);
    const { token } = await copied(p);
    const req = await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc');
    assert.equal(req?.status, 'pending');
    assert.equal(req?.requestedBy, 'admin@union.test');
    // Nothing was sent: no send results or sent-at recorded.
    assert.equal(req?.lastSendResults, undefined);
    assert.equal(req?.lastSentAt, undefined);
    const list = (await (
      await app.request('/admin/doc-requests', { headers: headers(ADMIN) })
    ).json()) as Array<{ naturalKey: string; status: string }>;
    assert.ok(list.some((r) => r.naturalKey === p.naturalKey && r.status === 'pending'));
    const pub = await resolve(token);
    assert.equal(pub.status, 200);
    assert.equal(((await pub.json()) as { state: string }).state, 'pending');
  });

  test('works for a minor and for a player with no contact details', async () => {
    const minor = mkPlayer('alpha', { isMinor: true });
    const noContact = mkPlayer('alpha');
    for (const p of [minor, noContact]) {
      await repo.createPlayer(TENANT, p);
      const { token } = await copied(p);
      assert.equal((await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc'))?.status, 'pending');
      assert.equal((await resolve(token)).status, 200);
    }
  });

  test('reuses a pending request and extends its expiry', async () => {
    const p = mkPlayer('alpha', { email: 'reuse@example.com' });
    await repo.createPlayer(TENANT, p);
    await sendRequest([p], 'idem-copy-0001');
    const before1 = await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc');
    await new Promise((r) => setTimeout(r, 5));
    const { token } = await copied(p);
    const after1 = await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc');
    assert.equal(after1?.requestId, before1?.requestId);
    assert.equal(after1?.createdAt, before1?.createdAt);
    assert.equal(after1?.lastSentAt, before1?.lastSentAt, 'send history kept');
    assert.ok(after1!.linkExpiresAt > before1!.linkExpiresAt, 'expiry extended');
    const link = await repo.getDocRequestLink(TENANT, before1!.requestId);
    assert.equal(link?.naturalKey, p.naturalKey);
    assert.equal((await resolve(token)).status, 200);
  });

  test('a completed request re-mints a fresh request id', async () => {
    const p = mkPlayer('alpha', { email: 'remint@example.com' });
    await repo.createPlayer(TENANT, p);
    const first = await copied(p);
    const old = await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc');
    const patch = await app.request(`/clubs/alpha/players/${p.naturalKey}/id-doc`, {
      method: 'PATCH',
      headers: headers(ADMIN),
      body: JSON.stringify({
        objectKey: 'docreq/alpha/player-id-remint.png',
        size: 20,
        contentType: 'image/png',
      }),
    });
    assert.equal(patch.status, 200);
    assert.equal((await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc'))?.status, 'completed');
    const second = await copied(p);
    const fresh = await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc');
    assert.notEqual(fresh?.requestId, old?.requestId);
    assert.equal(fresh?.status, 'pending');
    const stale = await resolve(first.token);
    assert.equal(stale.status, 404);
    assert.equal(((await stale.json()) as { kind: string }).kind, 'invalid');
    assert.equal((await resolve(second.token)).status, 200);
  });

  test('copy then send: the send still goes out on the copied request; a copy logs nothing', async () => {
    const p = mkPlayer('beta', { email: 'copysend@example.com' });
    await repo.createPlayer(TENANT, p);
    const commBefore = ((await repo.getClub(TENANT, 'beta'))?.commLog ?? []).length;
    await copied(p);
    const copiedReq = await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc');
    assert.equal(
      ((await repo.getClub(TENANT, 'beta'))?.commLog ?? []).length,
      commBefore,
      'a copy appends no comm-log events',
    );
    const res = await sendRequest([p], 'idem-copysend-01');
    assert.equal(res.status, 200);
    const { results } = (await res.json()) as { results: Array<{ status: string }> };
    assert.deepEqual(
      results.map((r) => r.status),
      ['sent'],
      'the copy consumed no ledger claim',
    );
    const sentReq = await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc');
    assert.equal(sentReq?.requestId, copiedReq?.requestId, 'the send reuses the copied request');
    assert.ok(sentReq?.lastSentAt, 'lastSentAt recorded');
    assert.ok(sentReq?.lastSendResults?.length, 'lastSendResults recorded');
  });

  test('404 unknown player; 400 unknown docKey or missing ids; rejects non-admins', async () => {
    assert.equal((await copy({ clubId: 'alpha', naturalKey: 'nk-nope' })).status, 404);
    const p = mkPlayer('alpha');
    await repo.createPlayer(TENANT, p);
    assert.equal((await copy(p, 'passport')).status, 400);
    const missing = await app.request('/admin/doc-requests/link', {
      method: 'POST',
      headers: headers(ADMIN),
      body: JSON.stringify({ clubId: 'alpha' }),
    });
    assert.equal(missing.status, 400);
    const rep = await app.request('/admin/doc-requests/link', {
      method: 'POST',
      headers: headers(REP),
      body: JSON.stringify({ clubId: p.clubId, naturalKey: p.naturalKey }),
    });
    assert.equal(rep.status, 403);
  });
});

describe('public link', () => {
  test('GET: pending payload, then the terminal states', async () => {
    const p = mkPlayer('alpha', { email: 'pub@example.com' });
    await repo.createPlayer(TENANT, p);
    assert.equal((await sendRequest([p], 'idem-pub-0001')).status, 200);
    const token = await tokenFor(p);
    const ok = await app.request(`/doc-request-link/${token}`);
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as Record<string, unknown>;
    assert.equal(body.state, 'pending');
    assert.equal(body.firstName, p.firstName);
    assert.equal(body.docName, 'ID document');
    assert.equal(body.clubName, 'Alpha CC');
    assert.ok(!JSON.stringify(body).includes(p.naturalKey));

    const bad = await app.request(`/doc-request-link/${token.slice(0, -2)}xx`);
    assert.equal(bad.status, 404);
    const expired = await app.request(`/doc-request-link/${await tokenFor(p, 1000)}`);
    assert.equal(expired.status, 410);
    assert.equal(((await expired.json()) as { kind: string }).kind, 'expired');

    // Player gone from the stored club ⇒ terminally invalid (a request never follows a move).
    await repo.deletePlayer(TENANT, p);
    const gone = await app.request(`/doc-request-link/${token}`);
    assert.equal(gone.status, 404);
    assert.equal(((await gone.json()) as { kind: string }).kind, 'invalid');
  });

  test('upload-url presigns under the club prefix and is rate limited', async () => {
    const p = mkPlayer('alpha', { email: 'rate@example.com' });
    await repo.createPlayer(TENANT, p);
    await sendRequest([p], 'idem-rate-0001');
    const token = await tokenFor(p);
    const first = await app.request(`/doc-request-link/${token}/upload-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contentType: 'image/png' }),
    });
    assert.equal(first.status, 200);
    const grant = (await first.json()) as {
      objectKey: string;
      contentType: string;
      uploadUrl?: string;
      post: { url: string; fields: Record<string, string> };
    };
    const { objectKey } = grant;
    assert.match(objectKey, /^staging\/docreq\/alpha\/player-id-[0-9a-f-]{36}\.png$/);
    assert.ok(!objectKey.includes(p.naturalKey));
    // A presigned POST, never the old size-unbounded PUT.
    assert.equal(grant.uploadUrl, undefined, 'no presigned PUT url');
    assert.equal(grant.contentType, 'image/png');
    assert.equal(grant.post.fields.key, objectKey);
    assert.equal(grant.post.fields['Content-Type'], 'image/png');
    const policy = JSON.parse(Buffer.from(grant.post.fields.Policy, 'base64').toString('utf8')) as {
      conditions: unknown[];
    };
    assert.deepEqual(
      policy.conditions.find((c) => Array.isArray(c) && c[0] === 'content-length-range'),
      ['content-length-range', 1, dr.MAX_ID_DOC_BYTES],
    );
    assert.deepEqual(
      policy.conditions.find((c) => Array.isArray(c) && c[1] === '$Content-Type'),
      ['eq', '$Content-Type', 'image/png'],
    );
    let last = 200;
    for (let i = 0; i < dr.DOC_REQUEST_UPLOADS_PER_HOUR; i++) {
      last = (
        await app.request(`/doc-request-link/${token}/upload-url`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contentType: 'image/png' }),
        })
      ).status;
    }
    assert.equal(last, 429);
  });

  test('upload-url pins an unknown content type to PDF in the policy', async () => {
    const p = mkPlayer('alpha', { email: 'ctype@example.com' });
    await repo.createPlayer(TENANT, p);
    await sendRequest([p], 'idem-ctype-0001');
    const res = await app.request(`/doc-request-link/${await tokenFor(p)}/upload-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contentType: 'text/html' }),
    });
    assert.equal(res.status, 200);
    const grant = (await res.json()) as {
      objectKey: string;
      contentType: string;
      post: { fields: Record<string, string> };
    };
    assert.equal(grant.contentType, 'application/pdf');
    assert.match(grant.objectKey, /\.pdf$/);
    assert.equal(grant.post.fields['Content-Type'], 'application/pdf');
  });

  test('upload-url refuses a completed request before minting a grant', async () => {
    const p = mkPlayer('alpha', { email: 'done-up@example.com' });
    await repo.createPlayer(TENANT, p);
    await sendRequest([p], 'idem-doneup-001');
    const token = await tokenFor(p);
    const found = await dr.loadLinkedDocRequest(repo, token, Date.now(), SECRET);
    await repo.putDocRequest(TENANT, { ...found.request, status: 'completed' });
    const res = await app.request(`/doc-request-link/${token}/upload-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contentType: 'image/png' }),
    });
    assert.ok([409, 410].includes(res.status), `got ${res.status}`);
  });

  test('local sink: the POST grant round-trips and complete records the STORED size', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'docreq-uploads-'));
    const prev = process.env.LOCAL_UPLOADS_DIR;
    process.env.LOCAL_UPLOADS_DIR = dir;
    try {
      const p = mkPlayer('alpha', { email: 'sink@example.com' });
      await repo.createPlayer(TENANT, p);
      await sendRequest([p], 'idem-sink-00001');
      const token = await tokenFor(p);
      const up = await app.request(`http://localhost/doc-request-link/${token}/upload-url`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contentType: 'image/png' }),
      });
      assert.equal(up.status, 200);
      const grant = (await up.json()) as {
        objectKey: string;
        post: { url: string; fields: Record<string, string> };
      };
      assert.match(
        grant.objectKey,
        /^local\/staging\/docreq\/alpha\/player-id-[0-9a-f-]{36}\.png$/,
      );
      // Submit the multipart form exactly as the SPA does: fields first, the file last.
      const form = new FormData();
      for (const [k, v] of Object.entries(grant.post.fields)) form.append(k, v);
      form.append('file', new Blob([new Uint8Array(4321)], { type: 'image/png' }), 'id.png');
      const stored = await app.request(grant.post.url, { method: 'POST', body: form });
      assert.ok(stored.status >= 200 && stored.status < 300, `sink answered ${stored.status}`);

      const done = await app.request(`/doc-request-link/${token}/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ objectKey: grant.objectKey }),
      });
      assert.equal(done.status, 200, await done.text());
      const row = await repo.getPlayer(TENANT, 'alpha', p.naturalKey);
      // Promoted out of staging/: the final key is recorded, the staged file is gone.
      const finalKey = row?.idDocMeta?.objectKey ?? '';
      assert.match(finalKey, /^local\/docreq\/alpha\/player-id-[0-9a-f-]{36}\.png$/);
      assert.equal(row?.idDocMeta?.size, 4321, 'the stored size, never a claimed one');
      const onDisk = (k: string) => path.join(dir, k.slice('local/'.length));
      await assert.doesNotReject(stat(onDisk(finalKey)));
      await assert.rejects(stat(onDisk(grant.objectKey)));

      // A second complete is refused with the typed code; the first document stays.
      const second = await app.request(`/doc-request-link/${token}/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          objectKey: grant.objectKey.replace(/[0-9a-f]{12}\.png$/, '0'.repeat(12) + '.png'),
        }),
      });
      assert.equal(second.status, 409);
      assert.equal(
        ((await second.json()) as { code?: string }).code,
        'DOC_REQUEST_ALREADY_COMPLETED',
      );
      assert.equal(
        (await repo.getPlayer(TENANT, 'alpha', p.naturalKey))?.idDocMeta?.objectKey,
        finalKey,
      );
    } finally {
      if (prev === undefined) delete process.env.LOCAL_UPLOADS_DIR;
      else process.env.LOCAL_UPLOADS_DIR = prev;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('completion', () => {
  const okHead = async () => ({ size: 1234, contentType: 'image/png' });

  async function linked(p: PlayerRegistration, key: string) {
    await repo.createPlayer(TENANT, p);
    await sendRequest([p], key);
    return dr.loadLinkedDocRequest(repo, await tokenFor(p), Date.now(), SECRET);
  }

  test('writes idDocMeta, deletes the replaced object only AFTER the write, completes', async () => {
    const p = mkPlayer('alpha', {
      email: 'c1@example.com',
      idDocMeta: {
        objectKey: 'docreq/alpha/player-id-old.png',
        size: 10,
        uploadedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    const found = await linked(p, 'idem-c1-00001');
    const log: string[] = [];
    const newKey = `staging/docreq/alpha/player-id-${'1'.repeat(8)}-1111-1111-1111-${'1'.repeat(12)}.png`;
    await dr.completeDocRequestUpload(
      {
        repo: {
          ...repo,
          getPlayer: repo.getPlayer,
          completeDocRequest: repo.completeDocRequest,
          updatePlayer: async (...args: Parameters<Repo['updatePlayer']>) => {
            const r = await repo.updatePlayer(...args);
            log.push('write');
            return r;
          },
        },
        headObject: okHead,
        promoteObject: async (from, to) => {
          log.push(`promote:${from}->${to}`);
        },
        deleteObject: async (k) => {
          log.push(`delete:${k}`);
        },
        now: () => new Date().toISOString(),
        isVersionConflict: (e) => e instanceof repo.VersionConflictError,
      },
      found,
      newKey,
    );
    const finalKey = log[0].split('->')[1];
    assert.match(finalKey, /^docreq\/alpha\/player-id-[0-9a-f-]{36}\.png$/);
    assert.deepEqual(log, [
      `promote:${newKey}->${finalKey}`,
      'write',
      'delete:docreq/alpha/player-id-old.png',
    ]);
    const row = await repo.getPlayer(TENANT, 'alpha', p.naturalKey);
    assert.equal(row?.idDocMeta?.objectKey, finalKey);
    assert.equal(row?.idDocMeta?.size, 1234, 'size comes from the stored object, not the client');
    const req = await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc');
    assert.equal(req?.status, 'completed');
    assert.equal(req?.completedVia, 'link');
    // The completed link now reads as completed.
    const again = await app.request(`/doc-request-link/${await tokenFor(p)}`);
    assert.equal(((await again.json()) as { state: string }).state, 'completed');
  });

  test('retries once on a version conflict; nothing is deleted when the write never lands', async () => {
    const p = mkPlayer('alpha', { email: 'c2@example.com' });
    const found = await linked(p, 'idem-c2-00001');
    const key = `staging/docreq/alpha/player-id-${'2'.repeat(8)}-2222-2222-2222-${'2'.repeat(12)}.pdf`;
    let calls = 0;
    const deletes: string[] = [];
    const deps = {
      repo: {
        ...repo,
        updatePlayer: async (...args: Parameters<Repo['updatePlayer']>) => {
          calls++;
          if (calls === 1) throw new repo.VersionConflictError();
          return repo.updatePlayer(...args);
        },
      },
      headObject: async () => ({ size: 50, contentType: 'application/pdf' }),
      promoteObject: async () => {},
      deleteObject: async (k: string) => {
        deletes.push(k);
      },
      now: () => new Date().toISOString(),
      isVersionConflict: (e: unknown) => e instanceof repo.VersionConflictError,
    };
    await dr.completeDocRequestUpload(deps, found, key);
    assert.equal(calls, 2);
    assert.deepEqual(deletes, [], 'no prior object, nothing to delete');

    // Two conflicts in a row ⇒ 409, and no object deleted.
    const q = mkPlayer('alpha', {
      email: 'c3@example.com',
      idDocMeta: {
        objectKey: 'docreq/alpha/player-id-keep.png',
        size: 1,
        uploadedAt: '2026-01-01T00:00:00.000Z',
      },
    });
    const found2 = await linked(q, 'idem-c3-00001');
    const del2: string[] = [];
    const promoted: string[] = [];
    const key3 = key.replace(/2/g, '3');
    await assert.rejects(
      dr.completeDocRequestUpload(
        {
          ...deps,
          repo: {
            ...repo,
            updatePlayer: async () => {
              throw new repo.VersionConflictError();
            },
          },
          promoteObject: async (_from: string, to: string) => {
            promoted.push(to);
          },
          deleteObject: async (k) => {
            del2.push(k);
          },
        },
        found2,
        key3,
      ),
      (err: { status?: number }) => err.status === 409,
    );
    // The kept document is never touched; only the unused promoted copy is removed, and the
    // claim is released so the player can try again at once.
    assert.equal(promoted.length, 1);
    assert.deepEqual(del2, promoted);
    const req2 = await repo.getDocRequest(TENANT, q.naturalKey, 'idDoc');
    assert.equal(req2?.status, 'pending');
    assert.equal(req2?.uploadClaimKey, undefined);
  });

  test('staleness guard: a document that arrived after the request wins', async () => {
    const p = mkPlayer('alpha', { email: 'c4@example.com' });
    const found = await linked(p, 'idem-c4-00001');
    // A doc lands by another path after the request (bypassing the console completion hook).
    await repo.updatePlayer(TENANT, 'alpha', p.naturalKey, {
      idDocMeta: {
        objectKey: 'docreq/alpha/player-id-console.png',
        size: 9,
        uploadedAt: new Date(Date.now() + 1000).toISOString(),
      },
    });
    const deletes: string[] = [];
    const promoted: string[] = [];
    const key = `staging/docreq/alpha/player-id-${'4'.repeat(8)}-4444-4444-4444-${'4'.repeat(12)}.png`;
    await assert.rejects(
      dr.completeDocRequestUpload(
        {
          repo,
          headObject: okHead,
          promoteObject: async (_from, to) => {
            promoted.push(to);
          },
          deleteObject: async (k) => {
            deletes.push(k);
          },
          now: () => new Date().toISOString(),
          isVersionConflict: (e) => e instanceof repo.VersionConflictError,
        },
        found,
        key,
      ),
      (err: { status?: number; details?: { kind?: string } }) =>
        err.status === 409 && err.details?.kind === 'on_file',
    );
    assert.equal(promoted.length, 1);
    assert.deepEqual(deletes, promoted, 'only the new (unused) promoted copy is removed');
    const row = await repo.getPlayer(TENANT, 'alpha', p.naturalKey);
    assert.equal(row?.idDocMeta?.objectKey, 'docreq/alpha/player-id-console.png');
    assert.equal((await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc'))?.status, 'completed');
  });

  test('rejects foreign keys and oversized / wrong-type objects', async () => {
    const p = mkPlayer('alpha', { email: 'c5@example.com' });
    const found = await linked(p, 'idem-c5-00001');
    const deps = {
      repo,
      headObject: async () => ({ size: 6 * 1024 * 1024, contentType: 'image/png' }),
      promoteObject: async () => {},
      deleteObject: async () => {},
      now: () => new Date().toISOString(),
      isVersionConflict: () => false,
    };
    await assert.rejects(
      dr.completeDocRequestUpload(deps, found, 'docreq/beta/player-id-x.png'),
      (e: { status?: number }) => e.status === 400,
    );
    // A final-shaped (unstaged) key of the right club is refused too: only a staged upload
    // this link minted can be completed.
    await assert.rejects(
      dr.completeDocRequestUpload(
        deps,
        found,
        `docreq/alpha/player-id-${'5'.repeat(8)}-5555-5555-5555-${'5'.repeat(12)}.png`,
      ),
      (e: { status?: number }) => e.status === 400,
    );
    const key = `staging/docreq/alpha/player-id-${'5'.repeat(8)}-5555-5555-5555-${'5'.repeat(12)}.png`;
    await assert.rejects(
      dr.completeDocRequestUpload(deps, found, key),
      (e: { status?: number }) => e.status === 400,
    );
    await assert.rejects(
      dr.completeDocRequestUpload(
        { ...deps, headObject: async () => ({ size: 10, contentType: 'text/html' }) },
        found,
        key,
      ),
      (e: { status?: number }) => e.status === 400,
    );
  });

  // ── First upload wins (owner decision, Dec 2026) ──
  const uuidKey = (d: string, ext = 'png') =>
    `staging/docreq/alpha/player-id-${d.repeat(8)}-${d.repeat(4)}-${d.repeat(4)}-${d.repeat(4)}-${d.repeat(12)}.${ext}`;
  const isAlreadyCompleted = (e: { status?: number; details?: { code?: string } }) =>
    e.status === 409 && e.details?.code === dr.DOC_REQUEST_ALREADY_COMPLETED;
  const trackingDeps = (deletes: string[], promotes: string[] = []) => ({
    repo,
    headObject: okHead,
    promoteObject: async (from: string, to: string) => {
      await new Promise((r) => setTimeout(r, 5)); // widen the race window
      promotes.push(`${from}->${to}`);
    },
    deleteObject: async (k: string) => {
      deletes.push(k);
    },
    now: () => new Date().toISOString(),
    isVersionConflict: (e: unknown) => e instanceof repo.VersionConflictError,
  });

  test('a second complete after the first is refused (409 typed code); the first is kept', async () => {
    const p = mkPlayer('alpha', { email: 'w1@example.com' });
    const found = await linked(p, 'idem-w1-00001');
    const deletes: string[] = [];
    const promotes: string[] = [];
    await dr.completeDocRequestUpload(trackingDeps(deletes, promotes), found, uuidKey('a'));
    // The same (stale) link context, as a second tab would still hold it.
    await assert.rejects(
      dr.completeDocRequestUpload(trackingDeps(deletes), found, uuidKey('b')),
      isAlreadyCompleted,
    );
    const row = await repo.getPlayer(TENANT, 'alpha', p.naturalKey);
    assert.deepEqual(promotes, [`${uuidKey('a')}->${row?.idDocMeta?.objectKey}`]);
    assert.deepEqual(deletes, [uuidKey('b')], 'only the refused upload is deleted');
    // Through the route the request now reads completed; a reload refuses with the same code.
    const res = await app.request(`/doc-request-link/${await tokenFor(p)}/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ objectKey: uuidKey('c') }),
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { code?: string; kind?: string };
    assert.equal(body.code, 'DOC_REQUEST_ALREADY_COMPLETED');
    assert.equal(body.kind, 'completed', 'the page still renders its "already completed" state');
  });

  test('two concurrent completes: exactly one wins, the other is refused and cleaned up', async () => {
    const p = mkPlayer('alpha', { email: 'w2@example.com' });
    const found = await linked(p, 'idem-w2-00001');
    const deletes: string[] = [];
    const promotes: string[] = [];
    const results = await Promise.allSettled([
      dr.completeDocRequestUpload(trackingDeps(deletes, promotes), found, uuidKey('d')),
      dr.completeDocRequestUpload(trackingDeps(deletes, promotes), found, uuidKey('e')),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    assert.ok(isAlreadyCompleted(lost[0].reason));
    const winner = results[0].status === 'fulfilled' ? uuidKey('d') : uuidKey('e');
    const loser = winner === uuidKey('d') ? uuidKey('e') : uuidKey('d');
    const row = await repo.getPlayer(TENANT, 'alpha', p.naturalKey);
    assert.deepEqual(promotes, [`${winner}->${row?.idDocMeta?.objectKey}`], 'one promote');
    assert.deepEqual(deletes, [loser]);
    assert.equal((await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc'))?.status, 'completed');
  });

  test('two concurrent completes of ONE upload never delete the recorded document', async () => {
    const p = mkPlayer('alpha', { email: 'w7@example.com' });
    const found = await linked(p, 'idem-w7-00001');
    const deletes: string[] = [];
    const promotes: string[] = [];
    // The same key keeps its claim, so both get as far as their own promoted copy.
    const results = await Promise.allSettled([
      dr.completeDocRequestUpload(trackingDeps(deletes, promotes), found, uuidKey('6')),
      dr.completeDocRequestUpload(trackingDeps(deletes, promotes), found, uuidKey('6')),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(promotes.length, 2);
    const key = (await repo.getPlayer(TENANT, 'alpha', p.naturalKey))?.idDocMeta?.objectKey;
    assert.ok(key);
    assert.ok(promotes.includes(`${uuidKey('6')}->${key}`));
    assert.ok(!deletes.includes(key), 'the document the row names is never deleted');
    assert.equal(deletes.length, 1, 'only the refused copy is deleted');
  });

  test('a live claim by another upload refuses; the same key retries; a stale claim is taken over', async () => {
    const p = mkPlayer('alpha', { email: 'w3@example.com' });
    const found = await linked(p, 'idem-w3-00001');
    const { requestId } = found.request;
    const claim = (objectKey: string, at: Date) =>
      repo.claimDocRequestUpload(TENANT, p.naturalKey, 'idDoc', {
        requestId,
        objectKey,
        at: at.toISOString(),
        staleBefore: new Date(at.getTime() - dr.DOC_REQUEST_CLAIM_STALE_MS).toISOString(),
      });
    // Another upload holds a fresh claim (its complete is in flight).
    assert.equal(await claim(uuidKey('f'), new Date()), true);
    const deletes: string[] = [];
    await assert.rejects(
      dr.completeDocRequestUpload(trackingDeps(deletes), found, uuidKey('1')),
      isAlreadyCompleted,
    );
    assert.deepEqual(deletes, [uuidKey('1')], 'the in-flight upload is never deleted');
    // Its own retry (same key) keeps the claim and completes.
    const q = mkPlayer('alpha', { email: 'w4@example.com' });
    const foundQ = await linked(q, 'idem-w4-00001');
    assert.equal(
      await repo.claimDocRequestUpload(TENANT, q.naturalKey, 'idDoc', {
        requestId: foundQ.request.requestId,
        objectKey: uuidKey('2'),
        at: new Date().toISOString(),
        staleBefore: new Date(Date.now() - dr.DOC_REQUEST_CLAIM_STALE_MS).toISOString(),
      }),
      true,
    );
    await dr.completeDocRequestUpload(trackingDeps([]), foundQ, uuidKey('2'));
    assert.equal((await repo.getDocRequest(TENANT, q.naturalKey, 'idDoc'))?.status, 'completed');
    // A claim older than the stale window (a complete that died) is taken over.
    const r = mkPlayer('alpha', { email: 'w5@example.com' });
    const foundR = await linked(r, 'idem-w5-00001');
    assert.equal(
      await repo.claimDocRequestUpload(TENANT, r.naturalKey, 'idDoc', {
        requestId: foundR.request.requestId,
        objectKey: uuidKey('3'),
        at: new Date(Date.now() - dr.DOC_REQUEST_CLAIM_STALE_MS - 1000).toISOString(),
        staleBefore: new Date(0).toISOString(),
      }),
      true,
    );
    const promotesR: string[] = [];
    await dr.completeDocRequestUpload(trackingDeps([], promotesR), foundR, uuidKey('4'));
    const rowR = await repo.getPlayer(TENANT, 'alpha', r.naturalKey);
    assert.deepEqual(promotesR, [`${uuidKey('4')}->${rowR?.idDocMeta?.objectKey}`]);
  });

  test('a failed promote releases the claim and writes nothing', async () => {
    const p = mkPlayer('alpha', { email: 'w6@example.com' });
    const found = await linked(p, 'idem-w6-00001');
    await assert.rejects(
      dr.completeDocRequestUpload(
        {
          ...trackingDeps([]),
          promoteObject: async () => {
            throw Object.assign(new Error('changed'), { status: 400 });
          },
        },
        found,
        uuidKey('5'),
      ),
    );
    const req = await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc');
    assert.equal(req?.status, 'pending');
    assert.equal(req?.uploadClaimKey, undefined, 'claim released');
    assert.equal((await repo.getPlayer(TENANT, 'alpha', p.naturalKey))?.idDocMeta, undefined);
    // So a fresh upload is accepted at once.
    await dr.completeDocRequestUpload(trackingDeps([]), found, uuidKey('6'));
  });

  test('the admin list never exposes the upload claim', async () => {
    const res = await app.request('/admin/doc-requests', { headers: headers(ADMIN) });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('uploadClaim'));
    assert.ok(!text.includes('staging/'));
  });

  test('the console PATCH id-doc completes a pending request', async () => {
    const p = mkPlayer('alpha', { email: 'c6@example.com' });
    await repo.createPlayer(TENANT, p);
    await sendRequest([p], 'idem-c6-00001');
    const res = await app.request(`/clubs/alpha/players/${p.naturalKey}/id-doc`, {
      method: 'PATCH',
      headers: headers(ADMIN),
      body: JSON.stringify({
        objectKey: 'docreq/alpha/player-id-c6.png',
        size: 20,
        contentType: 'image/png',
      }),
    });
    assert.equal(res.status, 200);
    const req = await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc');
    assert.equal(req?.status, 'completed');
    assert.equal(req?.completedVia, 'console');
  });
});

describe('erasure', () => {
  const partitionCount = async (tenant: string, needle: string) => {
    const items = await repo.queryAll({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p',
      ExpressionAttributeValues: { ':p': `TENANT#${tenant}#DOCREQ` },
    });
    return items.filter((i) => JSON.stringify(i).includes(needle)).length;
  };

  test('player erasure deletes the request, its pointer and its ledger', async () => {
    const p = mkPlayer('alpha', { email: 'erase@example.com' });
    await repo.createPlayer(TENANT, p);
    await sendRequest([p], 'idem-er-00001');
    const req = (await repo.getDocRequest(TENANT, p.naturalKey, 'idDoc'))!;
    assert.ok((await partitionCount(TENANT, req.requestId)) >= 3, 'request + pointer + ledger');
    const counts = await repo.erasePlayerData(TENANT, p.naturalKey, { by: 'admin@union.test' });
    assert.equal(counts?.docRequests, 1);
    assert.equal(await partitionCount(TENANT, req.requestId), 0);
  });

  test('club erasure deletes only that club’s requests', async () => {
    const a = mkPlayer('beta', { email: 'beta@example.com' });
    const keep = mkPlayer('alpha', { email: 'keep@example.com' });
    await repo.createPlayer(TENANT, a);
    await repo.createPlayer(TENANT, keep);
    await sendRequest([a, keep], 'idem-club-0001');
    const ra = (await repo.getDocRequest(TENANT, a.naturalKey, 'idDoc'))!;
    const club = (await repo.getClub(TENANT, 'beta'))!;
    await repo.eraseClubData(TENANT, club);
    assert.equal(await partitionCount(TENANT, ra.requestId), 0);
    assert.ok(await repo.getDocRequest(TENANT, keep.naturalKey, 'idDoc'));
  });

  test('tenant erasure empties the DOCREQ partition', async () => {
    assert.ok((await partitionCount(TENANT, 'DOC')) > 0);
    await withLocalUploads(() => repo.eraseTenantData(TENANT));
    assert.equal(await partitionCount(TENANT, ''), 0);
  });
});
