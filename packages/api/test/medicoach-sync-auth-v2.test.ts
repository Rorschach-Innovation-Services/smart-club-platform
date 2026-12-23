/**
 * Sync auth v2 (contract §10): per-tenant keys (`MedicoachSyncKeys`), a fresh nonce on every
 * request, the legacy v1 fallback, the 403 key refusals, and that the clients sign with the
 * request's tenant.
 *
 * The known-answer vector below is pinned on BOTH sides (medicoach's receiver test uses the same
 * inputs and expects the same hex): change it only together with medicoach.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  SYNC_KEY_ID_HEADER,
  SYNC_NONCE_HEADER,
  SYNC_NONCE_PATTERN,
  SYNC_SIGNATURE_HEADER,
  SYNC_TIMESTAMP_HEADER,
  changesPathAndQuery,
  defaultSyncKeyring,
  MIN_SYNC_KEY_SECRET_LENGTH,
  medicoachHttpErrorMessage,
  newSyncNonce,
  parseMedicoachHttpError,
  parseSyncKeyring,
  setSyncKeyringProblemReporter,
  signRequest,
  signingStringV2,
  syncKeyRefusalCode,
  verifySignature,
  verifySignatureV2,
  verifySyncRequest,
  validSyncKeySecret,
  type SyncKeyring,
} from '../src/medicoach-sync-contract.js';
import { explainSyncError } from '../src/medicoach-sync/explain.js';
import { flushStopFor, postPlayerBatch } from '../src/medicoach-sync/players.js';
import { authFailedAdvice } from '../scripts/smoke-medicoach-signing.js';
import { runMedicoachSync } from '../src/medicoach-sync/puller.js';
import { fetchLiveMatches } from '../src/medicoach-sync/live.js';
import { postFixtureSquad } from '../src/medicoach-sync/squads.js';
import { getCorrectionPrefill } from '../src/medicoach-sync/summary-correction.js';

const KAT = {
  kid: 'sc-test-1',
  nonce: 'AAAAAAAAAAAAAAAAAAAAAAAA',
  timestamp: 1_700_000_000_000,
  method: 'GET',
  pathAndQuery: '/integrations/smartclub/changes?tenant=t1',
  body: '',
  secret: 'k1',
  signingString:
    'v2.sc-test-1.AAAAAAAAAAAAAAAAAAAAAAAA.1700000000000.GET./integrations/smartclub/changes?tenant=t1.',
  hex: '6ef5bcc7cdbf73a9e18fc5ea771e8b92a8d9f50aa91f1f4e3960d8423926a200',
};

const ring = (entries: Record<string, { kid: string; secret: string }>): SyncKeyring =>
  new Map(Object.entries(entries));

const KEYS = ring({ t1: { kid: KAT.kid, secret: KAT.secret } });

/** Secrets long enough for medicoach (≥ 32 characters once trimmed). */
const SECRET32 = 'f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0';
const TENANT_ONE_SECRET = 'tenant-one-secret-0123456789abcdef';

const prevEnv = process.env.MEDICOACH_SYNC_KEYS;
afterEach(() => {
  if (prevEnv === undefined) delete process.env.MEDICOACH_SYNC_KEYS;
  else process.env.MEDICOACH_SYNC_KEYS = prevEnv;
});

