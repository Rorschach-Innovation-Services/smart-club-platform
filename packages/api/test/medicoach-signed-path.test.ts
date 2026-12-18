/**
 * §9 and scorecard paths are signed the way DEPLOYED medicoach verifies them.
 *
 * API Gateway hands medicoach's Lambda an already-decoded `rawPath`, and medicoach signs
 * `signedPathAndQuery(c.req.path, c.req.url)`: the percent-DECODED path plus the raw query. Smart
 * club signs exactly what it sends, so a dynamic segment (a fixture ref, a match id) must travel
 * literally: `:` stays `:` (only `[A-Za-z0-9._:~-]`, never `.` / `..`), and any other segment is
 * refused before a request is made. Then the wire path, the signed path and the decoded path are
 * one string, whichever layer decodes.
 *
 * The verifier below mirrors medicoach on its own (it does not use smart club's helpers).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  UnsafePathSegmentError,
  scorecardPathAndQuery,
  signRequest,
  summaryCorrectionPath,
  summaryCorrectionPathAndQuery,
  summaryCorrectionReconcilePath,
} from '../src/medicoach-sync-contract.js';
import {
  MedicoachCorrectionError,
  getCorrectionPrefill,
  reconcileCorrection,
  submitCorrection,
} from '../src/medicoach-sync/summary-correction.js';

const SECRET = 'mc-mirror-secret';
const BASE = 'https://mc.example';
const REF = 'dolphins:s-x:f1';
/** Today's ref shapes: `tenant:series:fixture` and smart club's own `smartclub:<t>:fixture:…`. */
const TODAYS_REFS = [
  'dolphins:s-x:f1',
  'dolphins:s-corr-e2e-pw-t20:f5',
  'smartclub:dolphins:fixture:s-1712345678:f-12',
  'smartclub:titans:fixture:recipe:premier.t20:a:slot_3',
];

/** Medicoach's rule: each path segment percent-decoded, the query exactly as received. */
function mcSignedPathAndQuery(url: string): string {
  const u = url.slice(BASE.length);
  const q = u.indexOf('?');
  const path = q === -1 ? u : u.slice(0, q);
  const decoded = path
    .split('/')
    .map((s) => decodeURIComponent(s))
    .join('/');
  return q === -1 ? decoded : `${decoded}${u.slice(q)}`;
}

