/**
 * Queue one tenant's medicoach sync run NOW, without waiting for it: an asynchronous
 * (`InvocationType: 'Event'`) invoke of the existing sync cron Lambda with `{ tenant }`.
 *
 * Used after a result correction (contract §9) so the corrected result reaches FIXRESULT#
 * within seconds. The sync runs in the cron Lambda, not in the API request, on purpose:
 *  - a pull can outlast the API gateway's 30 s limit;
 *  - the cron Lambda carries the WhatsApp/email config, so the captain's-report hooks behave
 *    exactly as for any pulled result (20:00 gate, never twice).
 *
 * `MEDICOACH_SYNC_FUNCTION_NAME` unset (local dev, tests) ⇒ nothing is queued and `false`
 * comes back; the 15-minute cron still brings the result. Never throws: a failed invoke is
 * logged, reported to Sentry and answered `false`.
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

let client: LambdaClient | null = null;
const lambda = () => (client ??= new LambdaClient({}));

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
    const event: TenantSyncEvent = { tenant, reason };
    const res = await lambda().send(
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