describe('v2 signing (§10)', () => {
  test('known-answer vector: signing string and signature', () => {
    assert.equal(
      signingStringV2(KAT.kid, KAT.nonce, String(KAT.timestamp), 'get', KAT.pathAndQuery, ''),
      KAT.signingString,
    );
    assert.equal(createHmac('sha256', KAT.secret).update(KAT.signingString).digest('hex'), KAT.hex);
    const h = signRequest({
      secret: 'legacy-secret',
      tenant: 't1',
      keyring: KEYS,
      method: KAT.method,
      pathAndQuery: KAT.pathAndQuery,
      timestamp: KAT.timestamp,
      nonce: KAT.nonce,
    });
    assert.deepEqual(h, {
      [SYNC_TIMESTAMP_HEADER]: '1700000000000',
      [SYNC_KEY_ID_HEADER]: KAT.kid,
      [SYNC_NONCE_HEADER]: KAT.nonce,
      [SYNC_SIGNATURE_HEADER]: `sha256=${KAT.hex}`,
    });
  });

  test('a tenant without a key (or no tenant) signs legacy v1 and still sends a nonce', () => {
    for (const tenant of ['t2', undefined]) {
      const h = signRequest({
        secret: 'legacy-secret',
        tenant,
        keyring: KEYS,
        method: 'GET',
        pathAndQuery: KAT.pathAndQuery,
        timestamp: KAT.timestamp,
      });
      assert.equal(h[SYNC_KEY_ID_HEADER], undefined);
      assert.match(h[SYNC_NONCE_HEADER], SYNC_NONCE_PATTERN);
      const v1 = createHmac('sha256', 'legacy-secret')
        .update(`1700000000000.GET.${KAT.pathAndQuery}.`)
        .digest('hex');
      assert.equal(h[SYNC_SIGNATURE_HEADER], `sha256=${v1}`);
      assert.deepEqual(
        verifySignature({
          secret: 'legacy-secret',
          method: 'GET',
          pathAndQuery: KAT.pathAndQuery,
          timestampHeader: h[SYNC_TIMESTAMP_HEADER],
          signatureHeader: h[SYNC_SIGNATURE_HEADER],
          now: KAT.timestamp,
        }),
        { ok: true },
      );
    }
  });

  test('every call mints a fresh, well-formed nonce (retries included)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const h = signRequest({
        secret: 's',
        tenant: 't1',
        keyring: KEYS,
        method: 'POST',
        pathAndQuery: '/x',
        body: '{}',
        timestamp: KAT.timestamp,
      });
      assert.match(h[SYNC_NONCE_HEADER], SYNC_NONCE_PATTERN);
      seen.add(h[SYNC_NONCE_HEADER]);
    }
    assert.equal(seen.size, 50);
    assert.equal(newSyncNonce().length, 32);
  });

  test('v2 round-trip verifies; tamper, wrong key, skew, junk and a missing nonce do not', () => {
    const body = '{"version":1}';
    const h = signRequest({
      secret: 'legacy',
      tenant: 't1',
      keyring: KEYS,
      method: 'POST',
      pathAndQuery: '/integrations/smartclub/players',
      body,
      timestamp: KAT.timestamp,
    });
    const verify = (over: Partial<Parameters<typeof verifySignatureV2>[0]> = {}) =>
      verifySignatureV2({
        secret: KAT.secret,
        method: 'POST',
        pathAndQuery: '/integrations/smartclub/players',
        body,
        timestampHeader: h[SYNC_TIMESTAMP_HEADER],
        signatureHeader: h[SYNC_SIGNATURE_HEADER],
        keyIdHeader: h[SYNC_KEY_ID_HEADER],
        nonceHeader: h[SYNC_NONCE_HEADER],
        now: KAT.timestamp,
        ...over,
      });
    assert.deepEqual(verify(), { ok: true });
    assert.deepEqual(verify({ body: '{"version":2}' }), { ok: false, reason: 'mismatch' });
    assert.deepEqual(verify({ secret: 'k2' }), { ok: false, reason: 'mismatch' });
    assert.deepEqual(verify({ nonceHeader: 'B'.repeat(32) }), { ok: false, reason: 'mismatch' });
    assert.deepEqual(verify({ now: KAT.timestamp + 300_001 }), { ok: false, reason: 'skew' });
    assert.deepEqual(verify({ nonceHeader: undefined }), { ok: false, reason: 'malformed' });
    assert.deepEqual(verify({ keyIdHeader: 'A!' }), { ok: false, reason: 'malformed' });
    // The legacy verifier never accepts a v2 signature.
    assert.equal(
      verifySignature({
        secret: KAT.secret,
        method: 'POST',
        pathAndQuery: '/integrations/smartclub/players',
        body,
        timestampHeader: h[SYNC_TIMESTAMP_HEADER],
        signatureHeader: h[SYNC_SIGNATURE_HEADER],
        now: KAT.timestamp,
      }).ok,
      false,
    );
  });

  test('verifySyncRequest: v1 and v2, a key bound to another tenant, an unknown key', () => {
    const both = ring({ t1: { kid: 'sc-t1-1', secret: 'a' }, t2: { kid: 'sc-t2-1', secret: 'b' } });
    const sign = (tenant: string) =>
      signRequest({
        secret: 'legacy',
        tenant,
        keyring: both,
        method: 'GET',
        pathAndQuery: changesPathAndQuery(tenant),
        timestamp: KAT.timestamp,
      });
    const check = (h: Record<string, string>, tenant: string, keyring: SyncKeyring = both) =>
      verifySyncRequest({
        secret: 'legacy',
        keyring,
        tenant,
        method: 'GET',
        pathAndQuery: changesPathAndQuery(tenant),
        timestampHeader: h[SYNC_TIMESTAMP_HEADER],
        signatureHeader: h[SYNC_SIGNATURE_HEADER],
        keyIdHeader: h[SYNC_KEY_ID_HEADER],
        nonceHeader: h[SYNC_NONCE_HEADER],
        now: KAT.timestamp,
      });
    assert.deepEqual(check(sign('t1'), 't1'), { ok: true, version: 2, kid: 'sc-t1-1' });
    assert.deepEqual(check(sign('t3'), 't3'), { ok: true, version: 1 });
    // t2's key presented for t1's request.
    const t2 = sign('t2');
    assert.deepEqual(
      verifySyncRequest({
        secret: 'legacy',
        keyring: both,
        tenant: 't1',
        method: 'GET',
        pathAndQuery: changesPathAndQuery('t2'),
        timestampHeader: t2[SYNC_TIMESTAMP_HEADER],
        signatureHeader: t2[SYNC_SIGNATURE_HEADER],
        keyIdHeader: t2[SYNC_KEY_ID_HEADER],
        nonceHeader: t2[SYNC_NONCE_HEADER],
        now: KAT.timestamp,
      }),
      { ok: false, reason: 'tenant-forbidden' },
    );
    assert.deepEqual(check(sign('t1'), 't1', new Map()), { ok: false, reason: 'unknown-key' });
  });
});

