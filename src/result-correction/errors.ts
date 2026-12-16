/**
 * A refused result correction, in the office's words (the `explainWriteError` pattern of
 * FixtureManage.tsx). Every code either route can answer is mapped — smart club's own
 * (`medicoach_sync_off` …) and medicoach's passed through (`CRICKET_SUMMARY_UNBALANCED` …) — with
 * the detail medicoach sends: the `problems` of an invalid card, the failing checks of an
 * unbalanced one. A stale prefill (REV_CONFLICT) offers a reload.
 */
import { ApiError } from '../api';
import { Sentry } from '../sentry';
import { DISPLAY_NAME_REFUSED } from '../../packages/api/src/display-name';
import type { ReconcileCheck, SummaryReconcile } from '../vendor/medicoach-cricket-summary';

export interface CorrectionErrorView {
  text: string;
  /** Lines under the text: medicoach's problems, or the checks that don't add up. */
  list?: string[];
  /** The prefill is stale: offer "Reload latest". */
  reload?: boolean;
  /** Trying again cannot help (smart club's own setup is wrong): offer only Close. */
  fatal?: boolean;
  /**
   * A submit whose outcome is unknown (timed out, medicoach or the server failed after the
   * request may have been applied): lock the card and offer only "Try again", which resends
   * the IDENTICAL body with the same key — medicoach applies it at most once.
   */
  retrySame?: boolean;
  /**
   * The key was already used by an earlier version of this correction, which medicoach saved:
   * offer "Load the latest" (a fresh prefill and a new key).
   */
  loadLatest?: boolean;
}

/** A submit that may or may not have been applied. */
export const UNKNOWN_OUTCOME =
  "We couldn't confirm whether Medicoach saved this. Try again to find out — it's safe, it won't be applied twice.";
/** A refusal or failure with no words of its own (its detail goes to Sentry). */
export const GENERIC_FAILURE =
  "Something went wrong and the correction wasn't accepted. Try again, or contact support if it keeps happening.";

const WINDOW_CLOSED =
  'Results can be corrected from the match day until 7 days after it. This fixture is outside that window.';
/** A stale prefill: what "Reload latest" does to the admin's edits. */
export const RELOAD_DISCARDS = "Reloading loads Medicoach's latest card and discards your changes.";
/** An undated fixture (date TBC): there is no match day to count the window from. */
export const UNDATED = "This fixture has no confirmed date, so its result can't be corrected here.";

/** The failing checks of medicoach's `reconcile`, labelled with their innings. */
export function reconcileFailures(reconcile: unknown): string[] {
  const r = reconcile as Partial<SummaryReconcile> | null | undefined;
  if (!r || typeof r !== 'object') return [];
  const failing = (checks: unknown) =>
    (Array.isArray(checks) ? (checks as ReconcileCheck[]) : []).filter(
      (c) => c && c.status === 'fail',
    );
  const out: string[] = [];
  (Array.isArray(r.innings) ? r.innings : []).forEach((inn, i) => {
    for (const c of failing(inn?.checks))
      out.push(`${i === 0 ? '1st' : '2nd'} innings: ${c.message ?? c.id}`);
  });
  for (const c of failing(r.match)) out.push(`Result: ${c.message ?? c.id}`);
  return out;
}

/** A code or failure this file has no words for: the detail goes to Sentry, never the admin. */
function reportUnexplained(err: ApiError) {
  Sentry.captureMessage('result-correction: an error with no explanation', {
    level: 'warning',
    tags: { feature: 'result-correction', code: err.code ?? 'none', status: String(err.status) },
    extra: { message: err.message },
  });
}

/**
 * `sentLiveRev`: the live-book revision the dialog sent. A REV_CONFLICT whose `liveRev` moved
 * means balls were scored since the prefill. `phase`: `submit` for the POST, where an unknown
 * outcome (no answer, medicoach unreachable, a server failure) must not read as "nothing was
 * changed"; `load` (the default) for the prefill GET, where nothing is ever changed.
 */
