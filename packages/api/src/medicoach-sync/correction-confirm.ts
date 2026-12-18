/**
 * Confirm a corrected result for the admin who corrected it (contract §9).
 *
 * A confirmation (RESULTCONF#) is tied to the `recordedAt` of the result it checked, and
 * `changedSinceConfirmed` flags any other result. The corrected result itself arrives with the
 * next pull, but medicoach's §9 answer already names it: `result.recordedAt` is the exact
 * stamp §1 will carry. So the correction route stores a PENDING confirmation (RESULTCORR#,
 * keyed to the correction's idempotency key) holding that `expectedRecordedAt`, and:
 *
 *  - ONLY a stored result whose `recordedAt` equals `expectedRecordedAt` is confirmed in the
 *    admin's name. Any other result (a scorer's later save, an older one) is never confirmed
 *    here and reads as "changed since confirmed" — the admin vouched for one result only;
 *  - once: the confirmation is written, THEN the pending row is marked applied (conditional on
 *    the same key, not yet applied). A failed confirmation write leaves the row unapplied, so a
 *    later sync run or the route's retry confirms it; a retried correction never re-arms it;
 *  - PENDING_CORRECTION_TTL_MS only garbage-collects: a row still unapplied that long after
 *    it was written (`writtenAt`; `correctedAt` on older rows), its result superseded before
 *    smart club pulled it, is deleted when a different result is stored. Counted from the write,
 *    not the correction: the reconcile sweep may record a correction days after it was sent,
 *    and its row must still wait for the pull. It never widens what gets confirmed.
 *
 * Called from the puller right after it stores a result, and from the correction route right
 * after it writes the pending row (the cron may have stored the corrected result in between).
 */
import { isoInstant } from '../medicoach-sync-contract.js';
import type { StoredFixtureResult } from '../types.js';

type RepoModule = typeof import('../repo.js');

/** After this long an unapplied pending correction is stale and is deleted (GC only). */
export const PENDING_CORRECTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The note on a confirmation made this way (shown beside "confirmed by"). */
export const CORRECTION_CONFIRM_NOTE = 'Corrected in Smart Club';

export type PendingApplyOutcome = 'applied' | 'none' | 'other-result' | 'expired' | 'already';

/** One canonical spelling for comparing stamps; '' for anything unparseable. */
function canonical(iso: string | null | undefined): string {
  if (!iso) return '';
  try {
    return isoInstant(iso);
  } catch {
    return '';
  }
}

export async function applyPendingCorrectionConfirmation(
  repo: Pick<
    RepoModule,
    | 'getPendingCorrection'
    | 'markPendingCorrectionApplied'
    | 'putResultConfirmation'
    | 'deletePendingCorrectionIfUnapplied'
  >,
  tenant: string,
  stored: Pick<StoredFixtureResult, 'seriesId' | 'fixtureId' | 'recordedAt' | 'cleared'>,
  now: Date = new Date(),
): Promise<PendingApplyOutcome> {
  const pending = await repo.getPendingCorrection(tenant, stored.seriesId, stored.fixtureId);
  if (!pending) return 'none';
  if (pending.appliedAt) return 'already';
  const recordedAt = canonical(stored.recordedAt);
  const expected = canonical(pending.expectedRecordedAt);
  if (stored.cleared || !recordedAt || !expected || recordedAt !== expected) {
    const writtenAt = pending.writtenAt ?? pending.correctedAt;
    if (now.getTime() - Date.parse(writtenAt) > PENDING_CORRECTION_TTL_MS) {
      await repo.deletePendingCorrectionIfUnapplied(
        tenant,
        stored.seriesId,
        stored.fixtureId,
        pending.idempotencyKey,
      );
      return 'expired';
    }
    return 'other-result';
  }
  const at = now.toISOString();
  // Confirm first, then mark applied. The confirmation is idempotent for this recordedAt (the
  // same confirmation, re-put), so if it throws the row stays unapplied and the next caller (a
  // sync run, or the route's retry) confirms it; marking first would strand it applied but
  // unconfirmed. Two concurrent callers may both write the same confirmation; only one claims.
  await repo.putResultConfirmation(tenant, {
    seriesId: stored.seriesId,
    fixtureId: stored.fixtureId,
    recordedAt: stored.recordedAt!,
    confirmedAt: at,
    confirmedBy: pending.correctedBy,
    note: CORRECTION_CONFIRM_NOTE,
    correctedAt: pending.correctedAt,
  });
  const claimed = await repo.markPendingCorrectionApplied(
    tenant,
    stored.seriesId,
    stored.fixtureId,
    pending.idempotencyKey,
    at,
    recordedAt,
  );
  return claimed ? 'applied' : 'already';
}
