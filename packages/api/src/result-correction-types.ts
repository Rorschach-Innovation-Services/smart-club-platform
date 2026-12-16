/**
 * Result corrections (contract §9) — plain types, shared by the API and the web app.
 *
 * This module has NO imports on purpose: `src/types.ts` (the web app) re-exports from it, and
 * the web type-check must not pull zod or node builtins in. The zod schemas that validate
 * medicoach's answers live in `medicoach-sync-contract.ts` and are checked against these
 * types at compile time.
 *
 * Medicoach owns the result and the summary scorecard format. Smart club treats the draft
 * (`SummaryDraftCard`) and the confirmed card (`CricketSummaryScorecard`) as opaque JSON; the
 * web app types them from the vendored medicoach validator.
 */

/** The correction window medicoach reports: fixture day 00:00 → day + 8 00:00 (local time). */
export interface CorrectionWindow {
  /** ISO instant; null for an undated fixture (then `open` is false). */
  opensAt: string | null;
  closesAt: string | null;
  open: boolean;
}

/** Where the prefilled draft came from. */
export type CorrectionOrigin = 'summary' | 'live' | 'manual' | 'none';

/** The union office's ruling on a result in medicoach (§9 prefill `override`). */
export interface CorrectionOverride {
  /** The result line the ruling set, e.g. "Alpha CC won (awarded)". */
  summary: string | null;
  /** The office's reason, as typed. */
  note: string | null;
  /** When it was set (ISO). */
  at: string;
  /** Who set it (a name), when medicoach knows. */
  by: string | null;
}

/** §9 GET `data`, and the body of smart club's GET …/result/correction (passed through). */
export interface ResultCorrectionPrefill {
  externalRef: string;
  fixture: {
    date: string | null;
    homeName: string;
    awayName: string;
    competitionName: string | null;
  };
  window: CorrectionWindow;
  /** The side whose medicoach team keeps the scorecard. */
  scoringSide: 'home' | 'away';
  sides: { us: string; them: string };
  competitionOversPerSide: number | null;
  /** The scoring institution's players. Opponents are typed names (`opponent-…` ids). */
  roster: Array<{ id: string; name: string }>;
  /** A medicoach `SummaryDraftCard` (opaque here). */
  draft: unknown;
  /** Send back unchanged on submit; 0 when no summary exists yet. */
  rev: number;
  /**
   * The ball-by-ball book's revision when the prefill was read (null: no live book). Send it
   * back unchanged: balls scored since then make the POST a 409 CRICKET_SUMMARY_REV_CONFLICT.
   */
  liveRev: number | null;
  origin: CorrectionOrigin;
  openScorerDraft: boolean;
  /** The result was set by the union office in medicoach (an admin override). */
  overridden: boolean;
  /**
   * The union office's ruling in force (an admin override), with who set it and why; null when
   * none. Absent from an older medicoach: smart club's API fills null (then `overridden` alone
   * says whether there is one).
   */
  override: CorrectionOverride | null;
  /**
   * The result is locked in medicoach without a ruling (a stale lock): confirming unlocks it.
   * Absent from an older medicoach: smart club's API fills false.
   */
  staleLock: boolean;
  /**
   * A scorer is still scoring the live book this correction would replace: it is not finished
   * and medicoach last saved it under 2 hours ago (medicoach's server clock). The POST is then
   * refused (409 `LIVE_BOOK_IN_PROGRESS`) until the book finishes or 2 hours after
   * `lastBallAt`. Additive (§9): absent ⇒ false.
   */
  liveInProgress: boolean;
  /** When medicoach last saved the live book (server time, ISO); null when none. Additive. */
  lastBallAt: string | null;
  /**
   * The live book this correction would replace was never finished and nobody is scoring it
   * now (`liveInProgress` is false). The scorer may still hold unsynced balls on a phone: the
   * admin must consent (`replaceUnfinishedLiveBook: true`), else 409 `LIVE_BOOK_UNFINISHED`.
   * Additive (§9): absent ⇒ false.
   */
  liveUnfinished: boolean;
  currentResult: {
    summary: string;
    winner: 'home' | 'away' | 'tie' | 'none';
    method: string;
  } | null;
  /**
   * sha256 (hex) of `summaryValidatorProbe()` from medicoach's cricket-summary module — NOT a
   * git SHA. Hash the vendored bundle's probe the same way: equal ⇒ the validators agree.
   */
  validatorSha: string;
}

/** Body of smart club's POST …/result/correction (smart club adds the tenant and the actor). */
export interface ResultCorrectionSubmitBody {
  /** A strict-valid medicoach `SummaryDraftCard`. */
  draft: unknown;
  /** The prefill's `rev`. */
  rev: number;
  /** The prefill's `liveRev`, echoed unchanged. */
  liveRev?: number | null;
  /** Generated once per dialog: a retry of the same correction re-sends the same key. */
  idempotencyKey: string;
  /** Replace an open scorer draft in medicoach (otherwise 409 SCORER_DRAFT_OPEN). */
  overwriteScorerDraft?: boolean;
  /** Replace an unfinished live book (otherwise 409 LIVE_BOOK_UNFINISHED). */
  replaceUnfinishedLiveBook?: boolean;
  /**
   * The admin's name as medicoach should record it (the dialog requires it). Trimmed, control
   * characters removed, capped at 80; blank ⇒ the admin's email. Saved as their `displayName`.
   */
  actorName?: string;
}

