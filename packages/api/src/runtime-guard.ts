/**
 * Startup refusals for the two dev-only trust paths (security plan Task 6.2).
 *
 * - `LOCAL_AUTH=1` makes `authenticate` trust an unsigned `x-dev-auth` header instead of a
 *   Cognito token, and makes env.ts fall back to fixed, publicly known link secrets. It exists
 *   only for the offline stack (local/server.ts).
 * - The `x-tenant` header picks the tenant in dev. resolveTenant() ignores it only when
 *   `STAGE === 'prod'`, so a prod Lambda that lost its STAGE would start trusting it.
 *
 * Both used to depend on nobody setting the wrong variable. These checks throw at module load
 * instead, so a misconfigured Lambda fails its init (a loud, visible deploy failure) rather
 * than serving one request with the bypass on. Pure functions over `env` so they are testable.
 */
import { sstStage } from './stage.js';

/**
 * True when the process runs against prod: the deployed Lambda (STAGE), or `sst shell` and any
 * SST-linked process (sstStage: SST_STAGE, else the stage inside SST_RESOURCE_App, which is what
 * `sst shell` hands a child that does not export SST_STAGE).
 */
function isProd(env: NodeJS.ProcessEnv): boolean {
  return env.STAGE?.trim() === 'prod' || sstStage(env) === 'prod';
}

/**
 * Throw when the dev identity bypass is switched on where it must never be: the prod stage, or
 * any Lambda at all (no deployed function sets LOCAL_AUTH; the offline stack is not a Lambda).
 * Any non-empty value counts, not just '1', so a typo cannot slip past the check.
 */
export function assertNoLocalAuthOutsideLocal(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.LOCAL_AUTH) return;
  if (isProd(env)) {
    throw new Error('Refusing to start: LOCAL_AUTH is set on the prod stage (dev auth bypass)');
  }
  if (env.AWS_LAMBDA_FUNCTION_NAME) {
    throw new Error('Refusing to start: LOCAL_AUTH is set on a Lambda (dev auth bypass)');
  }
}

/**
 * The API Lambda's startup check: no LOCAL_AUTH (above), and STAGE must be set. Without STAGE
 * resolveTenant() would treat the function as a dev stage and honour the `x-tenant` header.
 */
export function assertApiRuntimeSafe(env: NodeJS.ProcessEnv = process.env): void {
  assertNoLocalAuthOutsideLocal(env);
  if (env.AWS_LAMBDA_FUNCTION_NAME && !env.STAGE?.trim()) {
    throw new Error(
      'Refusing to start: STAGE is not set on the API Lambda (the dev-only x-tenant header would be trusted)',
    );
  }
}

/** True when the dev-only `x-tenant` header may choose the tenant (never on prod). */
export function devTenantHeaderAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.STAGE?.trim()) return env.STAGE !== 'prod';
  return !env.AWS_LAMBDA_FUNCTION_NAME;
}
