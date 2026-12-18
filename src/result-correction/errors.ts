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
  /**
   * Medicoach refused because a scorer is still scoring the live book (409
   * LIVE_BOOK_IN_PROGRESS): hold Review and Confirm and show the live-scoring banner instead.
   * `lastBallAt` (ISO) is medicoach's last save of the book, or null.
   */
  liveHold?: { lastBallAt: string | null };
  /**
   * Medicoach refused because the live book was never finished (409 LIVE_BOOK_UNFINISHED) and
   * the admin did not consent to replacing it: show the unfinished-book banner and its required
   * checkbox (after a fresh prefill) instead of an error.
   */
  liveUnfinished?: { lastBallAt: string | null };
  /**
   * Resending cannot succeed and nothing on the card can change that (the window closed, the
   * fixture or its team is gone from medicoach, the sync is off): Confirm stays disabled.
   */
  blocked?: boolean;
  /**
   * Smart club's connection to medicoach is off right now (the sync off, not configured): offer
   * "Check again", which refetches the prefill keeping the card; an answer lifts the block.
   */
  checkAgain?: boolean;
}

/**
 * Whether this refusal holds Confirm: a resend would be refused the same way until the admin
 * reloads the prefill (`reload`), loads the latest with a new key (`loadLatest`), or never
 * (`blocked`, `fatal`). Editing the card does not lift it.
 */
export function blocksConfirm(view: CorrectionErrorView): boolean {
  return !!(view.reload || view.loadLatest || view.blocked || view.fatal);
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

/** How long a live book must sit idle before a correction may replace it (§9). */
export const LIVE_IDLE_MS = 2 * 60 * 60 * 1000;

/** An instant in union time (SAST), e.g. "14:05 on Sat 14 Dec". */
export function unionTime(ms: number): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Africa/Johannesburg',
  });
  const day = d.toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'Africa/Johannesburg',
  });
  return `${time} on ${day}`;
}

/**
 * The live-scoring hold, in the office's words: when medicoach last saved the book and when a
 * correction may replace it (2 hours idle). Medicoach decides on its own clock; this only says.
 */
export function liveInProgressText(lastBallAt: string | null | undefined): string {
  const at = lastBallAt ? Date.parse(lastBallAt) : NaN;
  if (!Number.isFinite(at))
    return 'Being scored live in Medicoach. You can correct it once scoring has been idle for 2 hours.';
  return `Being scored live in Medicoach — last update ${unionTime(at)}. You can correct it once scoring has been idle for 2 hours, from ${unionTime(at + LIVE_IDLE_MS)}.`;
}

/**
 * A live book nobody finished (§9 `liveUnfinished`): what replacing it means. Shown with the
 * required "Replace the unfinished live book" checkbox.
 */
export const LIVE_UNFINISHED_TEXT =
  'This match was being scored ball by ball and the scorer never finished it. They may still have unsynced balls on their phone. If they sync later, Medicoach keeps their balls for review, but this correction stays the result.';

/** Which §9 fence moved since the prefill (REV_CONFLICT `reason`), in the office's words. */
const REV_CONFLICT_TEXT: Record<string, string> = {
  'result-overridden': 'An administrator changed this result in Medicoach since you opened it.',
  'balls-scored': 'Balls were scored in Medicoach since you opened this.',
  'card-changed': 'This scorecard changed in Medicoach since you opened it.',
};

