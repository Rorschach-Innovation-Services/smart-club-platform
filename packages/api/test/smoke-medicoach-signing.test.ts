/**
 * scripts/smoke-medicoach-signing.ts — the post-deploy signed-request check. The verdicts are
 * pure; the two calls run against an in-process medicoach that verifies the signature as
 * deployed medicoach does (medicoach-mirror), with the right secret and a wrong one.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  SMOKE_EXIT,
  classifyAnswer,
  classifyCorrectionError,
  parseSmokeArgs,
  runSmoke,
} from '../scripts/smoke-medicoach-signing.js';
import {
  MedicoachCorrectionAuthError,
  MedicoachCorrectionError,
  MedicoachCorrectionUnavailableError,
  MedicoachCorrectionUnreachableError,
} from '../src/medicoach-sync/summary-correction.js';
import { verifySignature } from '../src/medicoach-sync-contract.js';
import { medicoachVerifiedPathAndQuery } from './medicoach-mirror.js';

describe('classifyAnswer', () => {
  test('2xx is signed OK', () => {
    assert.deepEqual(classifyAnswer(200, null), { verdict: 'signed-ok', detail: 'HTTP 200' });
  });
  test('a coded business refusal proves the signature passed', () => {
    for (const code of ['NO_MC_TEAM', 'CORRECTION_WINDOW_CLOSED', 'FIXTURE_NOT_FOUND'])
      assert.equal(classifyAnswer(409, code).verdict, 'signed-ok');
    assert.equal(classifyAnswer(404, 'FIXTURE_NOT_FOUND').verdict, 'signed-ok');
  });
  test('401/403 and medicoach_auth_failed are auth failures, whatever the code', () => {
    assert.equal(classifyAnswer(401, null).verdict, 'auth-failed');
    assert.equal(classifyAnswer(403, 'NO_MC_TEAM').verdict, 'auth-failed');
    assert.equal(classifyAnswer(502, 'medicoach_auth_failed').verdict, 'auth-failed');
  });
  test('a 5xx, or a 4xx with no code, says nothing about the signature', () => {
    assert.equal(classifyAnswer(500, null).verdict, 'inconclusive');
    assert.equal(classifyAnswer(503, 'CRICKET_SUMMARY_SHEET_CHECK_FAILED').verdict, 'inconclusive');
    assert.equal(classifyAnswer(404, null).verdict, 'inconclusive');
  });
  test('exit status: non-zero for everything but signed OK', () => {
    assert.deepEqual(SMOKE_EXIT, {
      'signed-ok': 0,
      'auth-failed': 1,
      'not-configured': 1,
      inconclusive: 2,
    });
  });
});

describe('classifyCorrectionError (the §9 client’s errors)', () => {
  test('each error kind maps to its verdict', () => {
    assert.equal(
      classifyCorrectionError(new MedicoachCorrectionAuthError(401)).verdict,
      'auth-failed',
    );
    assert.equal(
      classifyCorrectionError(new MedicoachCorrectionError(409, 'NO_MC_TEAM', 'no team', {}))
        .verdict,
      'signed-ok',
    );
    assert.equal(
      classifyCorrectionError(new MedicoachCorrectionUnreachableError('x')).verdict,
      'inconclusive',
    );
    assert.equal(
      classifyCorrectionError(
        new MedicoachCorrectionUnavailableError('medicoach answered HTTP 502'),
      ).verdict,
      'inconclusive',
    );
    assert.equal(classifyCorrectionError(new Error('boom')).verdict, 'inconclusive');
  });
});

describe('parseSmokeArgs', () => {
  test('space- or =-separated flags; --ref optional', () => {
    assert.deepEqual(parseSmokeArgs(['--stage', 'dev', '--tenant', 'dolphins']), {
      stage: 'dev',
      tenant: 'dolphins',
      ref: null,
    });
    assert.deepEqual(
      parseSmokeArgs(['--stage=dev', '--tenant=t', '--ref=smartclub:t:fixture:s:f']),
      {
        stage: 'dev',
        tenant: 't',
        ref: 'smartclub:t:fixture:s:f',
      },
    );
  });
  test('refuses a missing value, an unknown flag, and a missing --stage/--tenant', () => {
    assert.throws(() => parseSmokeArgs(['--stage']), /needs a value/);
    assert.throws(() => parseSmokeArgs(['--stage', '--tenant', 't']), /needs a value/);
    assert.throws(() => parseSmokeArgs(['--stage', 'dev', '--tenant', 't', '--x', 'y']), /unknown/);
    assert.throws(() => parseSmokeArgs(['--tenant', 't']), /--stage is required/);
    assert.throws(() => parseSmokeArgs(['--stage', 'dev']), /--tenant is required/);
  });
});

describe('runSmoke against a signature-checking medicoach', () => {
  const SECRET = 'smoke-test-secret';
  const URL_BASE = 'https://medicoach.test';
  /** Verifies like deployed medicoach; answers per path. Records what it was asked. */
  function medicoach(answer: (path: string) => { status: number; body: unknown }) {
    const seen: Array<{ method: string; path: string }> = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const raw = `${url.pathname}${url.search}`;
      const headers = new Headers(init?.headers);
      seen.push({ method: init?.method ?? 'GET', path: url.pathname });
      const ok = verifySignature({
        secret: SECRET,
        method: init?.method ?? 'GET',
        pathAndQuery: medicoachVerifiedPathAndQuery(raw),
        body: '',
        timestampHeader: headers.get('x-sync-timestamp') ?? undefined,
        signatureHeader: headers.get('x-sync-signature') ?? undefined,
      }).ok;
      const { status, body } = ok
        ? answer(url.pathname)
        : { status: 401, body: { error: 'bad signature' } };
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    return { fetchImpl, seen };
  }

  test('no ref: one signed GET of /changes; the right secret is signed OK, a wrong one is not', async () => {
    const mc = medicoach(() => ({
      status: 200,
      body: { version: 1, tenant: 't', nextCursor: null, hasMore: false, fixtures: [] },
    }));
    const args = { stage: 'dev', tenant: 't', ref: null };
    const ok = await runSmoke(args, { url: URL_BASE, secret: SECRET, fetch: mc.fetchImpl });
    assert.equal(ok.verdict, 'signed-ok');
    const bad = await runSmoke(args, { url: URL_BASE, secret: 'wrong', fetch: mc.fetchImpl });
    assert.equal(bad.verdict, 'auth-failed');
    assert.deepEqual(
      mc.seen.map((s) => [s.method, s.path]),
      [
        ['GET', '/integrations/smartclub/changes'],
        ['GET', '/integrations/smartclub/changes'],
      ],
    );
  });

  test('a ref: the §9 prefill GET; a coded 409 is signed OK, a wrong secret an auth failure', async () => {
    const mc = medicoach(() => ({
      status: 409,
      body: { error: 'neither side plays on medicoach', code: 'NO_MC_TEAM' },
    }));
    const args = { stage: 'dev', tenant: 't', ref: 'smartclub:t:fixture:s1:f1' };
    const ok = await runSmoke(args, { url: URL_BASE, secret: SECRET, fetch: mc.fetchImpl });
    assert.deepEqual(ok, { verdict: 'signed-ok', detail: 'HTTP 409 NO_MC_TEAM' });
    const bad = await runSmoke(args, { url: URL_BASE, secret: 'wrong', fetch: mc.fetchImpl });
    assert.equal(bad.verdict, 'auth-failed');
    assert.ok(mc.seen.every((s) => s.method === 'GET'));
    assert.equal(
      mc.seen[0].path,
      '/integrations/smartclub/fixtures/smartclub:t:fixture:s1:f1/summary-correction',
    );
  });

  test('no URL or secret on the stage: not configured, nothing sent', async () => {
    const mc = medicoach(() => ({ status: 200, body: {} }));
    const out = await runSmoke(
      { stage: 'dev', tenant: 't', ref: null },
      { url: '', secret: SECRET, fetch: mc.fetchImpl },
    );
    assert.equal(out.verdict, 'not-configured');
    assert.equal(mc.seen.length, 0);
  });
});
