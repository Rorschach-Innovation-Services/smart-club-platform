/**
 * Results posts change detection and alerts (plan "Weekend Results Posts", Task 11).
 *
 * After an admin downloads a weekend's slides the weekend is watched (RESULTPOSTS#<from>, see
 * result-posts.ts). `checkResultPostsChanges` re-diffs the watched weekends and alerts the
 * admins who downloaded them:
 *
 *  - **Triggers.** The medicoach sync run (`runTenantSync`, cron and "Sync now") after its pull
 *    and scorecard sweep; the cron's own step (`kind: 'cron'`) for tenants with results posts
 *    but no medicoach sync (medicoach-sync/cron.ts); and an office result confirmation (or its
 *    withdrawal) in index.ts. A sync run that stored or cleared no result and stored no
 *    scorecard, and the cron step, reload nothing: they only re-try notices still held (quiet
 *    hours, throttle) from the stored `pendingChanges`, plus weekends flagged `checkDue`. A
 *    confirmation checks only the weekends whose window holds that fixture's date.
 *  - **Check.** `loadWeekendPosts` (the GET's loader; the tenant data read once per run) →
 *    `diffPosts` against the stored fingerprint → `pendingChanges` (count, ≤ 10 name-free
 *    `stored` lines, signature). Bounded by `deadlineMs`: weekends left unchecked are flagged
 *    `checkDue` and the next cron run checks them. A check that throws flags its weekend too.
 *    `checkDue` is cleared only once the check AND its notice step are done, so a notice left
 *    unsent (out of time, a frozen Lambda) is picked up by the next cron run.
 *  - **Notice.** When the signature is not empty, not handled and not yet notified, every
 *    downloader who is still an admin of the tenant (or a platform operator) gets one email (always) and one WhatsApp
 *    (`result_posts_changed_v1`, when `whatsappInvites` is on and the template is registered).
 *    Only 07:00–20:00 SAST; outside it the notice is held and a later run in the window sends
 *    it. At most one notice per weekend per recipient per 12 hours (`lastNotifiedAt`); a
 *    recipient held by the throttle gets the latest changes once it lifts. The claim is
 *    written BEFORE sending (guarded on `rev`), so two racing checks never double-send; a
 *    failed send is not retried (the comm log records it). The notice's lines come from the
 *    live diff (they may name the new top batter: sent, never stored); a held notice re-tried
 *    from `pendingChanges` reads the stored name-free lines. Nothing is claimed past
 *    `deadlineMs` or once the caller's wait `gate` closed (a confirmation route that answered).
 *
 * Never throws: each weekend is isolated; failures are a plain log line (counts and codes —
 * never a player name or an address) plus Sentry.
 */
import {
  EMPTY_POSTS_DIFF_SIGNATURE,
  diffPosts,
  isPostsFingerprint,
} from '../../engine/src/resultPostsDiff.js';
import { orgCopy } from './branding.js';
import { pastDeadline } from './captains-reports.js';
import { hasFeature } from './features.js';
import {
  resultPostsConfirmWaitOverride,
  resultPostsNoticeSenderOverride,
  resultPostsNow,
  templateStatusOverride,
} from './local-harness.js';
import { toE164 } from './notify/e164.js';
import { WHATSAPP_TEMPLATES } from './notify/whatsapp-templates.js';
import { tenantWebOrigin } from './origins.js';
import { loadTenantPostsData, loadWeekendPosts, type TenantPostsData } from './result-posts.js';
import { TENANT_UTC_OFFSET_MINUTES } from './tenant-time.js';
import { PLATFORM_TENANT } from './types.js';
import type {
  ResultPostsNoticeDelivery,
  ResultPostsNoticeReason,
  ResultPostsWatch,
  TenantConfig,
} from './types.js';

type RepoModule = typeof import('./repo.js');

