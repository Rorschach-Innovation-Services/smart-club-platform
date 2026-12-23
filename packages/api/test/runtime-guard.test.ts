/**
 * runtime-guard.ts (security plan Task 6.2): the API refuses to START with a dev-only trust path
 * switched on where it must never be. The pure checks are tested directly; the startup refusal
 * itself is tested by loading the real API module in a child process, the way a Lambda init does.
 */
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertApiRuntimeSafe,
  assertNoLocalAuthOutsideLocal,
  devTenantHeaderAllowed,
} from '../src/runtime-guard.js';

const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = (e: Record<string, string>) => e as NodeJS.ProcessEnv;

describe('assertNoLocalAuthOutsideLocal', () => {
  test('allows the offline stack (STAGE=local, LOCAL_AUTH=1, not a Lambda)', () => {
    assert.doesNotThrow(() =>
      assertNoLocalAuthOutsideLocal(env({ STAGE: 'local', LOCAL_AUTH: '1' })),
    );
  });
  test('allows prod without LOCAL_AUTH', () => {
    assert.doesNotThrow(() => assertNoLocalAuthOutsideLocal(env({ STAGE: 'prod' })));
  });
  test('refuses LOCAL_AUTH on STAGE=prod', () => {
    assert.throws(
      () => assertNoLocalAuthOutsideLocal(env({ STAGE: 'prod', LOCAL_AUTH: '1' })),
      /LOCAL_AUTH is set on the prod stage/,
    );
  });
  test('refuses LOCAL_AUTH under `sst shell --stage prod` (SST_STAGE)', () => {
    assert.throws(
      () => assertNoLocalAuthOutsideLocal(env({ SST_STAGE: 'prod', LOCAL_AUTH: '1' })),
      /prod stage/,
    );
  });
  test('refuses LOCAL_AUTH when the only stage signal is SST_RESOURCE_App (sst shell child)', () => {
    // `sst shell --stage prod -- tsx <script>` need not export SST_STAGE; the linked-resource
    // blob still names the stage, and sstStage() (env.ts) reads it there.
    const app = JSON.stringify({ name: 'smart-club', stage: 'prod' });
    assert.throws(
      () => assertNoLocalAuthOutsideLocal(env({ SST_RESOURCE_App: app, LOCAL_AUTH: '1' })),
      /prod stage/,
    );
    const dev = JSON.stringify({ name: 'smart-club', stage: 'dev' });
    assert.doesNotThrow(() =>
      assertNoLocalAuthOutsideLocal(env({ SST_RESOURCE_App: dev, LOCAL_AUTH: '1' })),
    );
    assert.doesNotThrow(
      () => assertNoLocalAuthOutsideLocal(env({ SST_RESOURCE_App: '{not json', LOCAL_AUTH: '1' })),
      'an unreadable blob names no stage',
    );
  });
  test('refuses any non-empty LOCAL_AUTH value, not just "1"', () => {
    assert.throws(() => assertNoLocalAuthOutsideLocal(env({ STAGE: 'prod', LOCAL_AUTH: 'true' })));
  });
  test('refuses LOCAL_AUTH on any Lambda, dev stages included', () => {
    assert.throws(
      () =>
        assertNoLocalAuthOutsideLocal(
          env({ STAGE: 'dev', LOCAL_AUTH: '1', AWS_LAMBDA_FUNCTION_NAME: 'Api' }),
        ),
      /on a Lambda/,
    );
  });
});

describe('assertApiRuntimeSafe', () => {
  test('refuses an API Lambda with no STAGE', () => {
    assert.throws(
      () => assertApiRuntimeSafe(env({ AWS_LAMBDA_FUNCTION_NAME: 'Api' })),
      /STAGE is not set/,
    );
  });
  test('allows an API Lambda with a STAGE', () => {
    assert.doesNotThrow(() =>
      assertApiRuntimeSafe(env({ AWS_LAMBDA_FUNCTION_NAME: 'Api', STAGE: 'prod' })),
    );
  });
  test('allows a test or script process with no STAGE (not a Lambda)', () => {
    assert.doesNotThrow(() => assertApiRuntimeSafe(env({})));
  });
});

describe('devTenantHeaderAllowed (x-tenant)', () => {
  test('never on prod', () => {
    assert.equal(devTenantHeaderAllowed(env({ STAGE: 'prod' })), false);
    assert.equal(
      devTenantHeaderAllowed(env({ STAGE: 'prod', AWS_LAMBDA_FUNCTION_NAME: 'Api' })),
      false,
    );
  });
  test('never on a Lambda with no STAGE', () => {
    assert.equal(devTenantHeaderAllowed(env({ AWS_LAMBDA_FUNCTION_NAME: 'Api' })), false);
  });
  test('on dev stages and the offline stack', () => {
    assert.equal(devTenantHeaderAllowed(env({ STAGE: 'dev' })), true);
    assert.equal(devTenantHeaderAllowed(env({ STAGE: 'local' })), true);
    assert.equal(devTenantHeaderAllowed(env({})), true);
  });
});

/** Load the real API module (src/index.ts) in a fresh process with exactly `extra` as its env. */
function loadApi(extra: Record<string, string>) {
  return spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      'await import("./src/index.ts"); console.log("API_LOADED"); process.exit(0)',
    ],
    {
      cwd: API_ROOT,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        TABLE_NAME: 'runtime-guard-test',
        AWS_REGION: 'af-south-1',
        ...extra,
      },
    },
  );
}

describe('the API module refuses to start (Lambda init)', () => {
  test('control: loads with STAGE=prod and no LOCAL_AUTH', () => {
    const r = loadApi({ STAGE: 'prod', AWS_LAMBDA_FUNCTION_NAME: 'Api' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /API_LOADED/);
  });
  test('STAGE=prod with LOCAL_AUTH=1 throws at load', () => {
    const r = loadApi({ STAGE: 'prod', LOCAL_AUTH: '1' });
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout, /API_LOADED/);
    assert.match(r.stderr, /Refusing to start: LOCAL_AUTH is set on the prod stage/);
  });
  test('a script under `sst shell --stage prod` (SST_RESOURCE_App only) with LOCAL_AUTH throws at load', () => {
    const r = loadApi({
      SST_RESOURCE_App: JSON.stringify({ name: 'smart-club', stage: 'prod' }),
      LOCAL_AUTH: '1',
    });
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout, /API_LOADED/);
    assert.match(r.stderr, /Refusing to start: LOCAL_AUTH is set on the prod stage/);
  });
  test('a Lambda with no STAGE throws at load', () => {
    const r = loadApi({ AWS_LAMBDA_FUNCTION_NAME: 'Api' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Refusing to start: STAGE is not set/);
  });
});