function mcVerifies(url: string, init: RequestInit): boolean {
  const h = init.headers as Record<string, string>;
  const ts = h['X-Sync-Timestamp'];
  const sig = h['X-Sync-Signature'];
  const body = typeof init.body === 'string' ? init.body : '';
  const expected = `sha256=${createHmac('sha256', SECRET)
    .update(`${ts}.${(init.method ?? 'GET').toUpperCase()}.${mcSignedPathAndQuery(url)}.${body}`)
    .digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(sig ?? '');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * A medicoach that verifies like the deployed one: 401 on a bad signature, else a coded §9
 * refusal (so a verified call surfaces as `MedicoachCorrectionError`, not an auth error).
 */
function mirrorMedicoach() {
  const calls: Array<{ url: string; verified: boolean }> = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const verified = mcVerifies(url, init ?? {});
    calls.push({ url, verified });
    return verified
      ? new Response(JSON.stringify({ error: 'no such fixture', code: 'FIXTURE_NOT_FOUND' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      : new Response(JSON.stringify({ error: 'bad signature' }), { status: 401 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const verifiedRefusal = (err: unknown) =>
  err instanceof MedicoachCorrectionError && err.code === 'FIXTURE_NOT_FOUND';

describe('path segments: literal, never percent-encoded', () => {
  test("summaryCorrectionPath keeps ':' literal", () => {
    const p = summaryCorrectionPath('dolphins:s-x:f1');
    assert.equal(p, '/integrations/smartclub/fixtures/dolphins:s-x:f1/summary-correction');
    assert.ok(!p.includes('%'));
  });

  test("for refs with ':' the wire path, the signed path and the decoded path are identical", () => {
    for (const ref of TODAYS_REFS) {
      for (const [method, pq] of [
        ['GET', summaryCorrectionPathAndQuery(ref, 'dolphins')],
        ['POST', summaryCorrectionPath(ref)],
        ['POST', summaryCorrectionReconcilePath(ref)],
      ] as const) {
        const wire = new URL(`${BASE}${pq}`);
        const wirePathAndQuery = `${wire.pathname}${wire.search}`;
        // What the client signs is exactly the path the wire carries…
        const headers = signRequest({ secret: SECRET, method, pathAndQuery: pq, body: '' });
        assert.equal(wirePathAndQuery, pq, `${ref}: the URL parser leaves the path alone`);
        // …and decoding it changes nothing.
        assert.equal(mcSignedPathAndQuery(`${BASE}${pq}`), pq, `${ref}: decoded == wire`);
        assert.ok(mcVerifies(`${BASE}${wirePathAndQuery}`, { method, headers, body: '' }));
      }
    }
  });

  test("today's refs and match ids pass the guard", () => {
    for (const ref of TODAYS_REFS) assert.doesNotThrow(() => summaryCorrectionPath(ref));
    assert.doesNotThrow(() => scorecardPathAndQuery('csa:pma-1', 'tour-9', 'dolphins'));
    assert.doesNotThrow(() => scorecardPathAndQuery('01J9ZK3Q5V8W', 'tour-9', 'dolphins'));
  });

  test('a segment outside [A-Za-z0-9._:~-] is refused (space, slash, %, ?, #, non-ASCII, empty, sub-delims, @, dot segments)', () => {
    for (const bad of [
      'dolphins:s x:f1',
      'dolphins/s:f1',
      'a%3Ab',
      'a?b',
      'a#b',
      'café',
      '',
      'a+b',
      'a;b',
      'a@b',
      "a'b",
      '.',
      '..',
    ]) {
      assert.throws(() => summaryCorrectionPath(bad), UnsafePathSegmentError, JSON.stringify(bad));
      assert.throws(
        () => scorecardPathAndQuery(bad, 't', 'dolphins'),
        UnsafePathSegmentError,
        JSON.stringify(bad),
      );
    }
    // Dots inside a segment are fine; only a whole `.` / `..` segment is a dot segment.
    assert.doesNotThrow(() => summaryCorrectionPath('a..b'));
    const caught = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e as UnsafePathSegmentError;
      }
      return undefined;
    };
    const refErr = caught(() => summaryCorrectionPath('dolphins:s x:f1'));
    assert.equal(refErr?.code, 'UNSAFE_PATH_SEGMENT');
    assert.equal(refErr?.kind, 'fixtureRef');
    // The error never carries the value.
    assert.ok(!refErr?.message.includes('s x'));
    assert.equal(caught(() => scorecardPathAndQuery('m 1', 't', 'dolphins'))?.kind, 'matchId');
  });
});

describe('§9 clients sign what medicoach verifies (decoded path + raw query)', () => {
  test('GET prefill', async () => {
    const mc = mirrorMedicoach();
    await assert.rejects(
      getCorrectionPrefill('dolphins', REF, { url: BASE, secret: SECRET, fetch: mc.fetch }),
      verifiedRefusal,
    );
    assert.equal(mc.calls.length, 1);
    assert.equal(mc.calls[0].verified, true);
    assert.equal(
      mc.calls[0].url,
      `${BASE}/integrations/smartclub/fixtures/dolphins:s-x:f1/summary-correction?tenant=dolphins`,
    );
  });

  test('POST submit', async () => {
    const mc = mirrorMedicoach();
    await assert.rejects(
      submitCorrection(
        REF,
        {
          tenant: 'dolphins',
          rev: 0,
          idempotencyKey: 'k-1',
          draft: {},
          actor: { name: 'A', email: 'a@example.com' },
        },
        { url: BASE, secret: SECRET, fetch: mc.fetch },
      ),
      verifiedRefusal,
    );
    assert.deepEqual(
      mc.calls.map((c) => c.verified),
      [true],
    );
  });

  test('POST reconcile', async () => {
    const mc = mirrorMedicoach();
    await assert.rejects(
      reconcileCorrection(
        REF,
        { tenant: 'dolphins', idempotencyKey: 'k-1' },
        { url: BASE, secret: SECRET, fetch: mc.fetch },
      ),
      verifiedRefusal,
    );
    assert.deepEqual(
      mc.calls.map((c) => c.verified),
      [true],
    );
    assert.ok(mc.calls[0].url.endsWith('/fixtures/dolphins:s-x:f1/summary-correction/reconcile'));
  });

  test('a ref that would need encoding (a space) is refused before any request', async () => {
    const mc = mirrorMedicoach();
    const deps = { url: BASE, secret: SECRET, fetch: mc.fetch };
    const ref = 'dolphins:s x:f1';
    await assert.rejects(getCorrectionPrefill('dolphins', ref, deps), UnsafePathSegmentError);
    await assert.rejects(
      submitCorrection(
        ref,
        {
          tenant: 'dolphins',
          rev: 0,
          idempotencyKey: 'k-1',
          draft: {},
          actor: { name: 'A', email: 'a@example.com' },
        },
        deps,
      ),
      UnsafePathSegmentError,
    );
    await assert.rejects(
      reconcileCorrection(ref, { tenant: 'dolphins', idempotencyKey: 'k-1' }, deps),
      UnsafePathSegmentError,
    );
    assert.equal(mc.calls.length, 0, 'nothing reached medicoach');
  });
});
