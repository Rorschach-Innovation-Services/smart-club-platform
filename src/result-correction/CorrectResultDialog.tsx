/* ─── Correct a fixture's result with Medicoach's summary scorecard (contract §9) ───
 *
 * The office corrects a recent result from the Results tab. Medicoach owns the result (ADR 0016):
 * this dialog edits medicoach's summary scorecard — prefilled with everything medicoach knows
 * (a confirmed summary, the ball-by-ball book, or the typed result) — and confirms it there.
 * The corrected result comes back through the normal sync.
 *
 * Mirrors medicoach's web editor — Setup → 1st innings → 2nd innings → Result, the per-step
 * blocker badges, "N things to fix before confirming" — and judges the card with medicoach's own
 * validator (vendored: src/vendor/medicoach-cricket-summary). Medicoach re-checks on submit and
 * its verdict wins: an UNBALANCED / INVALID answer is shown as sent.
 *
 * The draft lives here only (no autosave): Cancel leaves medicoach untouched. One idempotency
 * key per opening, so a retried submit is never applied twice.
 *
 * The review step asks for the admin's name (required, prefilled from their profile's
 * `displayName`): medicoach records it as who made the correction, and the API keeps it on the
 * profile for next time.
 *
 * "Was" is the result smart club holds (`recordedSummary`); only when it holds none does the
 * review fall back to medicoach's current result, labelled "Was (in Medicoach)".
 *
 * A refusal that resending cannot fix (a stale prefill, a used key, a closed window …) holds
 * Confirm until the admin acts on it ("Reload latest", "Load the latest"): editing the card does
 * not clear it, since the resend would be refused the same way.
 *
 * Robustness: every edit runs its updater at once (with the event still alive) on the current
 * draft; an updater that throws leaves the draft as it was and says so in the dialog. A step that
 * fails to render is caught by its own boundary, so the draft (held here) survives; anything
 * worse is caught around the whole dialog by the Results view (`CorrectionCrashed`), with the
 * draft kept in `stash` so "Try again" reopens it with the admin's figures.
 */
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { Btn, Modal, ModalCancelBtn, useModalCloseGuard } from '../atoms';
import { ErrorBox } from '../FixtureManage';
import { Sentry } from '../sentry';
import {
  DISPLAY_NAME_MAX,
  displayNameProblem,
  normalizeDisplayName,
} from '../../packages/api/src/display-name';
import type {
  ResultCorrectionPrefill,
  ResultCorrectionResponse,
  ResultCorrectionSubmitBody,
} from '../types';
import {
  VALIDATOR_SHA,
  draftForReconcile,
  draftForSave,
  normalizeSummaryDraft,
  summaryBlockerCounts,
  summaryConfirmBlockers,
  summaryEditorStatus,
  summaryWireResult,
  type SummaryConfirmBlocker,
  type SummaryConfirmBlockerStep,
  type SummaryDraftCard,
} from '../vendor/medicoach-cricket-summary';
import {
  LIVE_UNFINISHED_TEXT,
  UNDATED,
  blocksConfirm,
  explainCorrectionError,
  liveInProgressText,
  type CorrectionErrorView,
} from './errors';
import { InningsStep } from './InningsStep';
import { ResultStep } from './ResultStep';
import { SUMMARY_OVERS_REASON_BLOCKER, SetupStep, summaryOversReasonNeeded } from './SetupStep';

/**
 * Inside the Modal (its close-guard context): while `active`, every close request (×, Escape,
 * the backdrop, a Cancel) is intercepted and handed to `onIntercept` instead of closing.
 */
function CloseGuard({ active, onIntercept }: { active: boolean; onIntercept: () => void }) {
  useModalCloseGuard(() => {
    if (!active) return false;
    onIntercept();
    return true;
  });
  return null;
}

export interface CorrectResultDialogProps {
  seriesId: string;
  fixtureId: string;
  /** "Home v Away", for the heading. */
  matchLabel: string;
  /** The series name, for the eyebrow. */
  seriesName?: string;
  load: (seriesId: string, fixtureId: string) => Promise<ResultCorrectionPrefill>;
  submit: (
    seriesId: string,
    fixtureId: string,
    body: ResultCorrectionSubmitBody,
  ) => Promise<ResultCorrectionResponse>;
  onClose: () => void;
  /**
   * Medicoach confirmed the correction (the dialog closes itself). `summary` is the card's
   * result line exactly as medicoach stores it (`summaryWireResult`), null if undecided.
   */
  onCorrected: (res: ResultCorrectionResponse, summary: string | null) => void;
  /** The admin's saved `displayName` (from /me): prefills "Your name". */
  defaultActorName?: string;
  /**
   * The result smart club holds for the fixture (its stored summary line), for the review's
   * "Was". Null/absent: smart club holds none, so medicoach's current result is shown instead,
   * labelled as medicoach's.
   */
  recordedSummary?: string | null;
  /**
   * `enter`: the fixture has no result yet ("Result missing"), so the dialog is titled "Enter
   * result"; `correct` (the default): "Correct result". The editor is the same.
   */
  mode?: 'enter' | 'correct';
  /**
   * Survives a crash of the dialog: the draft as last edited. Reopened, the dialog starts from it
   * (on top of a fresh prefill) instead of medicoach's card. Cleared by "Reload latest".
   */
  stash?: MutableRefObject<SummaryDraftCard | null>;
}

