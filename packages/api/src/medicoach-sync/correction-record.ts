/**
 * Smart club's bookkeeping for a correction medicoach APPLIED (contract §9, ADR 0025), shared
 * by the correction route (`POST …/result/correction`: the first answer or a replay) and the
 * sync's reconcile sweep (`correction-sweep.ts`: an answer that never arrived). Both run
 * exactly this, so a correction is recorded the same way whoever learns of it:
 *
 *  1. the pending "confirm for the admin" (RESULTCORR#), written conditionally (a newer
 *     correction's row is kept) and keyed to the idempotency key;
 *  2. the once-only `fixture-result.correct` audit entry. The claim is the pending row's
 *     `auditedAt` when the row is ours; with no row of ours to track (no result, or a newer
 *     correction holds the row), it is the conditional delete of the intent's open-index row,
 *     or (the route only) medicoach's first, non-replay answer;
 *  3. the intent's open-index row deleted: smart club now knows the outcome;
 *  4. the corrected result confirmed for the admin at once if the sync already stored it.
 *
 * Exactly one caller claims, so a sweep that runs twice, or races a live replay, records once.
 */
import { auditResultCorrection, type CorrectionAuditWriter } from './correction-audit.js';
import { applyPendingCorrectionConfirmation } from './correction-confirm.js';
import { isoInstant } from '../medicoach-sync-contract.js';
import type { ResultCorrectionOutcome } from '../result-correction-types.js';
import type { CorrectionIntent, Series } from '../types.js';

type RepoModule = typeof import('../repo.js');

export type CorrectionRecordRepo = Pick<
  RepoModule,
  | 'getPendingCorrection'
  | 'putPendingCorrection'
  | 'markPendingCorrectionAudited'
  | 'claimCorrectionOpen'
  | 'deleteCorrectionOpen'
  | 'getFixtureResult'
  | 'markPendingCorrectionApplied'
  | 'putResultConfirmation'
  | 'deletePendingCorrectionIfUnapplied'
>;

export interface AppliedCorrection {
  tenant: string;
  series: Series;
  fixtureId: string;
  /** The intent snapshot this correction was sent under: its key, `at` and "before". */
  intent: Pick<CorrectionIntent, 'seriesId' | 'fixtureId' | 'idempotencyKey' | 'at' | 'before'>;
  /** Medicoach's answer (the POST's 200 data, or the reconcile's). */
  outcome: ResultCorrectionOutcome;
  /** Who corrected it: the admin's opaque id (Cognito `sub`), never an email. */
  correctedBy: string;
  now?: () => Date;
}

export interface AppliedCorrectionRecord {
  /** The pending row is this correction's. */
  ours: boolean;
  /** This call claimed and recorded the audit entry. */
  audited: boolean;
}

/**
 * Record an applied correction (see the file comment). `writeAudit` records the entry: into
 * the request's audit scope (the route), or as a standalone entry (the sweep). Called only
 * when this call claimed it.
 */
export async function recordAppliedCorrection(
  repo: CorrectionRecordRepo,
  c: AppliedCorrection,
  writeAudit: CorrectionAuditWriter,
): Promise<AppliedCorrectionRecord> {
  const now = () => (c.now ?? (() => new Date()))().toISOString();
  const { tenant, fixtureId, outcome, intent } = c;
  const seriesId = c.series.id;
  const key = intent.idempotencyKey;
  let ours = false;
  let audit = false;
  if (outcome.result) {
    const pendingNow = await repo.getPendingCorrection(tenant, seriesId, fixtureId);
    ours =
      pendingNow?.idempotencyKey === key ||
      (await repo.putPendingCorrection(tenant, {
        seriesId,
        fixtureId,
        idempotencyKey: key,
        correctedAt: now(),
        correctedBy: c.correctedBy,
        expectedRecordedAt: isoInstant(outcome.result.recordedAt),
        resultText: outcome.resultText,
        result: {
          homeScore: outcome.result.homeScore,
          awayScore: outcome.result.awayScore,
          winner: outcome.result.winner,
          method: outcome.result.method,
          summary: outcome.result.summary,
        },
      }));
    if (ours)
      audit = await repo.markPendingCorrectionAudited(tenant, seriesId, fixtureId, key, now());
  }
  if (!ours) {
    // No row of ours to claim: the open-index row is the once-only marker. Medicoach's first
    // (non-replay) answer reaches exactly one request, which records it even if the row is
    // gone (expired, or written before the index existed).
    const claimed = await repo.claimCorrectionOpen(tenant, intent);
    audit = claimed || !outcome.replay;
  }
  // Audit before confirming: an entry recorded here is kept even if the confirmation throws.
  if (audit)
    await writeAudit(() => auditResultCorrection(c.series, fixtureId, intent.before, outcome));
  // The outcome is known now: the sweep has nothing left to find out about this intent.
  await repo.deleteCorrectionOpen(tenant, intent);
  if (ours) {
    // The cron may already have stored the corrected result while medicoach answered.
    const current = await repo.getFixtureResult(tenant, seriesId, fixtureId);
    if (current) await applyPendingCorrectionConfirmation(repo, tenant, current);
  }
  return { ours, audited: audit };
}
