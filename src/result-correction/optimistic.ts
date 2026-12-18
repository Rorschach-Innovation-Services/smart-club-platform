/**
 * The Results tab right after medicoach accepted a correction (contract §9): the card shows the
 * corrected result at once, instead of the old one until the sync brings it back (a poll of up
 * to 45 s).
 *
 * It is an OVERLAY, never a write into the query cache: the pending corrections live in app
 * state (`PendingCorrections`) and are laid over GET /series's data on render
 * (`overlayPendingCorrections`). So no refetch in the meantime (window focus, navigation, an
 * in-flight request) can put the old result back. An entry stops applying by itself once the
 * server's data has the corrected result or a later one (`resultReached`), and is dropped when
 * the poll gives up (the card then shows what smart club holds, with its "Saved in Medicoach"
 * notice) or the session/tenant changes.
 *
 * The stand-in mirrors what the API will show once the result lands: medicoach's corrected
 * result (§9 `result`, the line §1 will carry), confirmed for the admin who corrected it (the
 * `RESULTCONF#` the correction arms, noted "Corrected in Smart Club"), marked `pending`.
 */
import type { CorrectedResult, ResultCorrectionResponse } from '../types';
import type { FixtureResult } from '../fixture-index';
import { CORRECTION_POLL_DELAYS_MS, pollUntil, resultReached } from './poll';

/** The note on a confirmation made by a correction (the API's CORRECTION_CONFIRM_NOTE). */
export const CORRECTION_CONFIRM_NOTE = 'Corrected in Smart Club';

/** One correction medicoach accepted whose result smart club may not hold yet. */
export interface PendingCorrection {
  seriesId: string;
  fixtureId: string;
  corrected: CorrectedResult;
  /** Who corrected it (their label, as GET /series labels confirmers) and when. */
  by: { label: string; at: string };
}

/** `<seriesId>:<fixtureId>` → its pending correction. */
export type PendingCorrections = Record<string, PendingCorrection>;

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
    // As medicoach derives it for §1 /changes (medicoach
    // apps/api/src/domains/integrations-smartclub/services/changes.ts): a no-result is winner
    // 'none' (method no-result or abandoned); an abandoned tie is winner 'tie', not a no-result.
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
    pending: true,
  };
}

/** Has the server's data for this fixture caught up with the correction (or moved past it)? */
function serverReached(
  list: Array<{ id: string; fixtures?: unknown }>,
  p: PendingCorrection,
): boolean {
  const s = list.find((x) => x.id === p.seriesId);
  const f = Array.isArray(s?.fixtures)
    ? (s!.fixtures as Array<Record<string, unknown> | null>).find(
        (x) => !!x && String(x.id) === p.fixtureId,
      )
    : undefined;
  const r = f?.result as FixtureResult | null | undefined;
  return resultReached(r?.recordedAt, p.corrected.recordedAt);
}

/** The keys whose correction the server's data now holds: their overlay can go. Pure. */
export function settledCorrections(
  list: Array<{ id: string; fixtures?: unknown }> | undefined,
  pending: PendingCorrections,
): string[] {
  if (!Array.isArray(list)) return [];
  return Object.entries(pending)
    .filter(([, p]) => serverReached(list, p))
    .map(([k]) => k);
}

/**
 * The series list with every pending correction laid over it (new objects; the input is
 * untouched). A correction whose result the server already holds, or a later one, is not
 * applied: the server's data wins. The same array when nothing applies. Pure.
 */
export function overlayPendingCorrections<S extends { id: string; fixtures?: unknown }>(
  list: S[],
  pending: PendingCorrections,
): S[] {
  const live = Object.values(pending).filter((p) => !serverReached(list, p));
  if (!live.length) return list;
  return list.map((s) => {
    const mine = live.filter((p) => p.seriesId === s.id);
    if (!mine.length || !Array.isArray(s.fixtures)) return s;
    const fixtures = (s.fixtures as Array<Record<string, unknown> | null>).map((f) => {
      const p = f && mine.find((x) => x.fixtureId === String(f.id));
      if (!f || !p) return f;
      return {
        ...f,
        result: correctedResultView(
          f.result as FixtureResult | null | undefined,
          p.corrected,
          p.by,
        ),
      };
    });
    return { ...s, fixtures };
  });
}

export interface ReconcileDeps {
  seriesId: string;
  fixtureId: string;
  res: ResultCorrectionResponse;
  by: { label: string; at: string };
  /** Cancel any GET /series in flight (its answer predates the correction). */
  cancelSeries: () => Promise<unknown>;
  /** Refetch GET /series. May reject: a failure only means the cache is older. */
  refetchSeries: () => Promise<unknown>;
  /** The fixture's stored result stamp (GET …/result), for the poll. */
  getStamp: () => Promise<string | null | undefined>;
  addPending: (key: string, p: PendingCorrection) => void;
  dropPending: (key: string) => void;
  /** The card's "Saved in Medicoach — Sync now" notice: shown / cleared. */
  markAwaiting: (key: string, expected: string) => void;
  clearAwaiting: (key: string) => void;
  /** Aborted on sign-out, a tenant switch or unmount: stop, and leave nothing behind. */
  signal: AbortSignal;
  delaysMs?: number[];
  timeoutMs?: number;
}

export type ReconcileOutcome = 'no-result' | 'superseded' | 'arrived' | 'gave-up' | 'aborted';

/**
 * After a 2xx: lay the stand-in over the card, poll the fixture's result until it carries the
 * stamp medicoach gave (3, 6, 12, 24 s apart), then refetch the series once. Gives up after
 * 45 s: the overlay goes and the card says "Saved in Medicoach" (even if the refetch fails).
 */
export async function reconcileCorrection(d: ReconcileDeps): Promise<ReconcileOutcome> {
  const key = `${d.seriesId}:${d.fixtureId}`;
  const corrected = d.res.corrected.result;
  d.clearAwaiting(key);
  // Medicoach would report no result (e.g. a cleared card): nothing to show or wait for.
  if (!corrected) {
    await d.refetchSeries().catch(() => {});
    return 'no-result';
  }
  // A replay whose card a scorer has since replaced (`currentRev`): the corrected result is no
  // longer the current one, so no stand-in; the poll still brings the newer one.
  const superseded = d.res.corrected.currentRev != null;
  if (!superseded) {
    await d.cancelSeries().catch(() => {});
    d.addPending(key, { seriesId: d.seriesId, fixtureId: d.fixtureId, corrected, by: d.by });
  }
  const arrived = await pollUntil(
    async () => resultReached(await d.getStamp(), corrected.recordedAt),
    {
      delaysMs: d.delaysMs ?? CORRECTION_POLL_DELAYS_MS,
      timeoutMs: d.timeoutMs ?? 45_000,
      signal: d.signal,
    },
  );
  if (d.signal.aborted) {
    d.dropPending(key);
    return 'aborted';
  }
  if (arrived) {
    // The overlay stops applying by itself once the refetched data holds the result.
    await d.refetchSeries().catch(() => {});
    return superseded ? 'superseded' : 'arrived';
  }
  // Not back yet: drop the stand-in and say so on the card (with "Sync now"), whatever the
  // refetch does.
  d.dropPending(key);
  d.markAwaiting(key, corrected.recordedAt);
  await d.refetchSeries().catch(() => {});
  return 'gave-up';
}
