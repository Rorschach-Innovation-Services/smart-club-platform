/**
 * Queue one tenant's medicoach sync run NOW, without waiting for it: an asynchronous
 * (`InvocationType: 'Event'`) invoke of the existing sync cron Lambda with `{ tenant }`.
 *
 * The function's async invoke config allows no retries (sst.config.ts,
 * `MedicoachSyncPullerAsyncConfig`): a failed run is covered by the next scheduled one.
 *
 * Used after a result correction (contract §9) so the corrected result reaches FIXRESULT#
 * within seconds. The sync runs in the cron Lambda, not in the API request, on purpose:
 *  - a pull can outlast the API gateway's 30 s limit;
 *  - the cron Lambda carries the WhatsApp/email config, so the captain's-report hooks behave
 *    exactly as for any pulled result (20:00 gate, never twice).
 *
 * `MEDICOACH_SYNC_FUNCTION_NAME` unset (local dev, tests) ⇒ nothing is queued (and the Lambda
 * SDK is never loaded) and `false` comes back; the 15-minute cron still brings the result. Never throws: a failed invoke is
 * logged, reported to Sentry and answered `false`.
 */
import type { LambdaClient } from '@aws-sdk/client-lambda';

// The Lambda SDK is loaded on first use only (after a correction), not on every API cold start.
type LambdaSdk = typeof import('@aws-sdk/client-lambda');
let sdk: Promise<LambdaSdk> | null = null;
let client: LambdaClient | null = null;
const lambdaSdk = () => (sdk ??= import('@aws-sdk/client-lambda'));

/** The cron event that runs ONE tenant (see `cron.ts`). */
export interface TenantSyncEvent {
  tenant: string;
  reason: 'result-correction';
}

export function syncFunctionName(): string {
  return process.env.MEDICOACH_SYNC_FUNCTION_NAME ?? '';
}

export async function queueTenantSync(
  tenant: string,
  reason: TenantSyncEvent['reason'],
): Promise<boolean> {
  const functionName = syncFunctionName();
  if (!functionName) {
    console.log(
      `[medicoach-sync] ${tenant}: no sync function configured — ${reason} run not queued`,
    );
    return false;
  }
  try {
    const { InvokeCommand, LambdaClient } = await lambdaSdk();
    client ??= new LambdaClient({});
    const event: TenantSyncEvent = { tenant, reason };
    const res = await client.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'Event',
        Payload: new TextEncoder().encode(JSON.stringify(event)),
      }),
    );
    // An accepted async invoke answers 202.
    if (res.StatusCode !== 202) throw new Error(`lambda invoke answered ${res.StatusCode}`);
    return true;
  } catch (err) {
    console.error(
      `[medicoach-sync] ${tenant}: queuing a ${reason} sync failed — ${err instanceof Error ? err.message : 'error'}`,
    );
    await import('../instrument.js')
      .then(({ Sentry }) =>
        Sentry.captureException(err, { tags: { tenant, job: 'sync-trigger', reason } }),
      )
      .catch(() => {});
    return false;
  }
}