/** Ask the medicoach team: smart club can't fix this from here, so only Close is offered. */
const ASK_MEDICOACH = 'Ask the Medicoach team to sort it out.';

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
        blocked: true,
        checkAgain: true,
      };
    case 'fixture_not_synced':
      return {
        text: "Medicoach doesn't keep this fixture's result, so it can't be corrected here.",
        blocked: true,
      };
    case 'medicoach_not_configured':
      return {
        text: "This site isn't connected to Medicoach, so results can't be corrected here.",
        blocked: true,
        checkAgain: true,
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
    // Smart club's own data: the fixture's ref can't travel in a medicoach path. Nothing was
    // sent; the server already reported it to Sentry.
    case 'fixture_ref_unsendable':
      return {
        text: "This fixture can't be corrected from Smart Club — nothing was changed. Contact support.",
        fatal: true,
      };
    // Smart club's pre-check and medicoach's own refusal say the same thing in the same words.
    case 'correction_window_closed':
    case 'CORRECTION_WINDOW_CLOSED': {
      const w = d.window as { opensAt?: unknown; closesAt?: unknown } | undefined;
      const undated = !!w && typeof w === 'object' && w.opensAt === null && w.closesAt === null;
      return { text: undated ? UNDATED : WINDOW_CLOSED, blocked: true };
    }
    case 'NO_MC_TEAM':
      return {
        text: "Neither side plays on Medicoach, so there's no scorecard to correct for this fixture.",
        blocked: true,
      };
    case 'FIXTURE_NOT_FOUND':
      return {
        text: "Medicoach doesn't have this fixture any more, so its result can't be corrected.",
        blocked: true,
      };
    case 'SCORER_DRAFT_OPEN':
      return {
        text: 'A scorer has a draft in progress of this scorecard in Medicoach. Tick “overwrite it” above to replace their draft, or ask them to finish first.',
      };
    case 'CRICKET_SUMMARY_REV_CONFLICT': {
      // `reason` names the fence; an older medicoach leaves it out, so infer from liveRev.
      const known = typeof d.reason === 'string' ? REV_CONFLICT_TEXT[d.reason] : undefined;
      const ballsScored =
        d.liveRev !== undefined && d.liveRev !== null && d.liveRev !== (sentLiveRev ?? null);
      const why = known ?? REV_CONFLICT_TEXT[ballsScored ? 'balls-scored' : 'card-changed'];
      return { text: `${why} ${RELOAD_DISCARDS}`, reload: true };
    }
    case 'LIVE_BOOK_IN_PROGRESS': {
      const lastBallAt = typeof d.lastBallAt === 'string' ? d.lastBallAt : null;
      return { text: liveInProgressText(lastBallAt), liveHold: { lastBallAt } };
    }
    case 'LIVE_BOOK_UNFINISHED': {
      const lastBallAt = typeof d.lastBallAt === 'string' ? d.lastBallAt : null;
      return { text: LIVE_UNFINISHED_TEXT, liveUnfinished: { lastBallAt } };
    }
    case 'PLAYOFF_NO_SUPER_OVER':
      return {
        text: 'In this playoff a tie is decided on sixes, then fours — not by a Super Over. Clear the Super Over winner on the Result step, then confirm again.',
      };
    case 'FIXTURE_RESULT_OVERRIDDEN':
      return {
        text: `The union office's ruling on this result stands, but the match it was scored in is gone from Medicoach, so there's nothing to correct. ${ASK_MEDICOACH}`,
        fatal: true,
      };
    case 'FIXTURE_SCORED_BY_OTHER_TEAM':
      return {
        text: `In Medicoach this fixture is scored by the other team, so its scorecard can't be corrected from this side. ${ASK_MEDICOACH}`,
        fatal: true,
      };
    case 'CRICKET_SCORING_MODE_CONFLICT':
      return {
        text: `In Medicoach this fixture is scored ball by ball, so a summary scorecard can't replace it from here. ${ASK_MEDICOACH}`,
        fatal: true,
      };
    case 'CANNOT_LINK_SHADOW_MATCH':
      return {
        text: `The match scored for this fixture in Medicoach is an unofficial copy, so it can't carry this result. ${ASK_MEDICOACH}`,
        fatal: true,
      };
    // Refused before anything was saved; medicoach asks for a retry with the SAME key.
    case 'CRICKET_SUMMARY_SHEET_CHECK_FAILED':
      return {
        text: "Medicoach couldn't check the team sheet just now, so nothing was saved. Try again in a moment.",
        retrySame: true,
      };
    // Not expected on this route (medicoach's override path raises it); words, just in case.
    case 'FIXTURE_RESULT_STALE':
      return {
        text: 'The result changed in Medicoach while this was being saved. Load the latest and check it again.',
        loadLatest: true,
      };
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
