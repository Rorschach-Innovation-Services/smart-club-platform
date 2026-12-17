/* ─── Union office: Results posts ───
 *
 * Turns one weekend's results into ready-to-post images (plan "Weekend Results Posts",
 * Task 8). Three steps: pick the weekend, check the data (readiness, counts and a plain-English
 * checklist built from the engine's warnings), then preview and download (PNG per slide or a
 * ZIP of every visible slide).
 *
 * The posts are rebuilt from the latest synced data on every load (GET /admin/result-posts),
 * so a corrected result shows up as soon as the page refetches. Admins can hide slides and edit
 * a slide's headline and highlight; scores, names and logs are never hand-edited. Those edits are
 * shared: stored on the server per tenant and weekend, keyed by the engine's stable slide id
 * (`useSharedEdits`), so every admin sees the same ones and they survive a new result arriving.
 * Edits for slides that no longer exist are ignored.
 *
 * Step 3 also suggests a caption (`buildCaptions`) and previews the carousel as a feed post.
 *
 * Rendering happens in the browser (ADR 0004): the gallery mounts every visible slide at its
 * full 1080 px size inside a scaled wrapper, and the export draws those mounted nodes (the
 * scale is on the wrapper, never on the slide root, so html-to-image sees the 1080 artboard).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Btn, EmptyState, Field, Icon, Modal } from './atoms';
import {
  ApiError,
  getMe,
  getResultPosts,
  getResultPostsAlerts,
  markResultPostsHandled,
  medicoachSyncNow,
  putMyCell,
  putMyName,
  recordResultPostsDownload,
  type ResultPostsEdits,
  type ResultPostsResponse,
  type ResultPostsSinceDownload,
  type ResultPostsSlideEdit,
} from './api';
import {
  useCopy,
  useFeature,
  useResultPostsTemplateId,
  useTenantId,
  useTenantSettled,
} from './branding';
import { addDays, weekStart } from './fixture-index';
import { fixtureReviewHref } from './fixtureLink';
import { sastToday } from './match-monitor';
import { qk } from './query';
import { useFocusTrap } from './useFocusTrap';
import { WeekNav, latestStartedWeekend } from './WeekNav';
import {
  downloadBlob,
  exportZip,
  renderSlidesPng,
  slideFileName,
  SLIDE_SIZE,
} from './result-posts/exportPng';
import {
  getTemplate,
  type ResultPostTemplate,
  type SlideOverrides,
} from './result-posts/templates';
import type {
  PostSlide,
  PostWarning,
  ResultCard,
  WeekendPosts,
} from '../packages/engine/src/resultPosts';
import { fingerprintPosts } from '../packages/engine/src/resultPostsDiff';
import { buildCaptions, CAPTION_LIMITS } from '../packages/engine/src/resultPostCaptions';
import { hashtagsForTemplate } from '../packages/engine/src/resultPostTemplates';
import { useSharedEdits } from './result-posts/sharedEdits';

/* ───────────────────────────── Pure helpers (exported for tests) ───────────────────────────── */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const isRealDate = (d: string) =>
  ISO_DATE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/**
 * The Saturday to open on: `?from=YYYY-MM-DD` (alert-email links) snapped to its weekend's
 * Saturday (a Sunday opens the weekend it ends), else the most recent weekend that has started
 * (on a weekday, the one just played; on Saturday and Sunday, the one under way).
 */
export function initialWeekend(fromParam: string | null | undefined, today: string): string {
  if (fromParam && isRealDate(fromParam)) return addDays(weekStart(fromParam), 5);
  return latestStartedWeekend(today);
}

/** What a card shows, as one comparable string: a change here changes the posts. */
export function cardSignature(c: ResultCard): string {
  return JSON.stringify([
    c.status,
    c.sides.map((s) => [s.teamId, s.score, s.overs, s.isWinner, s.bat?.text, s.bowl?.text]),
    c.margin,
    c.summary,
  ]);
}

const cardsOf = (p: WeekendPosts) => p.leagues.flatMap((l) => l.groups.flatMap((g) => g.cards));

/** How many matches differ between two builds of the same weekend (added, removed or changed). */
export function changedMatchCount(prev: WeekendPosts, next: WeekendPosts): number {
  const a = new Map(cardsOf(prev).map((c) => [c.key, cardSignature(c)]));
  const b = new Map(cardsOf(next).map((c) => [c.key, cardSignature(c)]));
  let n = 0;
  for (const [k, sig] of b) if (a.get(k) !== sig) n++;
  for (const k of a.keys()) if (!b.has(k)) n++;
  return n;
}

/** The headline / highlight part of a shared edit, as a template draws it. */
export function textOverrides(e: ResultPostsSlideEdit | undefined): SlideOverrides {
  const o: SlideOverrides = {};
  if (e?.title !== undefined) o.title = e.title;
  if (e?.highlight !== undefined) o.highlight = e.highlight;
  return o;
}

/** How strongly a checklist action calls for attention: a match offers only its strongest. */
const ACTION_RANK: Record<PostWarning['action'], number> = {
  'review-result': 4,
  refresh: 3,
  'fix-in-medicoach': 2,
  'set-league': 1,
  none: 0,
};

/** One checklist entry: a match (or, for warnings about no match, a series) and its issues. */
export interface WarningGroup {
  key: string;
  label: string;
  warnings: PostWarning[];
  /** The warning whose action is offered (the strongest; the first on a tie). */
  lead: PostWarning;
}