export function explainCorrectionError(
  err: unknown,
  sentLiveRev?: number | null,
  phase: 'load' | 'submit' = 'load',
): CorrectionErrorView {
  if (!(err instanceof ApiError))
    return phase === 'submit'
      ? { text: UNKNOWN_OUTCOME, retrySame: true }
      : { text: 'Could not reach the server — check your connection and try again.' };
  const d = err.details ?? {};
  if (phase === 'submit' && err.code === 'medicoach_unreachable')
    return { text: UNKNOWN_OUTCOME, retrySame: true };
  switch (err.code) {
    case 'medicoach_sync_off':
      return {
        text: 'Results come from Medicoach, and the Medicoach sync is off for this union, so they cannot be corrected here.',
      };
    case 'fixture_not_synced':
      return {
        text: "Medicoach doesn't keep this fixture's result, so it can't be corrected here.",
      };
    case 'medicoach_not_configured':
      return {
        text: "This site isn't connected to Medicoach, so results can't be corrected here.",
      };
    case 'medicoach_unreachable':
      return {
        text: "Medicoach couldn't be reached. Nothing was changed — try again in a minute.",
      };
    case 'medicoach_auth_failed':
      return {
        text: "Smart Club's connection to Medicoach isn't set up correctly. Nothing was changed — please contact support.",
        fatal: true,
      };
    // Smart club's pre-check and medicoach's own refusal say the same thing in the same words.
    case 'correction_window_closed':
    case 'CORRECTION_WINDOW_CLOSED': {
      const w = d.window as { opensAt?: unknown; closesAt?: unknown } | undefined;
      const undated = !!w && typeof w === 'object' && w.opensAt === null && w.closesAt === null;
      return { text: undated ? UNDATED : WINDOW_CLOSED };
    }
    case 'NO_MC_TEAM':
      return {
        text: "Neither side plays on Medicoach, so there's no scorecard to correct for this fixture.",
      };
    case 'FIXTURE_NOT_FOUND':
      return {
        text: "Medicoach doesn't have this fixture any more, so its result can't be corrected.",
      };
    case 'SCORER_DRAFT_OPEN':
      return {
        text: 'A scorer has a draft in progress of this scorecard in Medicoach. Tick “overwrite it” above to replace their draft, or ask them to finish first.',
      };
    case 'CRICKET_SUMMARY_REV_CONFLICT': {
      const ballsScored =
        d.liveRev !== undefined && d.liveRev !== null && d.liveRev !== (sentLiveRev ?? null);
      return {
        text: ballsScored
          ? `Balls were scored in Medicoach since you opened this. ${RELOAD_DISCARDS}`
          : `This scorecard changed in Medicoach since you opened it. ${RELOAD_DISCARDS}`,
        reload: true,
      };
    }
    // The dialog checks the same rule inline; an older tab may still send such a name.
    case 'invalid_actor_name':
      return { text: DISPLAY_NAME_REFUSED };
    case 'CRICKET_SUMMARY_DOWNSTREAM_PLAYED':
      return {
        text: "The next round has already been played from this result, so the winner can't change.",
      };
    case 'IDEMPOTENCY_KEY_REUSED':
      return {
        text: 'An earlier version of this correction was already saved in Medicoach. Load the latest to see what was saved, then change it from there if you need to.',
        loadLatest: true,
      };
    case 'CRICKET_SUMMARY_INVALID': {
      const problems = Array.isArray(d.problems)
        ? (d.problems as unknown[]).filter((p): p is string => typeof p === 'string')
        : [];
      return {
        text: "Medicoach didn't accept the scorecard:",
        list: problems.length ? problems : [err.message],
      };
    }
    case 'CRICKET_SUMMARY_UNBALANCED': {
      const list = reconcileFailures(d.reconcile);
      return {
        text: "Medicoach says the scorecard doesn't add up:",
        list: list.length ? list : [err.message],
      };
    }
  }
  if (err.status === 403) return { text: 'Only union administrators can correct results.' };
  // Anything else (BAD_REQUEST, a code this dialog doesn't know, a server failure): plain words
  // for the admin, the detail to Sentry. A server failure on the submit may have come after
  // medicoach applied the correction, so it is an unknown outcome, retried with the same body.
  reportUnexplained(err);
  if (phase === 'submit' && err.status >= 500) return { text: UNKNOWN_OUTCOME, retrySame: true };
  return { text: GENERIC_FAILURE };
}
