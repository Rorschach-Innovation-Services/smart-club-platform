/**
 * The Results tab right after medicoach accepted a correction (contract §9): the corrected
 * result is written into the cached series list at once, so the card moves to "Confirmed" with
 * the new result instead of showing the old one until the sync brings it back (a poll of up to
 * 45 s). It is a stand-in, never the record: the poll's refetch (or any refetch) replaces it
 * with what the API holds, and a poll that gives up refetches too, so a correction that has not
 * synced yet shows the result smart club really holds, with its "Saved in Medicoach" notice.
 *
 * Mirrors what the API will show once the result lands: medicoach's corrected result (§9
 * `result`, the line §1 will carry), confirmed for the admin who corrected it (the
 * `RESULTCONF#` the correction arms, noted "Corrected in Smart Club").
 */
import type { CorrectedResult } from '../types';
import type { FixtureResult } from '../fixture-index';

/** The note on a confirmation made by a correction (the API's CORRECTION_CONFIRM_NOTE). */
export const CORRECTION_CONFIRM_NOTE = 'Corrected in Smart Club';

/** The fixture's result as the API will show it once the corrected result has synced. */
export function correctedResultView(
  prev: FixtureResult | null | undefined,
  corrected: CorrectedResult,
  by: { label: string; at: string },
): FixtureResult {
  return {
    ...(prev ?? {}),
    homeScore: corrected.homeScore,
    awayScore: corrected.awayScore,
    summary: corrected.summary,
    winner: corrected.winner,
    method: corrected.method,
    noResult: corrected.winner === 'none' || corrected.method === 'no-result',
    source: prev?.source ?? 'manual',
    recordedAt: corrected.recordedAt,
    confirmation: {
      confirmedAt: by.at,
      confirmedBy: '',
      confirmedByLabel: by.label,
      note: CORRECTION_CONFIRM_NOTE,
      corrected: { at: by.at },
    },
    changedSinceConfirmed: false,
  };
}

/**
 * The series list (GET /series, as cached) with one fixture's result replaced by the corrected
 * one. Untouched (the same array) when the series or fixture isn't in it.
 */
export function withCorrectedResult<S extends { id: string; fixtures?: unknown }>(
  list: S[] | undefined,
  seriesId: string,
  fixtureId: string,
  corrected: CorrectedResult,
  by: { label: string; at: string },
): S[] | undefined {
  if (!Array.isArray(list)) return list;
  let hit = false;
  const next = list.map((s) => {
    if (s.id !== seriesId || !Array.isArray(s.fixtures)) return s;
    const fixtures = (s.fixtures as Array<Record<string, unknown> | null>).map((f) => {
      if (!f || String(f.id) !== fixtureId) return f;
      hit = true;
      return {
        ...f,
        result: correctedResultView(f.result as FixtureResult | null | undefined, corrected, by),
      };
    });
    return { ...s, fixtures };
  });
  return hit ? next : list;
}
