/* ─── Fixtures & Venues hub: This week · All fixtures · Results · Venues ───
 *
 * Every series' fixtures as one list (fixture-index.ts), with the medicoach result on each
 * played game, the umpires and scorers, the ground, and the checks of the union's weekly
 * cycle (Dolphins match-week SOP):
 *   Monday   — results confirmed, the week's fixtures complete (time, ground), no ground
 *              double-booked, postponements known;
 *   Thursday — umpires and scorers appointed to every game;
 *   weekend  — games and results as they come in.
 * The office manages a fixture where it finds it — add, edit, remove, appoint umpires and
 * scorers, confirm the result — through the same server paths as the series editor
 * (FixtureManage.tsx). Seasons, stages, allocation and release stay in Leagues & tournaments.
 */
import {
  Suspense,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { placeMenu, type MenuPlacement } from './menu-position';
import { ApiError, type OfficialsNotifyStatusRow } from './api';
import type {
  ResultCorrectionPrefill,
  ResultCorrectionResponse,
  ResultCorrectionSubmitBody,
} from './types';
import { ErrorBoundary } from 'react-error-boundary';
import { correctionWindowOpen } from './result-correction/window';
import { resultReached } from './result-correction/poll';
import { isChunkLoadError, lazyWithRetry, pageReload } from './lazy-retry';
// Types only: the dialog's code stays in its lazy chunk.
import type { CorrectResultDialogProps } from './result-correction/CorrectResultDialog';
import type { SummaryDraftCard } from './vendor/medicoach-cricket-summary';
import { Btn, Modal } from './atoms';
import { Sentry } from './sentry';
import {
  FixtureEditDialog,
  OfficialsDialog,
  RemoveFixtureDialog,
  type ManageClub,
  type ManageSeries,
  type ManageVenue,
  type Person,
  type PersonContacts,
} from './FixtureManage';
import {
  HEAVY_WEEK_BALLS,
  HEAVY_WEEK_GAMES,
  ISSUES,
  RESTED_DAYS,
  confirmerShort,
  filterRows,
  groundUsage,
  inWeek,
  resultLines,
  toCsv,
  weekChecks,
  weekStart,
  type FixtureFilter,
  type FixtureRow,
  type IssueKey,
} from './fixture-index';
import { WeekNav, defaultWeekend } from './WeekNav';

// The correction editor carries medicoach's vendored validator: loaded only when opened. A
// failed load is retried once (lazyWithRetry); a module without the component (`m` or its
// export undefined) is a chunk error too, never a TypeError.
const CorrectResultDialog = lazyWithRetry<CorrectResultDialogProps>(() =>
  import('./result-correction/CorrectResultDialog').then(
    (m: Partial<typeof import('./result-correction/CorrectResultDialog')> | undefined) => ({
      default: m?.CorrectResultDialog,
    }),
  ),
);

const fmtDay = (d: string, opts: Intl.DateTimeFormatOptions) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { ...opts, timeZone: 'UTC' });
const dayHeading = (d: string) => fmtDay(d, { weekday: 'long', day: 'numeric', month: 'long' });
const shortDay = (d?: string) =>
  d ? fmtDay(d, { weekday: 'short', day: 'numeric', month: 'short' }) : 'Date TBC';
const stamp = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Johannesburg',
  });
const hours = (mins: number) =>
  mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h ${String(mins % 60).padStart(2, '0')}`;

const STATE_LABEL: Record<FixtureRow['state'], string> = {
  upcoming: 'Upcoming',
  today: 'Today',
  'awaiting-result': 'Result missing',
  result: 'Result in',
  'no-result': 'No result',
  postponed: 'Postponed',
  cancelled: 'Cancelled',
};

/** Everything the hub needs to manage fixtures; absent ⇒ read-only (finding only). */
export interface HubManage {
  series: ManageSeries[];
  clubs: ManageClub[];
  venues: ManageVenue[];
  umpires: Person[];
  scorers: Person[];
  onUpdateSeries: (id: string, updater: (s: ManageSeries) => ManageSeries) => Promise<unknown>;
  onSaveUmpires?: (seriesId: string, fixtureId: string, ids: string[]) => Promise<unknown>;
  onSaveScorers?: (seriesId: string, fixtureId: string, ids: string[]) => Promise<unknown>;
  onCreateUmpire?: (displayName: string) => Promise<Person>;
  onCreateScorer?: (displayName: string, contacts?: PersonContacts) => Promise<Person>;
  onConfirmResult?: (seriesId: string, fixtureId: string, recordedAt: string) => Promise<unknown>;
  onUnconfirmResult?: (seriesId: string, fixtureId: string) => Promise<unknown>;
  toast?: (message: string, tone?: string) => void;
  /** The series' appointment-notice ledger (badges on the officials dialog's chips). */
  loadNotifyStatus?: (seriesId: string) => Promise<{ rows: OfficialsNotifyStatusRow[] }>;
  /**
   * Result correction with medicoach's summary scorecard (contract §9). Union admins only:
   * absent ⇒ no "Correct result" anywhere.
   */
  onLoadCorrection?: (seriesId: string, fixtureId: string) => Promise<ResultCorrectionPrefill>;
  onSubmitCorrection?: (
    seriesId: string,
    fixtureId: string,
    body: ResultCorrectionSubmitBody,
  ) => Promise<ResultCorrectionResponse>;
  /** The signed-in admin's saved display name: prefills the correction's "Your name". */
  myDisplayName?: string;
  /**
   * Corrections medicoach confirmed whose result had not reached smart club when the Results
   * tab stopped polling: `<seriesId>:<fixtureId>` → the `recordedAt` medicoach stamped. The card
   * says so (with "Sync now") until a result with that stamp is shown.
   */
  correctionsAwaitingSync?: Record<string, string>;
  /** Pull from medicoach now (the medicoach page's "Sync now"); admins only. */
  onSyncNow?: () => Promise<unknown>;
}

/**
 * "Correct result" is offered for a fixture medicoach keeps the result of, from its match day
 * until 7 days after (SAST) — the same window the API and medicoach enforce. Decided from the
 * row alone: nothing is fetched per card.
 */
export function canCorrectResult(r: FixtureRow, manage?: HubManage, now: number = Date.now()) {
  return (
    !!manage?.onLoadCorrection &&
    !!manage.onSubmitCorrection &&
    r.syncMapped &&
    r.state !== 'postponed' &&
    r.state !== 'cancelled' &&
    correctionWindowOpen(r.date, now, r.dateTbc === true)
  );
}

export interface HubProps {
  rows: FixtureRow[];
  today: string;
  /** Opens a series in Leagues & tournaments (its editor). */
  onOpenSeries: (seriesId: string) => void;
  series: Array<{ id: string; name: string }>;
  clubs: Array<{ id: string; name: string }>;
  manage?: HubManage;
  /** A fixture to land on (`seriesId:fixtureId`, a FixtureRow key), from `?fixture=`. */
  focus?: string;
}

/* ─── Shared pieces ─── */

function IssueChips({ issues }: { issues: IssueKey[] }) {
  if (!issues.length) return null;
  return (
    <span className="fh-chips">
      {issues.map((i) => (
        <span key={i} className={`fh-chip ${ISSUES[i].tone}`}>
          {ISSUES[i].label}
        </span>
      ))}
    </span>
  );
}

/** The two sides, with the result folded in: scores beside each side, the winner bold. */
export function Teams({ r, compact }: { r: FixtureRow; compact?: boolean }) {
  const res = resultLines(r);
  if (!res)
    return (
      <div className="fh-teams">
        <span className="fh-side">{r.home}</span>
        <span className="fh-v">v</span>
        <span className="fh-side">{r.away}</span>
      </div>
    );
  return (
    <div className={`fh-teams result${compact ? ' compact' : ''}`}>
      <span className={`fh-side${res.winner === 'home' ? ' won' : ''}`}>
        {r.home} <span className="fh-score">{res.home}</span>
      </span>
      <span className="fh-v">v</span>
      <span className={`fh-side${res.winner === 'away' ? ' won' : ''}`}>
        {r.away} <span className="fh-score">{res.away}</span>
      </span>
      {(res.summary || r.result?.medicoachMatchUrl) && (
        <span className="fh-summary">
          {res.summary}
          {r.result?.medicoachMatchUrl && (
            <a
              className="fh-scorecard"
              href={r.result.medicoachMatchUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Scorecard: ${r.home} v ${r.away} (opens medicoach)`}
            >
              Scorecard
              <ExternalIcon />
            </a>
          )}
        </span>
      )}
    </div>
  );
}

