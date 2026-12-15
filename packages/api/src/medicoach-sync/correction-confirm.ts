/**
 * Confirm a corrected result for the admin who corrected it (contract §9).
 *
 * A confirmation (RESULTCONF#) is tied to the `recordedAt` of the result it checked, and
 * `changedSinceConfirmed` flags any other result. After a correction smart club does not yet
 * know the corrected result's `recordedAt`: medicoach sets it, and it arrives with the next
 * pull. So the correction route stores a PENDING confirmation (RESULTCORR#, keyed to the
 * correction's idempotency key, holding the `recordedAt` smart club held before), and the
 * first NEW result stored for the fixture afterwards is confirmed in the admin's name:
 *
 *  - "new" = its `recordedAt` differs from the one held before the correction;
 *  - only within PENDING_CORRECTION_TTL_MS of the correction: the queued sync lands it in
 *    seconds, the cron within 15 minutes. A result arriving later is somebody else's change
 *    and must read as "changed since confirmed";
 *  - once: the pending row is marked applied (conditional on the same key, not yet applied),
 *    so two concurrent sync runs confirm it once, and a retried correction never re-arms it.
 *
 * Called from the puller right after it stores a result, and from the correction route
 * itself right after it writes the pending row (the cron may have stored the corrected
 * result in between).
 */
import type { StoredFixtureResult } from '../types.js';

type RepoModule = typeof import('../repo.js');

/** How long after a correction a newly stored result still counts as the corrected one. */
export const PENDING_CORRECTION_TTL_MS = 2 * 60 * 60 * 1000;

/** The note on a confirmation made this way (shown beside "confirmed by"). */
export const CORRECTION_CONFIRM_NOTE = 'Corrected in Smart Club';

export type PendingApplyOutcome = 'applied' | 'none' | 'not-yet' | 'expired' | 'already';

export async function applyPendingCorrectionConfirmation(
  repo: Pick<
    RepoModule,
    'getPendingCorrection' | 'markPendingCorrectionApplied' | 'putResultConfirmation'
  >,
  tenant: string,
  stored: Pick<StoredFixtureResult, 'seriesId' | 'fixtureId' | 'recordedAt' | 'cleared'>,
  now: Date = new Date(),
): Promise<PendingApplyOutcome> {
  const pending = await repo.getPendingCorrection(tenant, stored.seriesId, stored.fixtureId);
  if (!pending) return 'none';
  if (pending.appliedAt) return 'already';
  if (stored.cleared || !stored.recordedAt || stored.recordedAt === pending.baseRecordedAt)
    return 'not-yet';
  if (now.getTime() - Date.parse(pending.correctedAt) > PENDING_CORRECTION_TTL_MS) return 'expired';
  const at = now.toISOString();
  // Claim first: only one caller confirms.
  const claimed = await repo.markPendingCorrectionApplied(
    tenant,
    stored.seriesId,
    stored.fixtureId,
    pending.idempotencyKey,
    at,
    stored.recordedAt,
  );
  if (!claimed) return 'already';
  await repo.putResultConfirmation(tenant, {
    seriesId: stored.seriesId,
    fixtureId: stored.fixtureId,
    recordedAt: stored.recordedAt,
    confirmedAt: at,
    confirmedBy: pending.correctedBy,
    note: CORRECTION_CONFIRM_NOTE,
  });
  return 'applied';
}