describe('keyring (MedicoachSyncKeys)', () => {
  test('parse: empty, clean, bad JSON, not an object, and malformed entries', () => {
    assert.deepEqual(parseSyncKeyring('').problems, []);
    assert.equal(parseSyncKeyring(undefined).keyring.size, 0);
    const clean = parseSyncKeyring(
      '{"t1":{"kid":"sc-t1-1","secret":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}',
    );
    assert.deepEqual(clean.problems, []);
    assert.deepEqual(clean.keyring.get('t1'), {
      kid: 'sc-t1-1',
      secret: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });

    const bad = parseSyncKeyring('{"t1":');
    assert.equal(bad.keyring.size, 0);
    assert.match(bad.problems[0], /not valid JSON/);
    assert.match(parseSyncKeyring('["x"]').problems[0], /not a JSON object/);

    const mixed = parseSyncKeyring(
      JSON.stringify({
        good: { kid: 'sc-good-1', secret: SECRET32 },
        badKid: { kid: 'UPPER', secret: SECRET32 },
        shortKid: { kid: 'ab', secret: SECRET32 },
        noSecret: { kid: 'sc-nosecret-1', secret: '' },
        notObject: 'sc-x',
      }),
    );
    assert.deepEqual([...mixed.keyring.keys()], ['good']);
    assert.equal(mixed.problems.length, 4);
    // Problems name the tenant and the field, never a secret.
    assert.ok(mixed.problems.every((p) => !p.includes(SECRET32)));
    assert.match(mixed.problems.join('\n'), /"badKid" is malformed \(kid\)/);
    assert.match(mixed.problems.join('\n'), /"noSecret" is malformed \(secret\)/);
  });

  test('secrets are validated like medicoach: trimmed, at least 32 characters, no comma', () => {
    assert.equal(MIN_SYNC_KEY_SECRET_LENGTH, 32);
    const parsed = parseSyncKeyring(
      JSON.stringify({
        padded: { kid: 'sc-padded-1', secret: `  ${SECRET32}\n` },
        short: { kid: 'sc-short-1', secret: 'x'.repeat(31) },
        shortPadded: { kid: 'sc-shortpad-1', secret: `   ${'x'.repeat(31)}   ` },
        pair: { kid: 'sc-pair-1', secret: `${SECRET32},${SECRET32}` },
        blank: { kid: 'sc-blank-1', secret: ' '.repeat(40) },
      }),
    );
    // Signed with the trimmed secret, exactly the bytes medicoach verifies with.
    assert.deepEqual(parsed.keyring.get('padded'), { kid: 'sc-padded-1', secret: SECRET32 });
    assert.deepEqual([...parsed.keyring.keys()], ['padded']);
    for (const t of ['short', 'shortPadded', 'pair', 'blank'])
      assert.match(parsed.problems.join('\n'), new RegExp(`"${t}" is malformed \\(secret\\)`));
    assert.ok(parsed.problems.every((p) => !p.includes('xxxx')));
    assert.equal(validSyncKeySecret('x'.repeat(32)), true);
    assert.equal(validSyncKeySecret(` ${'x'.repeat(31)} `), false);
  });

  test('the env keyring: a malformed value is reported once and signs legacy, never throws', () => {
    const reported: string[] = [];
    const prev = setSyncKeyringProblemReporter((p) => reported.push(p));
    try {
      process.env.MEDICOACH_SYNC_KEYS = '{not json';
      const h = signRequest({ secret: 'legacy', tenant: 't1', method: 'GET', pathAndQuery: '/x' });
      assert.equal(h[SYNC_KEY_ID_HEADER], undefined);
      signRequest({ secret: 'legacy', tenant: 't1', method: 'GET', pathAndQuery: '/x' });
      assert.equal(reported.length, 1);
      assert.match(reported[0], /not valid JSON/);

      process.env.MEDICOACH_SYNC_KEYS = JSON.stringify({
        t1: { kid: 'sc-t1-1', secret: SECRET32 },
        t2: { kid: 'Bad Kid', secret: SECRET32 },
      });
      assert.equal(defaultSyncKeyring().get('t1')?.kid, 'sc-t1-1');
      const t2 = signRequest({ secret: 'legacy', tenant: 't2', method: 'GET', pathAndQuery: '/x' });
      assert.equal(t2[SYNC_KEY_ID_HEADER], undefined);
      const t1 = signRequest({ secret: 'legacy', tenant: 't1', method: 'GET', pathAndQuery: '/x' });
      assert.equal(t1[SYNC_KEY_ID_HEADER], 'sc-t1-1');
      assert.equal(reported.length, 2);
      assert.match(reported[1], /"t2" is malformed \(kid\)/);
    } finally {
      setSyncKeyringProblemReporter(prev);
    }
  });

  test('a throwing keyring resolver falls back to legacy', () => {
    const h = signRequest({
      secret: 'legacy',
      tenant: 't1',
      keyring: () => {
        throw new Error('boom');
      },
      method: 'GET',
      pathAndQuery: '/x',
    });
    assert.equal(h[SYNC_KEY_ID_HEADER], undefined);
    assert.match(h[SYNC_SIGNATURE_HEADER], /^sha256=[0-9a-f]{64}$/);
  });
});