/**
 * The fixture's result after a correction, exactly as §1 `/changes` will emit it (byte for
 * byte); `recordedAt` is the stamp §1 will carry for it.
 */
export interface CorrectedResult {
  recordedAt: string;
  homeScore: string | null;
  awayScore: string | null;
  winner: 'home' | 'away' | 'tie' | 'none' | null;
  method: string | null;
  summary: string;
}

/** §9 POST `data`: what medicoach stored. */
export interface ResultCorrectionOutcome {
  /** A medicoach `CricketSummaryScorecard` (opaque here). */
  confirmed: unknown;
  rev: number;
  resultText: string;
  previousResultText: string | null;
  /** The corrected result as §1 will send it; null only when §1 would report no result. */
  result: CorrectedResult | null;
  /** True when medicoach had already applied this idempotency key (nothing written again). */
  replay: boolean;
  /**
   * A replay only: the card's rev NOW, when a scorer has since replaced the card this
   * correction wrote (a newer version exists). Null otherwise. Additive (§9): absent ⇒ null.
   */
  currentRev: number | null;
}

/** 200 body of smart club's POST …/result/correction. */
export interface ResultCorrectionResponse {
  ok: true;
  corrected: ResultCorrectionOutcome;
  /**
   * True when a sync run for this union was queued, so the corrected result reaches the
   * Results tab within seconds. False on a stage without the sync function (local dev, a dry
   * run) or when queuing failed: the 15-minute sync still brings it.
   */
  syncQueued: boolean;
}

/** Medicoach's §9 error codes (passed through with their HTTP status). */
export type MedicoachCorrectionErrorCode =
  | 'FIXTURE_NOT_FOUND'
  | 'CORRECTION_WINDOW_CLOSED'
  | 'NO_MC_TEAM'
  | 'SCORER_DRAFT_OPEN'
  | 'CRICKET_SUMMARY_REV_CONFLICT'
  | 'CRICKET_SUMMARY_DOWNSTREAM_PLAYED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'CRICKET_SUMMARY_INVALID'
  | 'CRICKET_SUMMARY_UNBALANCED'
  | 'LIVE_BOOK_IN_PROGRESS'
  /** 409: the live book was never finished; resend with `replaceUnfinishedLiveBook: true`. */
  | 'LIVE_BOOK_UNFINISHED'
  | 'PLAYOFF_NO_SUPER_OVER'
  | 'FIXTURE_RESULT_OVERRIDDEN'
  | 'FIXTURE_SCORED_BY_OTHER_TEAM'
  | 'CRICKET_SCORING_MODE_CONFLICT'
  | 'CANNOT_LINK_SHADOW_MATCH'
  /** 503: the team sheet could not be checked just now; retry with the SAME key. */
  | 'CRICKET_SUMMARY_SHEET_CHECK_FAILED'
  /** Raised by medicoach's override path; not expected on this route, mapped defensively. */
  | 'FIXTURE_RESULT_STALE'
  | 'BAD_REQUEST';

/** Smart club's own refusals on the correction routes. */
export type SmartClubCorrectionErrorCode =
  /** 409: the union has the medicoach sync off. */
  | 'medicoach_sync_off'
  /** 409: medicoach does not hold this fixture's result (league not synced). */
  | 'fixture_not_synced'
  /** 409: this stage has no medicoach connection configured (dry run). */
  | 'medicoach_not_configured'
  /** 409: outside fixture day → day + 8 (SAST), or the fixture has no date. `window` rides along. */
  | 'correction_window_closed'
  /** 502: medicoach could not be reached, or answered outside the contract. */
  | 'medicoach_unreachable'
  /** 502: medicoach refused smart club's signature (401/403): the connection is misconfigured. */
  | 'medicoach_auth_failed';

/**
 * An error body from either correction route: `{ error, code, ...extra }`. Extras by code:
 * `CRICKET_SUMMARY_INVALID` → `problems: string[]`; `CRICKET_SUMMARY_UNBALANCED` → `reconcile`
 * (medicoach `SummaryReconcile`); `CRICKET_SUMMARY_REV_CONFLICT` → `rev` and `liveRev` (current);
 * `CORRECTION_WINDOW_CLOSED` / `correction_window_closed` → `window`.
 */
export interface ResultCorrectionErrorBody {
  error: string;
  code?: MedicoachCorrectionErrorCode | SmartClubCorrectionErrorCode;
  problems?: string[];
  reconcile?: unknown;
  rev?: number;
  liveRev?: number | null;
  /** REV_CONFLICT: which fence moved. */
  reason?: 'result-overridden' | 'balls-scored' | 'card-changed';
  /** LIVE_BOOK_IN_PROGRESS / LIVE_BOOK_UNFINISHED: medicoach's last save of the book, or null. */
  lastBallAt?: string | null;
  window?: CorrectionWindow;
  [extra: string]: unknown;
}
