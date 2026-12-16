/**
 * Reconcile result corrections whose outcome smart club never learned (contract §9 reconcile,
 * ADR 0025). A submit can time out or fail AFTER medicoach applied it; if the admin then closes
 * the dialog without retrying, nobody would record it. Every intent snapshot therefore writes
 * an open-index row (`correctionOpenKey`), deleted once the correction is claimed (audited) or
 * definitively refused. This sweep, run by the sync Lambda for each tenant (the 15-minute cron
 * and the API-queued run), reads that index with ONE Query and asks medicoach about each
 * intent older than {@link RECONCILE_AFTER_MS}:
 *
 *  - applied     → exactly the route's bookkeeping (`recordAppliedCorrection`): the pending
 *                  confirmation, the once-only `fixture-result.correct` entry in the name of the
 *                  admin who submitted it (`via: 'reconcile'`), the open row deleted;
 *  - not applied → the open row and the intent snapshot are deleted (`inFlight`: kept);
 *  - an error    → the row stays and the next run asks again. It expires with the snapshot's
 *                  TTL (30 days); one Sentry warning once it is over 24 hours old.
 *
 * Never fails the sync run (the caller catches). Logs ids and counts only, never a name or
 * an email.
 */
import { fixtureSyncRef, type IdentityFixture } from '../fixture-identity.js';
import { writeReconciledCorrectionAudit } from './correction-audit.js';
import { recordAppliedCorrection, type CorrectionRecordRepo } from './correction-record.js';
import { reconcileCorrection } from './summary-correction.js';

type RepoModule = typeof import('../repo.js');

/** An intent younger than this may still be answered by its own request: left alone. */
export const RECONCILE_AFTER_MS = 5 * 60_000;
/** An intent still unresolved after this long is reported to Sentry (once). */
export const RECONCILE_WARN_AFTER_MS = 24 * 60 * 60_000;
/** Intents asked about per tenant per run (the rest wait for the next run). */
export const RECONCILE_BATCH = 25;

export interface CorrectionSweepDeps {
  repo: CorrectionRecordRepo &
    Pick<
      RepoModule,
      | 'listCorrectionOpensBefore'
      | 'getCorrectionIntent'
      | 'deleteCorrectionIntent'
      | 'markCorrectionOpenWarned'
      | 'getSeries'
      | 'putAuditEntry'
    >;
  url: string;
  secret: string;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Stop asking once past this instant (epoch ms); leftovers wait for the next run. */
  deadlineMs?: number;
  /** Report an intent stuck for over 24 hours (default: a Sentry warning). */
  warn?: (message: string, extra: Record<string, string>) => void | Promise<void>;
  log?: (line: string) => void;
}

export interface CorrectionSweepSummary {
  /** Intents asked about. */
  checked: number;
  applied: number;
  /** Of `applied`: this run wrote the audit entry (else a live replay had already). */
  recorded: number;
  notApplied: number;
  inFlight: number;
  failed: number;
  /** Rows dropped without asking: expired, their snapshot gone, or nothing to name the admin by. */
  dropped: number;
}

async function sentryWarn(message: string, extra: Record<string, string>) {
  const { Sentry } = await import('../instrument.js');
  Sentry.captureMessage(message, {
    level: 'warning',
    tags: { feature: 'result-correction' },
    extra,
  });
}