/** First and last-plus-one SAST hours notices may go out (07:00–20:00). */
export const RESULT_POSTS_NOTICE_HOURS = { start: 7, end: 20 } as const;
/** At most one notice per weekend per recipient in this long. */
export const RESULT_POSTS_NOTICE_THROTTLE_MS = 12 * 60 * 60 * 1000;
/** Change lines kept in `pendingChanges` and shown in the email. */
export const RESULT_POSTS_NOTICE_MAX_LINES = 10;
/** How long a confirmation route waits for its check before answering anyway. */
export const RESULT_POSTS_CONFIRM_WAIT_MS = 3_000;

/**
 * The confirmation route's wait for its inline check: RESULT_POSTS_CONFIRM_WAIT_MS, or the
 * local stack's override (local-harness.ts `setResultPostsConfirmWaitMs`).
 */
export function resultPostsConfirmWaitMs(): number {
  return resultPostsConfirmWaitOverride() ?? RESULT_POSTS_CONFIRM_WAIT_MS;
}

/**
 * A caller's wait for an inline check (the confirmation route). While open, the check may
 * claim and send notices; once the caller stops waiting it `close`s the gate, and the check
 * claims nothing more (the weekend keeps `checkDue`, the next cron run sends the notice). A
 * notice already entered keeps the caller waiting until the check finishes, so nothing is
 * sent after the response. Single-threaded JS makes `enterNotice` / `close` atomic.
 */
export interface ResultPostsWaitGate {
  /** Right before a claim: false once closed; otherwise the caller now waits for the check. */
  enterNotice(): boolean;
  /** The caller stops waiting: true when a notice was entered (wait for the check), else closed. */
  close(): boolean;
}