/** The engine's warnings as one entry per match, then one per series for the rest, in order. */
export function groupWarnings(warnings: readonly PostWarning[]): WarningGroup[] {
  const groups = new Map<string, WarningGroup>();
  for (const w of warnings) {
    const key = w.fixtureId ? `fixture:${w.seriesId}:${w.fixtureId}` : `series:${w.seriesId}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { key, label: w.label, warnings: [w], lead: w });
    else {
      g.warnings.push(w);
      if (ACTION_RANK[w.action] > ACTION_RANK[g.lead.action]) g.lead = w;
    }
  }
  return [...groups.values()];
}

/** Characters as a reader counts them (an emoji is one), for the caption limit. */
export const captionLength = (s: string) => [...s].length;

/** "2,200" */
const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * Copy `text`: the Clipboard API, else select it (in `field`, or a temporary textarea) and use
 * the older copy command. False when neither worked, so the page can say to copy by hand.
 */
export async function copyText(text: string, field?: HTMLTextAreaElement | null): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Blocked (permissions, insecure context): fall back to selecting the text.
  }
  if (typeof document.execCommand !== 'function') return false;
  const temp = field ? null : document.createElement('textarea');
  const el = field ?? temp!;
  if (temp) {
    temp.value = text;
    temp.setAttribute('readonly', '');
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    document.body.appendChild(temp);
  }
  try {
    el.focus();
    el.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    temp?.remove();
  }
}

const SAST_MS = 2 * 3_600_000;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "18:52" (today, SAST), else "Sun 18 Oct, 18:52". */
export function formatAsAt(iso: string, today: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const sast = new Date(t + SAST_MS);
  const hhmm = sast.toISOString().slice(11, 16);
  if (sast.toISOString().slice(0, 10) === today) return hhmm;
  return `${DAYS[sast.getUTCDay()]} ${sast.getUTCDate()} ${MONTHS[sast.getUTCMonth()]}, ${hhmm}`;
}

/** "Sun 25 Oct" — the SAST calendar day of an instant. */
export function formatSastDay(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const sast = new Date(t + SAST_MS);
  return `${DAYS[sast.getUTCDay()]} ${sast.getUTCDate()} ${MONTHS[sast.getUTCMonth()]}`;
}

/** "Mon 19 Oct, 09:12" (SAST), always with the day. */
export function formatSastDateTime(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  return `${formatSastDay(iso)}, ${new Date(t + SAST_MS).toISOString().slice(11, 16)}`;
}

/** The server's watch end for a weekend: its last day + 7 days, 23:59 SAST. */
export const watchUntilFor = (to: string) => `${addDays(to, 7)}T21:59:59.999Z`;

/** Who downloaded, for the change banner: their name, else their email, else "you". */
export const downloaderName = (by: ResultPostsSinceDownload['by'] | undefined) =>
  by?.name?.trim() || by?.email?.trim() || 'you';

/** "Last edited by Sipho at 09:12" (today, SAST), else "… on Sun 18 Oct, 18:52". */
export function lastEditedText(edits: ResultPostsEdits, today: string): string {
  const who = edits.updatedBy?.name?.trim() || edits.updatedBy?.email?.trim() || 'another admin';
  const when = formatAsAt(edits.updatedAt, today);
  return `Last edited by ${who} ${/,/.test(when) ? 'on' : 'at'} ${when}`;
}

/** "+27 82 *** 4567": enough to recognise your own number, not enough to read it out. */
export function maskCell(cell: string): string {
  const d = cell.replace(/\D+/g, '');
  if (d.length < 8) return '***';
  return `+${d.slice(0, 2)} ${d.slice(2, 4)} *** ${d.slice(-4)}`;
}

/** The posts as drawn, without the change-tracking extras the API adds. */
function postsOnly(p: ResultPostsResponse): WeekendPosts {
  const { sinceDownload: _since, edits: _edits, ...posts } = p;
  return posts;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Retries a failed results-posts query (the app's default). */
const QUERY_RETRIES = 1;

/**
 * react-query `retry` for the results-posts queries: retry once, as the app's default does,
 * except after a timeout (ApiError code 'timeout'). A timeout has already waited the full
 * REQUEST_TIMEOUT_MS, so a retry would keep the admin waiting twice as long for the same message.
 */
export function retryUnlessTimeout(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.code === 'timeout') return false;
  return failureCount < QUERY_RETRIES;
}

/** The plain-language message for a failed "Refresh from Medicoach". */
export function refreshErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'timeout') return err.message;
    if (err.status === 409)
      return 'The Medicoach sync isn’t switched on for your union, so there is nothing to refresh. Ask your Smart Club contact.';
    if (err.status === 502) return `Medicoach couldn’t be reached: ${err.message}`;
    return err.message;
  }
  return 'Could not refresh from Medicoach. Try again in a minute.';
}

/* ───────────────────────────── Small pieces ───────────────────────────── */

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="rp-step" aria-labelledby={`rp-step-${n}`}>
      <div className="rp-step-head">
        <span className="rp-step-n" aria-hidden="true">
          {n}
        </span>
        <h2 id={`rp-step-${n}`}>{title}</h2>
      </div>
      <div className="rp-step-body">{children}</div>
    </section>
  );
}

/** What the admin can do about a warning (the engine names the action; the page words it). */
function WarningAction({
  w,
  onNavigate,
  onRefresh,
  canRefresh,
}: {
  w: PostWarning;
  onNavigate?: (href: string) => void;
  onRefresh: () => void;
  canRefresh: boolean;
}) {
  if (w.action === 'review-result' && w.fixtureId) {
    const href = fixtureReviewHref(w.seriesId, w.fixtureId);
    return (
      <a
        className="btn btn-outline btn-sm"
        href={href}
        onClick={(e) => {
          if (!onNavigate) return;
          e.preventDefault();
          onNavigate(href);
        }}
      >
        Review result
      </a>
    );
  }
  if (w.action === 'refresh')
    return canRefresh ? (
      <Btn size="sm" onClick={onRefresh}>
        Refresh from Medicoach
      </Btn>
    ) : (
      <span className="rp-warn-hint">It arrives with the next Medicoach sync.</span>
    );
  if (w.action === 'fix-in-medicoach')
    return (
      <span className="rp-warn-hint">Ask the scorer to fix it in Medicoach, then refresh.</span>
    );
  if (w.action === 'set-league')
    return (
      <span className="rp-warn-hint">Link the series to a league in Fixtures &amp; Venues.</span>
    );
  return null;
}

/** Waits for web fonts and every image in `root` before exporting (html-to-image needs both). */
function useAssetsReady(root: HTMLElement | null, key: string): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let live = true;
    setReady(false);
    if (!root) return;
    const imgs = Array.from(root.querySelectorAll('img'));
    const loaded = imgs.map((img) =>
      img.complete
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            img.addEventListener('load', () => resolve(), { once: true });
            img.addEventListener('error', () => resolve(), { once: true });
          }),
    );
    const fonts = typeof document !== 'undefined' && document.fonts ? document.fonts.ready : null;
    void Promise.all([fonts, ...loaded]).then(() => {
      if (live) setReady(true);
    });
    return () => {
      live = false;
    };
  }, [root, key]);
  return ready;
}

const THUMB = 264;

/** A recorded download: every visible slide, or the changed ones. */
type DownloadSet = 'all' | 'changed';

/** The admin view key: `/admin/result_posts`. */
export const RESULT_POSTS_VIEW = 'result_posts';

/** How often the nav re-checks for changed posts (the sync's change check runs every 15 min). */
export const RESULT_POSTS_ALERTS_POLL_MS = 5 * 60_000;

/** The nav dot's accessible name while results posts have changed. */
export const RESULT_POSTS_ALERT_LABEL = 'Results posts changed';

/**
 * The admin nav entry for Results posts — present only when the tenant has
 * `features.resultPosts` (operator-set). main.tsx spreads it into the admin nav. It carries a
 * real-gold `alert` dot (named "Results posts changed") while a watched weekend has changes
 * nobody has handled (polled every 5 minutes and when the admin comes back to the tab). The
 * nav's `gold` dot is this theme's brand green, so the alert has its own tone.
 * `admin: false` (a club user) never asks for alerts.
 */
export function useResultPostsNav(admin = true): Array<{
  v: string;
  label: string;
  icon: () => ReactNode;
  dot?: string;
  dotLabel?: string;
}> {
  const on = useFeature('resultPosts');
  const alerts = useQuery({
    queryKey: qk.resultPostsAlerts(),
    queryFn: getResultPostsAlerts,
    retry: retryUnlessTimeout,
    enabled: on && admin,
    refetchInterval: RESULT_POSTS_ALERTS_POLL_MS,
    refetchOnWindowFocus: true,
  });
  if (!on) return [];
  const changed = !!alerts.data?.length;
  return [
    {
      v: RESULT_POSTS_VIEW,
      label: 'Results posts',
      icon: Icon.Download,
      ...(changed ? { dot: 'alert', dotLabel: RESULT_POSTS_ALERT_LABEL } : {}),
    },
  ];
}

/* ───────────────────────────── The page ───────────────────────────── */

export interface AdminResultPostsViewProps {
  onToast: (message: string, tone?: string) => void;
  /** SPA navigation for the checklist's "Review result" links (plain links without it). */
  onNavigate?: (href: string) => void;
  /** Test seam: today as a SAST calendar day. */
  today?: string;
}

export function AdminResultPostsView({
  onToast,
  onNavigate,
  today: todayProp,
}: AdminResultPostsViewProps) {
  const today = todayProp ?? sastToday();
  const tenantSettled = useTenantSettled();
  const templateId = useResultPostsTemplateId();
  const template = getTemplate(templateId);
  const syncOn = useFeature('medicoachSync');
  const tenant = useTenantId() ?? 'unknown';

  const [saturday, setSaturday] = useState(() =>
    initialWeekend(
      typeof window !== 'undefined'
        ? new URLSearchParams(window.location.search).get('from')
        : null,
      today,
    ),
  );
  const from = saturday;
  const to = addDays(saturday, 1);

  const changeWeekend = (sat: string) => {
    setSaturday(sat);
    if (typeof window !== 'undefined') {
      // Keep the address shareable (and a reload on the same weekend).
      const url = new URL(window.location.href);
      url.searchParams.set('from', sat);
      window.history.replaceState(window.history.state, '', url);
    }
  };

  const header = (
    <div className="page-head">
      <div className="ph-left">
        <div className="ph-crumb">Union office / Results posts</div>
        <h1 className="ph-title">
          Results <em>posts</em>
        </h1>
        <p className="ph-desc">
          Turn a weekend’s results into ready-to-post images. Built from the latest results every
          time: if a score is corrected, just regenerate.
        </p>
      </div>
    </div>
  );

  if (!tenantSettled)
    return (
      <div className="rp-posts">
        {header}
        <div className="rp-skel" style={{ height: 120 }} aria-label="Loading" />
      </div>
    );
  if (!template)
    return (
      <div className="rp-posts">
        {header}
        <EmptyState
          icon={Icon.Doc}
          title="No template configured — ask your Smart Club contact"
          sub="Results posts are drawn in your union’s own style. Once Smart Club has set up your template, your weekend posts appear here."
        />
      </div>
    );

  return (
    <div className="rp-posts">
      {header}
      <WeekendPostsSteps
        key={`${tenant}:${from}`}
        tenant={tenant}
        from={from}
        to={to}
        today={today}
        saturday={saturday}
        onWeekend={changeWeekend}
        template={template}
        syncOn={syncOn}
        onToast={onToast}
        onNavigate={onNavigate}
      />
    </div>
  );
}

interface StepsProps {
  tenant: string;
  from: string;
  to: string;
  today: string;
  saturday: string;
  onWeekend: (sat: string) => void;
  template: ResultPostTemplate;
  syncOn: boolean;
  onToast: (message: string, tone?: string) => void;
  onNavigate?: (href: string) => void;
}

/** Steps 1–3 for one weekend (remounted per weekend, so per-weekend state starts clean). */
function WeekendPostsSteps({
  tenant,
  from,
  to,
  today,
  saturday,
  onWeekend,
  template,
  syncOn,
  onToast,
  onNavigate,
}: StepsProps) {
  const query = useQuery({
    queryKey: qk.resultPosts(from, to),
    queryFn: () => getResultPosts({ from, to }),
    // A timeout shows its message straight away (~20 s), not after a second 20 s attempt.
    retry: retryUnlessTimeout,
    // Fresh data when the admin comes back to the tab (a corrected score shows up).
    refetchOnWindowFocus: true,
  });
  const data = query.data;
  const posts = useMemo(() => (data ? postsOnly(data) : undefined), [data]);
  const since = data?.sinceDownload ?? null;
  const queryClient = useQueryClient();
  const refreshChangeState = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: qk.resultPostsAlerts() }),
      queryClient.invalidateQueries({ queryKey: qk.resultPosts(from, to) }),
    ]);

  /* Freshness banner: compare each new build with the one before it. */
  const prevRef = useRef<WeekendPosts | null>(null);
  const [changed, setChanged] = useState(0);
  useEffect(() => {
    if (!posts) return;
    const prev = prevRef.current;
    prevRef.current = posts;
    if (prev && prev !== posts) {
      const n = changedMatchCount(prev, posts);
      if (n) setChanged(n);
    }
  }, [posts]);

  /* Refresh from Medicoach: sync-now (this weekend's scorecards first), then refetch. */
  const [refreshNote, setRefreshNote] = useState<{ text: string; error?: boolean } | null>(null);
  const refresh = useMutation({
    mutationFn: () => medicoachSyncNow({ from, to }),
    onMutate: () => setRefreshNote(null),
    onSuccess: async () => {
      await query.refetch();
      setRefreshNote({
        text: 'This weekend’s scorecards were fetched first. Any still missing can take a few more minutes.',
      });
      onToast('Refreshed from Medicoach');
    },
    onError: (err) => {
      const text = refreshErrorText(err);
      setRefreshNote({ text, error: true });
      onToast(text, 'warn');
    },
  });
  const doRefresh = () => {
    if (!refresh.isPending) refresh.mutate();
  };

  /* Hidden slides and text edits: shared with every admin, saved on the server. */
  const [editingId, setEditingId] = useState<string | null>(null);
  const slides = useMemo(() => posts?.slides ?? [], [posts]);
  const slideIds = useMemo(() => new Set(slides.map((s) => s.id)), [slides]);
  const edits = useSharedEdits({
    tenant,
    from,
    loaded: !!data,
    incoming: data?.edits,
    slideIds,
    onError: (err, kept) =>
      onToast(
        `Could not save your change${err instanceof ApiError ? `: ${err.message}` : '.'}${
          kept
            ? ' Your text is kept — press Done to try again.'
            : err instanceof ApiError
              ? ''
              : ' Try again.'
        }`,
        'warn',
      ),
    // Their version replaces the open fields' text, so close the panel rather than show stale drafts.
    onConflict: () => setEditingId(null),
    // Keep the cache in step, so a remount within staleTime adopts these edits, not older ones.
    onSaved: (saved) =>
      queryClient.setQueryData<ResultPostsResponse>(
        qk.resultPosts(from, to),
        (d) => d && { ...d, edits: saved },
      ),
    onWriteFailed: () => void queryClient.invalidateQueries({ queryKey: qk.resultPosts(from, to) }),
    // Back from the back/forward cache: the edits (and their rev) may have moved on.
    onResume: async () => {
      await queryClient.invalidateQueries({ queryKey: qk.resultPosts(from, to) });
      return queryClient.getQueryData<ResultPostsResponse>(qk.resultPosts(from, to))?.edits;
    },
  });
  const overrides = edits.overrides;
  // Only slides the posts still have: an edit for a slide that went away is ignored.
  const hidden = useMemo(
    () => new Set(slides.filter((s) => overrides[s.id]?.hidden).map((s) => s.id)),
    [slides, overrides],
  );
  const visible = useMemo(() => slides.filter((s) => !hidden.has(s.id)), [slides, hidden]);
  const position = useMemo(() => new Map(visible.map((s, i) => [s.id, i + 1])), [visible]);

  const toggleHidden = (id: string) => edits.setHidden(id, !hidden.has(id));

  /* Mounted slide nodes, for export and for reading the automatic highlight. */
  const nodes = useRef(new Map<string, HTMLElement>());
  const slideRef = (id: string) => (el: HTMLDivElement | null) => {
    const node = el?.querySelector<HTMLElement>('[data-rp-slide]');
    if (node) nodes.current.set(id, node);
    else nodes.current.delete(id);
  };
  const [gallery, setGallery] = useState<HTMLDivElement | null>(null);
  const assetsReady = useAssetsReady(gallery, visible.map((s) => s.id).join('|'));

  /* Export. */
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const exporting = progress !== null;
  const [recordFailed, setRecordFailed] = useState(false);
  /**
   * The server's data had changed by the time a download was recorded: which set it was and its
   * exact slides, to redo. The server has already taken that download as the new baseline, so
   * the pending changes it was made from may be gone by the time "Download again" is pressed.
   */
  const [staleDownload, setStaleDownload] = useState<{ set: DownloadSet; ids: string[] } | null>(
    null,
  );
  /** A single slide was downloaded while changes were pending: it did not clear them. */
  const [singleNote, setSingleNote] = useState(false);
  /**
   * After a successful download of a whole set: tell the server, so it can watch the weekend for
   * changes. The server stores its own fingerprint of the whole weekend and clears pending
   * changes, so only "all" and "changed" downloads are recorded, never a single slide's PNG. A
   * failure never undoes the download; it only means change alerts may not work.
   */
  const recordDownload = async (downloaded: WeekendPosts, set: DownloadSet, ids: string[]) => {
    try {
      const res = await recordResultPostsDownload({
        from,
        to,
        fingerprint: fingerprintPosts(downloaded),
      });
      setRecordFailed(false);
      setStaleDownload(res.fingerprintMatched === false ? { set, ids } : null);
    } catch (err) {
      console.warn('result-posts: could not record the download', err);
      setRecordFailed(true);
    }
    await refreshChangeState();
  };
  /**
   * Draw and download `list`. `record`: the set this is ("all" visible slides or the "changed"
   * ones), recorded with the server; null for a single slide's PNG, which is not recorded.
   */
  const exportSlides = async (
    list: PostSlide[],
    zip: boolean,
    record: DownloadSet | null,
    zipName = 'results-posts',
  ) => {
    if (!posts || !list.length || exporting) return;
    const items = list.map((s) => ({
      name: slideFileName(posts.to, position.get(s.id) ?? s.index, s),
      node: nodes.current.get(s.id),
    }));
    if (items.some((i) => !i.node)) {
      onToast('The preview is still loading — try again in a moment.', 'warn');
      return;
    }
    setProgress({ done: 0, total: items.length });
    try {
      const files = await renderSlidesPng(
        items.map((i) => ({ name: i.name, node: i.node! })),
        (done, total) => setProgress({ done, total }),
      );
      if (zip) {
        downloadBlob(await exportZip(files), `${posts.to}_${zipName}.zip`);
        onToast(`Downloaded ${files.length} post${files.length === 1 ? '' : 's'}`);
      } else {
        downloadBlob(files[0].blob, files[0].name);
        onToast('Downloaded the post');
      }
    } catch (err) {
      onToast(
        `Could not make the images: ${err instanceof Error ? err.message : 'unknown error'}`,
        'warn',
      );
      return;
    } finally {
      setProgress(null);
    }
    if (record) {
      setSingleNote(false);
      await recordDownload(
        posts,
        record,
        list.map((s) => s.id),
      );
    } else if (showChangeAlert) setSingleNote(true);
  };
  const downloadAll = () => void exportSlides(visible, true, 'all');
  const downloadChangedList = (list: PostSlide[]) =>
    void exportSlides(list, list.length > 1, 'changed', 'changed-posts');
  const downloadChanged = () => downloadChangedList(changedVisible);
  /**
   * Redo the download that came back stale: the same set, the same slides (as now drawn). If
   * none of those slides is showing any more (hidden, or gone from the refetched build), it
   * downloads all visible slides instead, and says so.
   */
  const downloadAgain = () => {
    if (!staleDownload) return;
    if (staleDownload.set === 'all') return downloadAll();
    const ids = new Set(staleDownload.ids);
    const again = visible.filter((s) => ids.has(s.id));
    if (!again.length) {
      onToast('None of those slides is showing now — downloading all the posts instead.');
      return downloadAll();
    }
    downloadChangedList(again);
  };

  /* Changes since the last download. */
  const changes = since?.changes ?? [];
  const affected = useMemo(() => new Set(since?.affectedSlides ?? []), [since]);
  const showChangeAlert = !!since && changes.length > 0 && !since.handled && !since.final;
  const changedVisible = useMemo(
    () => (showChangeAlert ? visible.filter((s) => affected.has(s.id)) : []),
    [showChangeAlert, visible, affected],
  );
  const changedHidden = useMemo(
    () => (showChangeAlert ? slides.filter((s) => hidden.has(s.id) && affected.has(s.id)) : []),
    [showChangeAlert, slides, hidden, affected],
  );
  const handled = useMutation({
    mutationFn: () => markResultPostsHandled(from),
    onSuccess: async () => {
      onToast('Marked as handled');
      await refreshChangeState();
    },
    onError: (err) =>
      onToast(
        `Could not mark these changes as handled${err instanceof ApiError ? `: ${err.message}` : '. Try again.'}`,
        'warn',
      ),
  });

  /* Detail view (←/→ through the visible slides, Esc closes). */
  const [detailId, setDetailId] = useState<string | null>(null);
  const detailSlide = detailId ? visible.find((s) => s.id === detailId) : undefined;
  useEffect(() => {
    if (!detailId) return;
    const onKey = (e: KeyboardEvent) => {
      const i = visible.findIndex((s) => s.id === detailId);
      if (e.key === 'Escape') setDetailId(null);
      else if (e.key === 'ArrowRight' && i < visible.length - 1) setDetailId(visible[i + 1].id);
      else if (e.key === 'ArrowLeft' && i > 0) setDetailId(visible[i - 1].id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [detailId, visible]);

  const [checklistOpen, setChecklistOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const Slide = template.Slide;
  const renderSlide = (s: PostSlide) => (
    <Slide
      slide={s}
      posts={posts!}
      total={visible.length}
      displayIndex={position.get(s.id) ?? 0}
      overrides={textOverrides(overrides[s.id])}
    />
  );
  const captionOf = (s: PostSlide) => overrides[s.id]?.title || s.title;

  /*
   * Suggested captions: the visible slides only, with the shared edits. No union name: the post
   * goes out from the union's own account, whose name the feed already shows above the caption
   * ("Hollywoodbets Dolphins Hollywoodbets Dolphins weekend round-up" otherwise), so the
   * headline reads "Weekend round-up, Sat 12 – Sun 13 Dec 🏏".
   */
  const unionName = useCopy().orgName;
  const captions = useMemo(() => {
    if (!posts) return null;
    const textEdits = Object.fromEntries(
      Object.entries(overrides).map(([id, e]) => [id, textOverrides(e)]),
    );
    return buildCaptions(
      { ...posts, slides: visible },
      { hashtags: hashtagsForTemplate(template.id), overrides: textEdits },
    );
  }, [posts, visible, overrides, template.id]);

  /* ── Step 2: readiness ── */
  const warnings = useMemo(() => posts?.warnings ?? [], [posts]);
  const warningGroups = useMemo(() => groupWarnings(warnings), [warnings]);
  const noResults = !!posts && posts.counts.resultsIn === 0;
  let readiness: ReactNode = null;
  if (query.isLoading)
    readiness = (
      <div className="rp-ready" aria-busy="true">
        <div className="rp-skel" style={{ height: 22, width: '40%' }} />
        <div className="rp-skel" style={{ height: 14, width: '70%', marginTop: 12 }} />
      </div>
    );
  else if (query.error)
    readiness = (
      <div className="rp-validation" role="alert">
        {query.error instanceof ApiError && query.error.code === 'feature_off'
          ? 'Results posts aren’t switched on for your union. Ask your Smart Club contact.'
          : query.error instanceof ApiError && query.error.code === 'timeout'
            ? query.error.message
            : `Could not load this weekend’s results${
                query.error instanceof ApiError ? `: ${query.error.message}` : '.'
              }`}{' '}
        <button
          type="button"
          className="rp-link"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Try again
        </button>
      </div>
    );
  else if (posts && noResults)
    readiness = (
      <EmptyState
        icon={Icon.Clock}
        title={
          posts.counts.fixtures
            ? 'No results for this weekend yet'
            : 'No matches were scheduled this weekend'
        }
        sub={
          posts.counts.fixtures
            ? `${posts.counts.fixtures} match${posts.counts.fixtures === 1 ? ' is' : 'es are'} scheduled. Results arrive from Medicoach after play, usually within minutes of the last ball${syncOn ? ' — or refresh now to pull them' : ''}.`
            : 'Pick another weekend above.'
        }
      />
    );
  else if (posts)
    readiness = (
      <div className={warnings.length ? 'rp-ready warn' : 'rp-ready ok'}>
        <div className="rp-ready-status" role="status">
          <span className={warnings.length ? 'sdot gold' : 'sdot teal'} />
          {warnings.length
            ? `Ready — ${warnings.length} thing${warnings.length === 1 ? '' : 's'} worth checking`
            : 'Ready to post'}
        </div>
        <ul className="rp-counts" aria-label="This weekend’s data">
          <li>
            <b>{posts.counts.fixtures}</b> played
          </li>
          <li>
            <b>{posts.counts.resultsIn}</b> results in
          </li>
          <li>
            <b>{posts.counts.confirmed}</b> confirmed
          </li>
          <li>
            <b>{posts.counts.withScorecards}</b> with scorecards
          </li>
        </ul>
        {warnings.length > 0 && (
          <>
            <button
              type="button"
              className="rp-link rp-check-toggle"
              aria-expanded={checklistOpen}
              aria-controls="rp-checklist"
              onClick={() => setChecklistOpen((o) => !o)}
            >
              {checklistOpen ? 'Hide the checklist' : `Show what to check (${warnings.length})`}
            </button>
            {checklistOpen && (
              <ul className="rp-warns" id="rp-checklist">
                {warningGroups.map((g) => (
                  <li key={g.key} className="rp-warn" data-testid="rp-warn-group">
                    <div className="rp-warn-text">
                      <strong>{g.label}</strong>
                      <ul className="rp-warn-issues">
                        {g.warnings.map((w) => (
                          <li key={w.id}>
                            {w.message} {w.effect}
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div className="rp-warn-act">
                      <WarningAction
                        w={g.lead}
                        onNavigate={onNavigate}
                        onRefresh={doRefresh}
                        canRefresh={syncOn && !refresh.isPending}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    );

  const refreshTimedOut =
    refreshNote?.error && refresh.error instanceof ApiError
      ? refresh.error.code === 'timeout'
      : false;
  const freshness = posts && (
    <div className="rp-fresh">
      <span>Data as at {posts.dataAsAt ? formatAsAt(posts.dataAsAt, today) : '—'}</span>
      {syncOn && (
        <>
          <span aria-hidden="true"> · </span>
          <button
            type="button"
            className="rp-link"
            disabled={refresh.isPending}
            onClick={doRefresh}
          >
            Refresh from Medicoach
          </button>
        </>
      )}
      {refresh.isPending && (
        <div className="rp-fresh-note" role="status">
          Pulling the latest results from Medicoach (this also sends any pending updates)… up to 30
          seconds
        </div>
      )}
      {!refresh.isPending && refreshNote && (
        <div
          className={refreshNote.error ? 'rp-validation' : 'rp-fresh-note'}
          role={refreshNote.error ? 'alert' : 'status'}
        >
          {refreshNote.text}
          {refreshTimedOut && (
            <>
              {' '}
              <button type="button" className="rp-link" onClick={doRefresh}>
                Try again
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );

  /* ── Step 3: gallery ── */
  const showGallery = !!posts && !noResults && slides.length > 0;

  return (
    <>
      <Step n={1} title="Pick the weekend">
        <WeekNav
          mode="weekend"
          start={saturday}
          today={today}
          home={latestStartedWeekend(today)}
          onChange={onWeekend}
          disabled={exporting}
        />
        <WatchState since={since} loaded={!!data} to={to} today={today} />
      </Step>

      <Step n={2} title="Check the data">
        {readiness}
        {freshness}
      </Step>

      <Step n={3} title="Preview and download">
        {edits.server && (
          <p className="rp-edited" data-testid="rp-last-edited">
            {lastEditedText(edits.server, today)}
          </p>
        )}
        {edits.conflict && (
          <div className="rp-banner rp-banner-warn" role="alert">
            <span>Someone else changed this slide just now — showing their version.</span>
            <button type="button" className="rp-link" onClick={edits.dismissConflict}>
              Dismiss
            </button>
          </div>
        )}
        {changed > 0 && (
          <div className="rp-banner" role="status">
            <span>
              Results changed since you opened this — preview updated ({changed} match
              {changed === 1 ? '' : 'es'}).
            </span>
            <button type="button" className="rp-link" onClick={() => setChanged(0)}>
              Dismiss
            </button>
          </div>
        )}
        {showChangeAlert && since && (
          <ChangeAlert
            since={since}
            changedCount={changedVisible.length}
            hiddenChangedCount={changedHidden.length}
            busy={exporting || !assetsReady}
            exporting={exporting}
            handling={handled.isPending}
            onDownloadChanged={downloadChanged}
            onShowHiddenChanged={() => {
              for (const s of changedHidden) edits.setHidden(s.id, false);
            }}
            onDownloadAll={downloadAll}
            onHandled={() => {
              if (!handled.isPending) handled.mutate();
            }}
          />
        )}
        {since?.final && changes.length > 0 && (
          <p className="rp-change-final">
            {changes.length} change{changes.length === 1 ? '' : 's'} since these were downloaded on{' '}
            {formatSastDateTime(since.downloadedAt)}. This weekend is final and no longer watched,
            so no alerts are sent — download again if you still want to post the update.
          </p>
        )}
        {staleDownload && (
          <div className="rp-banner rp-banner-warn" role="alert">
            <span>These results changed while you were downloading — download again.</span>
            <button
              type="button"
              className="rp-link"
              // Not while the posts are refetched: it would draw the build the server just moved past.
              disabled={exporting || !assetsReady || query.isFetching}
              onClick={downloadAgain}
            >
              Download again
            </button>
          </div>
        )}
        {singleNote && showChangeAlert && (
          <p className="rp-change-quiet" role="status">
            Downloaded one slide. Download all changed slides to clear this alert.
          </p>
        )}
        {recordFailed && (
          <p className="rp-change-quiet" role="status">
            Downloaded, but we couldn’t record it — change alerts may not work for this weekend.
          </p>
        )}
        {query.isLoading ? (
          <div className="rp-gallery" aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="rp-skel" style={{ width: THUMB, height: THUMB }} />
            ))}
          </div>
        ) : !showGallery ? (
          <p className="cr-section-sub">The posts appear here once results are in.</p>
        ) : (
          <>
            <div className="rp-bar">
              <Btn
                tone="teal"
                icon={Icon.Download}
                disabled={!visible.length || exporting || !assetsReady}
                onClick={downloadAll}
              >
                Download {visible.length} post{visible.length === 1 ? '' : 's'} (ZIP)
              </Btn>
              <Btn disabled={!visible.length} onClick={() => setPreviewOpen(true)}>
                Preview as a post
              </Btn>
              <span className="rp-bar-note" role="status">
                {progress
                  ? `Rendering ${Math.min(progress.done + 1, progress.total)} of ${progress.total}…`
                  : !assetsReady
                    ? 'Getting fonts and images ready…'
                    : hidden.size
                      ? `${hidden.size} hidden`
                      : ''}
              </span>
            </div>
            <div className="rp-gallery" ref={setGallery}>
              {slides.map((s) => {
                const isHidden = hidden.has(s.id);
                const n = position.get(s.id);
                const caption = captionOf(s);
                if (isHidden)
                  return (
                    <figure key={s.id} className="rp-tile is-hidden" data-testid="rp-tile">
                      <div className="rp-thumb-off" style={{ width: THUMB, height: THUMB }}>
                        Hidden
                      </div>
                      <figcaption className="rp-cap">
                        <strong>{caption}</strong>
                        <span>{s.subtitle}</span>
                        {showChangeAlert && affected.has(s.id) && <ChangedTag />}
                      </figcaption>
                      <div className="rp-tile-actions">
                        <Btn size="sm" disabled={exporting} onClick={() => toggleHidden(s.id)}>
                          Show
                        </Btn>
                      </div>
                    </figure>
                  );
                return (
                  <figure key={s.id} className="rp-tile" data-testid="rp-tile">
                    <button
                      type="button"
                      className="rp-thumb"
                      style={{ width: THUMB, height: THUMB }}
                      aria-label={`Open ${pad2(n ?? 0)} · ${caption} larger`}
                      onClick={() => setDetailId(s.id)}
                    >
                      <div
                        className="rp-thumb-inner"
                        ref={slideRef(s.id)}
                        style={{ transform: `scale(${THUMB / SLIDE_SIZE})` }}
                      >
                        {renderSlide(s)}
                      </div>
                    </button>
                    <figcaption className="rp-cap">
                      <strong>
                        {pad2(n ?? 0)} · {caption}
                      </strong>
                      <span>{s.subtitle}</span>
                      {showChangeAlert && affected.has(s.id) && <ChangedTag />}
                    </figcaption>
                    <div className="rp-tile-actions">
                      <Btn
                        size="sm"
                        disabled={exporting}
                        aria-label={`Hide ${caption}`}
                        onClick={() => {
                          if (editingId === s.id) {
                            edits.flush(s.id);
                            setEditingId(null);
                          }
                          toggleHidden(s.id);
                        }}
                      >
                        Hide
                      </Btn>
                      <Btn
                        size="sm"
                        disabled={exporting}
                        aria-expanded={editingId === s.id}
                        onClick={() => {
                          if (editingId) edits.flush(editingId);
                          setEditingId(editingId === s.id ? null : s.id);
                        }}
                      >
                        Edit text
                      </Btn>
                      <Btn
                        size="sm"
                        disabled={exporting || !assetsReady}
                        aria-label={`Download PNG — ${caption}`}
                        onClick={() => void exportSlides([s], false, null)}
                      >
                        Download PNG
                      </Btn>
                    </div>
                    {editingId === s.id && (
                      <EditPanel
                        slide={s}
                        overrides={textOverrides(overrides[s.id])}
                        autoHighlight={
                          overrides[s.id]?.highlight === undefined
                            ? (nodes.current
                                .get(s.id)
                                ?.querySelector('[data-testid="rp-highlight"]')?.textContent ?? '')
                            : null
                        }
                        disabled={exporting}
                        onChange={(patch) => edits.setText(s.id, patch)}
                        onBlur={() => edits.flush(s.id)}
                        onReset={() => {
                          edits.setText(s.id, { title: null, highlight: null });
                          edits.flush(s.id);
                        }}
                        onDone={() => {
                          edits.flush(s.id);
                          setEditingId(null);
                        }}
                      />
                    )}
                  </figure>
                );
              })}
            </div>
            {captions && visible.length > 0 && (
              <CaptionPanel caption={captions.carousel} onToast={onToast} />
            )}
          </>
        )}
        <DisplayNameField tenant={tenant} onToast={onToast} />
        <WhatsAppAlertsCell tenant={tenant} onToast={onToast} />
      </Step>

      {detailSlide && posts && (
        <DetailView
          caption={`${pad2(position.get(detailSlide.id) ?? 0)} · ${captionOf(detailSlide)}`}
          index={visible.indexOf(detailSlide)}
          count={visible.length}
          slideCaption={captions?.perSlide[detailSlide.id] ?? ''}
          onCopyCaption={async (text) => {
            const ok = await copyText(text);
            onToast(
              ok ? 'Caption copied' : 'Couldn’t copy — select the caption and copy it yourself.',
              ok ? undefined : 'warn',
            );
          }}
          onPrev={() => {
            const i = visible.indexOf(detailSlide);
            if (i > 0) setDetailId(visible[i - 1].id);
          }}
          onNext={() => {
            const i = visible.indexOf(detailSlide);
            if (i < visible.length - 1) setDetailId(visible[i + 1].id);
          }}
          onClose={() => setDetailId(null)}
        >
          {renderSlide(detailSlide)}
        </DetailView>
      )}

      {previewOpen && posts && visible.length > 0 && (
        <FeedPreview
          slides={visible}
          renderSlide={renderSlide}
          unionName={unionName}
          caption={captions?.carousel ?? ''}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </>
  );
}

/** Step 1: whether this weekend is being watched for changes after a download. */
function WatchState({
  since,
  loaded,
  to,
  today,
}: {
  since: ResultPostsSinceDownload | null;
  loaded: boolean;
  to: string;
  today: string;
}) {
  if (!loaded) return null;
  if (since?.final)
    return <p className="rp-watch">Final — no longer watched (7 days after the weekend)</p>;
  if (since)
    return (
      <p className="rp-watch">
        <span className="sdot teal" aria-hidden="true" /> Watching for changes until{' '}
        {formatSastDay(since.watchUntil)}
      </p>
    );
  // Never downloaded: the watch would end 7 days after the weekend, whenever the download is.
  const until = watchUntilFor(to);
  if (today > until.slice(0, 10)) return null;
  return (
    <p className="rp-watch">
      Once you download, we’ll watch for changes until {formatSastDay(until)} (7 days after the
      weekend).
    </p>
  );
}

/**
 * Step 3: the admin's own display name (PUT /me/name), optional. Other admins see it ("Changed
 * since Sipho downloaded these…", "Last edited by Sipho") and alerts greet them by it. Without
 * one, a field to add it; with one, the name with Change and Remove. Admins only.
 */
function DisplayNameField({
  tenant,
  onToast,
}: {
  tenant: string;
  onToast: (message: string, tone?: string) => void;
}) {
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: qk.me(), queryFn: getMe });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (name: string | null) => putMyName(name),
    onMutate: () => setError(null),
    onSuccess: async (_user, name) => {
      setEditing(false);
      setDraft('');
      onToast(name ? 'Name saved' : 'Name removed');
      await queryClient.invalidateQueries({ queryKey: qk.me() });
    },
    onError: (err) =>
      setError(
        err instanceof ApiError && err.status === 400
          ? err.message
          : 'Could not save your name. Try again.',
      ),
  });

  const user = me.data;
  const isAdmin = !!user?.memberships?.some((m) => m.tenantId === tenant && m.role === 'admin');
  if (!user || !isAdmin) return null;
  const name = user.name?.trim();

  if (name && !editing)
    return (
      <div className="rp-cell rp-name" role="group" aria-label="Your name">
        <p className="rp-cell-line">
          Other admins see you as <span className="rp-cell-num">{name}</span>
          <span aria-hidden="true"> · </span>
          <button
            type="button"
            className="rp-link"
            onClick={() => {
              setError(null);
              setDraft(name);
              setEditing(true);
            }}
          >
            Change
          </button>
          <span aria-hidden="true"> · </span>
          <button
            type="button"
            className="rp-link"
            disabled={save.isPending}
            onClick={() => save.mutate(null)}
          >
            Remove
          </button>
        </p>
        {error && (
          <p className="rp-validation" role="alert">
            {error}
          </p>
        )}
      </div>
    );

  return (
    <div className="rp-cell rp-name" role="group" aria-label="Your name">
      <form
        className="rp-cell-form"
        onSubmit={(e) => {
          e.preventDefault();
          const v = draft.trim();
          if (!v) {
            setError('Enter your name, or leave it for now.');
            return;
          }
          if (!save.isPending) save.mutate(v);
        }}
      >
        <Field label="Your name (shown to other admins and in alerts)">
          {(id) => (
            <input
              id={id}
              className="field-input"
              type="text"
              autoComplete="name"
              maxLength={60}
              placeholder="Alex Example"
              value={draft}
              aria-invalid={error ? true : undefined}
              onChange={(e) => setDraft(e.target.value)}
            />
          )}
        </Field>
        <Btn type="submit" tone="teal" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Btn>
        {editing && (
          <Btn
            type="button"
            onClick={() => {
              setEditing(false);
              setDraft('');
              setError(null);
            }}
          >
            Cancel
          </Btn>
        )}
      </form>
      <p className="rp-cell-help">Optional. Without it, other admins see your email address.</p>
      {error && (
        <p className="rp-validation" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Step 3: the admin's own WhatsApp number for change alerts (PUT /me/cell). Without one, a calm
 * prompt with an inline field; with one, a masked line with Change and Remove. Admins only.
 */
function WhatsAppAlertsCell({
  tenant,
  onToast,
}: {
  tenant: string;
  onToast: (message: string, tone?: string) => void;
}) {
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: qk.me(), queryFn: getMe });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (cell: string | null) => putMyCell(cell),
    onMutate: () => setError(null),
    onSuccess: async (_user, cell) => {
      setEditing(false);
      setDraft('');
      onToast(cell ? 'WhatsApp alerts are on' : 'Cell number removed');
      await queryClient.invalidateQueries({ queryKey: qk.me() });
    },
    onError: (err) =>
      setError(
        err instanceof ApiError && err.status === 400
          ? err.message
          : 'Could not save your number. Try again.',
      ),
  });

  const user = me.data;
  const isAdmin = !!user?.memberships?.some((m) => m.tenantId === tenant && m.role === 'admin');
  if (!user || !isAdmin) return null;
  const cell = user.cell;

  if (cell && !editing)
    return (
      <div className="rp-cell" role="group" aria-label="WhatsApp alerts">
        <p className="rp-cell-line">
          WhatsApp alerts go to <span className="rp-cell-num">{maskCell(cell)}</span>
          <span aria-hidden="true"> · </span>
          <button
            type="button"
            className="rp-link"
            onClick={() => {
              setError(null);
              setEditing(true);
            }}
          >
            Change
          </button>
          <span aria-hidden="true"> · </span>
          <button
            type="button"
            className="rp-link"
            disabled={save.isPending}
            onClick={() => save.mutate(null)}
          >
            Remove
          </button>
        </p>
        {error && (
          <p className="rp-validation" role="alert">
            {error}
          </p>
        )}
      </div>
    );

  return (
    <div className="rp-cell" role="group" aria-label="WhatsApp alerts">
      <p className="rp-cell-head">
        Get WhatsApp alerts when these posts change — add your cell number
      </p>
      <form
        className="rp-cell-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!draft.trim()) {
            setError('Enter your cell number, like 082 123 4567.');
            return;
          }
          if (!save.isPending) save.mutate(draft.trim());
        }}
      >
        <Field label="Cell number">
          {(id) => (
            <input
              id={id}
              className="field-input"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder="082 123 4567"
              value={draft}
              aria-invalid={error ? true : undefined}
              onChange={(e) => setDraft(e.target.value)}
            />
          )}
        </Field>
        <Btn type="submit" tone="teal" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Btn>
        {editing && (
          <Btn
            type="button"
            onClick={() => {
              setEditing(false);
              setDraft('');
              setError(null);
            }}
          >
            Cancel
          </Btn>
        )}
      </form>
      <p className="rp-cell-help">
        Only used to tell you when results posts you downloaded have changed.
      </p>
      {error && (
        <p className="rp-validation" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function ChangedTag() {
  return <span className="rp-tag-changed">Changed</span>;
}

const CHANGE_LINES_SHOWN = 8;

/** Step 3: what changed since the last download, and what to do about it. */
function ChangeAlert({
  since,
  changedCount,
  hiddenChangedCount,
  busy,
  exporting,
  handling,
  onDownloadChanged,
  onShowHiddenChanged,
  onDownloadAll,
  onHandled,
}: {
  since: ResultPostsSinceDownload;
  /** Changed slides that are showing (hidden ones aren't downloaded). */
  changedCount: number;
  /** Changed slides that are hidden: offered to show, so they can be included. */
  hiddenChangedCount: number;
  busy: boolean;
  /** A download is being drawn: slides can't be shown or hidden until it is done. */
  exporting: boolean;
  handling: boolean;
  onDownloadChanged: () => void;
  onShowHiddenChanged: () => void;
  onDownloadAll: () => void;
  onHandled: () => void;
}) {
  const n = since.changes.length;
  const shown = since.changes.slice(0, CHANGE_LINES_SHOWN);
  const more = n - shown.length;
  return (
    <div className="rp-change" role="region" aria-label="Changes since the last download">
      <p className="rp-change-head">
        Changed since {downloaderName(since.by)} downloaded these on{' '}
        {formatSastDateTime(since.downloadedAt)} — {n} change{n === 1 ? '' : 's'}
      </p>
      <ul className="rp-change-list">
        {shown.map((c) => (
          <li key={c.key}>{c.text}</li>
        ))}
      </ul>
      {more > 0 && <p className="rp-change-more">and {more} more</p>}
      {hiddenChangedCount > 0 && (
        <p className="rp-change-hidden">
          <span>
            {hiddenChangedCount === 1
              ? '1 changed slide is hidden — show it to include it'
              : `${hiddenChangedCount} changed slides are hidden — show them to include them`}
          </span>
          <Btn size="sm" disabled={exporting} onClick={onShowHiddenChanged}>
            Show
          </Btn>
        </p>
      )}
      <div className="rp-change-actions">
        {changedCount > 0 && (
          <Btn tone="teal" icon={Icon.Download} disabled={busy} onClick={onDownloadChanged}>
            Download changed slides ({changedCount})
          </Btn>
        )}
        <Btn disabled={busy} onClick={onDownloadAll}>
          Download all
        </Btn>
        <Btn disabled={handling} onClick={onHandled}>
          Mark as handled
        </Btn>
      </div>
    </div>
  );
}

/**
 * Inline headline / highlight fields. Edits apply as you type and are saved once typing pauses
 * (shared with every admin). A value equal to the automatic text, or an empty one, is saved as
 * "automatic" (null), so the slide keeps following the data.
 */
function EditPanel({
  slide,
  overrides,
  autoHighlight,
  disabled,
  onChange,
  onBlur,
  onReset,
  onDone,
}: {
  slide: PostSlide;
  overrides: SlideOverrides;
  /** The automatic highlight as rendered when the panel opened; null when already edited. */
  autoHighlight: string | null;
  /** A download is being drawn: the text can't change under it. */
  disabled: boolean;
  onChange: (patch: { title?: string | null; highlight?: string | null }) => void;
  /** Leaving a field: save what was typed now rather than after the pause. */
  onBlur: () => void;
  onReset: () => void;
  onDone: () => void;
}) {
  // Captured once: later renders show the edited text, not the automatic one.
  const [auto] = useState(autoHighlight);
  // Local drafts, so a field can be emptied while retyping (an empty field means automatic).
  const [title, setTitle] = useState(overrides.title ?? slide.title);
  const [highlight, setHighlight] = useState(overrides.highlight ?? auto ?? '');
  const edited = overrides.title !== undefined || overrides.highlight !== undefined;
  const titleOverride = (v: string) => (v.trim() && v !== slide.title ? v : null);
  const highlightOverride = (v: string) => (!v.trim() || (auto !== null && v === auto) ? null : v);
  return (
    <div className="rp-edit" role="group" aria-label={`Edit text — ${slide.title}`}>
      <label className="rp-edit-field">
        <span>Headline</span>
        <input
          type="text"
          value={title}
          maxLength={60}
          readOnly={disabled}
          onBlur={onBlur}
          onChange={(e) => {
            setTitle(e.target.value);
            onChange({ title: titleOverride(e.target.value) });
          }}
        />
      </label>
      <label className="rp-edit-field">
        <span>Highlight</span>
        <textarea
          rows={2}
          value={highlight}
          maxLength={220}
          placeholder="Leave empty for the automatic highlight"
          readOnly={disabled}
          onBlur={onBlur}
          onChange={(e) => {
            setHighlight(e.target.value);
            onChange({ highlight: highlightOverride(e.target.value) });
          }}
        />
      </label>
      <p className="rp-edit-note">Saved for every admin of your union.</p>
      <div className="rp-edit-actions">
        <Btn
          size="sm"
          disabled={!edited || disabled}
          onClick={() => {
            setTitle(slide.title);
            setHighlight(auto ?? '');
            onReset();
          }}
        >
          Back to automatic
        </Btn>
        <Btn size="sm" tone="ink" onClick={onDone}>
          Done
        </Btn>
      </div>
    </div>
  );
}

/** Step 3: the suggested caption for the whole carousel, ready to copy. */
function CaptionPanel({
  caption,
  onToast,
}: {
  caption: string;
  onToast: (message: string, tone?: string) => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const n = captionLength(caption);
  const over = n > CAPTION_LIMITS.carousel;
  return (
    <section className="rp-caption" aria-labelledby="rp-caption-h">
      <h3 id="rp-caption-h" className="rp-caption-h">
        Caption
      </h3>
      <p className="rp-caption-sub">
        Suggested text for the post, from the same results and your edits. Hidden slides are left
        out.
      </p>
      <textarea
        ref={field}
        className="rp-caption-text"
        readOnly
        rows={8}
        value={caption}
        aria-labelledby="rp-caption-h"
      />
      <div className="rp-caption-foot">
        <span className={over ? 'rp-caption-count over' : 'rp-caption-count'}>
          {thousands(n)} / {thousands(CAPTION_LIMITS.carousel)} characters
        </span>
        <Btn
          size="sm"
          icon={Icon.Doc}
          onClick={async () => {
            const ok = await copyText(caption, field.current);
            onToast(
              ok ? 'Caption copied' : 'Couldn’t copy — select the caption and copy it yourself.',
              ok ? undefined : 'warn',
            );
          }}
        >
          Copy caption
        </Btn>
      </div>
    </section>
  );
}

/**
 * The feed preview's square at most, in CSS px: a phone's width less the post's margins. On a
 * narrower screen the post shrinks to fit (`.rp-feed` is `min(360px, 100%)`) and the square with it.
 */
const FEED_SIZE = 360;
/** How far a drag must go (px) to move to the next slide. */
const FEED_SWIPE_PX = 48;
/** The caption shows this much before "more". */
const FEED_CAPTION_CHARS = 120;

/** "KC" for "KZN Coastal": the round avatar's letters. */
const initialsOf = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('') || '·';

/** The caption cut to its first two lines and FEED_CAPTION_CHARS; null when it fits whole. */
export function feedCaptionPreview(caption: string): string | null {
  const lines = caption.split('\n');
  let cut = lines.slice(0, 2).join('\n');
  if (captionLength(cut) > FEED_CAPTION_CHARS) cut = [...cut].slice(0, FEED_CAPTION_CHARS).join('');
  return cut.length < caption.length ? cut.trimEnd() : null;
}

/**
 * "Preview as a post": the visible slides as one generic social-feed post at phone width
 * (avatar and union name, the square carousel, dots, then the caption with "more"). Swipe with
 * a pointer drag, the arrow buttons or ←/→ (the carousel takes focus on open, so the arrows work
 * at once). Uses the shared Modal for the focus trap and Esc.
 */
function FeedPreview({
  slides,
  renderSlide,
  unionName,
  caption,
  onClose,
}: {
  slides: PostSlide[];
  renderSlide: (s: PostSlide) => ReactNode;
  unionName: string;
  caption: string;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const start = useRef<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const n = slides.length;
  const go = (i: number) => setIndex(Math.max(0, Math.min(n - 1, i)));
  const short = feedCaptionPreview(caption);
  // The square's side: the post's measured width (narrower than FEED_SIZE on a small phone).
  const feedRef = useRef<HTMLElement>(null);
  const [size, setSize] = useState(FEED_SIZE);
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.floor(el.clientWidth);
      setSize(w > 0 ? Math.min(FEED_SIZE, w) : FEED_SIZE);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const scale = size / SLIDE_SIZE;
  // Focus the carousel on open, so ←/→ move it straight away. This runs after the Modal's own
  // focus-on-open (a child's effect runs first), and the Modal still restores focus on close.
  const carouselRef = useRef<HTMLDivElement>(null);
  useEffect(() => carouselRef.current?.focus(), []);

  const endDrag = () => {
    if (start.current === null) return;
    if (dx <= -FEED_SWIPE_PX) go(index + 1);
    else if (dx >= FEED_SWIPE_PX) go(index - 1);
    start.current = null;
    setDragging(false);
    setDx(0);
  };

  return (
    <Modal
      eyebrow="How it looks in a feed"
      title="Preview as a post"
      onClose={onClose}
      maxWidth={FEED_SIZE + 64}
    >
      <article ref={feedRef} className="rp-feed" aria-label={`Post by ${unionName}`}>
        <header className="rp-feed-head">
          <span className="rp-feed-avatar" aria-hidden="true">
            {initialsOf(unionName)}
          </span>
          <strong>{unionName}</strong>
        </header>
        <div
          ref={carouselRef}
          className="rp-feed-carousel"
          role="region"
          aria-roledescription="carousel"
          aria-label="Results posts"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight') {
              e.preventDefault();
              go(index + 1);
            } else if (e.key === 'ArrowLeft') {
              e.preventDefault();
              go(index - 1);
            }
          }}
        >
          <div
            className={dragging ? 'rp-feed-viewport is-dragging' : 'rp-feed-viewport'}
            style={{ width: size, height: size }}
            onPointerDown={(e) => {
              if ((e.target as HTMLElement).closest('button')) return;
              start.current = e.clientX;
              setDragging(true);
              e.currentTarget.setPointerCapture?.(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (start.current === null) return;
              const d = e.clientX - start.current;
              // Resist at the ends, like a feed does.
              const atEnd = (d > 0 && index === 0) || (d < 0 && index === n - 1);
              setDx(atEnd ? d / 3 : d);
            }}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <div
              className="rp-feed-track"
              style={{ transform: `translateX(${-index * size + dx}px)` }}
            >
              {slides.map((s, i) => (
                <div
                  key={s.id}
                  className="rp-feed-slide"
                  role="group"
                  aria-roledescription="slide"
                  aria-label={`${i + 1} of ${n}`}
                  aria-hidden={i !== index}
                  style={{ width: size, height: size }}
                >
                  {/* Only the slides either side are drawn: each is a full 1080 artboard. */}
                  {Math.abs(i - index) <= 1 && (
                    <div className="rp-thumb-inner" style={{ transform: `scale(${scale})` }}>
                      {renderSlide(s)}
                    </div>
                  )}
                </div>
              ))}
            </div>
            {index > 0 && (
              <button
                type="button"
                className="rp-feed-arrow prev"
                aria-label="Previous slide"
                onClick={() => go(index - 1)}
              >
                ‹
              </button>
            )}
            {index < n - 1 && (
              <button
                type="button"
                className="rp-feed-arrow next"
                aria-label="Next slide"
                onClick={() => go(index + 1)}
              >
                ›
              </button>
            )}
            <span className="rp-feed-count" aria-live="polite">
              {index + 1}/{n}
            </span>
          </div>
        </div>
        <div className="rp-feed-dots" aria-hidden="true">
          {slides.map((s, i) => (
            <span key={s.id} className={i === index ? 'on' : undefined} />
          ))}
        </div>
        <p className="rp-feed-caption" data-testid="rp-feed-caption">
          <strong>{unionName}</strong>{' '}
          {short && !expanded ? (
            <>
              {short}…{' '}
              <button type="button" className="rp-feed-more" onClick={() => setExpanded(true)}>
                more
              </button>
            </>
          ) : (
            caption
          )}
        </p>
      </article>
    </Modal>
  );
}

function DetailView({
  caption,
  index,
  count,
  slideCaption,
  onCopyCaption,
  onPrev,
  onNext,
  onClose,
  children,
}: {
  caption: string;
  index: number;
  count: number;
  /** The suggested caption for this slide alone. */
  slideCaption: string;
  onCopyCaption: (text: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  // Fit the 1080 artboard to the viewport, leaving room for the bar and the caption.
  const fit = () =>
    typeof window === 'undefined'
      ? 0.5
      : Math.min(1, (window.innerWidth - 32) / SLIDE_SIZE, (window.innerHeight - 200) / SLIDE_SIZE);
  const [scale, setScale] = useState(fit);
  useEffect(() => {
    const onResize = () => setScale(fit());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const size = Math.round(SLIDE_SIZE * scale);
  // A real modal: Tab stays inside, focus moves in on open and back to the opener on close.
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef, true);
  // Read during the first render, before focus moves, so it is the thumbnail that opened it.
  const restoreTo = useRef<Element | null>(
    typeof document !== 'undefined' ? document.activeElement : null,
  );
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) dialog.focus();
    const opener = restoreTo.current;
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  // Portalled to document.body: `position: fixed` inside the transformed `.main > *` (fadeUp)
  // would be placed against the page, not the viewport.
  return createPortal(
    <div
      ref={dialogRef}
      className="rp-detail"
      role="dialog"
      aria-modal="true"
      aria-label={caption}
      tabIndex={-1}
      onClick={onClose}
    >
      <div className="rp-detail-inner" onClick={(e) => e.stopPropagation()}>
        <div className="rp-detail-bar">
          <strong>{caption}</strong>
          <div className="rp-detail-nav">
            <Btn size="sm" aria-label="Previous post" disabled={index <= 0} onClick={onPrev}>
              ←
            </Btn>
            <span>
              {index + 1} / {count}
            </span>
            <Btn size="sm" aria-label="Next post" disabled={index >= count - 1} onClick={onNext}>
              →
            </Btn>
            <Btn size="sm" aria-label="Close" onClick={onClose}>
              Close
            </Btn>
          </div>
        </div>
        <div className="rp-detail-stage" style={{ width: size, height: size }}>
          <div className="rp-thumb-inner" style={{ transform: `scale(${scale})` }}>
            {children}
          </div>
        </div>
        {slideCaption && (
          <div className="rp-detail-caption" style={{ width: size }}>
            <p data-testid="rp-slide-caption">{slideCaption}</p>
            <Btn size="sm" onClick={() => onCopyCaption(slideCaption)}>
              Copy
            </Btn>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