describe('403 key refusals', () => {
  test('codes are read from a 403 only, top-level or in the generic envelope', () => {
    assert.equal(
      syncKeyRefusalCode(403, { code: 'SYNC_KEY_TENANT_FORBIDDEN' }),
      'SYNC_KEY_TENANT_FORBIDDEN',
    );
    assert.equal(
      syncKeyRefusalCode(403, { error: { code: 'SYNC_KEY_SCOPE_FORBIDDEN' } }),
      'SYNC_KEY_SCOPE_FORBIDDEN',
    );
    assert.equal(syncKeyRefusalCode(401, { code: 'SYNC_KEY_TENANT_FORBIDDEN' }), null);
    assert.equal(syncKeyRefusalCode(403, { code: 'SOMETHING_ELSE' }), null);
    assert.equal(syncKeyRefusalCode(403, null), null);
  });

  test('the technical message carries status + code only, and explains as a config error', async () => {
    const res = new Response(
      JSON.stringify({
        error: 'no',
        code: 'SYNC_KEY_SCOPE_FORBIDDEN',
        ref: 'smartclub:t1:player:x',
      }),
      { status: 403 },
    );
    const msg = await medicoachHttpErrorMessage(res);
    assert.equal(msg, 'medicoach answered HTTP 403 SYNC_KEY_SCOPE_FORBIDDEN');
    assert.match(explainSyncError(msg), /SYNC_KEY_SCOPE_FORBIDDEN.*Retrying will not help/);
    assert.match(
      explainSyncError('medicoach answered HTTP 403 SYNC_KEY_TENANT_FORBIDDEN'),
      /different union/,
    );
    assert.equal(
      await medicoachHttpErrorMessage(new Response('not json', { status: 403 })),
      'medicoach answered HTTP 403',
    );
    assert.equal(
      await medicoachHttpErrorMessage(new Response('{}', { status: 500 })),
      'medicoach answered HTTP 500',
    );
  });
});