export function createResultPostsWaitGate(): ResultPostsWaitGate {
  let state: 'open' | 'notice' | 'closed' = 'open';
  return {
    enterNotice() {
      if (state === 'closed') return false;
      state = 'notice';
      return true;
    },
    close() {
      if (state === 'notice') return true;
      state = 'closed';
      return false;
    },
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type ResultPostsCheckTrigger =
  | {
      kind: 'sync';
      /** The run's summary: its result counts and the scorecard sweep's `stored`. */
      summary: {
        status: string;
        counts: { resultsStored: number; resultsCleared: number };
        scorecards?: { stored?: number };
      };
    }
  | { kind: 'confirmation'; seriesId: string; fixtureId: string }
  /** The cron's own step for a tenant without the medicoach sync: held notices and `checkDue`. */
  | { kind: 'cron' };

/** One recipient's notice about one weekend's changes. */
export interface ResultPostsNotice {
  tenant: string;
  from: string;
  to: string;
  recipient: { sub: string; name: string; email?: string; cell?: string };
  orgName: string;
  /** "Sat 17 – Sun 18 Oct" */
  weekendText: string;
  count: number;
  /**
   * At most RESULT_POSTS_NOTICE_MAX_LINES plain-English change lines: the live diff's (a BAT /
   * BOWL line names the player), or the stored name-free lines for a held notice.
   */
  lines: string[];
  /** `/admin/result_posts?from=…` on the tenant's canonical origin; absent ⇒ no WhatsApp. */
  link?: string;
  channels: Array<'email' | 'whatsapp'>;
}

export interface ResultPostsNoticeResult {
  channel: 'email' | 'whatsapp';
  status: 'sent' | 'skipped' | 'failed';
  reason?: ResultPostsNoticeReason;
  messageId?: string;
  error?: string;
}

export interface ResultPostsCheckDeps {
  repo: Pick<
    RepoModule,
    | 'listSeries'
    | 'listSeasonRuns'
    | 'listFixtureResults'
    | 'listResultConfirmations'
    | 'listVenues'
    | 'listClubs'
    | 'getFixtureScorecard'
    | 'getTenantConfig'
    | 'getSeries'
    | 'getUser'
    | 'listWatchedResultPosts'
    | 'setResultPostsPendingChanges'
    | 'markResultPostsCheckDue'
    | 'clearResultPostsCheckDue'
    | 'claimResultPostsNotice'
    | 'appendResultPostsNotices'
  >;
  now?: () => Date;
  /** Defaults to the SES + Meta sender (dry-run without credentials, as in local dev). */
  sendNotice?: (n: ResultPostsNotice) => Promise<ResultPostsNoticeResult[]>;
  /** The tenant config when the caller already read it. */
  config?: TenantConfig | null;
  /**
   * A confirmation's weekends when the caller already resolved them
   * (`markResultPostsConfirmationDue`): no second listing or series read.
   */
  weekends?: ResultPostsWatch[];
  /** The caller's wait (confirmation route): nothing is claimed once it closed. */
  gate?: ResultPostsWaitGate;
  /** Wall-clock deadline (epoch ms, `Date.now()` based); weekends left are flagged `checkDue`. */
  deadlineMs?: number;
  /** The tenant's canonical web origin (default `tenantWebOrigin`). Null ⇒ no link. */
  linkOrigin?: (tenant: string) => Promise<string | null>;
  /** The `result_posts_changed_v1` template status (default: the registry's). */
  whatsappTemplateStatus?: () => string;
  log?: (line: string) => void;
  captureException?: (err: unknown, ctx: { tags: Record<string, string> }) => void;
}

export interface ResultPostsCheckSummary {
  /** Weekends whose posts were rebuilt and diffed. */
  checked: number;
  /** Of those, weekends with changes since the download. */
  changed: number;
  /** Recipients a notice was sent to (at least one channel sent). */
  notified: number;
  /** Weekends whose notice is held (quiet hours or the throttle). */
  held: number;
  /** Weekends whose check failed (logged). */
  failed: number;
  /** Weekends flagged `checkDue` for the next cron run (out of time). */
  deferred: number;
}

/** The real sender, or the local stack's override (local-harness.ts `setResultPostsNoticeSender`). */
const defaultSender = (n: ResultPostsNotice): Promise<ResultPostsNoticeResult[]> =>
  (resultPostsNoticeSenderOverride() ?? sendResultPostsNotice)(n);

/** SES email and the `result_posts_changed_v1` WhatsApp template (dry-run without credentials). */
export async function sendResultPostsNotice(
  n: ResultPostsNotice,
): Promise<ResultPostsNoticeResult[]> {
  const { sendResultPostsChangedEmail } = await import('./notify/email.js');
  const { sendResultPostsChangedWhatsApp, WhatsAppTemplatePendingError } =
    await import('./notify/whatsapp.js');
  const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
  return Promise.all(
    n.channels.map(async (channel): Promise<ResultPostsNoticeResult> => {
      if (channel === 'email') {
        if (!n.recipient.email || !EMAIL_RE.test(n.recipient.email))
          return { channel, status: 'skipped', reason: 'no-email' };
        try {
          const { messageId } = await sendResultPostsChangedEmail({
            to: n.recipient.email,
            recipientName: n.recipient.name,
            orgName: n.orgName,
            weekendText: n.weekendText,
            count: n.count,
            lines: n.lines,
            ...(n.link ? { link: n.link } : {}),
            from: n.from,
          });
          return { channel, status: 'sent', messageId };
        } catch (err) {
          return { channel, status: 'failed', reason: 'send-failed', error: errMessage(err) };
        }
      }
      if (!n.link) return { channel, status: 'skipped', reason: 'no-link' };
      const e164 = toE164(n.recipient.cell);
      if (!e164) return { channel, status: 'skipped', reason: 'no-cell' };
      try {
        const { messageId } = await sendResultPostsChangedWhatsApp({
          to: e164,
          recipientName: n.recipient.name,
          orgName: n.orgName,
          weekendText: n.weekendText,
          count: n.count,
          link: n.link,
        });
        return { channel, status: 'sent', messageId };
      } catch (err) {
        if (err instanceof WhatsAppTemplatePendingError)
          return { channel, status: 'skipped', reason: 'template-pending' };
        return { channel, status: 'failed', reason: 'send-failed', error: errMessage(err) };
      }
    }),
  );
}

/**
 * Who a notice greets ("Hi Sipho"): the first word of the user's own display name
 * (`UserProfile.name`), else "there" ("Hi there").
 */
export function resultPostsGreetingName(name: string | undefined): string {
  const first = name?.trim().split(/\s+/)[0];
  return first || 'there';
}

/** Is `now` inside the 07:00–20:00 SAST notice window? */
export function resultPostsNoticeWindowOpen(now: Date): boolean {
  const sast = new Date(now.getTime() + TENANT_UTC_OFFSET_MINUTES * 60_000);
  const h = sast.getUTCHours();
  return h >= RESULT_POSTS_NOTICE_HOURS.start && h < RESULT_POSTS_NOTICE_HOURS.end;
}

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Sat 17 – Sun 18 Oct", "Sat 31 Oct – Sun 1 Nov", "Sat 17 Oct" (one day). */
export function resultPostsWeekendText(from: string, to: string): string {
  const parts = (d: string) => {
    const x = new Date(`${d}T00:00:00Z`);
    return { wd: DAY[x.getUTCDay()], day: x.getUTCDate(), mon: MONTH[x.getUTCMonth()] };
  };
  const a = parts(from);
  const b = parts(to);
  if (from === to) return `${a.wd} ${a.day} ${a.mon}`;
  if (a.mon === b.mon) return `${a.wd} ${a.day} – ${b.wd} ${b.day} ${b.mon}`;
  return `${a.wd} ${a.day} ${a.mon} – ${b.wd} ${b.day} ${b.mon}`;
}

/** The admin page link for one weekend, or undefined without an origin. */
export function resultPostsAdminLink(origin: string | null | undefined, from: string) {
  return origin ? `${origin}/admin/result_posts?from=${encodeURIComponent(from)}` : undefined;
}

type Pending = NonNullable<ResultPostsWatch['pendingChanges']>;

/** A held notice the cron should retry without reloading any data. */
function noticeOutstanding(w: ResultPostsWatch): boolean {
  const p = w.pendingChanges;
  return (
    !!p &&
    p.count > 0 &&
    p.signature !== EMPTY_POSTS_DIFF_SIGNATURE &&
    p.signature !== w.handledSignature &&
    p.signature !== w.lastNotifiedSignature
  );
}

const errText = (err: unknown) => (err instanceof Error ? err.name : 'error');

/** The watched weekends whose window holds a fixture's date (a confirmation's weekends). */
async function weekendsHoldingFixture(
  tenant: string,
  watched: ResultPostsWatch[],
  seriesId: string,
  fixtureId: string,
  repo: Pick<RepoModule, 'getSeries'>,
  known?: { fixtures?: unknown[] } | null,
): Promise<ResultPostsWatch[]> {
  const series = known ?? (await repo.getSeries(tenant, seriesId));
  const fixture = ((series?.fixtures ?? []) as Array<{ id?: string; date?: string }>).find(
    (f) => f?.id === fixtureId,
  );
  const date = fixture?.date;
  if (!date) return [];
  return watched.filter((w) => w.from <= date && date <= w.to);
}

/**
 * Before a confirmation's inline check: flag the watched weekends holding the fixture
 * `checkDue` (one cheap guarded write each), so a check or notice that doesn't finish inside
 * the route's wait is picked up by the next cron run. The check clears the flag once it and
 * its notice step are done. Returns the weekends flagged (with `checkDue` set), for the
 * caller to hand to `checkResultPostsChanges` (`deps.weekends`). `series` saves the series
 * read when the caller has it. Never throws.
 */
export async function markResultPostsConfirmationDue(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  deps: Pick<ResultPostsCheckDeps, 'repo' | 'now' | 'config' | 'log'> & {
    series?: { fixtures?: unknown[] } | null;
  },
): Promise<ResultPostsWatch[]> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? resultPostsNow;
  try {
    const config =
      deps.config !== undefined ? deps.config : await deps.repo.getTenantConfig(tenant);
    if (!config || !hasFeature(config, 'resultPosts')) return [];
    const watched = await deps.repo.listWatchedResultPosts(tenant, now().toISOString());
    if (!watched.length) return [];
    const due = await weekendsHoldingFixture(
      tenant,
      watched,
      seriesId,
      fixtureId,
      deps.repo,
      deps.series,
    );
    const flagged: ResultPostsWatch[] = [];
    const at = now().toISOString();
    for (const w of due)
      if (await deps.repo.markResultPostsCheckDue(tenant, w.from, w.downloadedAt, at))
        flagged.push({ ...w, checkDue: at });
    return flagged;
  } catch (err) {
    log(`[result-posts] ${tenant}: could not flag weekends for re-check — ${errText(err)}`);
    return [];
  }
}

/**
 * Check the tenant's watched weekends for changes since their download and alert the admins
 * who downloaded them (see the file header). Never throws.
 */
export async function checkResultPostsChanges(
  tenant: string,
  trigger: ResultPostsCheckTrigger,
  deps: ResultPostsCheckDeps,
): Promise<ResultPostsCheckSummary> {
  const summary: ResultPostsCheckSummary = {
    checked: 0,
    changed: 0,
    notified: 0,
    held: 0,
    failed: 0,
    deferred: 0,
  };
  const log = deps.log ?? ((line: string) => console.log(line));
  const capture =
    deps.captureException ??
    ((err: unknown, ctx: { tags: Record<string, string> }) =>
      void import('./instrument.js')
        .then(({ Sentry }) => Sentry.captureException(err, ctx))
        .catch(() => {}));
  const now = deps.now ?? resultPostsNow;
  try {
    const config =
      deps.config !== undefined ? deps.config : await deps.repo.getTenantConfig(tenant);
    if (!config || !hasFeature(config, 'resultPosts')) return summary;

    // Which weekends to rebuild (reload) and which only to re-try a held notice for.
    let reload: ResultPostsWatch[];
    let watched: ResultPostsWatch[] = [];
    if (trigger.kind === 'confirmation' && deps.weekends) {
      reload = deps.weekends;
    } else {
      watched = await deps.repo.listWatchedResultPosts(tenant, now().toISOString());
      if (!watched.length) return summary;
      if (trigger.kind === 'confirmation') {
        reload = await weekendsHoldingFixture(
          tenant,
          watched,
          trigger.seriesId,
          trigger.fixtureId,
          deps.repo,
        );
      } else {
        const s = trigger.kind === 'sync' ? trigger.summary : null;
        const relevant =
          !!s &&
          s.status === 'ok' &&
          s.counts.resultsStored + s.counts.resultsCleared + (s.scorecards?.stored ?? 0) > 0;
        reload = relevant ? watched : watched.filter((w) => !!w.checkDue);
      }
    }
    if (!reload.length && trigger.kind === 'confirmation') return summary;
    const reloadSet = new Set(reload.map((w) => w.from));
    const retryOnly =
      trigger.kind === 'confirmation'
        ? []
        : watched.filter((w) => !reloadSet.has(w.from) && noticeOutstanding(w));

    // The tenant's season data, read once for every weekend this run rebuilds.
    let data: Promise<TenantPostsData> | undefined;
    const tenantData = () => (data ??= loadTenantPostsData(tenant, { repo: deps.repo, config }));

    for (const w of reload) {
      if (pastDeadline(deps.deadlineMs)) {
        // Out of time ("Sync now"): the next cron run checks it even with nothing new pulled.
        try {
          if (
            await deps.repo.markResultPostsCheckDue(
              tenant,
              w.from,
              w.downloadedAt,
              now().toISOString(),
            )
          )
            summary.deferred++;
        } catch (err) {
          summary.failed++;
          log(
            `[result-posts] ${tenant}: could not flag weekend ${w.from} for re-check — ${errText(err)}`,
          );
          capture(err, { tags: { job: 'result-posts-check', tenant } });
        }
        continue;
      }
      try {
        const found = await checkWeekend(tenant, w, config, deps, now, tenantData);
        summary.checked++;
        if (!found) continue;
        summary.changed++;
        const outcome = await notifyWeekend(
          tenant,
          w,
          found.pending,
          found.live,
          config,
          deps,
          now,
          summary,
          log,
        );
        // The notice step is done (sent, held, throttled or nothing to send): the flag that
        // asked for this check can go. A deferred notice keeps it for the next cron run.
        if (outcome !== 'deferred' && w.checkDue)
          await deps.repo.clearResultPostsCheckDue(tenant, w.from, w.downloadedAt);
      } catch (err) {
        summary.failed++;
        log(
          `[result-posts] ${tenant}: change check failed for weekend ${w.from} — ${errText(err)}`,
        );
        capture(err, { tags: { job: 'result-posts-check', tenant } });
        // Best-effort: the next cron run checks it again, even with nothing new pulled.
        await deps.repo
          .markResultPostsCheckDue(tenant, w.from, w.downloadedAt, now().toISOString())
          .catch((markErr: unknown) =>
            log(
              `[result-posts] ${tenant}: could not flag weekend ${w.from} for re-check — ${errText(markErr)}`,
            ),
          );
      }
    }
    for (const w of retryOnly) {
      try {
        await notifyWeekend(tenant, w, w.pendingChanges!, null, config, deps, now, summary, log);
      } catch (err) {
        summary.failed++;
        log(`[result-posts] ${tenant}: held notice failed for weekend ${w.from} — ${errText(err)}`);
        capture(err, { tags: { job: 'result-posts-notice', tenant } });
      }
    }
  } catch (err) {
    summary.failed++;
    log(`[result-posts] ${tenant}: change check failed — ${errText(err)}`);
    capture(err, { tags: { job: 'result-posts-check', tenant } });
  }
  if (summary.checked + summary.notified + summary.held + summary.failed + summary.deferred)
    log(
      `[result-posts] ${tenant}: ${trigger.kind} check — ${summary.checked} weekends checked, ` +
        `${summary.changed} changed, ${summary.notified} admins notified, ${summary.held} held, ` +
        `${summary.deferred} left for the next run, ${summary.failed} failed`,
    );
  return summary;
}

/**
 * Rebuild one weekend, diff it and store `pendingChanges` (null when nothing changed) with the
 * diff's name-free `stored` lines. With changes, `checkDue` is left for the caller to clear
 * after the notice step. Returns the pending changes and the live (full) lines for the notice,
 * or null (no changes, or a new download raced the check).
 */
async function checkWeekend(
  tenant: string,
  w: ResultPostsWatch,
  config: TenantConfig,
  deps: ResultPostsCheckDeps,
  now: () => Date,
  tenantData: () => Promise<TenantPostsData>,
): Promise<{ pending: Pending; live: string[] } | null> {
  if (!isPostsFingerprint(w.fingerprint)) {
    // A stored fingerprint that fails validation can't be diffed; nothing to alert on.
    if (w.checkDue) await deps.repo.clearResultPostsCheckDue(tenant, w.from, w.downloadedAt);
    return null;
  }
  const posts = await loadWeekendPosts(tenant, w.from, w.to, {
    repo: deps.repo,
    config,
    now,
    data: await tenantData(),
  });
  const diff = diffPosts(w.fingerprint, posts);
  const shown = diff.changes.slice(0, RESULT_POSTS_NOTICE_MAX_LINES);
  const pending: Pending | null = diff.changes.length
    ? {
        count: diff.changes.length,
        // Stored: never a player name (POPIA). The notice takes `live` below.
        lines: shown.map((c) => c.stored),
        signature: diff.signature,
        checkedAt: now().toISOString(),
      }
    : null;
  const stored = await deps.repo.setResultPostsPendingChanges(
    tenant,
    w.from,
    w.downloadedAt,
    pending,
    // A notice may still be due: keep the flag until the notice step is done.
    { keepCheckDue: !!pending },
  );
  // A new download landed meanwhile: its own baseline wins; the next check diffs it.
  if (!stored || !pending) return null;
  return { pending, live: shown.map((c) => c.text) };
}

/**
 * Notify the weekend's downloaders of `pending`, honouring the handled mark, the last
 * notified signature, the 07:00–20:00 SAST window and the per-recipient 12-hour throttle.
 * `live` are the live diff's full lines (null: a held notice, sent with the stored lines).
 * 'deferred' when nothing was claimed for lack of time (past `deadlineMs`, or the caller's
 * gate closed): the weekend keeps `checkDue`. 'done' otherwise.
 */
async function notifyWeekend(
  tenant: string,
  w: ResultPostsWatch,
  pending: Pending,
  live: string[] | null,
  config: TenantConfig,
  deps: ResultPostsCheckDeps,
  now: () => Date,
  summary: ResultPostsCheckSummary,
  log: (line: string) => void,
): Promise<'done' | 'deferred'> {
  const sig = pending.signature;
  if (sig === EMPTY_POSTS_DIFF_SIGNATURE || pending.count === 0) return 'done';
  if (sig === w.handledSignature || sig === w.lastNotifiedSignature) return 'done';
  const at = now();
  if (!resultPostsNoticeWindowOpen(at)) {
    summary.held++;
    return 'done';
  }
  const atIso = at.toISOString();
  const lastAt = w.lastNotifiedAt ?? {};
  const sigs = w.notifiedSignatures ?? {};
  const due: string[] = [];
  let throttled = 0;
  for (const sub of w.downloaders ?? []) {
    if (sigs[sub] === sig) continue; // already told about exactly these changes
    const prev = lastAt[sub] ? Date.parse(lastAt[sub]) : NaN;
    if (Number.isFinite(prev) && at.getTime() - prev < RESULT_POSTS_NOTICE_THROTTLE_MS) throttled++;
    else due.push(sub);
  }
  if (throttled) summary.held++;
  if (!due.length) return 'done';

  // Out of time, or the caller stopped waiting (its response is out: a Lambda may freeze any
  // moment): claim nothing; the weekend keeps `checkDue` and the next cron run sends it.
  if (pastDeadline(deps.deadlineMs) || (deps.gate && !deps.gate.enterNotice())) {
    summary.deferred++;
    return 'deferred';
  }
  // Claim first (guarded on rev): a racing check that loses sends nothing.
  const claimed = await deps.repo.claimResultPostsNotice(
    tenant,
    w.from,
    { rev: w.rev, downloadedAt: w.downloadedAt },
    {
      lastNotifiedAt: { ...lastAt, ...Object.fromEntries(due.map((s) => [s, atIso])) },
      notifiedSignatures: { ...sigs, ...Object.fromEntries(due.map((s) => [s, sig])) },
      ...(throttled ? {} : { lastNotifiedSignature: sig }),
    },
  );
  if (!claimed) {
    log(
      `[result-posts] ${tenant}: weekend ${w.from} changed meanwhile — notice left for the next run`,
    );
    return 'done';
  }

  const origin = await (deps.linkOrigin ?? tenantWebOrigin)(tenant).catch((err: unknown) => {
    // No link is still a notice (email with instructions); WhatsApp is skipped without one.
    log(`[result-posts] ${tenant}: could not resolve the admin link — ${errText(err)}`);
    return null;
  });
  const link = resultPostsAdminLink(origin, w.from);
  const templateStatus = (
    deps.whatsappTemplateStatus ??
    (() => {
      const def = WHATSAPP_TEMPLATES.resultPostsChanged;
      return String(templateStatusOverride(def.name) ?? def.status);
    })
  )();
  const whatsappOn = hasFeature(config, 'whatsappInvites', true);
  const channels: Array<'email' | 'whatsapp'> =
    whatsappOn && templateStatus === 'registered' ? ['email', 'whatsapp'] : ['email'];
  const orgName = orgCopy(config).name;
  const weekendText = resultPostsWeekendText(w.from, w.to);
  const rows: ResultPostsNoticeDelivery[] = [];
  const row = (sub: string, r: ResultPostsNoticeResult): ResultPostsNoticeDelivery => ({
    sub,
    channel: r.channel,
    status: r.status,
    ...(r.reason ? { reason: r.reason } : {}),
    signature: sig,
    at: atIso,
    ...(r.messageId ? { messageId: r.messageId } : {}),
  });
  let sent = 0;
  let failed = 0;
  for (const sub of due) {
    const profile = await deps.repo.getUser(sub);
    // A tenant admin, or a platform operator (who downloads on a union's behalf without an
    // admin membership of it).
    const mayHear = !!profile?.memberships?.some(
      (m) =>
        (m.tenantId === tenant && m.role === 'admin') ||
        (m.tenantId === PLATFORM_TENANT && m.role === 'operator'),
    );
    if (!profile || !mayHear) {
      // Removed from the tenant (or deleted) since the download: no notice.
      rows.push(row(sub, { channel: 'email', status: 'skipped', reason: 'not-admin' }));
      continue;
    }
    const notice: ResultPostsNotice = {
      tenant,
      from: w.from,
      to: w.to,
      recipient: {
        sub,
        name: resultPostsGreetingName(profile.name),
        ...(profile.email ? { email: profile.email } : {}),
        ...(profile.cell ? { cell: profile.cell } : {}),
      },
      orgName,
      weekendText,
      count: pending.count,
      lines: (live ?? pending.lines).slice(0, RESULT_POSTS_NOTICE_MAX_LINES),
      ...(link ? { link } : {}),
      channels,
    };
    let results: ResultPostsNoticeResult[];
    try {
      results = await (deps.sendNotice ?? defaultSender)(notice);
    } catch (err) {
      results = channels.map((channel) => ({
        channel,
        status: 'failed' as const,
        reason: 'send-failed' as const,
        error: err instanceof Error ? err.message : 'send failed',
      }));
    }
    // WhatsApp is on for the tenant but Meta hasn't approved the template: say so in the log.
    if (whatsappOn && !channels.includes('whatsapp'))
      results = [
        ...results,
        { channel: 'whatsapp', status: 'skipped', reason: 'template-pending' },
      ];
    for (const r of results) rows.push(row(sub, r));
    if (results.some((r) => r.status === 'sent')) sent++;
    else if (results.some((r) => r.status === 'failed')) failed++;
  }
  summary.notified += sent;
  try {
    await deps.repo.appendResultPostsNotices(tenant, w.from, rows);
  } catch (err) {
    // The notices already went: losing their log rows must not count as a failed send.
    log(
      `[result-posts] ${tenant}: could not record the notices for weekend ${w.from} — ${errText(err)}`,
    );
  }
  const byStatus = (ch: 'email' | 'whatsapp', st: string) =>
    rows.filter((r) => r.channel === ch && r.status === st).length;
  log(
    `[result-posts] ${tenant}: weekend ${w.from} — ${pending.count} changes; notices to ${due.length} admins ` +
      `(email ${byStatus('email', 'sent')} sent, ${byStatus('email', 'skipped')} skipped, ${byStatus('email', 'failed')} failed; ` +
      `WhatsApp ${byStatus('whatsapp', 'sent')} sent, ${byStatus('whatsapp', 'skipped')} skipped, ${byStatus('whatsapp', 'failed')} failed)` +
      (failed ? `; ${failed} reached nobody` : ''),
  );
  return 'done';
}