type Dialog =
  | { kind: 'add'; seriesId?: string }
  | { kind: 'edit'; row: FixtureRow }
  | { kind: 'remove'; row: FixtureRow }
  | { kind: 'umpires' | 'scorers'; row: FixtureRow }
  /** `enter`: the row has no result yet ("Result missing"); `correct`: it has one. */
  | { kind: 'correct-result'; row: FixtureRow; mode: 'enter' | 'correct' };

/**
 * Shown in place of the correction dialog when it crashed, or when its code could not be loaded
 * even after a retry (`chunk`): the Results view stays up and nothing was sent. A crash offers
 * "Try again" (reopens the dialog with the figures entered). A chunk that still won't load means
 * Smart Club was updated under the open page: "Reload page" (the user's choice, never automatic).
 */
function CorrectionCrashed({
  title,
  eyebrow,
  kept,
  chunk = false,
  onClose,
  onRetry,
}: {
  title: string;
  eyebrow?: string;
  kept: boolean;
  chunk?: boolean;
  onClose: () => void;
  onRetry: () => void;
}) {
  return (
    <Modal eyebrow={eyebrow ?? 'Results'} title={title} maxWidth={560} onClose={onClose}>
      <div className="insights-callout alert" role="alert" data-testid="rc-crashed">
        {chunk
          ? 'Smart Club was updated — reload the page to continue. Nothing was sent to Medicoach.'
          : `Something went wrong in the correction editor. Nothing was sent to Medicoach${
              kept ? ', and the figures you entered are kept — Try again reopens them' : ''
            }.`}
      </div>
      <div className="fm-actions">
        <Btn tone="outline" type="button" onClick={onClose}>
          Close
        </Btn>
        {chunk ? (
          <Btn tone="ink" type="button" onClick={() => pageReload.reload()}>
            Reload page
          </Btn>
        ) : (
          <Btn tone="ink" type="button" onClick={onRetry}>
            Try again
          </Btn>
        )}
      </div>
    </Modal>
  );
}

