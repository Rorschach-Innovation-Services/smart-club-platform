/**
 * Turnstile (src/turnstile.ts) outcomes, owner decision Dec 2026: Cloudflare unreachable (network
 * error, timeout, HTTP 5xx) FAILS OPEN with a `TurnstileFailedOpen` metric for the alarm; a real
 * invalid token is still refused; a reachable Cloudflare answering garbage still fails closed.
 */
import { test, describe, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';

const turnstile = await import('../src/turnstile.js');
const metrics = await import('../src/metrics.js');
const { HttpError } = await import('../src/auth.js');

let lines: string[] = [];
const counted = (name: string) => lines.filter((l) => l.includes(`"${name}"`)).length;
let answer: () => Promise<Response>;

before(() => {
  process.env.TURNSTILE_SECRET_KEY = 'test-secret';
  turnstile.setTurnstileFetchForTests((async () => answer()) as never);
});
after(() => {
  delete process.env.TURNSTILE_SECRET_KEY;
  turnstile.setTurnstileFetchForTests(null);
  metrics.setMetricSinkForTests(null);
});
beforeEach(() => {
  lines = [];
  metrics.setMetricSinkForTests((l) => lines.push(l));
});

const verify = () => turnstile.verifyTurnstile('tok', 'player-registration', '198.51.100.7');
const status = async (p: Promise<void>) => {
  try {
    await p;
    return 'pass';
  } catch (err) {
    assert.ok(err instanceof HttpError);
    return `${err.status}:${(err.details as { code?: string } | undefined)?.code}`;
  }
};
const named = (name: string) => Object.assign(new Error(name), { name });

describe('Cloudflare unreachable: fail open, loudly', () => {
  for (const [label, make] of [
    ['a network error', () => new TypeError('fetch failed')],
    ['the timeout', () => named('TimeoutError')],
    ['an abort', () => named('AbortError')],
  ] as const) {
    test(`${label} lets the form through and counts TurnstileFailedOpen`, async () => {
      answer = async () => {
        throw make();
      };
      assert.equal(await status(verify()), 'pass');
      assert.equal(counted('TurnstileFailedOpen'), 1);
      assert.equal(counted('TurnstileFailed'), 0);
      assert.equal(counted('TurnstileUnavailable'), 0);
    });
  }

  test('an HTTP 5xx from Siteverify is an outage too', async () => {
    answer = async () => new Response('bad gateway', { status: 502 });
    assert.equal(await status(verify()), 'pass');
    assert.equal(counted('TurnstileFailedOpen'), 1);
  });
});

describe('a verdict is always honoured', () => {
  test('a real invalid token is refused (403), never admitted by the fail-open path', async () => {
    answer = async () =>
      new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }));
    assert.equal(await status(verify()), '403:bot_check_failed');
    assert.equal(counted('TurnstileFailed'), 1);
    assert.equal(counted('TurnstileFailedOpen'), 0);
  });

  test('a token solved on another form is refused', async () => {
    answer = async () => new Response(JSON.stringify({ success: true, action: 'club-signup' }));
    assert.equal(await status(verify()), '403:bot_check_failed');
  });

  test('a missing token is refused without calling Cloudflare', async () => {
    let called = false;
    answer = async () => {
      called = true;
      throw new TypeError('fetch failed');
    };
    assert.equal(
      await status(turnstile.verifyTurnstile(undefined, 'player-registration')),
      '403:bot_check_failed',
    );
    assert.equal(called, false, 'no fail-open for a form that sent no token');
  });

  test('a reachable Cloudflare answering garbage fails closed (503)', async () => {
    answer = async () => new Response('<html>not json</html>', { status: 200 });
    assert.equal(await status(verify()), '503:bot_check_unavailable');
    assert.equal(counted('TurnstileUnavailable'), 1);
    assert.equal(counted('TurnstileFailedOpen'), 0);
  });

  test('a pass passes', async () => {
    answer = async () =>
      new Response(JSON.stringify({ success: true, action: 'player-registration' }));
    assert.equal(await status(verify()), 'pass');
    assert.equal(lines.length, 0);
  });
});