type Step = SummaryConfirmBlockerStep;

/** A key per opening: a UUID (the API's and medicoach's rule). */
function newIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // randomUUID needs a secure context: build a v4 UUID from random bytes instead.
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const sastDay = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleDateString('en-GB', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        timeZone: 'Africa/Johannesburg',
      })
    : null;

const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** "a", "a and b", "a, b and c". */
const andList = (xs: string[]) =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;

/** A check that does not stop the confirm (medicoach warns about it too), for the footer list. */
interface ReviewCheck {
  id: string;
  step: Step;
  title: string;
  detail: string;
}

function scoreLine(draft: SummaryDraftCard, i: number): string {
  const t = draft.innings[i]?.total;
  if (!t || t.runs === undefined) return '—';
  const score =
    t.endReason === 'all-out' || t.wickets === undefined ? `${t.runs}` : `${t.runs}/${t.wickets}`;
  const bpo = draft.format.ballsPerOver;
  const ov =
    t.legalBalls !== undefined ? ` (${Math.floor(t.legalBalls / bpo)}.${t.legalBalls % bpo})` : '';
  return `${score}${ov}`;
}

/**
 * The field a blocker is about (`data-rc-focus` on the steps): the innings block it names, the
 * Result step's "How it was decided", or Setup's own question. Null: just the step.
 */
export function blockerField(b: Pick<SummaryConfirmBlocker, 'id' | 'step' | 'block'>) {
  if (b.step === 'result') return 'result:method';
  if (b.step === 'setup') return b.id.startsWith('setup:') ? b.id : null;
  return b.block ? `${b.step}:${b.block}` : null;
}