export async function sweepOpenCorrections(
  tenant: string,
  deps: CorrectionSweepDeps,
): Promise<CorrectionSweepSummary> {
  const summary: CorrectionSweepSummary = {
    checked: 0,
    applied: 0,
    recorded: 0,
    notApplied: 0,
    inFlight: 0,
    failed: 0,
    dropped: 0,
  };
  if (!deps.url || !deps.secret) return summary; // dry run: nothing can be asked
  const { repo } = deps;
  const nowDate = () => (deps.now ?? (() => new Date()))();
  const log = deps.log ?? ((l: string) => console.log(l));
  const cutoff = new Date(nowDate().getTime() - RECONCILE_AFTER_MS).toISOString();
  const rows = await repo.listCorrectionOpensBefore(tenant, cutoff, RECONCILE_BATCH);
  for (const row of rows) {
    if (deps.deadlineMs !== undefined && Date.now() > deps.deadlineMs) break;
    const ids = `${row.seriesId}/${row.fixtureId} key ${row.idempotencyKey}`;
    // DynamoDB's TTL deletes lag: an expired row is dropped here instead of asked about.
    if (row.expiresAt * 1000 <= nowDate().getTime()) {
      await repo.deleteCorrectionOpen(tenant, row);
      summary.dropped++;
      continue;
    }
    try {
      const intent = await repo.getCorrectionIntent(
        tenant,
        row.seriesId,
        row.fixtureId,
        row.idempotencyKey,
      );
      // The snapshot is gone or was retaken (a refusal, then a resend): this row is stale. One
      // with no actor predates the sweep: there is nobody to record it in the name of.
      if (!intent || intent.at !== row.at || !intent.actor?.sub) {
        await repo.deleteCorrectionOpen(tenant, row);
        summary.dropped++;
        continue;
      }
      const series = await repo.getSeries(tenant, row.seriesId);
      const fixture = ((series?.fixtures ?? []) as Array<IdentityFixture & { id?: unknown }>).find(
        (f) => f?.id === row.fixtureId,
      );
      if (!series || !fixture)
        throw new Error('the fixture is no longer in its series, so it has no ref to ask by');
      summary.checked++;
      const res = await reconcileCorrection(
        fixtureSyncRef(tenant, row.seriesId, fixture),
        { tenant, idempotencyKey: row.idempotencyKey },
        { url: deps.url, secret: deps.secret, ...(deps.fetch ? { fetch: deps.fetch } : {}) },
      );
      if (res.status === 'dry-run') break;
      if (res.data.applied) {
        const actor = intent.actor;
        const out = await recordAppliedCorrection(
          repo,
          {
            tenant,
            series,
            fixtureId: row.fixtureId,
            intent,
            outcome: res.data.outcome,
            correctedBy: actor.sub,
            now: nowDate,
          },
          (record) => writeReconciledCorrectionAudit(repo, tenant, actor, record, nowDate()),
        );
        summary.applied++;
        if (out.audited) summary.recorded++;
        log(
          `[result-correction] ${tenant}: reconciled ${ids} — applied${out.audited ? ', recorded' : ', already recorded'}`,
        );
      } else if (res.data.inFlight) {
        summary.inFlight++;
      } else {
        // Medicoach never applied it: there is nothing to record, and nothing left to ask.
        await repo.deleteCorrectionIntent(
          tenant,
          row.seriesId,
          row.fixtureId,
          row.idempotencyKey,
          row.at,
        );
        summary.notApplied++;
        log(`[result-correction] ${tenant}: reconciled ${ids} — not applied`);
      }
    } catch (err) {
      summary.failed++;
      const reason = err instanceof Error ? `${err.name}: ${err.message}` : 'error';
      log(`[result-correction] ${tenant}: reconcile of ${ids} failed — ${reason}`);
      if (!row.warnedAt && nowDate().getTime() - Date.parse(row.at) > RECONCILE_WARN_AFTER_MS) {
        try {
          await (deps.warn ?? sentryWarn)(
            'result-correction: a correction outcome is still unknown after 24 hours',
            {
              tenant,
              seriesId: row.seriesId,
              fixtureId: row.fixtureId,
              idempotencyKey: row.idempotencyKey,
              at: row.at,
              reason: err instanceof Error ? err.name : 'error',
            },
          );
          await repo.markCorrectionOpenWarned(tenant, row, nowDate().toISOString());
        } catch {
          /* reporting must not stop the sweep */
        }
      }
    }
  }
  return summary;
}