/** "Saved in Medicoach" on a card whose correction has not synced back yet, with Sync now. */
function CorrectionAwaitingSync({ onSyncNow }: { onSyncNow?: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <div className="fh-changed fh-awaiting" role="status" data-testid="rc-awaiting-sync">
      <span>Saved in Medicoach — Smart Club will show it within a few minutes.</span>
      {onSyncNow && (
        <button
          type="button"
          className="fh-link"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setFailed(false);
            try {
              await onSyncNow();
            } catch {
              setFailed(true);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Syncing…' : 'Sync now'}
        </button>
      )}
      {failed && <span> The sync didn&rsquo;t finish — try again in a minute.</span>}
    </div>
  );
}

/** The dialogs a hub view opens, and the one that's open. */
function useDialogs(rows: FixtureRow[], manage?: HubManage) {
  const [open, setOpen] = useState<Dialog | null>(null);
  // The correction draft as last edited: survives a crash of the dialog (see CorrectionCrashed).
  const correctionStash = useRef<SummaryDraftCard | null>(null);
  const [correctionTry, setCorrectionTry] = useState(0);
  const close = () => {
    correctionStash.current = null;
    setOpen(null);
  };
  const saved = (m: string) => manage?.toast?.(m);
  let node: ReactNode = null;
  if (open && manage) {
    if (open.kind === 'add' || open.kind === 'edit')
      node = (
        <FixtureEditDialog
          mode={open.kind}
          series={manage.series}
          initialSeriesId={open.kind === 'edit' ? open.row.seriesId : open.seriesId}
          fixtureId={open.kind === 'edit' ? open.row.fixtureId : undefined}
          clubs={manage.clubs}
          venues={manage.venues}
          onUpdateSeries={manage.onUpdateSeries}
          onClose={close}
          onSaved={saved}
        />
      );
    else if (
      open.kind === 'correct-result' &&
      manage.onLoadCorrection &&
      manage.onSubmitCorrection
    ) {
      const title = `${open.mode === 'enter' ? 'Enter result' : 'Correct result'} · ${open.row.home} v ${open.row.away}`;
      node = (
        // A crash in the editor must never take the Results view down with it.
        <ErrorBoundary
          key={correctionTry}
          onError={(e) =>
            Sentry.captureException(e, {
              tags: {
                feature: 'result-correction',
                // A chunk that failed to load (a network blip, a deploy) is not a code crash.
                crash: isChunkLoadError(e) ? 'chunk-load' : 'dialog',
              },
            })
          }
          fallbackRender={({ error }) => (
            <CorrectionCrashed
              title={title}
              eyebrow={open.row.seriesName}
              kept={!!correctionStash.current}
              chunk={isChunkLoadError(error)}
              onClose={() => {
                // Opening it again later imports the editor afresh.
                CorrectResultDialog.retry();
                close();
              }}
              onRetry={() => {
                // A chunk that failed to load is imported afresh by the remount.
                CorrectResultDialog.retry();
                setCorrectionTry((n) => n + 1);
              }}
            />
          )}
        >
          <Suspense
            fallback={
              // The editor's code is still loading: the dialog's shell, not a blank screen.
              <Modal
                eyebrow={open.row.seriesName ?? 'Results'}
                title={title}
                maxWidth={560}
                onClose={close}
              >
                <p className="fm-lead" role="status" data-testid="rc-chunk-loading">
                  Loading…
                </p>
              </Modal>
            }
          >
            <CorrectResultDialog
              mode={open.mode}
              seriesId={open.row.seriesId}
              fixtureId={open.row.fixtureId}
              matchLabel={`${open.row.home} v ${open.row.away}`}
              seriesName={open.row.seriesName}
              load={manage.onLoadCorrection}
              submit={manage.onSubmitCorrection}
              onClose={close}
              // The line medicoach stores (the dialog's summaryWireResult); its own answer if none.
              onCorrected={(res, summary) =>
                saved(
                  `Result corrected — ${summary ?? res.corrected.resultText}` +
                    // A replay whose card a scorer has since replaced (§9 currentRev).
                    (res.corrected.currentRev != null
                      ? '. A newer version has since been saved in Medicoach'
                      : ''),
                )
              }
              defaultActorName={manage.myDisplayName}
              // "Was": the result smart club holds (medicoach's only when it holds none).
              recordedSummary={resultLines(open.row)?.summary ?? null}
              stash={correctionStash}
            />
          </Suspense>
        </ErrorBoundary>
      );
    } else if (open.kind === 'remove')
      node = (
        <RemoveFixtureDialog
          row={open.row}
          onUpdateSeries={manage.onUpdateSeries}
          onClose={close}
          onSaved={saved}
        />
      );
    else if (open.kind === 'umpires' || open.kind === 'scorers') {
      const r = open.row;
      const isUmp = open.kind === 'umpires';
      const sameDay = rows.filter((x) => x.date === r.date && x.key !== r.key);
      node = (
        <OfficialsDialog
          kind={open.kind}
          row={r}
          people={isUmp ? manage.umpires : manage.scorers}
          current={isUmp ? r.umpireIds : r.scorerIds}
          others={sameDay.map((x) => ({
            label: `${x.home} v ${x.away}`,
            time: x.time,
            ids: isUmp ? x.umpireIds : x.scorerIds,
          }))}
          onSave={(ids) =>
            (isUmp ? manage.onSaveUmpires : manage.onSaveScorers)!(r.seriesId, r.fixtureId, ids)
          }
          onCreate={isUmp ? manage.onCreateUmpire : manage.onCreateScorer}
          onClose={close}
          onSaved={saved}
          loadNotifyStatus={manage.loadNotifyStatus}
        />
      );
    }
  }
  return { open: setOpen, node };
}

/** Confirm a result (or show who did). A newer result from medicoach is caught here. */
function ConfirmControl({ r, manage }: { r: FixtureRow; manage?: HubManage }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const res = r.result;
  if (!res || !manage?.onConfirmResult) return null;
  const conf = res.confirmation;
  if (conf)
    return (
      <span className="fh-confirmed" title={conf.note ?? undefined}>
        {/* The office's own correction counts as its confirmation: say it was a correction. */}
        {conf.corrected
          ? `✓ Corrected by ${confirmerShort(conf)} · ${stamp(conf.corrected.at)}`
          : `✓ Confirmed by ${confirmerShort(conf)} · ${stamp(conf.confirmedAt)}`}
        {/* A correction still syncing back (a stand-in): nothing to withdraw yet. */}
        {manage.onUnconfirmResult && !res.pending && (
          <button
            className="fh-link"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await manage.onUnconfirmResult!(r.seriesId, r.fixtureId).catch(() => {});
              setBusy(false);
            }}
            aria-label={`Withdraw confirmation of ${r.home} v ${r.away}`}
          >
            Undo
          </button>
        )}
      </span>
    );
  return (
    <span className="fh-confirm-wrap">
      <Btn
        tone="ink"
        size="sm"
        disabled={busy || !res.recordedAt}
        aria-label={`Confirm the result of ${r.home} v ${r.away}`}
        onClick={async () => {
          setBusy(true);
          setNote(null);
          try {
            await manage.onConfirmResult!(r.seriesId, r.fixtureId, res.recordedAt!);
            manage.toast?.('Result confirmed');
          } catch (err) {
            setNote(
              err instanceof ApiError && err.code === 'result_changed'
                ? 'Medicoach sent a newer result — it is shown now. Check it, then confirm.'
                : err instanceof ApiError
                  ? err.message
                  : 'Could not confirm — check your connection.',
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? 'Confirming…' : res.changedSinceConfirmed ? 'Confirm again' : 'Confirm result'}
      </Btn>
      {note && (
        <span className="fh-confirm-note" role="alert">
          {note}
        </span>
      )}
    </span>
  );
}

/* Drawn icons (not text glyphs), so they sit centred on the buttons beside them. */
const MoreIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
    <circle cx="3" cy="8" r="1.5" />
    <circle cx="8" cy="8" r="1.5" />
    <circle cx="13" cy="8" r="1.5" />
  </svg>
);
const ExternalIcon = () => (
  <svg
    width="12"
    height="12"
    viewBox="0 0 12 12"
    aria-hidden="true"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M4.5 2.5h5v5M9.5 2.5 3 9" />
  </svg>
);

/**
 * "⋯" — the rarely used row actions, out of the way of the officials and the result.
 *
 * The menu is portaled to <body> and anchored with position:fixed (like the client switcher):
 * the lists it sits in (`.fh-results`, `.fh-lines`, the All fixtures table) clip with
 * overflow:hidden for their rounded corners, so an absolutely positioned menu on the last row
 * was cut off — and opening it scrolled the clipped list. It opens below the button, or above
 * when there isn't room, and stays inside the viewport ({@link placeMenu}).
 *
 * It follows the button: re-placed on scroll and resize, and on a once-a-frame check of the
 * button's position while open (rows above appearing or growing move it without either event).
 * Each pass bails out when neither the button nor the viewport moved. When the button leaves
 * the viewport the menu closes.
 *
 * Keyboard (WAI-ARIA menu button): opening focuses the first item (ArrowUp on the button: the
 * last); ArrowUp/ArrowDown cycle, Home/End jump; Escape closes and returns focus to the button.
 * Tab also closes it and returns focus to the button — a deliberate deviation from the APG
 * (which moves on to the next tabbable element): the menu lives at the end of <body>, so the
 * browser's "next" would be wherever the portal sits, not the next control in the row. A click
 * outside closes it.
 */
function MoreMenu({
  items,
  label,
}: {
  items: Array<[string, () => void, string?]>;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<MenuPlacement | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const focusEdge = useRef<'first' | 'last'>('first');
  const menuId = useId();
  const triggerId = useId();

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) trigger.current?.focus({ preventScroll: true });
  };

  // Measure and place before paint, then whenever the button or the viewport moves.
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    let last = '';
    const place = () => {
      const t = trigger.current;
      const m = menu.current;
      if (!t || !m) return;
      const r = t.getBoundingClientRect();
      // clientWidth leaves out a classic scrollbar; jsdom reports 0, so fall back.
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = document.documentElement.clientHeight || window.innerHeight;
      const key = `${r.top},${r.left},${r.bottom},${r.right},${vw},${vh}`;
      if (key === last) return;
      last = key;
      if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) {
        close(true);
        return;
      }
      // Natural height, even while a previous placement caps it.
      const border = m.offsetHeight - m.clientHeight;
      const next = placeMenu(
        r,
        { width: m.offsetWidth, height: m.scrollHeight + border },
        { width: vw, height: vh },
        // Same breakpoint as the phone layout in index.html (@media (max-width:720px)), where
        // the "⋯" button sits at the left of its row, so the menu opens rightward from it.
        window.matchMedia?.('(max-width:720px)').matches ? 'start' : 'end',
      );
      setPos((prev) =>
        prev &&
        prev.top === next.top &&
        prev.left === next.left &&
        prev.above === next.above &&
        prev.maxHeight === next.maxHeight
          ? prev
          : next,
      );
    };
    place();
    let frame = 0;
    const tick = () => {
      place();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (trigger.current?.contains(target) || menu.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      close(true);
    };
    // Scrolling inside a capped menu doesn't move the button — don't re-place on it.
    const onScroll = (e: Event) => {
      const t = e.target;
      if (!(t instanceof Node && menu.current?.contains(t))) place();
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', onScroll, true);
    };
    // close() reads live refs; deps intentionally just [open].
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Once placed, move focus in — without scrolling anything.
  const placed = pos !== null;
  useEffect(() => {
    if (!open || !placed) return;
    const all = menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    if (!all?.length) return;
    (focusEdge.current === 'last' ? all[all.length - 1] : all[0]).focus({ preventScroll: true });
  }, [open, placed]);

  const onTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    focusEdge.current = e.key === 'ArrowUp' ? 'last' : 'first';
    if (open) {
      const all = menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
      if (all?.length)
        (focusEdge.current === 'last' ? all[all.length - 1] : all[0]).focus({
          preventScroll: true,
        });
      return;
    }
    setOpen(true);
  };

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      close(true);
      return;
    }
    const all = Array.from(
      menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
    );
    if (all.length === 0) return;
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    let next: number | null = null;
    if (e.key === 'ArrowDown') next = i < 0 ? 0 : (i + 1) % all.length;
    else if (e.key === 'ArrowUp') next = i < 0 ? all.length - 1 : (i - 1 + all.length) % all.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = all.length - 1;
    if (next === null) return;
    e.preventDefault();
    all[next].focus({ preventScroll: true });
  };

  return (
    <span className="fh-more-menu">
      <button
        ref={trigger}
        id={triggerId}
        className="fh-icon-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        onClick={() => {
          focusEdge.current = 'first';
          setOpen(!open);
        }}
        onKeyDown={onTriggerKeyDown}
      >
        <MoreIcon />
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            id={menuId}
            className="fh-menu"
            role="menu"
            aria-labelledby={triggerId}
            tabIndex={-1}
            onKeyDown={onMenuKeyDown}
            style={
              pos
                ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight }
                : // First pass: laid out off-screen to be measured, then placed before paint.
                  { top: 0, left: 0, visibility: 'hidden' }
            }
          >
            {items.map(([text, run, tone]) => (
              <button
                key={text}
                role="menuitem"
                className={tone ?? ''}
                onClick={() => {
                  // The item goes with the menu: the "⋯" button holds focus while an action's
                  // dialog is open, so the dialog hands focus back to it when it closes.
                  close(true);
                  run();
                }}
              >
                {text}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </span>
  );
}

/**
 * The menu's result-correction item, on every tab: "Correct result" for a fixture with a result,
 * "Enter result" for one whose result is missing — wherever {@link canCorrectResult} allows it.
 * `enterShown`: the line already has an "Enter result" button, so the menu leaves it out.
 */
function correctionItem(
  r: FixtureRow,
  manage: HubManage | undefined,
  onDialog: (d: Dialog) => void,
  enterShown: boolean,
): [string, () => void] | null {
  if (!canCorrectResult(r, manage)) return null;
  if (r.result)
    return ['Correct result', () => onDialog({ kind: 'correct-result', row: r, mode: 'correct' })];
  if (r.state === 'awaiting-result' && !enterShown)
    return ['Enter result', () => onDialog({ kind: 'correct-result', row: r, mode: 'enter' })];
  return null;
}

/** Edit (the common one) as a button, the rest behind "⋯". */
function RowActions({
  r,
  onOpenSeries,
  manage,
  onDialog,
  enterShown = false,
}: {
  r: FixtureRow;
  onOpenSeries: (id: string) => void;
  manage?: HubManage;
  onDialog: (d: Dialog) => void;
  /** The line shows "Enter result" as a button: keep it out of the menu. */
  enterShown?: boolean;
}) {
  const correction = correctionItem(r, manage, onDialog, enterShown);
  const label = `${r.home} v ${r.away}`;
  if (!manage)
    return (
      <span className="fh-actions">
        <button
          className="fh-btn-quiet"
          onClick={() => onOpenSeries(r.seriesId)}
          aria-label={`Edit ${label} in ${r.seriesName}`}
        >
          Edit
        </button>
      </span>
    );
  return (
    <span className="fh-actions">
      <button
        className="fh-btn-quiet"
        onClick={() => onDialog({ kind: 'edit', row: r })}
        aria-label={`Edit ${label} in ${r.seriesName}`}
      >
        Edit
      </button>
      <MoreMenu
        label={`More for ${label}`}
        items={[
          ...(correction ? [correction] : []),
          [`Open ${r.seriesName}`, () => onOpenSeries(r.seriesId)],
          [`Remove ${label}`, () => onDialog({ kind: 'remove', row: r }), 'danger'],
        ]}
      />
    </span>
  );
}

/**
 * Who's appointed, front and centre: each person as a chip (click to change), and a clear
 * "+ Add umpire" / "+ Add scorer" while a slot is empty — highlighted when the game needs it.
 */
function OfficialsRow({
  r,
  manage,
  onDialog,
  compact = false,
}: {
  r: FixtureRow;
  manage?: HubManage;
  onDialog: (d: Dialog) => void;
  /** In a table cell: no top margin, short labels. */
  compact?: boolean;
}) {
  const label = `${r.home} v ${r.away}`;
  const off = r.state === 'postponed' || r.state === 'cancelled';
  const group = (
    kind: 'umpires' | 'scorers',
    names: string[],
    max: number,
    noun: string,
    canEdit: boolean,
    needed: boolean,
  ) => (
    <span
      className="fh-off-group"
      role="group"
      aria-label={kind === 'umpires' ? 'Umpires' : 'Scorers'}
    >
      <span className="fh-off-l">{kind === 'umpires' ? 'Umpires' : 'Scorers'}</span>
      <span className="fh-off-people">
        {names.map((n) =>
          canEdit ? (
            <button
              key={n}
              className="fh-person"
              onClick={() => onDialog({ kind, row: r })}
              aria-label={`Change ${kind} for ${label} (${n})`}
            >
              {n}
            </button>
          ) : (
            <span key={n} className="fh-person ro">
              {n}
            </span>
          ),
        )}
        {canEdit && names.length < max && !off && (
          <button
            className={`fh-add${needed ? ' needed' : ''}`}
            onClick={() => onDialog({ kind, row: r })}
            aria-label={`Add ${noun} to ${label}`}
          >
            + Add {noun}
          </button>
        )}
        {!canEdit && !names.length && <span className="ump-sub">None</span>}
      </span>
    </span>
  );
  // Umpires and scorers always sit together, one line each. Before the game they are jobs
  // (highlighted when short); after it, the office can still record who stood and who scored.
  const toCome = r.state === 'upcoming' || r.state === 'today';
  return (
    <div className={`fh-officials${compact ? ' compact' : ''}`}>
      {group(
        'umpires',
        r.umpires,
        2,
        'umpire',
        !!manage?.onSaveUmpires,
        toCome && r.umpires.length < 2,
      )}
      {group(
        'scorers',
        r.scorers,
        2,
        r.scorers.length ? 'backup scorer' : 'scorer',
        !!manage?.onSaveScorers,
        toCome && !r.scorers.length,
      )}
    </div>
  );
}

/** One fixture as a line: time · teams/result · ground · officials · checks and actions. */
function FixtureLine({
  r,
  onOpenSeries,
  showDate,
  manage,
  onDialog,
  offerCorrection = false,
  highlight,
}: {
  r: FixtureRow;
  onOpenSeries: (id: string) => void;
  showDate?: boolean;
  manage?: HubManage;
  onDialog: (d: Dialog) => void;
  /** "Result missing": offer entering the result through a correction (window permitting). */
  offerCorrection?: boolean;
  /** Landed on from a deep link: marked briefly and focusable. */
  highlight?: boolean;
}) {
  return (
    <li
      className={`fh-line state-${r.state}${highlight ? ' fh-focus' : ''}`}
      data-fixture-key={r.key}
      tabIndex={highlight ? -1 : undefined}
    >
      <div className="fh-when">
        {showDate && <div className="fh-date">{shortDay(r.date)}</div>}
        <div className="fh-time">{r.time ?? 'TBC'}</div>
      </div>
      <div className="fh-main">
        <Teams r={r} />
        <div className="fh-meta">
          <span>{r.venue ?? 'No ground'}</span>
          <span>
            {r.seriesName}
            {r.round !== undefined ? ` · R${r.round}` : ''}
          </span>
        </div>
        <OfficialsRow r={r} manage={manage} onDialog={onDialog} />
      </div>
      <div className="fh-side-col">
        <div className="fh-side-top">
          <span className={`fh-state state-${r.state}`}>{STATE_LABEL[r.state]}</span>
          <RowActions
            r={r}
            onOpenSeries={onOpenSeries}
            manage={manage}
            onDialog={onDialog}
            enterShown={offerCorrection}
          />
        </div>
        {/* The state already says "Result missing". */}
        <IssueChips
          issues={r.issues.filter(
            (i) => !['awaiting-result', 'no-umpires', 'one-umpire', 'no-scorer'].includes(i),
          )}
        />
        <ConfirmControl r={r} manage={manage} />
        {offerCorrection && canCorrectResult(r, manage) && (
          <Btn
            tone="outline"
            size="sm"
            aria-label={`Enter the result of ${r.home} v ${r.away}`}
            onClick={() => onDialog({ kind: 'correct-result', row: r, mode: 'enter' })}
          >
            Enter result
          </Btn>
        )}
      </div>
    </li>
  );
}

/* ─── This week ─── */

type CheckKey = 'results' | 'complete' | 'grounds' | 'umpires' | 'scorers' | 'postponed' | 'drafts';
const CHECK_ISSUES: Record<CheckKey, (r: FixtureRow) => boolean> = {
  results: (r) =>
    r.issues.includes('awaiting-result') ||
    r.issues.includes('unconfirmed') ||
    r.issues.includes('result-changed'),
  complete: (r) => r.issues.includes('venue-tbc') || r.issues.includes('time-tbc'),
  grounds: (r) => r.issues.includes('venue-clash'),
  umpires: (r) => r.issues.includes('no-umpires') || r.issues.includes('one-umpire'),
  scorers: (r) => r.issues.includes('no-scorer'),
  postponed: (r) => r.state === 'postponed',
  drafts: (r) => r.issues.includes('draft'),
};

/** How long a deep-linked fixture stays marked. */
const FOCUS_MS = 4000;

export function WeekView({ rows, today, onOpenSeries, manage, focus }: HubProps) {
  // `?fixture=` lands on that fixture's week. Rows only arrive once series exist (the hub
  // mounts after), so the lookup at first render is the one that counts.
  const [focusRow] = useState(() => (focus ? rows.find((r) => r.key === focus) : undefined));
  const [monday, setMonday] = useState(() =>
    focusRow?.date
      ? weekStart(focusRow.date)
      : // Monday and Tuesday are for confirming the weekend just played; from Wednesday the
        // week ahead is what needs work. Either way the default week holds a weekend.
        weekStart(defaultWeekend(today)),
  );
  const [highlight, setHighlight] = useState<string | null>(focusRow?.date ? focusRow.key : null);
  const [check, setCheck] = useState<CheckKey | null>(null);
  const dialogs = useDialogs(rows, manage);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!highlight) return;
    const li = [
      ...(listRef.current?.querySelectorAll<HTMLElement>('[data-fixture-key]') ?? []),
    ].find((el) => el.dataset.fixtureKey === highlight);
    if (li) {
      const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      li.scrollIntoView?.({ block: 'center', behavior: still ? 'auto' : 'smooth' });
      // The result's confirm (or undo) button when there is one; else the row itself.
      const confirm = li.querySelector<HTMLElement>(
        '.fh-confirm-wrap button, .fh-confirmed button',
      );
      (confirm ?? li).focus({ preventScroll: true });
    }
    const t = setTimeout(() => setHighlight(null), FOCUS_MS);
    return () => clearTimeout(t);
  }, [highlight]);
  const week = rows.filter((r) => inWeek(r, monday));
  const c = weekChecks(week);
  const shown = check ? week.filter(CHECK_ISSUES[check]) : week;
  const days = [...new Set(shown.map((r) => r.date!))];

  const tile = (
    key: CheckKey,
    when: string,
    title: string,
    value: ReactNode,
    sub: string,
    tone: 'ok' | 'alert' | 'warn' | 'muted',
  ) => (
    <button
      key={key}
      className={`fh-check ${tone}${check === key ? ' on' : ''}`}
      aria-pressed={check === key}
      onClick={() => setCheck(check === key ? null : key)}
    >
      <span className="fh-check-when">{when}</span>
      <span className="fh-check-title">{title}</span>
      <span className="fh-check-value">{value}</span>
      <span className="fh-check-sub">{sub}</span>
    </button>
  );

  return (
    <div ref={listRef}>
      {focus && !focusRow && (
        <div className="fh-filtering" role="status">
          We couldn&apos;t find that fixture. It may have been removed or moved to another series,
          so here is the current week instead.
        </div>
      )}
      {focusRow && !focusRow.date && (
        <div className="fh-filtering" role="status">
          {focusRow.home} v {focusRow.away} has no date yet, so it isn&apos;t in any week.{' '}
          <button className="fh-link" onClick={() => onOpenSeries(focusRow.seriesId)}>
            Open {focusRow.seriesName}
          </button>
        </div>
      )}
      <div className="fh-toolbar">
        <WeekNav start={monday} today={today} onChange={(m) => (setMonday(m), setCheck(null))} />
        <div className="fh-toolbar-right">
          <span className="fh-count">
            {c.games} game{c.games === 1 ? '' : 's'}
            {c.postponed ? ` · ${c.postponed} postponed` : ''}
          </span>
          {manage && (
            <Btn tone="ink" size="sm" onClick={() => dialogs.open({ kind: 'add' })}>
              + Add fixture
            </Btn>
          )}
        </div>
      </div>

      <div className="fh-checks" role="group" aria-label="Weekly checks">
        {tile(
          'results',
          'Monday',
          'Results confirmed',
          c.played ? `${c.confirmed}/${c.played}` : '—',
          c.awaitingResult
            ? `${c.awaitingResult} without a result${c.toConfirm ? ` · ${c.toConfirm} to confirm` : ''}`
            : c.toConfirm
              ? `${c.toConfirm} result${c.toConfirm === 1 ? '' : 's'} to check and confirm`
              : c.played
                ? 'every result checked and confirmed'
                : 'nothing played yet this week',
          c.awaitingResult ? 'alert' : c.toConfirm ? 'warn' : c.played ? 'ok' : 'muted',
        )}
        {tile(
          'complete',
          'Monday',
          'Fixtures complete',
          `${c.games - c.incomplete}/${c.games}`,
          c.incomplete ? `${c.incomplete} without a start time or ground` : 'time and ground set',
          c.incomplete ? 'warn' : 'ok',
        )}
        {tile(
          'grounds',
          'Monday',
          'Grounds clear',
          c.clashes ? c.clashes : '✓',
          c.clashes ? `${c.clashes} games on a double-booked ground` : 'no ground double-booked',
          c.clashes ? 'alert' : 'ok',
        )}
        {tile(
          'umpires',
          'Thursday',
          'Umpires appointed',
          `${c.games - c.umpiresShort}/${c.games}`,
          c.umpiresShort ? `${c.umpiresShort} short of two umpires` : 'two umpires on every game',
          c.umpiresShort ? 'warn' : 'ok',
        )}
        {tile(
          'scorers',
          'Thursday',
          'Scorers appointed',
          c.scorersShort ? `${c.scorersShort} missing` : '✓',
          c.scorersShort
            ? `${c.scorersShort} game${c.scorersShort === 1 ? '' : 's'} to come without a scorer`
            : 'a scorer on every game to come',
          c.scorersShort ? 'warn' : 'ok',
        )}
        {c.postponed > 0 &&
          tile('postponed', 'Any day', 'Postponed', c.postponed, 'to re-date', 'warn')}
        {c.drafts > 0 &&
          tile(
            'drafts',
            'Before release',
            'Not released',
            c.drafts,
            'clubs and medicoach can’t see these',
            'muted',
          )}
      </div>

      {check && (
        <div className="fh-filtering">
          Showing {shown.length} game{shown.length === 1 ? '' : 's'} that need attention.{' '}
          <button className="fh-link" onClick={() => setCheck(null)}>
            Show the whole week
          </button>
        </div>
      )}

      {!week.length ? (
        <div className="fh-empty">No fixtures this week.</div>
      ) : !shown.length ? (
        <div className="fh-empty ok">✓ Nothing to do here this week.</div>
      ) : (
        days.map((d) => {
          const dayRows = shown.filter((r) => r.date === d);
          return (
            <section key={d} className="fh-day" aria-label={dayHeading(d)}>
              <h3 className="fh-day-h">
                {dayHeading(d)}
                {d === today && <span className="fh-today">Today</span>}
                <span className="fh-day-n">{dayRows.length}</span>
              </h3>
              <ul className="fh-lines">
                {dayRows.map((r) => (
                  <FixtureLine
                    key={r.key}
                    r={r}
                    onOpenSeries={onOpenSeries}
                    manage={manage}
                    onDialog={dialogs.open}
                    highlight={r.key === highlight}
                  />
                ))}
              </ul>
            </section>
          );
        })
      )}
      {dialogs.node}
    </div>
  );
}