describe('401 advice for a keyed tenant', () => {
  test('a 401 names the tenant key, and the advice points at it, not the legacy secret', async () => {
    const keyed = await medicoachHttpErrorMessage(new Response('{}', { status: 401 }), 't1', KEYS);
    assert.equal(keyed, `medicoach answered HTTP 401 key ${KAT.kid}`);
    const advice = explainSyncError(keyed);
    assert.match(advice, /this union's sync key \(sc-test-1\)/);
    assert.match(advice, /MedicoachSyncKeys/);
    assert.doesNotMatch(advice, /MedicoachSyncSecret/);
    // An unkeyed tenant keeps the legacy advice, and a 403 never names a key.
    const legacy = await medicoachHttpErrorMessage(new Response('{}', { status: 401 }), 't2', KEYS);
    assert.equal(legacy, 'medicoach answered HTTP 401');
    assert.match(explainSyncError(legacy), /MedicoachSyncSecret/);
    assert.equal(
      await medicoachHttpErrorMessage(new Response('{}', { status: 403 }), 't1', KEYS),
      'medicoach answered HTTP 403',
    );
    assert.deepEqual(parseMedicoachHttpError(keyed), { status: 401, code: null, kid: KAT.kid });
    assert.equal(parseMedicoachHttpError('medicoach answered HTTP 401 key X'), null);
  });

  test('the smoke script advises on the key for a keyed tenant', () => {
    assert.match(authFailedAdvice('sc-t1-1'), /key sc-t1-1.*MedicoachSyncKeys/);
    assert.match(authFailedAdvice('sc-t1-1'), /MedicoachSyncSecret is not used/);
    assert.match(authFailedAdvice(null), /check MedicoachSyncSecret on both sides/);
  });

  test('which failures stop the player flush', () => {
    assert.equal(flushStopFor('medicoach answered HTTP 403 SYNC_KEY_SCOPE_FORBIDDEN'), 'op');
    assert.equal(flushStopFor('medicoach answered HTTP 403 SYNC_KEY_TENANT_FORBIDDEN'), 'all');
    assert.equal(flushStopFor('medicoach answered HTTP 401'), 'all');
    assert.equal(flushStopFor('medicoach answered HTTP 401 key sc-t1-1'), 'all');
    // Any 403 stops the run (contract §10.3: a configuration error, never hot-retried).
    assert.equal(flushStopFor('medicoach answered HTTP 403'), 'all');
    assert.equal(flushStopFor('medicoach answered HTTP 503'), null);
    assert.equal(flushStopFor('medicoach unreachable: TimeoutError'), null);
  });
});

/** A fetch that records each request's headers and answers `answer`. */
function recorder(answer: () => Response) {
  const seen: Array<{ path: string; headers: Headers; body: string }> = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({
      path: `${url.pathname}${url.search}`,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    return answer();
  }) as typeof fetch;
  return { fetchImpl, seen };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('call sites sign with the request tenant', () => {
  const KEYRING_ENV = JSON.stringify({ t1: { kid: 'sc-t1-1', secret: TENANT_ONE_SECRET } });

  test('players push: v2 for a keyed tenant, legacy for another; 403 is a config error', async () => {
    process.env.MEDICOACH_SYNC_KEYS = KEYRING_ENV;
    const ok = recorder(() => json(200, { version: 1, results: [] }));
    const deps = { url: 'https://mc.test', secret: 'legacy', fetch: ok.fetchImpl };
    await postPlayerBatch('t1', [], deps);
    await postPlayerBatch('t2', [], deps);
    const [a, b] = ok.seen;
    assert.equal(a.headers.get('x-sync-key-id'), 'sc-t1-1');
    assert.deepEqual(
      verifySignatureV2({
        secret: TENANT_ONE_SECRET,
        method: 'POST',
        pathAndQuery: a.path,
        body: a.body,
        timestampHeader: a.headers.get('x-sync-timestamp'),
        signatureHeader: a.headers.get('x-sync-signature'),
        keyIdHeader: a.headers.get('x-sync-key-id'),
        nonceHeader: a.headers.get('x-sync-nonce'),
      }),
      { ok: true },
    );
    assert.equal(b.headers.get('x-sync-key-id'), null);
    assert.match(b.headers.get('x-sync-nonce') ?? '', SYNC_NONCE_PATTERN);
    assert.notEqual(a.headers.get('x-sync-nonce'), b.headers.get('x-sync-nonce'));

    const refused = recorder(() => json(403, { error: 'x', code: 'SYNC_KEY_SCOPE_FORBIDDEN' }));
    await assert.rejects(
      postPlayerBatch('t1', [], { ...deps, fetch: refused.fetchImpl }),
      /^Error: medicoach answered HTTP 403 SYNC_KEY_SCOPE_FORBIDDEN$/,
    );
  });

  test('puller: signs /changes with the tenant key; a 403 refusal stops the run (one request)', async () => {
    process.env.MEDICOACH_SYNC_KEYS = KEYRING_ENV;
    const logs: Array<{ error?: string; message?: string }> = [];
    const config = { tenant: 't1', features: { medicoachSync: true } };
    const repo = new Proxy(
      {
        getTenantConfig: async () => config,
        getSyncCursor: async () => null,
        putSyncLog: async (_t: string, row: { error?: string; message?: string }) => {
          logs.push(row);
        },
      } as Record<string, unknown>,
      { get: (target, prop) => target[prop as string] ?? (async () => undefined) },
    );
    const r = recorder(() => json(403, { error: { code: 'SYNC_KEY_TENANT_FORBIDDEN' } }));
    await assert.rejects(
      runMedicoachSync('t1', 'manual', {
        repo: repo as never,
        url: 'https://mc.test',
        secret: 'legacy',
        fetch: r.fetchImpl,
        log: () => undefined,
      }),
      /HTTP 403 SYNC_KEY_TENANT_FORBIDDEN/,
    );
    assert.equal(r.seen.length, 1);
    assert.equal(r.seen[0].path, changesPathAndQuery('t1', undefined, 200));
    assert.equal(r.seen[0].headers.get('x-sync-key-id'), 'sc-t1-1');
    assert.equal(logs.at(-1)?.error, 'medicoach answered HTTP 403 SYNC_KEY_TENANT_FORBIDDEN');
    assert.match(logs.at(-1)?.message ?? '', /different union/);
  });

  test('live, §8 squad and §9 prefill sign with their tenant', async () => {
    process.env.MEDICOACH_SYNC_KEYS = KEYRING_ENV;
    const live = recorder(() =>
      json(200, {
        version: 1,
        tenant: 't1',
        date: '2026-12-20',
        generatedAt: '2026-12-20T10:00:00.000Z',
        matches: [],
      }),
    );
    await fetchLiveMatches('t1', '2026-12-20', {
      url: 'https://mc.test',
      secret: 'legacy',
      fetch: live.fetchImpl,
    } as never);
    assert.equal(live.seen[0].headers.get('x-sync-key-id'), 'sc-t1-1');

    const squad = recorder(() =>
      json(200, { applied: true, mappedPlayers: 0, unmappedAsGuest: 0, guests: 0 }),
    );
    await postFixtureSquad(
      {
        version: 1,
        tenant: 't1',
        fixtureRef: 'smartclub:t1:fixture:s:f',
        side: 'home',
        players: [],
        guests: [],
        submittedAt: '2026-12-20T10:00:00.000Z',
      },
      { url: 'https://mc.test', secret: 'legacy', fetch: squad.fetchImpl },
    );
    assert.equal(squad.seen[0].headers.get('x-sync-key-id'), 'sc-t1-1');

    const prefill = recorder(() => json(403, { error: 'x', code: 'SYNC_KEY_SCOPE_FORBIDDEN' }));
    await assert.rejects(
      getCorrectionPrefill('t2', 'smartclub:t2:fixture:s:f', {
        url: 'https://mc.test',
        secret: 'legacy',
        fetch: prefill.fetchImpl,
      }),
      (err: Error & { syncKeyCode?: string }) =>
        err.name === 'MedicoachCorrectionAuthError' &&
        err.syncKeyCode === 'SYNC_KEY_SCOPE_FORBIDDEN',
    );
    // t2 has no key: legacy v1 with a nonce.
    assert.equal(prefill.seen[0].headers.get('x-sync-key-id'), null);
    assert.match(prefill.seen[0].headers.get('x-sync-nonce') ?? '', SYNC_NONCE_PATTERN);
  });
});
