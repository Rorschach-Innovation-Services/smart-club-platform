/**
 * scripts/smoke-medicoach-signing.ts — the post-deploy signed-request check. The verdicts are
 * pure; the two calls run against an in-process medicoach that verifies the signature as
 * deployed medicoach does (medicoach-mirror), with the right secret and a wrong one.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  SMOKE_EXIT,
  classifyAnswer,
  classifyCorrectionError,
  codeOf,
  main,
  parseSmokeArgs,
  runSmoke,
  settingSource,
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
  test('one of §9’s own business refusals proves the signature passed', () => {
    for (const code of ['NO_MC_TEAM', 'CORRECTION_WINDOW_CLOSED', 'FIXTURE_NOT_FOUND'])
      assert.equal(classifyAnswer(409, code).verdict, 'signed-ok');
    assert.equal(classifyAnswer(404, 'FIXTURE_NOT_FOUND').verdict, 'signed-ok');
  });
  test('any other code (not on the §9 allowlist) proves nothing', () => {
    for (const code of ['BAD_REQUEST', 'NOT_FOUND', 'RATE_LIMITED', 'whatever'])
      assert.equal(classifyAnswer(409, code).verdict, 'inconclusive', code);
  });
  test('503 SYNC_DISABLED is its own verdict (medicoach has no secret on this stage)', () => {
    assert.deepEqual(classifyAnswer(503, 'SYNC_DISABLED'), {
      verdict: 'sync-disabled',
      detail: 'HTTP 503 SYNC_DISABLED',
    });
    assert.equal(classifyAnswer(500, 'SYNC_DISABLED').verdict, 'inconclusive');
  });
  test('codeOf reads a §9 body and medicoach’s generic envelope', () => {
    assert.equal(codeOf({ error: 'x', code: 'NO_MC_TEAM' }), 'NO_MC_TEAM');
    assert.equal(codeOf({ error: { code: 'SYNC_DISABLED', message: 'off' } }), 'SYNC_DISABLED');
    assert.equal(codeOf({ error: 'x' }), null);
    assert.equal(codeOf(null), null);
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
      'sync-disabled': 1,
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
      expectKey: null,
    });
    assert.deepEqual(
      parseSmokeArgs(['--stage=dev', '--tenant=t', '--ref=smartclub:t:fixture:s:f']),
      {
        stage: 'dev',
        tenant: 't',
        ref: 'smartclub:t:fixture:s:f',
        expectKey: null,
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
  test('a stray positional argument is refused without being echoed', () => {
    for (const argv of [
      ['--stage', 'dev', '--tenant', 't', 's3cr3t-value'],
      ['https://user:pw@mc.example.test', '--stage', 'dev', '--tenant', 't'],
    ])
      assert.throws(
        () => parseSmokeArgs(argv),
        (err: Error) =>
          /unexpected argument/.test(err.message) &&
          !err.message.includes('s3cr3t') &&
          !err.message.includes('mc.example'),
      );
  });
  test('--ref must be one of this tenant’s refs', () => {
    assert.throws(
      () =>
        parseSmokeArgs(['--stage', 'dev', '--tenant', 't', '--ref', 'smartclub:other:fixture:s:f']),
      /must be one of this tenant's refs/,
    );
    assert.throws(
      () =>
        parseSmokeArgs(['--stage', 'dev', '--tenant', 't', '--ref', 'smartclub:tt:fixture:s:f']),
      /must be one of this tenant's refs/,
    );
    assert.throws(
      () => parseSmokeArgs(['--stage', 'dev', '--tenant', 't', '--ref', 'fixture:s:f']),
      /must be one of this tenant's refs/,
    );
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
      body: { version: 1, tenant: 't', nextCursor: '', hasMore: false, fixtures: [] },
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

  test('no ref: a 2xx counts only if it is a §1 page for this tenant', async () => {
    const args = { stage: 'dev', tenant: 't', ref: null };
    const run = (body: unknown) =>
      runSmoke(args, {
        url: URL_BASE,
        secret: SECRET,
        fetch: medicoach(() => ({ status: 200, body })).fetchImpl,
      });
    const page = { version: 1, tenant: 't', nextCursor: 'c1', hasMore: false, fixtures: [] };
    assert.deepEqual(await run(page), { verdict: 'signed-ok', detail: 'HTTP 200 §1 /changes' });
    assert.deepEqual(await run({ ok: true }), {
      verdict: 'inconclusive',
      detail: 'HTTP 200, not a §1 /changes page',
    });
    assert.deepEqual(await run('<html>captive portal</html>'), {
      verdict: 'inconclusive',
      detail: 'HTTP 200, not a §1 /changes page',
    });
    assert.deepEqual(await run({ ...page, tenant: 'someone-else' }), {
      verdict: 'inconclusive',
      detail: 'HTTP 200, answered for another tenant',
    });
  });

  test("no ref: medicoach's 503 SYNC_DISABLED envelope is sync-disabled", async () => {
    const mc = medicoach(() => ({
      status: 503,
      body: { error: { code: 'SYNC_DISABLED', message: 'Smart Club sync is not configured' } },
    }));
    const out = await runSmoke(
      { stage: 'dev', tenant: 't', ref: null },
      { url: URL_BASE, secret: SECRET, fetch: mc.fetchImpl },
    );
    assert.deepEqual(out, { verdict: 'sync-disabled', detail: 'HTTP 503 SYNC_DISABLED' });
  });

  test('a ref: a coded answer off the §9 allowlist is inconclusive', async () => {
    const mc = medicoach(() => ({ status: 409, body: { error: 'nope', code: 'SOMETHING_ELSE' } }));
    const out = await runSmoke(
      { stage: 'dev', tenant: 't', ref: 'smartclub:t:fixture:s1:f1' },
      { url: URL_BASE, secret: SECRET, fetch: mc.fetchImpl },
    );
    assert.equal(out.verdict, 'inconclusive');
  });
});

describe('main(): the stage guard, the exit status, and what it prints', () => {
  const SECRET = 'smoke-main-secret-value';
  const URL_BASE = 'https://mc-main.example.test';
  const REF = 'smartclub:t:fixture:s1:f1';
  const KEYS = [
    'SST_STAGE',
    'SST_RESOURCE_App',
    'MEDICOACH_SYNC_URL',
    'MEDICOACH_SYNC_SECRET',
    'SST_RESOURCE_MedicoachSyncUrl',
    'SST_RESOURCE_MedicoachSyncSecret',
    'MEDICOACH_SYNC_KEYS',
  ];
  let saved: Record<string, string | undefined> = {};
  let out: string[] = [];
  const realLog = console.log;
  const realErr = console.error;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    out = [];
    console.log = (...a: unknown[]) => void out.push(a.join(' '));
    console.error = (...a: unknown[]) => void out.push(a.join(' '));
  });
  afterEach(() => {
    console.log = realLog;
    console.error = realErr;
    for (const k of KEYS)
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
  });
  /** Medicoach answering every GET as given; counts the calls. Signature checked. */
  function mc(status: number, body: unknown) {
    let calls = 0;
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      calls++;
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const ok = verifySignature({
        secret: SECRET,
        method: 'GET',
        pathAndQuery: medicoachVerifiedPathAndQuery(`${url.pathname}${url.search}`),
        body: '',
        timestampHeader: headers.get('x-sync-timestamp') ?? undefined,
        signatureHeader: headers.get('x-sync-signature') ?? undefined,
      }).ok;
      return new Response(JSON.stringify(ok ? body : { error: 'bad signature' }), {
        status: ok ? status : 401,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    return { fetchImpl, calls: () => calls };
  }
  const linked = () => {
    process.env.SST_RESOURCE_App = JSON.stringify({ name: 'smart-club', stage: 'dev' });
    process.env.SST_RESOURCE_MedicoachSyncUrl = JSON.stringify({ value: URL_BASE });
    process.env.SST_RESOURCE_MedicoachSyncSecret = JSON.stringify({ value: SECRET });
  };

  test('a --stage that is not the sst shell stage is refused (exit 1) before any request', async () => {
    linked();
    const m = mc(200, {});
    assert.equal(await main(['--stage', 'prod', '--tenant', 't'], { fetch: m.fetchImpl }), 1);
    assert.equal(m.calls(), 0);
    assert.match(out.join('\n'), /REFUSED: --stage=prod but sst shell stage is dev/);
    assert.equal(await main(['--stage', 'dev'], { fetch: m.fetchImpl }), 1);
    assert.equal(m.calls(), 0);
  });

  test('--expect-key: a legacy fallback or another key exits 1 before any request', async () => {
    linked();
    const page = { version: 1, tenant: 't', nextCursor: 'c', hasMore: false, fixtures: [] };
    const m = mc(200, page);
    const argv = ['--stage', 'dev', '--tenant', 't', '--expect-key', 'sc-t-1'];
    // No MedicoachSyncKeys entry: this stage would sign legacy v1.
    assert.equal(await main(argv, { fetch: m.fetchImpl }), 1);
    assert.match(out.join('\n'), /REFUSED: --expect-key=sc-t-1 but this stage signs legacy v1/);
    process.env.MEDICOACH_SYNC_KEYS = JSON.stringify({
      t: { kid: 'sc-t-2', secret: 'x'.repeat(40) },
    });
    assert.equal(await main(argv, { fetch: m.fetchImpl }), 1);
    assert.match(out.join('\n'), /but this stage signs v2 with key sc-t-2/);
    assert.equal(m.calls(), 0);
    // The expected key: the request goes out.
    process.env.MEDICOACH_SYNC_KEYS = JSON.stringify({
      t: { kid: 'sc-t-1', secret: 'x'.repeat(40) },
    });
    await main(argv, { fetch: m.fetchImpl });
    assert.equal(m.calls(), 1);
    assert.equal(parseSmokeArgs(argv).expectKey, 'sc-t-1');
  });

  test('a signed-ok run says it proved read-live only, not push', async () => {
    linked();
    const page = { version: 1, tenant: 't', nextCursor: 'c', hasMore: false, fixtures: [] };
    assert.equal(
      await main(['--stage', 'dev', '--tenant', 't'], { fetch: mc(200, page).fetchImpl }),
      0,
    );
    assert.match(out.join('\n'), /read check only: this proves read-live, not push/);
  });

  test('a ref of another tenant exits 1 before any request', async () => {
    linked();
    const m = mc(200, {});
    const argv = ['--stage', 'dev', '--tenant', 't', '--ref', 'smartclub:x:fixture:s:f'];
    assert.equal(await main(argv, { fetch: m.fetchImpl }), 1);
    assert.equal(m.calls(), 0);
  });

  test('exit status per verdict: 0 signed OK, 1 auth failed / sync disabled / not configured, 2 inconclusive', async () => {
    linked();
    const page = { version: 1, tenant: 't', nextCursor: 'c', hasMore: false, fixtures: [] };
    const argv = ['--stage', 'dev', '--tenant', 't'];
    assert.equal(await main(argv, { fetch: mc(200, page).fetchImpl }), 0);
    assert.equal(
      await main(argv, {
        fetch: mc(503, { error: { code: 'SYNC_DISABLED', message: 'off' } }).fetchImpl,
      }),
      1,
    );
    assert.equal(await main(argv, { fetch: mc(502, {}).fetchImpl }), 2);
    process.env.MEDICOACH_SYNC_SECRET = 'not-the-secret';
    assert.equal(await main(argv, { fetch: mc(200, page).fetchImpl }), 1);
    assert.match(out.join('\n'), /auth-failed/);
    process.env.MEDICOACH_SYNC_SECRET = '';
    assert.equal(await main(argv, { fetch: mc(200, page).fetchImpl }), 1);
    assert.match(out.join('\n'), /not-configured/);
  });

  test('a 200 prefill full of names prints no name, ref, URL or secret: only the verdict and where the settings came from', async () => {
    linked();
    const prefill = {
      data: {
        externalRef: REF,
        fixture: {
          date: '2026-12-13',
          homeName: 'Alpha CC',
          awayName: 'Beta CC',
          competitionName: null,
        },
        window: {
          opensAt: '2026-12-14T22:00:00.000Z',
          closesAt: '2026-12-22T22:00:00.000Z',
          open: true,
        },
        scoringSide: 'home',
        sides: { us: 'Alpha CC', them: 'Beta CC' },
        competitionOversPerSide: 20,
        roster: [
          { id: 'p1', name: 'Sipho Ndlovu' },
          { id: 'p2', name: 'Thandeka Mokoena' },
        ],
        draft: { innings: [] },
        rev: 3,
        liveRev: 17,
        origin: 'live',
        openScorerDraft: false,
        overridden: false,
        currentResult: { summary: 'Alpha CC won by 6 wickets', winner: 'home', method: 'normal' },
        validatorSha: 'abc123',
      },
    };
    const m = mc(200, prefill);
    const code = await main(['--stage', 'dev', '--tenant', 't', '--ref', REF], {
      fetch: m.fetchImpl,
    });
    assert.equal(code, 0);
    assert.equal(m.calls(), 1);
    const printed = out.join('\n');
    assert.match(printed, /: signed-ok/);
    assert.match(printed, /url from linked resource MedicoachSyncUrl/);
    assert.match(printed, /secret from linked resource MedicoachSyncSecret/);
    for (const leak of [
      'Sipho',
      'Ndlovu',
      'Thandeka',
      'Mokoena',
      'Alpha',
      'Beta',
      REF,
      'fixture:s1',
      URL_BASE,
      'mc-main.example',
      SECRET,
    ])
      assert.ok(!printed.includes(leak), `printed "${leak}"`);
  });

  test('settingSource names the env override over the linked resource', () => {
    const env = {
      MEDICOACH_SYNC_URL: 'x',
      SST_RESOURCE_MedicoachSyncUrl: '{"value":"y"}',
    } as NodeJS.ProcessEnv;
    assert.equal(
      settingSource('MEDICOACH_SYNC_URL', 'MedicoachSyncUrl', env),
      'env MEDICOACH_SYNC_URL',
    );
    assert.equal(
      settingSource('MEDICOACH_SYNC_SECRET', 'MedicoachSyncUrl', env),
      'linked resource MedicoachSyncUrl',
    );
    assert.equal(settingSource('A', 'B', {} as NodeJS.ProcessEnv), 'unset');
  });
});