export function CorrectResultDialog({
  seriesId,
  fixtureId,
  matchLabel,
  seriesName,
  load,
  submit,
  onClose,
  onCorrected,
  defaultActorName,
  recordedSummary,
  mode = 'correct',
  stash,
}: CorrectResultDialogProps) {
  // One key per opening, kept across retries; "Load the latest" (after IDEMPOTENCY_KEY_REUSED)
  // starts a new one.
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey);
  // The exact body last sent: "Try again" after an unknown outcome resends it unchanged.
  const lastSent = useRef<ResultCorrectionSubmitBody | null>(null);
  // Set synchronously, so a second click in the same frame never sends twice.
  const busyRef = useRef(false);
  const [actorName, setActorName] = useState(defaultActorName ?? '');
  const actorTouched = useRef(false);
  // The profile may arrive after the dialog opened: take it unless the admin already typed.
  useEffect(() => {
    if (!actorTouched.current && defaultActorName) setActorName(defaultActorName);
  }, [defaultActorName]);
  const [prefill, setPrefill] = useState<ResultCorrectionPrefill | null>(null);
  const [initial, setInitial] = useState<SummaryDraftCard | null>(null);
  const [draft, setDraft] = useState<SummaryDraftCard | null>(null);
  const [loadErr, setLoadErr] = useState<CorrectionErrorView | null>(null);
  const [loading, setLoading] = useState(true);
  const [step, setStep] = useState<Step>('setup');
  const [listOpen, setListOpen] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<CorrectionErrorView | null>(null);
  const [editErr, setEditErr] = useState(false);
  // "Reload latest" with edits on the card: asking before they are discarded.
  const [askReload, setAskReload] = useState(false);
  // A submit refused with LIVE_BOOK_IN_PROGRESS (the prefill may have said otherwise): hold
  // Review and Confirm until a fresh prefill says scoring has stopped.
  const [liveHold, setLiveHold] = useState<{ lastBallAt: string | null } | null>(null);
  // A submit refused with LIVE_BOOK_UNFINISHED: the book was never finished, whatever the
  // prefill said. Kept across "Check again" (cleared only by a reload that discards edits).
  const [unfinishedHold, setUnfinishedHold] = useState(false);
  // The admin's consent to replace an unfinished live book (required while it is one).
  const [replaceLive, setReplaceLive] = useState(false);
  // Closing while the outcome is unknown: ask first (medicoach may already have saved it).
  const [askUnknownClose, setAskUnknownClose] = useState(false);
  const liveBannerRef = useRef<HTMLDivElement>(null);
  const unfinishedBannerRef = useRef<HTMLDivElement>(null);
  const warnedSha = useRef(false);
  // The draft as of the last edit, so an edit computes its next draft NOW (not inside a later
  // state updater, when its event is long gone) and two edits in one handler compose.
  const draftRef = useRef<SummaryDraftCard | null>(null);
  draftRef.current = draft;
  // Where focus goes after the next render: the review heading, the current step's heading, or
  // the error a submit just came back with.
  const [focusTo, setFocusTo] = useState<
    'review' | 'step' | 'error' | 'live' | 'unfinished' | null
  >(null);
  const reviewHeadingRef = useRef<HTMLHeadingElement>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  // A blocker or check picked from the list: the field (`data-rc-focus`) to take focus once its
  // step has rendered.
  const [focusField, setFocusField] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusField) return;
    const target = bodyRef.current?.querySelector<HTMLElement>(`[data-rc-focus="${focusField}"]`);
    setFocusField(null);
    if (!target) return void stepHeadingRef.current?.focus();
    const control =
      target.querySelector<HTMLElement>('[aria-invalid="true"]:not(:disabled)') ??
      (target.matches('input, select, textarea, button')
        ? target
        : target.querySelector<HTMLElement>(
            'input:not(:disabled):not([readonly]), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)',
          ));
    (control ?? target).focus();
    (control ?? target).scrollIntoView?.({ block: 'center' });
  }, [focusField]);
  useEffect(() => {
    if (!focusTo) return;
    (focusTo === 'review'
      ? reviewHeadingRef
      : focusTo === 'error'
        ? errorRef
        : focusTo === 'live'
          ? liveBannerRef
          : focusTo === 'unfinished'
            ? unfinishedBannerRef
            : stepHeadingRef
    ).current?.focus();
    setFocusTo(null);
  }, [focusTo]);

  /**
   * Load (or reload) medicoach's prefill. `discardStash`: start from medicoach's card ("Reload
   * latest", "Load the latest"); the admin's draft is dropped only once the reload succeeded.
   * `keepDraft`: keep the card on screen as edited ("Check again"). A reload that fails says so
   * in the error box, keeping whatever hold the refusal it answers had.
   */
  async function fetchPrefill(discardStash = false, keepDraft = false) {
    setLoading(true);
    setLoadErr(null);
    const reloading = !!prefill;
    try {
      const p = await load(seriesId, fixtureId);
      const d = normalizeSummaryDraft(p.draft as SummaryDraftCard);
      if (discardStash) {
        if (stash) stash.current = null;
        setUnfinishedHold(false);
      }
      const resumed = discardStash
        ? null
        : ((keepDraft ? draftRef.current : null) ?? stash?.current ?? null);
      setPrefill(p);
      setInitial(d);
      setDraft(resumed ?? d);
      draftRef.current = resumed ?? d;
      if (!keepDraft) setStep((resumed ?? d).battedFirst ? 'innings-0' : 'setup');
      setReviewing(false);
      setErr(null);
      setEditErr(false);
      setAskReload(false);
      setOverwrite(false);
      setReplaceLive(false);
      setLiveHold(null);
    } catch (e) {
      const view = explainCorrectionError(e);
      if (!reloading) setLoadErr(view);
      // The editor is up: say the reload failed in its error box, keeping the buttons and the
      // hold of the refusal it was answering (a stale card is still stale).
      else {
        setAskReload(false);
        setErr((prev) => ({
          ...view,
          text: `Couldn't load Medicoach's latest card: ${view.text}`,
          reload: prev?.reload ?? view.reload,
          loadLatest: prev?.loadLatest ?? view.loadLatest,
          checkAgain: prev?.checkAgain ?? view.checkAgain,
          blocked: !!(prev?.blocked || view.blocked),
        }));
        // Say it where focus is: the error box, as for a refused submit.
        setFocusTo('error');
      }
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void fetchPrefill();
    // Load once per opening; "Reload latest" calls fetchPrefill itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The vendored validator should judge cards exactly as medicoach's does. If not, the editor
  // still works (medicoach re-checks on submit) but someone must re-vendor: say so once.
  useEffect(() => {
    if (!prefill || warnedSha.current || prefill.validatorSha === VALIDATOR_SHA) return;
    warnedSha.current = true;
    const extra = { medicoach: prefill.validatorSha, vendored: VALIDATOR_SHA };
    console.warn('result correction: vendored medicoach validator differs from medicoach’s', extra);
    Sentry.captureMessage('result-correction: vendored medicoach validator SHA mismatch', {
      level: 'warning',
      tags: { feature: 'result-correction' },
      extra,
    });
  }, [prefill]);

  const sides = prefill?.sides;
  const names = useMemo(() => sides ?? { us: 'Us', them: 'Opposition' }, [sides]);
  const status = useMemo(() => (draft ? summaryEditorStatus(draft, names) : null), [draft, names]);
  // The result line exactly as medicoach will store it and send back on /changes (its shared
  // `summaryWireResult`: "Abandoned", "… (DLS)", "… (5 balls remaining)"). Null while the card
  // can't decide yet: the same gate as the editor's own result (both innings' totals in).
  const scoringSide = prefill?.scoringSide;
  const wireSummary = useMemo(() => {
    if (!draft || !scoringSide || status?.resultText == null) return null;
    try {
      return summaryWireResult(draftForReconcile(draft), { ...names, scoringSide }).summary;
    } catch {
      return null;
    }
  }, [draft, names, scoringSide, status]);
  // Only a shortening made here needs a reason: overs medicoach already recorded were decided
  // at the match (see summaryOversReasonNeeded).
  const oversReasonNeeded =
    !!draft &&
    !!prefill &&
    !!initial &&
    summaryOversReasonNeeded(draft, prefill.competitionOversPerSide, {
      origin: prefill.origin,
      oversPerSide: initial.format.oversPerSide,
    });
  const oversReasonMissing = oversReasonNeeded && !draft?.format.oversReason;
  const blockers: SummaryConfirmBlocker[] = useMemo(
    () =>
      draft
        ? [
            ...(oversReasonMissing ? [SUMMARY_OVERS_REASON_BLOCKER] : []),
            ...summaryConfirmBlockers(draft, names),
          ]
        : [],
    [draft, names, oversReasonMissing],
  );
  const counts = summaryBlockerCounts(blockers);
  // Checks medicoach warns about but accepts (e.g. the bowling figures vs the total): listed in
  // the footer, never a blocker.
  const checks: ReviewCheck[] = useMemo(() => {
    if (!draft || !status) return [];
    const out: ReviewCheck[] = [];
    status.innings.slice(0, 2).forEach((inn, i) => {
      const side = draft.innings[i] ? names[draft.innings[i].battingSide] : '';
      for (const c of inn.checks)
        if (c.status === 'warn')
          out.push({
            id: `innings-${i}:${c.id}`,
            step: `innings-${i}` as Step,
            title: `${i === 0 ? '1st' : '2nd'} innings${side ? ` (${side})` : ''}: worth a check`,
            detail: c.message ?? '',
          });
    });
    for (const c of status.match)
      if (c.status === 'warn')
        out.push({
          id: `match:${c.id}`,
          step: c.id === 'toss' ? 'setup' : 'result',
          title: c.id === 'toss' ? 'Setup: worth a check' : 'Result: worth a check',
          detail: c.message ?? '',
        });
    return out;
  }, [draft, status, names]);

  const windowOpen = prefill?.window.open ?? false;
  const needsOverwrite = !!prefill?.openScorerDraft && !overwrite;
  const confirmable = !!status?.confirmable && !oversReasonMissing && blockers.length === 0;
  // A scorer is still scoring the live book (medicoach's server clock): no correction yet.
  const live =
    liveHold ?? (prefill?.liveInProgress ? { lastBallAt: prefill.lastBallAt ?? null } : null);
  // The live book was never finished (and nobody is scoring it now): replacing it needs the
  // admin's tick. A book still being scored is the stronger hold and wins.
  const liveUnfinished = !live && (!!prefill?.liveUnfinished || unfinishedHold);
  const needsLiveReplace = liveUnfinished && !replaceLive;
  const canReview = windowOpen && confirmable && !needsOverwrite && !needsLiveReplace && !live;
  const actorNameNormal = normalizeDisplayName(actorName);
  // The API refuses the same names (400): an email, markup or a link is not a name.
  const actorNameProblem = actorNameNormal ? displayNameProblem(actorNameNormal) : null;
  const actorNameClean = actorNameProblem ? '' : actorNameNormal;
  const dirty = draft !== initial;
  // A submit's outcome is unknown: the card is frozen until "Try again" finds out.
  const locked = !!err?.retrySame;
  // Medicoach refused in a way a resend can't fix (a stale prefill, a used key, a closed
  // window): Confirm waits until the admin acts on it (reload / load the latest).
  const confirmHeld = !!err && blocksConfirm(err);

  const edit = (fn: (d: SummaryDraftCard) => SummaryDraftCard) => {
    const cur = draftRef.current;
    if (!cur) return;
    let next: SummaryDraftCard;
    try {
      next = fn(cur);
    } catch (e) {
      // Never take the dialog down over one edit: keep the draft as it was and say so.
      console.error('result correction: an edit failed', e);
      Sentry.captureException(e, { tags: { feature: 'result-correction' } });
      setEditErr(true);
      return;
    }
    draftRef.current = next;
    if (stash) stash.current = next;
    // An edit can't lift a refusal that only a reload settles: keep that one up.
    setErr((e) => (e && blocksConfirm(e) ? e : null));
    setEditErr(false);
    setDraft(next);
  };

  /** `retry`: the unknown-outcome error (and so the lock) stays up while it is asked again. */
  async function send(body: ResultCorrectionSubmitBody, retry = false) {
    if (busyRef.current) return;
    busyRef.current = true;
    lastSent.current = body;
    setBusy(true);
    if (!retry) setErr(null);
    try {
      const res = await submit(seriesId, fixtureId, body);
      onCorrected(res, wireSummary);
      onClose();
    } catch (e) {
      const view = explainCorrectionError(e, body.liveRev ?? null, 'submit');
      if (view.liveHold) {
        // The banner says it (and holds Review/Confirm); no second copy in the error box, and a
        // retry's unknown-outcome error (and its lock) is over: medicoach answered.
        setErr(null);
        setLiveHold(view.liveHold);
        setReviewing(false);
        setFocusTo('live');
      } else if (view.liveUnfinished) {
        // The book was never finished: the banner and its checkbox ask for consent, on a fresh
        // prefill (the admin's edits are kept, as "Check again" keeps them).
        setErr(null);
        setReviewing(false);
        setBusy(false);
        busyRef.current = false;
        await fetchPrefill();
        setUnfinishedHold(true);
        setFocusTo('unfinished');
        return;
      } else {
        setErr(view);
        setFocusTo('error');
      }
      setBusy(false);
    } finally {
      busyRef.current = false;
    }
  }

  function confirm() {
    if (
      busyRef.current ||
      locked ||
      confirmHeld ||
      !prefill ||
      !draft ||
      !canReview ||
      !actorNameClean
    )
      return;
    void send({
      draft: draftForSave(draft),
      rev: prefill.rev,
      liveRev: prefill.liveRev ?? null,
      idempotencyKey,
      ...(prefill.openScorerDraft ? { overwriteScorerDraft: overwrite } : {}),
      ...(liveUnfinished ? { replaceUnfinishedLiveBook: replaceLive } : {}),
      actorName: actorNameClean,
    });
  }

  /** After an unknown outcome: the identical body, the same key (medicoach replays it). */
  function retrySame() {
    setAskUnknownClose(false);
    if (lastSent.current) void send(lastSent.current, true);
  }

  /**
   * Close with the outcome still unknown, on the admin's say-so. If medicoach did apply it, the
   * sync's reconcile sweep finds it within about 20 minutes (the intent snapshot's open-index
   * row) and records it as the retry would have. An expected path, so Sentry gets an info event
   * (the sweep warns if it stays unknown), with the fixture's ids and the key only (no personal
   * data).
   */
  function closeAnyway() {
    Sentry.captureMessage('result-correction: closed with the outcome unknown', {
      level: 'info',
      tags: { feature: 'result-correction' },
      extra: {
        seriesId,
        fixtureId,
        idempotencyKey: lastSent.current?.idempotencyKey ?? idempotencyKey,
      },
    });
    onClose();
  }

  /** After IDEMPOTENCY_KEY_REUSED: medicoach's card as it now stands, and a new key. */
  function loadLatest() {
    lastSent.current = null;
    setIdempotencyKey(newIdempotencyKey());
    void fetchPrefill(true);
  }

  const errorBox = (e: CorrectionErrorView | null) =>
    e && (
      // Focusable so a submit's error takes focus (the button that sent it may have gone).
      <div data-testid="rc-error" id="rc-error-box" ref={errorRef} tabIndex={-1}>
        <ErrorBox err={{ text: e.text, clashes: e.list }} />
        {e.checkAgain && (
          <div className="fm-actions">
            <Btn
              tone="ink"
              size="sm"
              type="button"
              // Ask medicoach again, keeping the card as edited: if it answers now, the block lifts.
              onClick={() => void fetchPrefill(false, true)}
              disabled={loading}
            >
              {loading ? 'Checking…' : 'Check again'}
            </Btn>
          </div>
        )}
        {e.loadLatest && (
          <div className="fm-actions">
            <Btn tone="ink" size="sm" type="button" onClick={loadLatest} disabled={loading}>
              {loading ? 'Loading…' : 'Load the latest'}
            </Btn>
          </div>
        )}
        {e.reload &&
          (askReload ? (
            <div className="fm-actions" role="group" aria-label="Discard your changes?">
              <span className="rc-warn-text" data-testid="rc-reload-ask">
                Discard your changes and load Medicoach&rsquo;s latest card?
              </span>
              <Btn tone="outline" size="sm" type="button" onClick={() => setAskReload(false)}>
                Keep my changes
              </Btn>
              <Btn
                tone="ink"
                size="sm"
                type="button"
                onClick={() => void fetchPrefill(true)}
                disabled={loading}
              >
                {loading ? 'Reloading…' : 'Discard and reload'}
              </Btn>
            </div>
          ) : (
            <div className="fm-actions">
              <Btn
                tone="ink"
                size="sm"
                type="button"
                // Edits on the card would be lost: ask first.
                onClick={() => (dirty ? setAskReload(true) : void fetchPrefill(true))}
                disabled={loading}
              >
                {loading ? 'Reloading…' : 'Reload latest'}
              </Btn>
            </div>
          ))}
      </div>
    );

  const title = `${mode === 'enter' ? 'Enter result' : 'Correct result'} · ${matchLabel}`;
  if (!prefill || !draft || !status)
    return (
      <Modal eyebrow={seriesName ?? 'Results'} title={title} maxWidth={560} onClose={onClose}>
        {loading ? (
          <p className="fm-lead" role="status">
            Loading the scorecard from Medicoach…
          </p>
        ) : (
          <>
            {errorBox(loadErr)}
            <div className="fm-actions">
              <Btn tone="outline" type="button" onClick={onClose}>
                Close
              </Btn>
              {!loadErr?.fatal && (
                <Btn tone="ink" type="button" onClick={() => void fetchPrefill()}>
                  Try again
                </Btn>
              )}
            </div>
          </>
        )}
      </Modal>
    );

  const sideName = (s: 'us' | 'them') => names[s];
  const steps: Array<{ value: Step; label: string; detail?: string; disabled?: boolean }> = [
    { value: 'setup', label: 'Setup' },
    ...draft.innings.slice(0, 2).map((inn, i) => ({
      value: `innings-${i}` as Step,
      label: `${i === 0 ? '1st' : '2nd'} innings`,
      detail: sideName(inn.battingSide),
    })),
    { value: 'result', label: 'Result', disabled: draft.innings.length === 0 },
  ];
  const n = blockers.length;
  const k = checks.length;
  // What smart club holds; medicoach's current result only when smart club holds none.
  const recorded = recordedSummary?.trim() || null;
  const mcWas = prefill.currentResult?.summary || null;
  const wasLabel = !recorded && mcWas ? 'Was (in Medicoach):' : 'Was:';
  const was = recorded ?? mcWas ?? 'No result yet';
  const now = wireSummary ?? '—';
  // Older medicoach leaves these out: no ruling details, no stale lock.
  const override = prefill.override ?? null;
  const staleLock = prefill.staleLock === true;
  // A stale lock comes as `overridden` with no ruling: it is the lock, not an office ruling.
  const overridden = !!override || (prefill.overridden && !staleLock);
  const unchanged =
    reviewing &&
    !!initial &&
    JSON.stringify(draftForSave(draft)) === JSON.stringify(draftForSave(initial));
  const alsoDoes = [
    ...(staleLock ? ['unlock it'] : []),
    ...(overridden ? ['replace the union office’s ruling'] : []),
    ...(prefill.openScorerDraft ? ['discard the scorer’s draft'] : []),
  ];
  const openList = () => setListOpen((o) => !o);
  const goTo = (s: Step, field?: string | null) => {
    setStep(s);
    setReviewing(false);
    setFocusField(field ?? null);
    if (!field) setFocusTo('step');
  };

  const footer = reviewing ? (
    <div className="rc-foot" data-testid="rc-review">
      <h3 className="rc-review-h" tabIndex={-1} ref={reviewHeadingRef}>
        Review your correction
      </h3>
      {unchanged && (
        <p className="rc-muted rc-small rc-nochange" role="note" data-testid="rc-no-change">
          No figures changed — confirming will just re-confirm this scorecard
          {alsoDoes.length ? ` and ${andList(alsoDoes)}` : ''}.
        </p>
      )}
      <div className="rc-foot-hint">
        <span className="rc-was" data-testid="rc-was">
          {wasLabel} <strong>{was}</strong>
        </span>
        <span aria-hidden="true"> · </span>
        <span className="rc-now">
          Now: <strong>{now}</strong>
        </span>
      </div>
      <label className="fm-field">
        Your name (shown in Medicoach&rsquo;s records)
        <input
          type="text"
          autoComplete="name"
          required
          maxLength={DISPLAY_NAME_MAX}
          value={actorName}
          disabled={busy || locked}
          aria-invalid={actorNameClean ? undefined : true}
          aria-describedby={actorNameProblem ? 'rc-actor-name-problem' : undefined}
          data-testid="rc-actor-name"
          onChange={(e) => {
            actorTouched.current = true;
            setActorName(e.currentTarget.value);
          }}
        />
      </label>
      {actorNameProblem && (
        <p className="rc-warn-text rc-small" id="rc-actor-name-problem" role="alert">
          {actorNameProblem}
        </p>
      )}
      {errorBox(err)}
      {err?.fatal ? (
        // Trying again cannot help: nothing to retry, only Close.
        <div className="rc-foot-actions">
          <Btn tone="ink" type="button" onClick={onClose}>
            Close
          </Btn>
        </div>
      ) : locked ? (
        // Unknown outcome: the card stays as sent; the only way on is to ask again.
        <div className="rc-foot-actions">
          <Btn
            tone="ink"
            type="button"
            aria-disabled={busy || undefined}
            onClick={retrySame}
            data-testid="rc-retry-same"
          >
            {busy ? 'Checking…' : 'Try again'}
          </Btn>
        </div>
      ) : (
        <div className="rc-foot-actions">
          <Btn
            tone="outline"
            type="button"
            onClick={() => {
              setReviewing(false);
              setFocusTo('step');
            }}
            disabled={busy}
          >
            Back to the scorecard
          </Btn>
          <Btn
            tone="ink"
            type="button"
            onClick={confirm}
            disabled={!canReview || !actorNameClean || confirmHeld}
            aria-describedby={confirmHeld ? 'rc-error-box' : undefined}
            // Busy: still focusable (focus stays here while it sends), but clicks are ignored.
            aria-disabled={busy || undefined}
          >
            {busy ? 'Confirming…' : 'Confirm correction'}
          </Btn>
        </div>
      )}
    </div>
  ) : (
    <div className="rc-foot">
      {n > 0 && listOpen && (
        <ul
          className="rc-blockers"
          aria-label="What to fix before confirming"
          data-testid="rc-blockers"
        >
          {blockers.map((b) => (
            <li key={b.id}>
              <button type="button" onClick={() => goTo(b.step, blockerField(b))}>
                <span className="rc-blocker-t">{b.title}</span>
                <span className="rc-blocker-d">{b.detail}</span>
              </button>
            </li>
          ))}
          {checks.map((c) => (
            <li key={c.id}>
              <button type="button" onClick={() => goTo(c.step)}>
                <span className="rc-blocker-t">{c.title}</span>
                <span className="rc-blocker-d">{c.detail}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {n === 0 && k > 0 && listOpen && (
        <ul
          className="rc-blockers rc-checks"
          aria-label="Checks to review (they don't stop you confirming)"
          data-testid="rc-checks"
        >
          {checks.map((c) => (
            <li key={c.id}>
              <button type="button" onClick={() => goTo(c.step)}>
                <span className="rc-blocker-t">{c.title}</span>
                <span className="rc-blocker-d">{c.detail}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="rc-foot-row">
        <div className="rc-foot-hint" data-testid="rc-blocker-summary">
          {!windowOpen ? (
            <span>Read only — the correction window has closed.</span>
          ) : n > 0 ? (
            <button
              type="button"
              className="rc-hint-btn"
              aria-expanded={listOpen}
              onClick={openList}
            >
              {plural(n, 'thing', 'things')} to fix before confirming
              <span className="rc-muted"> · {listOpen ? 'Hide' : "Show what's left"}</span>
            </button>
          ) : needsOverwrite ? (
            <span className="rc-warn-text">
              Tick “overwrite it” above to replace the scorer’s draft.
            </span>
          ) : needsLiveReplace ? (
            <span
              className="rc-warn-text"
              id="rc-live-unfinished-hint"
              role="status"
              aria-live="polite"
              data-testid="rc-live-unfinished-hint"
            >
              Tick “Replace the unfinished live book” above to continue.
            </span>
          ) : k > 0 ? (
            <button
              type="button"
              className="rc-hint-btn rc-hint-ok"
              aria-expanded={listOpen}
              onClick={openList}
            >
              Balanced — {plural(k, 'check', 'checks')} to review
              <span className="rc-muted"> · {listOpen ? 'Hide' : 'Show'}</span>
            </button>
          ) : (
            <span className="rc-ok-text">Balanced — ready to review</span>
          )}
        </div>
        <div className="rc-foot-actions">
          <ModalCancelBtn tone="outline" type="button" onClickOutsideModal={onClose}>
            Cancel
          </ModalCancelBtn>
          <Btn
            tone="ink"
            type="button"
            disabled={!canReview}
            aria-describedby={needsLiveReplace && n === 0 ? 'rc-live-unfinished-hint' : undefined}
            onClick={() => {
              setReviewing(true);
              setFocusTo('review');
            }}
          >
            Review correction
          </Btn>
        </div>
      </div>
      {errorBox(err)}
    </div>
  );

  const stepIdx = steps.findIndex((s) => s.value === step);
  const next = steps[stepIdx + 1];
  const prev = steps[stepIdx - 1];

  return (
    <Modal
      eyebrow={seriesName ?? 'Results'}
      title={title}
      onClose={onClose}
      dismissable={false}
      // While the outcome is unknown, the CloseGuard's own question replaces "Discard?".
      confirmClose={dirty && !locked}
      closeDisabled={busy}
      footer={footer}
    >
      <CloseGuard active={locked} onIntercept={() => setAskUnknownClose(true)} />
      {askUnknownClose && locked && (
        <div
          className="insights-callout alert"
          role="alertdialog"
          aria-labelledby="rc-unknown-close-title"
          aria-describedby="rc-unknown-close-body"
          data-testid="rc-unknown-close"
        >
          <strong id="rc-unknown-close-title">
            Medicoach may already have saved this correction
          </strong>
          <p id="rc-unknown-close-body">
            If Medicoach saved it, Smart Club will find it within about 20 minutes and record it in
            Activity. Try again now to find out straight away.
          </p>
          <div className="fm-actions">
            <Btn tone="ink" type="button" autoFocus onClick={retrySame} disabled={busy}>
              Try again
            </Btn>
            <Btn tone="outline" type="button" onClick={closeAnyway}>
              Close anyway
            </Btn>
          </div>
        </div>
      )}
      <div className="rc-dialog" ref={bodyRef}>
        <div className="rc-hero">
          <div className="rc-hero-k">
            Summary scorecard
            {prefill.fixture.competitionName ? ` · ${prefill.fixture.competitionName}` : ''}
            {draft.format.oversPerSide ? ` · ${draft.format.oversPerSide} overs a side` : ''}
          </div>
          <div className="rc-hero-scores">
            {draft.innings.slice(0, 2).map((inn, i) => (
              <div key={i}>
                <div className="rc-hero-side">{sideName(inn.battingSide)}</div>
                <div className="rc-hero-score">{scoreLine(draft, i)}</div>
              </div>
            ))}
            <div
              className={`rc-hero-result${n > 0 ? ' provisional' : ''}`}
              data-testid="rc-hero-result"
            >
              {/* Never claim a result the card can't confirm yet. */}
              {n > 0 ? `Provisional — ${plural(n, 'thing', 'things')} to fix` : (wireSummary ?? '')}
            </div>
          </div>
        </div>

        {!windowOpen && (
          <div className="insights-callout alert" role="note">
            <strong>Read only.</strong> Results can be corrected from the match day until 7 days
            after it.
            {prefill.window.closesAt
              ? ` This fixture's window closed on ${sastDay(prefill.window.closesAt)}.`
              : ` ${UNDATED}`}
          </div>
        )}
        {live && (
          <div
            className="insights-callout warn"
            role="status"
            data-testid="rc-live-in-progress"
            ref={liveBannerRef}
            tabIndex={-1}
          >
            {liveInProgressText(live.lastBallAt)}{' '}
            <Btn
              tone="outline"
              size="sm"
              type="button"
              onClick={() => void fetchPrefill()}
              disabled={loading}
            >
              {loading ? 'Checking…' : 'Check again'}
            </Btn>
          </div>
        )}
        {liveUnfinished && (
          <div
            className="insights-callout warn"
            role="note"
            data-testid="rc-live-unfinished"
            ref={unfinishedBannerRef}
            tabIndex={-1}
          >
            <p>{LIVE_UNFINISHED_TEXT}</p>
            <label className="fm-radio">
              <input
                type="checkbox"
                checked={replaceLive}
                disabled={!windowOpen || locked || busy}
                onChange={(e) => setReplaceLive(e.currentTarget.checked)}
              />
              Replace the unfinished live book
            </label>
          </div>
        )}
        {editErr && (
          <div className="insights-callout alert" role="alert" data-testid="rc-edit-error">
            That change couldn&rsquo;t be applied, so the scorecard is as it was before it. Try
            again, or change it another way. If it keeps happening, contact support.
          </div>
        )}
        {prefill.origin === 'live' && (
          <div className="insights-callout" role="note">
            Scored ball by ball — confirming replaces the live book.
          </div>
        )}
        {prefill.origin === 'manual' && (
          <div className="insights-callout" role="note" data-testid="rc-manual-origin">
            This result was entered as totals only — add the batting and bowling cards to correct
            it.
          </div>
        )}
        {staleLock && (
          <div className="insights-callout warn" role="note" data-testid="rc-stale-lock">
            This result was locked in Medicoach without a ruling. Confirming unlocks it.
          </div>
        )}
        {override ? (
          <div className="insights-callout warn" role="note" data-testid="rc-override">
            The union office set this result on {sastDay(override.at) ?? 'an earlier day'}
            {override.by ? ` by ${override.by}` : ''}
            {override.summary ? `: ${override.summary}` : ''}
            {override.note ? ` — ${override.note}` : ''}. Confirming replaces that ruling with this
            scorecard.
          </div>
        ) : (
          overridden && (
            <div className="insights-callout warn" role="note" data-testid="rc-override">
              This result was set by the union office. Confirming replaces that ruling with this
              scorecard.
            </div>
          )
        )}
        {prefill.openScorerDraft && (
          <div className="insights-callout warn">
            <label className="fm-radio">
              <input
                type="checkbox"
                checked={overwrite}
                disabled={!windowOpen || locked}
                onChange={(e) => setOverwrite(e.currentTarget.checked)}
              />
              A scorer has a draft in progress in Medicoach — overwrite it
            </label>
          </div>
        )}

        <nav className="rc-steps" aria-label="Scorecard steps">
          {steps.map((s) => {
            const c = counts[s.value];
            return (
              <button
                key={s.value}
                type="button"
                className={`rc-pill${step === s.value ? ' on' : ''}`}
                aria-current={step === s.value ? 'step' : undefined}
                disabled={s.disabled}
                onClick={() => {
                  setStep(s.value);
                  setReviewing(false);
                }}
              >
                {s.label}
                {s.detail && <span className="rc-pill-d"> · {s.detail}</span>}
                {c > 0 && (
                  <span
                    className="rc-badge"
                    data-testid={`rc-badge-${s.value}`}
                    aria-label={`, ${c} to fix`}
                  >
                    {c}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <fieldset
          className="rc-fieldset"
          disabled={!windowOpen || busy || locked}
          aria-labelledby="rc-step-heading"
        >
          <h3 className="sr-only" id="rc-step-heading" tabIndex={-1} ref={stepHeadingRef}>
            {steps[stepIdx]?.label ?? 'Setup'}
            {steps[stepIdx]?.detail ? ` · ${steps[stepIdx]?.detail}` : ''}
          </h3>
          <ErrorBoundary
            resetKeys={[step]}
            onError={(e) =>
              Sentry.captureException(e, { tags: { feature: 'result-correction', step } })
            }
            fallbackRender={({ resetErrorBoundary }) => (
              <div className="insights-callout alert" role="alert" data-testid="rc-step-error">
                This step couldn&rsquo;t be shown. Your figures are kept — try again, or pick
                another step above.{' '}
                <Btn tone="outline" size="sm" type="button" onClick={resetErrorBoundary}>
                  Try again
                </Btn>
              </div>
            )}
          >
            {step === 'setup' && (
              <SetupStep
                draft={draft}
                edit={edit}
                names={names}
                roster={prefill.roster}
                formatOvers={prefill.competitionOversPerSide}
                reasonRequired={oversReasonNeeded}
                onContinue={() => setStep('innings-0')}
              />
            )}
            {(step === 'innings-0' || step === 'innings-1') && (
              <InningsStep
                draft={draft}
                index={step === 'innings-0' ? 0 : 1}
                status={status.innings[step === 'innings-0' ? 0 : 1]}
                edit={edit}
              />
            )}
            {step === 'result' && (
              <ResultStep
                draft={draft}
                edit={edit}
                names={names}
                resultText={wireSummary}
                matchChecks={status.match}
              />
            )}
          </ErrorBoundary>
          {step !== 'setup' && (
            <div className="rc-step-nav">
              {prev ? (
                <Btn
                  tone="outline"
                  type="button"
                  onClick={() => {
                    setStep(prev.value);
                    setFocusTo('step');
                  }}
                >
                  Back
                </Btn>
              ) : (
                <span />
              )}
              {next && !next.disabled && (
                <Btn tone="ink" type="button" onClick={() => setStep(next.value)}>
                  {next.value === 'result'
                    ? 'Continue to the result'
                    : `Continue to the ${next.label}`}
                </Btn>
              )}
            </div>
          )}
        </fieldset>
      </div>
    </Modal>
  );
}
