/**
 * The Sentry scrubber redacts `t=` link tokens (club signup, player /register, official
 * signup) wherever an event carries the query: the url, a bare query_string, Sentry's pair
 * form, and breadcrumbs. Run with tsx --test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrubEvent, scrubReportTokens } from '../src/instrument.js';

const TOKEN = '3f2a9c1e-1111-4222-8333-944455556666';

test('redacts ?t= and &t= in URLs, keeping other params', () => {
  assert.equal(
    scrubReportTokens(`https://api.example/official-signup?t=${TOKEN}`),
    'https://api.example/official-signup?t=[token]',
  );
  assert.equal(
    scrubReportTokens(`/register/club-a?x=1&t=${TOKEN}&y=2`),
    '/register/club-a?x=1&t=[token]&y=2',
  );
  assert.equal(scrubReportTokens('/club-signup?at=keep'), '/club-signup?at=keep');
});

test('redacts the request url, a string query_string, the pair form and breadcrumbs', () => {
  const event = {
    request: {
      url: `https://api.example/club-signup?t=${TOKEN}`,
      query_string: `t=${TOKEN}`,
    },
    extra: {
      pairs: [
        ['t', TOKEN],
        ['page', '2'],
      ],
    },
    breadcrumbs: [{ data: { url: `/official-signup?t=${TOKEN}` } }],
  };
  const out = JSON.stringify(scrubEvent(event));
  assert.ok(!out.includes(TOKEN), out);
  assert.ok(out.includes('"page","2"'), 'other pairs kept');
});

test('path tokens are still redacted', () => {
  assert.equal(
    scrubReportTokens(`/captains-report-link/${TOKEN}`),
    '/captains-report-link/[token]',
  );
});

// Review of #40: no user identity reaches Sentry (a cross-border processor), not even the sub.
test('minimiseApiEvent drops the user and the dev identity header, and scrubs tokens', async () => {
  const { minimiseApiEvent } = await import('../src/instrument.js');
  const out = minimiseApiEvent({
    user: { id: 'cognito-sub-123', email: 'a@b.test' },
    request: {
      url: `https://api.example/club-signup?t=${TOKEN}`,
      headers: { 'x-dev-auth': 'eyJ…', accept: 'application/json' },
    },
  });
  assert.equal(out.user, undefined);
  assert.deepEqual(out.request?.headers, { accept: 'application/json' });
  assert.ok(!JSON.stringify(out).includes(TOKEN));
});

test('the API never sets a Sentry user', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = new URL('../src/', import.meta.url);
  const offenders = readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.ts'))
    .filter((f) => /Sentry\.setUser\(/.test(readFileSync(new URL(f, dir), 'utf8')));
  assert.deepEqual(offenders, []);
});
