/**
 * Cron entry point for the medicoach sync (ADR 0016): one `sst.aws.Cron` at
 * `cron(0/15 * * * ? *)` (on the quarter hour, so a run lands at 20:00 SAST), all day. For every tenant with `features.medicoachSync`, one after
 * another: flush the schedule outbox, reconcile result corrections whose outcome is unknown
 * (§9), pull, retry pending captain's reports (`runTenantSync`, which also runs the
 * results-posts change check after the pull). Then, for every tenant with
 * `features.resultPosts` but WITHOUT the medicoach sync, the results-posts check on its own
 * (`kind: 'cron'`): held notices, and weekends flagged `checkDue` by a confirmation or a CSA
 * import. A sync tenant whose run throws (Medicoach down) gets that same `kind: 'cron'` check
 * too, so its held notices and `checkDue` weekends don't wait for Medicoach; a run that
 * succeeds has already checked inside `runTenantSync`, so no tenant is checked twice. A
 * failing tenant never stops the others.
 *
 * With the `MedicoachSyncUrl`/`MedicoachSyncSecret` secrets empty every run is a dry run
 * (it logs the request it would make). That is the planned first prod weekend.
 *
 * The same Lambda is also invoked asynchronously by the API with `{ tenant, reason }` (see
 * `sync-trigger.ts`) to run ONE tenant at once, e.g. right after a result correction (§9).
 * That run uses the `manual` trigger, like the admin's "Sync now".
 */
import '../instrument.js'; // MUST be first — inits Sentry before any client is built
import { Sentry } from '../instrument.js';
import * as repo from '../repo.js';
import { hasFeature } from '../features.js';
import { medicoachSyncSecret, medicoachSyncUrl } from '../env.js';
import type { SyncRunSummary } from './puller.js';
import { runTenantSync } from './run.js';
import type { TenantSyncEvent } from './sync-trigger.js';
import { checkResultPostsChanges } from '../result-posts-watch.js';

/** The cron Lambda runs up to 5 minutes; the report drain stops after about 4. */
export const CRON_REPORT_BUDGET_MS = 4 * 60_000;

/** Run the puller for every sync-enabled tenant. Exported for tests and local runs. */
export async function runAllTenants(): Promise<SyncRunSummary[]> {
  // One deadline for the whole invocation (all tenants): leftovers stay queued.
  const deadlineMs = Date.now() + CRON_REPORT_BUDGET_MS;
  const all = await repo.listTenants();
  const tenants = all.filter((t) => hasFeature(t, 'medicoachSync'));
  const url = medicoachSyncUrl();
  const secret = medicoachSyncSecret();
  const out: SyncRunSummary[] = [];
  const failures: string[] = [];
  for (const t of tenants) {
    try {
      const summary = await runTenantSync(t.tenant, 'cron', {
        repo,
        url,
        secret,
        deadlineMs,
        reconcileCorrections: true,
      });
      out.push(summary);
      console.log(
        `[medicoach-sync] ${t.tenant}: ${summary.status} pages=${summary.pages} fixtures=${summary.fixtures} ${JSON.stringify(summary.counts)}`,
      );
    } catch (err) {
      failures.push(t.tenant);
      console.error(
        `[medicoach-sync] ${t.tenant}: failed — ${err instanceof Error ? err.message : 'unknown error'}`,
      );
      Sentry.captureException(err, { tags: { tenant: t.tenant, job: 'medicoach-sync' } });
      // The run threw before (or instead of) its own results-posts check: run it here.
      if (hasFeature(t, 'resultPosts'))
        await checkResultPostsChanges(t.tenant, { kind: 'cron' }, { repo, config: t, deadlineMs });
    }
  }
  // Results posts for tenants the sync doesn't run for (runTenantSync checks the others, so
  // nobody is checked twice). checkResultPostsChanges never throws and logs its own summary.
  for (const t of all.filter(
    (x) => hasFeature(x, 'resultPosts') && !hasFeature(x, 'medicoachSync'),
  ))
    await checkResultPostsChanges(t.tenant, { kind: 'cron' }, { repo, config: t, deadlineMs });
  if (failures.length)
    throw new Error(
      `medicoach sync failed for ${failures.length} tenant(s): ${failures.join(', ')}`,
    );
  return out;
}

/** Run one tenant (an API-queued run). A tenant with the sync off is skipped. */
export async function runOneTenant(event: TenantSyncEvent): Promise<SyncRunSummary | null> {
  const config = await repo.getTenantConfig(event.tenant);
  if (!config || !hasFeature(config, 'medicoachSync')) {
    console.log(`[medicoach-sync] ${event.tenant}: ${event.reason} run skipped — sync is off`);
    return null;
  }
  const summary = await runTenantSync(event.tenant, 'manual', {
    repo,
    url: medicoachSyncUrl(),
    secret: medicoachSyncSecret(),
    deadlineMs: Date.now() + CRON_REPORT_BUDGET_MS,
    reconcileCorrections: true,
  });
  console.log(
    `[medicoach-sync] ${event.tenant} (${event.reason}): ${summary.status} pages=${summary.pages} fixtures=${summary.fixtures} ${JSON.stringify(summary.counts)}`,
  );
  return summary;
}

/** An API-queued one-tenant event (the schedule's own EventBridge event never matches). */
export function isTenantSyncEvent(event: unknown): event is TenantSyncEvent {
  const e = event as Partial<TenantSyncEvent> | null;
  return !!e && typeof e.tenant === 'string' && e.tenant !== '' && e.reason === 'result-correction';
}

export const handler = Sentry.wrapHandler(async (event: unknown) => {
  if (isTenantSyncEvent(event)) {
    await runOneTenant(event);
    return;
  }
  await runAllTenants();
});