/* ─── All fixtures ─── */

const PAGE = 100;

export function AllFixturesView({ rows, today, onOpenSeries, series, clubs, manage }: HubProps) {
  const [f, setF] = useState<FixtureFilter>({ state: 'all' });
  const [limit, setLimit] = useState(PAGE);
  const dialogs = useDialogs(rows, manage);
  const venues = useMemo(
    () => [...new Set(rows.map((r) => r.venue).filter((v): v is string => !!v))].sort(),
    [rows],
  );
  const shown = filterRows(rows, f);
  const set = (patch: Partial<FixtureFilter>) => (setF({ ...f, ...patch }), setLimit(PAGE));
  const download = () => {
    const blob = new Blob([toCsv(shown)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `fixtures-${today}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const active = Object.entries(f).filter(([k, v]) => v && !(k === 'state' && v === 'all')).length;

  return (
    <div>
      <div className="fh-filters">
        <label className="fh-search">
          <span className="sr-only">Search fixtures</span>
          <input
            type="search"
            placeholder="Search a team, ground, series, umpire, scorer or “round 3”"
            value={f.q ?? ''}
            onChange={(e) => set({ q: e.target.value })}
          />
        </label>
        <select
          aria-label="Series"
          value={f.seriesId ?? ''}
          onChange={(e) => set({ seriesId: e.target.value || undefined })}
        >
          <option value="">All series</option>
          {series.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Club"
          value={f.clubId ?? ''}
          onChange={(e) => set({ clubId: e.target.value || undefined })}
        >
          <option value="">All clubs</option>
          {clubs.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Ground"
          value={f.venue ?? ''}
          onChange={(e) => set({ venue: e.target.value || undefined })}
        >
          <option value="">All grounds</option>
          {venues.map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
        <select
          aria-label="Status"
          value={f.state ?? 'all'}
          onChange={(e) => set({ state: e.target.value as FixtureFilter['state'] })}
        >
          <option value="all">Any status</option>
          <option value="upcoming">Upcoming</option>
          <option value="played">Played</option>
          <option value="awaiting-result">Result missing</option>
          <option value="off">Postponed / cancelled</option>
        </select>
        <select
          aria-label="Checks"
          value={f.issue ?? ''}
          onChange={(e) => set({ issue: (e.target.value || undefined) as FixtureFilter['issue'] })}
        >
          <option value="">Any checks</option>
          <option value="any">Needs attention</option>
          {(Object.keys(ISSUES) as IssueKey[]).map((k) => (
            <option key={k} value={k}>
              {ISSUES[k].label}
            </option>
          ))}
        </select>
        <span className="fh-range">
          <label>
            From{' '}
            <input
              type="date"
              value={f.from ?? ''}
              onChange={(e) => set({ from: e.target.value || undefined })}
            />
          </label>
          <label>
            To{' '}
            <input
              type="date"
              value={f.to ?? ''}
              onChange={(e) => set({ to: e.target.value || undefined })}
            />
          </label>
        </span>
      </div>
      <div className="fh-toolbar">
        <div className="fh-count" aria-live="polite">
          {shown.length} of {rows.length} fixtures
          {active > 0 && (
            <>
              {' · '}
              <button className="fh-link" onClick={() => (setF({ state: 'all' }), setLimit(PAGE))}>
                Clear filters
              </button>
            </>
          )}
        </div>
        <div className="fh-toolbar-right">
          <Btn tone="outline" size="sm" onClick={download} disabled={!shown.length}>
            Download CSV
          </Btn>
          {manage && (
            <Btn
              tone="ink"
              size="sm"
              onClick={() => dialogs.open({ kind: 'add', seriesId: f.seriesId })}
            >
              + Add fixture
            </Btn>
          )}
        </div>
      </div>
      {!shown.length ? (
        <div className="fh-empty">No fixtures match.</div>
      ) : (
        <>
          <div className="tbl-w">
            <table className="tbl fh-tbl" aria-label="Fixtures">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Match and result</th>
                  <th>Ground</th>
                  <th>Series</th>
                  <th>Officials</th>
                  <th>Status</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {shown.slice(0, limit).map((r) => (
                  <tr key={r.key} className={`state-${r.state}`}>
                    <td data-label="Date">
                      <div className="fh-strong">{shortDay(r.date)}</div>
                      <div className="ump-sub">{r.time ?? 'Time TBC'}</div>
                    </td>
                    <td data-label="Match">
                      <Teams r={r} compact />
                    </td>
                    <td data-label="Ground">
                      {r.venue ?? <span className="ump-sub">No ground</span>}
                    </td>
                    <td data-label="Series">
                      {r.seriesName}
                      {r.round !== undefined && <div className="ump-sub">Round {r.round}</div>}
                    </td>
                    <td data-label="Officials">
                      <OfficialsRow r={r} manage={manage} onDialog={dialogs.open} compact />
                    </td>
                    <td data-label="Status">
                      <span className={`fh-state state-${r.state}`}>{STATE_LABEL[r.state]}</span>
                      <IssueChips issues={r.issues.filter((i) => i !== 'awaiting-result')} />
                    </td>
                    <td data-label="">
                      <RowActions
                        r={r}
                        onOpenSeries={onOpenSeries}
                        manage={manage}
                        onDialog={dialogs.open}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {shown.length > limit && (
            <div className="fh-more">
              <Btn tone="outline" size="sm" onClick={() => setLimit(limit + PAGE)}>
                Show {Math.min(PAGE, shown.length - limit)} more
              </Btn>
            </div>
          )}
        </>
      )}
      {dialogs.node}
    </div>
  );
}

/* ─── Results ─── */

// `live` is any result scored in medicoach's scorer (ball by ball or a summary card), not
// the live feed: say where it was scored, not how.
const SOURCE: Record<string, string> = {
  live: 'Scored in Medicoach',
  manual: 'Entered',
  import: 'Imported',
};

function ResultCard({
  r,
  onOpenSeries,
  manage,
  onDialog,
}: {
  r: FixtureRow;
  onOpenSeries: (id: string) => void;
  manage?: HubManage;
  onDialog: (d: Dialog) => void;
}) {
  const p = r.result?.play;
  const awaitingStamp = manage?.correctionsAwaitingSync?.[`${r.seriesId}:${r.fixtureId}`];
  const mins =
    p?.startedAt && p.endedAt
      ? Math.round((Date.parse(p.endedAt) - Date.parse(p.startedAt)) / 60_000)
      : null;
  return (
    <li className={`fh-result${r.result?.changedSinceConfirmed ? ' changed' : ''}`}>
      <div className="fh-result-main">
        <Teams r={r} />
        <div className="fh-meta">
          <span>
            {shortDay(r.date)} · {r.seriesName}
            {r.round !== undefined ? ` · R${r.round}` : ''}
          </span>
          <span>{r.venue ?? 'No ground'}</span>
          {r.result?.source && <span>{SOURCE[r.result.source] ?? r.result.source}</span>}
          {mins !== null && (
            <span>
              {hours(mins)} on the ground
              {p?.legalBalls != null ? ` · ${p.legalBalls} balls` : ''}
            </span>
          )}
        </div>
        {r.result?.changedSinceConfirmed && (
          <div className="fh-changed" role="note">
            Medicoach changed this result after it was confirmed — check it again.
          </div>
        )}
        {awaitingStamp && !resultReached(r.result?.recordedAt, awaitingStamp) && (
          <CorrectionAwaitingSync onSyncNow={manage?.onSyncNow} />
        )}
        <RowActions r={r} onOpenSeries={onOpenSeries} manage={manage} onDialog={onDialog} />
      </div>
      <div className="fh-result-side">
        <ConfirmControl r={r} manage={manage} />
      </div>
    </li>
  );
}

export function ResultsView({ rows, onOpenSeries, series, manage }: HubProps) {
  const [seriesId, setSeriesId] = useState('');
  const [q, setQ] = useState('');
  const [showConfirmed, setShowConfirmed] = useState(false);
  const dialogs = useDialogs(rows, manage);
  const scoped = filterRows(rows, { seriesId: seriesId || undefined, q });
  const missing = scoped.filter((r) => r.state === 'awaiting-result').reverse();
  const byNewest = (a: FixtureRow, b: FixtureRow) =>
    (b.date ?? '').localeCompare(a.date ?? '') || (a.time ?? '').localeCompare(b.time ?? '');
  const played = scoped
    .filter((r) => r.state === 'result' || r.state === 'no-result')
    .sort(byNewest);
  const toConfirm = played.filter((r) => !r.result?.confirmation);
  const confirmed = played.filter((r) => r.result?.confirmation);
  const days = [...new Set(confirmed.map((r) => r.date!))];

  return (
    <div>
      <div className="fh-filters">
        <label className="fh-search">
          <span className="sr-only">Search results</span>
          <input
            type="search"
            placeholder="Search a team, ground or series"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </label>
        <select aria-label="Series" value={seriesId} onChange={(e) => setSeriesId(e.target.value)}>
          <option value="">All series</option>
          {series.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>

      <section className="fh-missing" aria-label="Played games without a result">
        <h3 className="fh-day-h">
          Result missing <span className="fh-day-n">{missing.length}</span>
        </h3>
        {missing.length ? (
          <>
            <p className="fh-note">
              Played but no result has come from medicoach. Confirm each one with the scorer, then
              have it recorded in medicoach — it arrives here on the next sync.
            </p>
            <ul className="fh-lines">
              {missing.map((r) => (
                <FixtureLine
                  key={r.key}
                  r={r}
                  onOpenSeries={onOpenSeries}
                  showDate
                  manage={manage}
                  onDialog={dialogs.open}
                  offerCorrection
                />
              ))}
            </ul>
          </>
        ) : (
          <div className="fh-empty ok">✓ Every played game has a result.</div>
        )}
      </section>

      <section className="fh-missing" aria-label="Results to confirm">
        <h3 className="fh-day-h">
          To check and confirm <span className="fh-day-n">{toConfirm.length}</span>
        </h3>
        {toConfirm.length ? (
          <>
            <p className="fh-note">
              Check each score against the scorer&apos;s card (or the umpires&apos;), then confirm
              it. If medicoach later changes a confirmed result it comes back here.
            </p>
            <ul className="fh-results">
              {toConfirm.map((r) => (
                <ResultCard
                  key={r.key}
                  r={r}
                  onOpenSeries={onOpenSeries}
                  manage={manage}
                  onDialog={dialogs.open}
                />
              ))}
            </ul>
          </>
        ) : (
          <div className="fh-empty ok">✓ Every result is checked and confirmed.</div>
        )}
      </section>

      <section aria-label="Confirmed results">
        <h3 className="fh-day-h">
          Confirmed <span className="fh-day-n">{confirmed.length}</span>
          {confirmed.length > 0 && (
            <button className="fh-link" onClick={() => setShowConfirmed(!showConfirmed)}>
              {showConfirmed ? 'Hide' : 'Show'}
            </button>
          )}
        </h3>
        {showConfirmed &&
          days.map((d) => (
            <div key={d} className="fh-day">
              <div className="fh-day-sub">{dayHeading(d)}</div>
              <ul className="fh-results">
                {confirmed
                  .filter((r) => r.date === d)
                  .map((r) => (
                    <ResultCard
                      key={r.key}
                      r={r}
                      onOpenSeries={onOpenSeries}
                      manage={manage}
                      onDialog={dialogs.open}
                    />
                  ))}
              </ul>
            </div>
          ))}
      </section>
      {dialogs.node}
    </div>
  );
}

/* ─── Grounds: the week at each ground, and how hard each ground is worked ─── */

export function GroundsWeek({ rows, today, onOpenSeries, manage }: HubProps) {
  const [monday, setMonday] = useState(() => weekStart(today));
  const dialogs = useDialogs(rows, manage);
  const week = rows.filter((r) => inWeek(r, monday) && r.state !== 'cancelled');
  const grounds = [...new Set(week.map((r) => r.venue ?? 'No ground'))].sort((a, b) =>
    a === 'No ground' ? 1 : b === 'No ground' ? -1 : a.localeCompare(b),
  );
  const usage = useMemo(() => groundUsage(rows, today), [rows, today]);
  const maxWeek = Math.max(1, ...usage.flatMap((u) => u.weekly.map((w) => w.balls)));
  const played = usage.reduce((n, u) => n + u.played, 0);
  const withPlay = usage.reduce((n, u) => n + u.withPlay, 0);

  return (
    <div className="fh-grounds">
      <section aria-labelledby="fh-usage-h" className="fh-usage">
        <div className="fh-toolbar">
          <div>
            <h2 id="fh-usage-h" className="fh-h2">
              Ground use
            </h2>
            <div className="ump-sub">
              Time on the ground and balls bowled, from the scorecards — a guide to how hard each
              pitch is being worked. Heavy: {HEAVY_WEEK_GAMES}+ games or {HEAVY_WEEK_BALLS}+ balls
              in the last 7 days. Rested: no game for {RESTED_DAYS} days.
            </div>
          </div>
        </div>
        {played > 0 && withPlay < played && (
          <p className="fh-note">
            {withPlay} of {played} played games came with ground time and balls from the scorecard;
            the rest count as games only.
          </p>
        )}
        {!usage.length ? (
          <div className="fh-empty">No games on any ground yet.</div>
        ) : (
          <div className="tbl-w">
            <table className="tbl fh-tbl fh-usage-tbl" aria-label="Ground use">
              <thead>
                <tr>
                  <th>Ground</th>
                  <th>Load</th>
                  <th>Games played</th>
                  <th>On the ground</th>
                  <th>Balls bowled</th>
                  <th>Last 7 days</th>
                  <th>Last 6 weeks</th>
                  <th>Last used</th>
                </tr>
              </thead>
              <tbody>
                {usage.map((u) => (
                  <tr key={u.venue}>
                    <td data-label="Ground">
                      <strong>{u.venue}</strong>
                      {u.upcoming > 0 && <div className="ump-sub">{u.upcoming} to come</div>}
                    </td>
                    <td data-label="Load">
                      <span className={`fh-load ${u.load}`}>
                        {
                          { heavy: 'Heavy', normal: 'Normal', rested: 'Rested', unused: 'Unused' }[
                            u.load
                          ]
                        }
                      </span>
                    </td>
                    <td data-label="Games played">
                      {u.played}
                      {u.played > u.withPlay && (
                        <span className="ump-sub"> ({u.withPlay} with scorecard)</span>
                      )}
                    </td>
                    <td data-label="On the ground">{u.minutes ? hours(u.minutes) : '—'}</td>
                    <td data-label="Balls bowled">
                      {u.legalBalls ? u.legalBalls.toLocaleString('en-GB') : '—'}
                    </td>
                    <td data-label="Last 7 days">
                      {u.weekGames} game{u.weekGames === 1 ? '' : 's'}
                      {u.weekBalls ? ` · ${u.weekBalls} balls` : ''}
                    </td>
                    <td data-label="Last 6 weeks">
                      <span
                        className="fh-spark"
                        role="img"
                        aria-label={`Balls per week: ${u.weekly.map((w) => w.balls).join(', ')}`}
                      >
                        {u.weekly.map((w) => (
                          <i
                            key={w.monday}
                            title={`Week of ${shortDay(w.monday)}: ${w.games} games, ${w.balls} balls`}
                            style={{
                              height: `${Math.max(w.games ? 12 : 4, Math.round((w.balls / maxWeek) * 100))}%`,
                            }}
                            className={w.games ? 'on' : ''}
                          />
                        ))}
                      </span>
                    </td>
                    <td data-label="Last used">{u.lastPlayed ? shortDay(u.lastPlayed) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="fh-toolbar" style={{ marginTop: 22 }}>
        <div>
          <h2 className="fh-h2">What&apos;s on at each ground</h2>
          <div className="ump-sub">
            Every game of the week by ground. A ground hosting more games on a day than it has
            pitches is flagged.
          </div>
        </div>
        <WeekNav start={monday} today={today} onChange={setMonday} />
      </div>
      {!grounds.length ? (
        <div className="fh-empty">No fixtures this week.</div>
      ) : (
        <div className="fh-ground-grid">
          {grounds.map((g) => {
            const games = week.filter((r) => (r.venue ?? 'No ground') === g);
            const clash = games.some((r) => r.issues.includes('venue-clash'));
            return (
              <article key={g} className={`fh-ground${clash ? ' clash' : ''}`}>
                <header>
                  <strong>{g}</strong>
                  <span className="fh-day-n">{games.length}</span>
                  {clash && <span className="fh-chip alert">Double-booked</span>}
                </header>
                <ul>
                  {games.map((r) => (
                    <li key={r.key}>
                      <span className="fh-strong">
                        {shortDay(r.date)} {r.time ?? ''}
                      </span>
                      <span>
                        {r.home} v {r.away}
                        {r.state === 'postponed' ? ' (postponed)' : ''}
                      </span>
                      <button
                        className="fh-link"
                        onClick={() =>
                          manage ? dialogs.open({ kind: 'edit', row: r }) : onOpenSeries(r.seriesId)
                        }
                        aria-label={`Change the ground or time of ${r.home} v ${r.away}`}
                      >
                        Change
                      </button>
                    </li>
                  ))}
                </ul>
              </article>
            );
          })}
        </div>
      )}
      {dialogs.node}
    </div>
  );
}
