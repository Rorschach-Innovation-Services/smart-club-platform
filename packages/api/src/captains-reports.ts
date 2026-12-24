/**
 * Captain's reports (ADR 0016, Slice 2 / Tasks 2.2–2.3).
 *
 * A result stored by the medicoach puller opens one PENDING report per fixture side
 * (`openCaptainReports`), addressed to:
 *   - the SCORING side's match captain, when medicoach named one (`captainRef`), the player is
 *     on the club's roster (veterans: through the VETAFFIL# record), is not a minor and has a
 *     contact; otherwise
 *   - the club CHAIR (always for the non-scoring side — medicoach has no captain for it).
 * The recipient gets a submit-once link (`/r/<token>`, HMAC-signed, bound to tenant + report +
 * recipient + expiry) by email and WhatsApp; the chair is cc'd on the captain's email. The club
 * can also file from the portal. The FIRST submit wins; the link then answers 410.
 *
 * A cleared result voids pending reports (their links die) and flags submitted ones. A
 * CORRECTED result (newer recordedAt, no clear) updates `resultSummary` on still-pending
 * reports and notifies nobody again; submitted reports are never touched.
 *
 * Durability: the puller writes a `REPORTOPEN#<ref>` marker with every newly stored result and
 * deletes it once the reports opened + notified. A failure — including a notice that failed
 * on every channel it tried (its NOTIFY# claim is released) — leaves it for
 * `retryPendingReportOpens` (every cron run and "Sync now"); after REPORT_OPEN_MAX_ATTEMPTS it
 * gives up and reports to Sentry. Re-opening is idempotent (per fixture + club), and the
 * NOTIFY# ledger claim (per report + recipient) guarantees a delivered notice is never sent
 * twice. A partial success (one channel delivered) is done.
 *
 * PII: a `captainRef` is a player ref — an unsalted hash of an SA ID number. It is resolved to
 * a roster row here and then dropped: it is never stored on the report, never put in a token
 * and never logged. Log lines carry report ids (series/fixture/club ids) and counts only.
 */
import { createHmac, randomUUID } from 'node:crypto';
import {
  linkKeyring,
  verifyingKeyring,
  signLinkPayload,
  verifyLinkSignature,
  type LinkKeyring,
} from './link-keys.js';
import { legacyRefusedAfterMs } from './link-legacy.js';
import {
  CONCERN_AREAS,
  RATING_CRITERIA,
  type AppointedUmpire,
  type ReportUmpireEntry,
} from '../../engine/src/captainsReport.js';
import { isSlotRef } from '../../engine/src/formats.js';
import { formatSastWeekdayDay, formatWeekdayDayYear } from '../../../src/dates.js';
import { orgCopy } from './branding.js';
import { captainScopeOfSeries } from './captain-scope.js';
import { chairContactOf } from './club-contacts.js';
import {
  captainsReportLinkBase,
  captainsReportLinkSecret,
  isLoopbackLinkHost,
  sstStage,
} from './env.js';
import { hasFeature } from './features.js';
import { toE164 } from './notify/e164.js';
import { isWithheld, projectSeriesForClub } from './series-projection.js';
import { playingVenue } from './venue-clash.js';
import { SYNC_REF_V2_KEY_PATTERN } from './sync-ref-v2.js';
import { TENANT_UTC_OFFSET_MINUTES, tenantDate } from './tenant-time.js';
import { noticeWindowOverride, setNoticeWindowOverride } from './notice-window.js';
import { rosterForCaller } from './canary.js';
import type {
  CaptainsReport,
  CaptainsReportDelivery,
  CaptainsReportDeliveryReason,
  CaptainLadderRung,
  CaptainsReportRecipient,
  CaptainsReportScorecardAnswer,
  Club,
  League,
  Series,
  SquadRequest,
  StoredFixtureResult,
  StoredFixtureScorecard,
  TenantConfig,
} from './types.js';
import {
  httpUrlOrNull,
  type InningsScorecardWire,
  type SyncResult,
} from './medicoach-sync-contract.js';

type RepoModule = typeof import('./repo.js');

/** A link works at least until the end of this day after the match (23:59:59 SAST). */
export const LINK_VALID_DAYS = 7;
/**
 * …and at least until the end of this day after the result first arrived, so a late result
 * still leaves the captain time to report. A report opens only while that expiry is ahead.
 */
export const RESULT_GRACE_DAYS = 3;
/** The one reminder goes this long before the link expires. */
export const REMINDER_LEAD_DAYS = 2;
/** How many times a chair may send a report on to a captain. */
export const MAX_FORWARDS = 3;
/** REPORTOPEN# retries (the puller's own try included) before giving up with Sentry. */
export const REPORT_OPEN_MAX_ATTEMPTS = 5;
/**
 * The REPORTOPEN# `lastError` prefix of a notice that failed on EVERY channel it tried (the
 * admin sync page counts these as "notices failed"). Carries no address or channel error.
 */
export const NOTICE_FAILED_ERROR = 'report notice failed on every channel';

/**
 * Captain's report notices (opening notices and reminders) go out only from this hour, SAST
 * wall clock, until midnight: results stored earlier keep their REPORTOPEN# marker and are
 * drained by the first sync run at/after 20:00 (the cron fires on the quarter hour, so one
 * lands at 18:00 UTC). A result arriving after midnight waits for 20:00 that day.
 *
 * The gate is GLOBAL, not per tenant: every tenant is a South African union, so one fixed
 * offset (TENANT_UTC_OFFSET_MINUTES, no DST) is exact for all of them.
 */
export const REPORT_NOTICE_HOUR = 20;

/** True from 20:00:00 (REPORT_NOTICE_HOUR) to 23:59:59 SAST (pure). */
export function isReportNoticeWindowOpen(now: Date): boolean {
  const local = new Date(now.getTime() + TENANT_UTC_OFFSET_MINUTES * 60_000);
  return local.getUTCHours() >= REPORT_NOTICE_HOUR;
}

/**
 * Force EVERY notice window open/closed regardless of the clock. For tests whose dates follow
 * the real clock only; `undefined` restores the real rules. Per-window control lives in
 * `notice-window.ts` (`setNoticeWindowOverride(fn, scope)`).
 */
export function setReportNoticeWindowOverride(fn: ((now: Date) => boolean) | undefined): void {
  setNoticeWindowOverride(fn, 'all');
}

/** The gate every automatic send path checks (honours the test override). */
export function reportNoticeWindowOpen(now: Date): boolean {
  return (noticeWindowOverride('reports') ?? isReportNoticeWindowOpen)(now);
}

/**
 * The notice window for one league (pure): from its `captainsReport.noticeFromHour` (SAST) to
 * midnight. A league without the override — or no league — is exactly
 * `isReportNoticeWindowOpen` (20:00).
 */
export function isReportNoticeWindowOpenFor(now: Date, league?: League | null): boolean {
  const hour = league?.captainsReport?.noticeFromHour;
  if (typeof hour !== 'number') return isReportNoticeWindowOpen(now);
  const local = new Date(now.getTime() + TENANT_UTC_OFFSET_MINUTES * 60_000);
  return local.getUTCHours() >= hour;
}

/** Per-league gate every automatic send path checks (honours the test override). */
export function reportNoticeWindowOpenFor(now: Date, league?: League | null): boolean {
  const forced = noticeWindowOverride('reports');
  return forced ? forced(now) : isReportNoticeWindowOpenFor(now, league);
}

/** True when any league of the tenant carries a captain's-report timing override. */
export function hasCaptainsReportLeagueOverrides(config: TenantConfig | null | undefined): boolean {
  return (config?.leagues ?? []).some((l) => !!l?.captainsReport);
}

/**
 * Resolves a series (or series id) to its tenant league for notice timing:
 * `series.leagueKey`, else its season run's `leagueKey` → `config.leagues`. Memoises series
 * and season-run reads for its lifetime (one per run). A tenant with no league override never
 * reads anything (every item then uses the default window).
 */
export function noticeLeagueResolver(
  repo: Pick<RepoModule, 'getSeries' | 'getSeasonRun'>,
  tenant: string,
  config: TenantConfig | null | undefined,
) {
  const active = hasCaptainsReportLeagueOverrides(config);
  const leagues = new Map((config?.leagues ?? []).map((l) => [l.key, l]));
  const seriesById = new Map<string, Promise<Series | null>>();
  const runLeague = new Map<string, Promise<string | undefined>>();
  // A failed read falls back to the default (20:00) window — never aborts the caller's loop.
  // The failure is not cached as a rejection; it is logged and reported once per item.
  // Awaited (not fire-and-forget): a Lambda frozen right after the run would drop the capture.
  const resolveFailed = async (err: unknown, what: string): Promise<undefined> => {
    console.warn(
      `[captains-report] ${tenant}: league lookup for ${what} failed — default window used (${
        err instanceof Error ? err.message : 'error'
      })`,
    );
    try {
      const { Sentry } = await import('./instrument.js');
      Sentry.captureException(err, { tags: { tenant, job: 'captains-report-league' } });
    } catch {
      // Visibility only: never affects the caller's window.
    }
    return undefined;
  };
  const forSeries = async (series: Series | null | undefined): Promise<League | undefined> => {
    if (!active || !series) return undefined;
    let key = (series as { leagueKey?: unknown }).leagueKey;
    const runId = series.seasonRunId;
    if ((typeof key !== 'string' || !key) && runId) {
      if (!runLeague.has(runId))
        runLeague.set(
          runId,
          repo.getSeasonRun(tenant, runId).then(
            (r) => r?.leagueKey ?? undefined,
            (err) => resolveFailed(err, `season run ${runId}`),
          ),
        );
      key = await runLeague.get(runId);
    }
    return typeof key === 'string' ? leagues.get(key) : undefined;
  };
  return {
    forSeries,
    async forSeriesId(seriesId: string): Promise<League | undefined> {
      if (!active) return undefined;
      if (!seriesById.has(seriesId))
        seriesById.set(
          seriesId,
          repo
            .getSeries(tenant, seriesId)
            .catch(async (err) => (await resolveFailed(err, `series ${seriesId}`)) ?? null),
        );
      return forSeries(await seriesById.get(seriesId));
    },
  };
}

/**
 * When a deferred league's fixture played on `matchDate` falls back to a card-less open: the
 * first Monday strictly after it, DEFERRED_FALLBACK_HOUR (18:00) SAST (epoch ms). At exactly
 * that instant the fallback is due; the league's own notice window (premier: from 04:00) is
 * open, so that cron run opens the reports (a deferred league on the default window would wait
 * for 20:00).
 */
export function deferredFallbackAt(matchDate: string): number {
  const d = Date.parse(`${matchDate}T00:00:00Z`);
  const dow = new Date(d).getUTCDay();
  const days = (1 - dow + 7) % 7 || 7;
  return d + days * DAY_MS + DEFERRED_FALLBACK_HOUR * 3600_000 - TENANT_UTC_OFFSET_MINUTES * 60_000;
}

/** SAST hour on the following Monday at which a deferred league's unresulted fixtures open card-less. */
export const DEFERRED_FALLBACK_HOUR = 18;

/** How far back (days) the match-day opener looks for a deferred league's unresulted fixtures. */
export const DEFERRED_FALLBACK_LOOKBACK_DAYS = 7;

/** A NOTIFY# claim still `in_progress` after this long is reported to Sentry (never resent). */
export const STUCK_CLAIM_MS = 10 * 60_000;

/** True once this invocation's wall-clock budget is spent (`deadlineMs` is epoch ms). */
export function pastDeadline(deadlineMs: number | undefined): boolean {
  return deadlineMs !== undefined && Date.now() >= deadlineMs;
}

/**
 * The tenant kill switch for AUTOMATIC captain's reports (`features.captainsReports`, default
 * on). Off: no report opens (result hook, match day, retry), no notices and no reminders.
 * Links already issued keep loading/submitting until they expire, a chair's "Send to captain"
 * on such a link still works, and the club portal's manual filing is untouched.
 */
export function captainsReportsEnabled(config: TenantConfig | null | undefined): boolean {
  return hasFeature(config, 'captainsReports', true);
}

/**
 * The per-series companion to the kill switch (`captainsReportsExcludedSeriesPrefixes`): a
 * series whose name starts with any listed prefix (trimmed, case-insensitive) is treated
 * exactly as if `captainsReports` were off for it alone — no opens, notices or reminders, and
 * its queued REPORTOPEN# markers are dropped. Squad links honour it too (squad-requests.ts:
 * no opens, SQUADOPEN# markers dropped). Lets one competition inside a shared tenant
 * (EMCU inside `dolphins`) opt out. Issued links and portal filing are untouched.
 */
export function seriesExcludedFromCaptainsReports(
  config: TenantConfig | null | undefined,
  seriesName: string | null | undefined,
): boolean {
  const prefixes = config?.captainsReportsExcludedSeriesPrefixes;
  if (!prefixes?.length || typeof seriesName !== 'string') return false;
  const name = seriesName.trim().toLowerCase();
  return prefixes.some((p) => {
    const prefix = typeof p === 'string' ? p.trim().toLowerCase() : '';
    return prefix !== '' && name.startsWith(prefix);
  });
}

/** Memoised series-name lookup for the exclusion check (one read per series per run). */
export function seriesExclusionResolver(
  repo: CaptainsReportDeps['repo'],
  tenant: string,
  config: TenantConfig | null | undefined,
) {
  const cache = new Map<string, boolean>();
  return async (seriesId: string): Promise<boolean> => {
    if (!config?.captainsReportsExcludedSeriesPrefixes?.length) return false;
    let hit = cache.get(seriesId);
    if (hit === undefined) {
      const series = await repo.getSeries(tenant, seriesId);
      // A missing series (no name) is deliberately NOT excluded. Failing open is harmless:
      // openReportsForFixture then finds no fixture and returns no-fixture, so nothing sends.
      hit = seriesExcludedFromCaptainsReports(config, series?.name);
      cache.set(seriesId, hit);
    }
    return hit;
  };
}

const EMAIL_RE = /^[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}$/;
const DAY_MS = 24 * 3600 * 1000;

// ───────────────────────── Report ids ─────────────────────────

const ID_PART_RE = /^[A-Za-z0-9_.:-]+$/;

/** `<seriesId>~<fixtureId>~<clubId>` — URL-safe, deterministic, one per fixture side. */
export function captainsReportId(seriesId: string, fixtureId: string, clubId: string): string {
  return `${seriesId}~${fixtureId}~${clubId}`;
}

export function parseCaptainsReportId(
  id: string,
): { seriesId: string; fixtureId: string; clubId: string } | null {
  const parts = id.split('~');
  if (parts.length !== 3 || !parts.every((p) => ID_PART_RE.test(p))) return null;
  const [seriesId, fixtureId, clubId] = parts;
  return { seriesId, fixtureId, clubId };
}

// ───────────────────────── Submit-once link tokens ─────────────────────────

export interface ReportLinkPayload {
  /** tenant */
  t: string;
  /** report id */
  r: string;
  /** recipient memberId (opaque, random) */
  m: string;
  /** expiry, epoch seconds */
  e: number;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/**
 * `<base64url(payload)>.<base64url(hmac)>` (legacy), or `<kid>.<payload>.<hmac>` once the
 * CaptainsReportLinkKeys keyring is set (link-keys.ts). `secret` is the legacy shared key.
 */
export function signReportLinkToken(
  p: ReportLinkPayload,
  secret: string,
  ring: LinkKeyring = linkKeyring('capreport'),
): string {
  return signLinkPayload('capreport-link', b64url(JSON.stringify(p)), secret, ring);
}

export type TokenCheck =
  | { ok: true; payload: ReportLinkPayload }
  | { ok: false; reason: 'invalid' | 'expired' };

/**
 * Verify a link token's signature (constant-time) and expiry. A legacy token (no kid) checks
 * against `secret`; a keyed one against its kid in the keyring.
 */
export function verifyReportLinkToken(
  token: string,
  secret: string,
  nowMs: number,
  ring: LinkKeyring = verifyingKeyring('capreport'),
  legacyRefusedAfterMs?: number,
): TokenCheck {
  const payload = verifyLinkSignature('capreport', 'capreport-link', token, secret, ring, {
    nowMs,
    refusedAfterMs: legacyRefusedAfterMs,
  });
  if (payload === null) return { ok: false, reason: 'invalid' };
  let p: ReportLinkPayload;
  try {
    p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (
    !p ||
    typeof p.t !== 'string' ||
    typeof p.r !== 'string' ||
    typeof p.m !== 'string' ||
    typeof p.e !== 'number'
  )
    return { ok: false, reason: 'invalid' };
  if (nowMs / 1000 > p.e) return { ok: false, reason: 'expired' };
  return { ok: true, payload: p };
}

/** 23:59:59 SAST on the day `plusDays` after `date` (YYYY-MM-DD), in epoch seconds. */
const endOfSastDay = (date: string, plusDays: number) =>
  Math.floor(
    (Date.parse(`${date}T23:59:59Z`) - TENANT_UTC_OFFSET_MINUTES * 60_000 + plusDays * DAY_MS) /
      1000,
  );

/** The SAST calendar day of an instant. */
const sastDay = (ms: number) =>
  new Date(ms + TENANT_UTC_OFFSET_MINUTES * 60_000).toISOString().slice(0, 10);

/**
 * When a report link stops working (epoch seconds): 23:59:59 SAST on the later of the day
 * LINK_VALID_DAYS after the match and the day RESULT_GRACE_DAYS after the result first
 * arrived (`receivedAtMs`; omitted ⇒ the match rule alone). There is no due date — the link
 * is single-submission and short-lived.
 */
export function reportLinkExpiry(matchDate: string, receivedAtMs?: number): number {
  const byMatch = endOfSastDay(matchDate, LINK_VALID_DAYS);
  if (receivedAtMs === undefined || !Number.isFinite(receivedAtMs)) return byMatch;
  return Math.max(byMatch, endOfSastDay(sastDay(receivedAtMs), RESULT_GRACE_DAYS));
}

/** A stored report's link expiry (epoch seconds); older reports fall back to the match rule. */
export function reportExpirySeconds(
  r: Pick<CaptainsReport, 'linkExpiresAt' | 'matchDate'>,
): number {
  const stored = r.linkExpiresAt ? Date.parse(r.linkExpiresAt) : NaN;
  return Number.isFinite(stored) ? Math.floor(stored / 1000) : reportLinkExpiry(r.matchDate);
}

/** "Sunday, 11 Oct" — the SAST day a link expires (the platform formatter: "Sep", not "Sept"). */
export function fmtExpiry(epochSeconds: number): string {
  return formatSastWeekdayDay(new Date(epochSeconds * 1000).toISOString());
}

/** The link for a report: `${base}/r/<token>`, expiring at the report's stored expiry. */
export function reportLink(tenant: string, report: CaptainsReport, secret: string, base: string) {
  const exp = reportExpirySeconds(report);
  const token = signReportLinkToken(
    { t: tenant, r: report.id, m: report.recipient.memberId, e: exp },
    secret,
  );
  return { token, url: `${base}/r/${token}` };
}

// ───────────────────────── Projections ─────────────────────────

/**
 * What a club member / link holder / admin sees: never the recipient's opaque memberId, the
 * chair's kept link id, the captain's contact or a provider message id, and never the
 * `deadline` reports opened before the due date was dropped still carry. `venueWithheld` is
 * set while the series withholds the venue from clubs (the venue is then left out).
 */
export type CaptainsReportView = Omit<
  CaptainsReport,
  'recipient' | 'deadline' | 'chairMemberId' | 'recipientContact' | 'deliveries'
> & {
  recipient: Omit<CaptainsReportRecipient, 'memberId' | 'rung'>;
  deliveries?: Array<Omit<CaptainsReportDelivery, 'messageId'>>;
  venueWithheld?: true;
};

/** Series id of a report for a match that is not in the fixture list. */
export const UNLISTED_SERIES_ID = 'unlisted';

/** A fixture's venue as the console shows it — delegates to venue-clash's `playingVenue`:
 * override, allocated venue, else the home side's ground (participant venue, then the home
 * club's ground when `clubsById` carries it), junk placeholders ("TBC") ignored. */
export function liveFixtureVenue(
  series: Series,
  fixtureId: string,
  clubsById: Map<string, Club> = new Map(),
): string | undefined {
  const fixture = (series.fixtures as StoredFixture[] | undefined)?.find(
    (f) => f?.id === fixtureId,
  );
  if (!fixture) return undefined;
  return playingVenue(series, fixture, clubsById) || undefined;
}

/**
 * Where to read a report's venue from: the LIVE series (re-evaluated on every read, so a reveal
 * shows the venue later). `forClub` applies the club projection's rule (ADR 0011): an
 * unreleased series or one withholding its venue shows none. Admins (forClub false) see it.
 */
export interface ReportViewScope {
  series: Series | null | undefined;
  forClub: boolean;
}

function scopedVenue(
  r: CaptainsReport,
  scope: ReportViewScope | undefined,
): { venue?: string; venueWithheld?: true } {
  const stored = r.venue ? { venue: r.venue } : {};
  if (!scope || r.source === 'manual-unlisted' || r.seriesId === UNLISTED_SERIES_ID) return stored;
  const s = scope.series;
  if (!s) return scope.forClub ? {} : stored;
  if (scope.forClub) {
    if (!s.released) return {};
    if (isWithheld(s, 'venue')) return { venueWithheld: true };
  }
  const venue = liveFixtureVenue(s, r.fixtureId) || r.venue;
  return venue ? { venue } : {};
}

export function reportView(r: CaptainsReport, scope?: ReportViewScope): CaptainsReportView {
  // The ladder rung is server-only (ops/audit), like the memberId: views stay unchanged.
  const { memberId: _m, rung: _rung, ...recipient } = r.recipient;
  const {
    deadline: _d,
    chairMemberId: _c,
    recipientContact: _rc,
    deliveries,
    venue: _v,
    ...rest
  } = r;
  return {
    ...rest,
    ...scopedVenue(r, scope),
    recipient,
    ...(deliveries ? { deliveries: deliveries.map(({ messageId: _id, ...d }) => d) } : {}),
  };
}

// ───────────────────────── Input parsing ─────────────────────────

export class ReportInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportInputError';
  }
}

const str = (v: unknown, max: number, field: string): string => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new ReportInputError(`${field} must be text`);
  const t = v.trim();
  if (t.length > max) throw new ReportInputError(`${field} is too long (max ${max})`);
  return t;
};

const RATING_KEYS = new Set<string>(RATING_CRITERIA.map((c) => c.key));
const CONCERN_KEYS = new Set<string>(CONCERN_AREAS.map((c) => c.key));

/**
 * The scorecard answer from a request body: `{action: 'confirmed' | 'correction', feedback?,
 * againstFetchedAt?}` (the `fetchedAt` of the card the form rendered, echoed back). `stale` is
 * server-only and dropped. Feedback is kept for a correction only; whether a correction has
 * its text is a submission rule (drafts save partial answers).
 */
function parseScorecardField(v: unknown): CaptainsReportScorecardAnswer | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v))
    throw new ReportInputError('scorecard must be an object');
  const x = v as Record<string, unknown>;
  if (x.action !== 'confirmed' && x.action !== 'correction')
    throw new ReportInputError("scorecard action must be 'confirmed' or 'correction'");
  const feedback = str(x.feedback, SCORECARD_FEEDBACK_MAX, 'the scorecard correction');
  const fa = x.againstFetchedAt;
  if (
    fa !== undefined &&
    fa !== null &&
    (typeof fa !== 'string' || fa.length > 40 || !Number.isFinite(Date.parse(fa)))
  )
    throw new ReportInputError('scorecard againstFetchedAt must be an ISO timestamp');
  return {
    action: x.action,
    ...(x.action === 'correction' && feedback ? { feedback } : {}),
    ...(typeof fa === 'string' ? { againstFetchedAt: fa } : {}),
  };
}

/** The editable fields of a report from a request body (unknown keys are dropped). */
export function parseReportFields(raw: unknown): {
  captainName: string;
  umpires: ReportUmpireEntry[];
  general: string;
  declaration: boolean;
  scorecard?: CaptainsReportScorecardAnswer;
} {
  if (!raw || typeof raw !== 'object') throw new ReportInputError('body must be an object');
  const b = raw as Record<string, unknown>;
  const umpiresRaw = b.umpires ?? [];
  if (!Array.isArray(umpiresRaw)) throw new ReportInputError('umpires must be a list');
  if (umpiresRaw.length > 2) throw new ReportInputError('a report rates at most two umpires');
  const umpires = umpiresRaw.map((u, i): ReportUmpireEntry => {
    if (!u || typeof u !== 'object') throw new ReportInputError(`umpire ${i + 1} is malformed`);
    const x = u as Record<string, unknown>;
    const ratings: ReportUmpireEntry['ratings'] = {};
    if (x.ratings && typeof x.ratings === 'object') {
      for (const [k, v] of Object.entries(x.ratings as Record<string, unknown>)) {
        if (!RATING_KEYS.has(k) || v === null || v === undefined) continue;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 5)
          throw new ReportInputError(`umpire ${i + 1}: ratings are whole numbers 1–5`);
        ratings[k as keyof ReportUmpireEntry['ratings']] = v;
      }
    }
    const concerns: Record<string, boolean> = {};
    if (x.concerns && typeof x.concerns === 'object') {
      for (const [k, v] of Object.entries(x.concerns as Record<string, unknown>))
        if (CONCERN_KEYS.has(k) && v === true) concerns[k] = true;
    }
    const umpireId = str(x.umpireId, 80, 'umpireId');
    return {
      ...(umpireId ? { umpireId } : {}),
      name: str(x.name, 120, `umpire ${i + 1} name`),
      ...(x.substitute === true ? { substitute: true } : {}),
      ratings,
      concerns,
      otherConcern: str(x.otherConcern, 300, 'other concern'),
      comments: str(x.comments, 2000, 'comments'),
    };
  });
  const scorecard = parseScorecardField(b.scorecard);
  return {
    captainName: str(b.captainName, 120, "captain's name"),
    umpires,
    general: str(b.general, 4000, 'general comments'),
    declaration: b.declaration === true,
    ...(scorecard ? { scorecard } : {}),
  };
}

/**
 * An umpire picked as "appointed" must be one of the appointed pair; any other registry id
 * must be a real registry entry and is marked a substitute. Free-text names carry no id.
 */
export async function checkUmpireIds(
  repo: RepoModule,
  tenant: string,
  report: Pick<CaptainsReport, 'umpiresSnapshot'>,
  umpires: ReportUmpireEntry[],
): Promise<ReportUmpireEntry[]> {
  const appointed = new Map(report.umpiresSnapshot.map((u) => [u.umpireId, u]));
  const out: ReportUmpireEntry[] = [];
  for (const u of umpires) {
    if (!u.umpireId) {
      out.push(appointed.size ? { ...u, substitute: true } : u);
      continue;
    }
    if (appointed.has(u.umpireId)) {
      const { substitute: _s, ...rest } = u;
      out.push({ ...rest, name: appointed.get(u.umpireId)!.name });
      continue;
    }
    const reg = await repo.getUmpire(tenant, u.umpireId);
    // Erased and pending entries cannot be named as a substitute (appointed umpires above
    // still pass, so an open report naming an erased umpire stays submittable).
    if (!reg || reg.mergedInto || reg.erasedAt || reg.pending)
      throw new ReportInputError('unknown umpire');
    out.push({
      ...u,
      name: reg.displayName,
      ...(appointed.size ? { substitute: true } : {}),
    });
  }
  return out;
}

// ───────────────────────── Opening reports on a result ─────────────────────────

/** Why a pending report of an abandoned match was voided (`voidReason`). */
export const ABANDONED_VOID_REASON = 'match abandoned in medicoach';

/**
 * True when a result (wire `SyncResult` or stored `StoredFixtureResult`) records the match as
 * ABANDONED: not cleared, and `method` is 'abandoned' (trimmed, any case). Keyed on `method`
 * alone — medicoach sends both winner 'none' + noResult true and the abandoned-tie shape
 * (winner 'tie', noResult false). A 'no-result' or 'forfeit' result is NOT abandoned: those
 * matches still get captain's report notices. (Not `outcomeOf`: it also matches no-result.)
 */
export function isAbandonedResult(
  r: { method?: string | null; cleared?: boolean } | null | undefined,
): boolean {
  if (!r || r.cleared === true) return false;
  return typeof r.method === 'string' && r.method.trim().toLowerCase() === 'abandoned';
}

/** What the puller hands the result hook (see medicoach-sync/puller.ts). */
export interface ResultEventLike {
  tenant: string;
  seriesId: string;
  fixtureId: string;
  ref: string;
  result: SyncResult;
  config: TenantConfig;
  /** When the result first arrived (a retry passes its marker's time); default now. */
  receivedAt?: Date;
}

/** One outbound notice (the default sender fans it out over email + WhatsApp). */
export interface ReportNotice {
  tenant: string;
  reportId: string;
  purpose: CaptainsReportDelivery['purpose'];
  recipientKind: 'captain' | 'chair';
  to: { name: string; email?: string; cell?: string };
  /** The chair, cc'd by email when the captain is the recipient. */
  ccEmail?: string;
  clubName: string;
  matchLine: string;
  matchDateText: string;
  orgName: string;
  /** "Sunday, 11 Oct" — when the link stops working. */
  expiresText: string;
  token: string;
  url: string;
  channels: Array<'email' | 'whatsapp'>;
  /** The one pre-expiry reminder (same link). */
  reminder?: boolean;
  /** The chair who sent the report on to this captain. */
  forwardedBy?: string;
}

export interface NoticeResult {
  channel: 'email' | 'whatsapp';
  status: 'sent' | 'skipped' | 'failed';
  reason?: CaptainsReportDeliveryReason;
  /** The provider's message id (a `dry-run-` id means nothing was sent). Never logged. */
  messageId?: string;
  error?: string;
}

export interface CaptainsReportDeps {
  repo: RepoModule;
  now?: () => Date;
  /** Overridable for tests; defaults to the SES + Meta senders (dry-run without secrets). */
  sendNotice?: (n: ReportNotice) => Promise<NoticeResult[]>;
  linkSecret?: () => string;
  linkBase?: () => string;
  log?: (line: string) => void;
  /**
   * Told the report ids of every opening that got as far as the notices (pull hook and
   * retry alike), just before it returns or throws — the sync run tallies these for its ops
   * digest. Observation only: it never changes the outcome or the retry.
   */
  onOpenOutcome?: (o: { opened: string[]; notified: string[]; failed: string[] }) => void;
  /**
   * This invocation's wall-clock deadline (epoch ms, `Date.now()` based — not `now`). Checked
   * before each REPORTOPEN# marker and each NOTIFY# claim; what is left stays queued for the
   * next run. Unset = no deadline.
   */
  deadlineMs?: number;
  /** Sentry capture (default: the Lambda's Sentry); injectable for tests. */
  captureException?: (
    err: Error,
    ctx: { tags: Record<string, string>; extra: Record<string, unknown> },
  ) => void;
}

export interface OpenOutcome {
  skipped?:
    | 'import'
    | 'no-go-live'
    | 'before-go-live'
    | 'too-old'
    | 'no-fixture'
    | 'disabled'
    | 'abandoned';
  opened: string[];
  /** Reports whose notice actually reached someone (a channel sent). */
  notified: string[];
  /** Reports whose notice was not claimed because the deadline passed (marker must stay). */
  deferred?: string[];
}

type StoredFixture = Record<string, unknown> & {
  id: string;
  date?: string;
  home?: string;
  away?: string;
  venueOverride?: string;
  venueName?: string;
};

/** "Sun 20 Sep 2026" — the platform formatter, so every surface spells months the same. */
const fmtDay = (iso: string) => formatWeekdayDayYear(iso);

export function sideName(series: Series, teamId: string, club: Club | null): string {
  return (
    series.participants?.find((p) => p.teamId === teamId)?.name ?? club?.name ?? String(teamId)
  );
}

/** `smartclub:<tenant>:player:<naturalKey>` → naturalKey (only for THIS tenant). */
function playerNaturalKey(ref: string | null | undefined, tenant: string): string | null {
  if (!ref) return null;
  const prefix = `smartclub:${tenant}:player:`;
  if (!ref.startsWith(prefix)) return null;
  const key = ref.slice(prefix.length);
  return /^[A-Za-z0-9_-]{1,128}$/.test(key) ? key : null;
}

/**
 * The natural key behind medicoach's `captainRef` (contract §11.3). A v1 ref carries it; a v2 ref
 * (`v2.<kid>.<hex>`) is mapped through the people whose dual-write medicoach acknowledged under
 * that key. Medicoach's canonical ref for a smart club person is the v1 one (each person is first
 * pushed with both refs), so a v2 captainRef is not expected; when one comes this keeps the
 * captain rung working instead of skipping it. Null for anything else, or an unknown v2 key.
 */
export async function captainRefNaturalKey(
  repo: Pick<RepoModule, 'listPlayerSyncRefV2Acks'>,
  ref: string | null | undefined,
  tenant: string,
): Promise<string | null> {
  const v1 = playerNaturalKey(ref, tenant);
  if (v1) return v1;
  const prefix = `smartclub:${tenant}:player:`;
  if (!ref?.startsWith(prefix)) return null;
  const key = ref.slice(prefix.length);
  if (!SYNC_REF_V2_KEY_PATTERN.test(key)) return null;
  for (const [nk, ack] of await repo.listPlayerSyncRefV2Acks(tenant))
    if (ack.syncRefV2Key === key) return nk;
  return null;
}

export const hasContact = (c: { email?: string; cell?: string }) =>
  (!!c.email && EMAIL_RE.test(c.email)) || !!toE164(c.cell);

/** A ladder rung that answered with a player: the fresh contact plus the key (never logged). */
export interface CaptainLadderResult {
  kind: 'captain' | 'chair';
  rung: CaptainLadderRung;
  contact: { name: string; email?: string; cell?: string };
  /** The answering player's natural key (captain rungs only). Point-gets only; never stored. */
  naturalKey?: string;
}

/**
 * The captain ladder, per side: medicoach scorecard captain (`captainRef`) → the captain picked
 * on this fixture's SUBMITTED pre-match squad link (`squadCaptainKey`) → the team's designated
 * captain for the competition `scope` → its last known captain for that scope → the chair.
 * Every rung re-resolves the player FRESH (`resolvePlayerContact`: roster / veterans
 * affiliation, minor, no-contact, erasure ⇒ null) and a rejected rung falls through. A null
 * `scope` (its read failed) skips the two scoped rungs. Shared by the captain's report and the
 * squad-link recipient (which passes neither of the first two rungs).
 */
export async function resolveCaptainLadder(
  repo: RepoModule,
  tenant: string,
  club: Club,
  teamId: string,
  scope: string | null,
  opts: { captainRef?: string | null; squadCaptainKey?: string | null } = {},
): Promise<CaptainLadderResult> {
  const tryKey = async (naturalKey: string | null | undefined, rung: CaptainLadderRung) => {
    if (!naturalKey) return null;
    const contact = await resolvePlayerContact(repo, tenant, club.id, naturalKey);
    return contact ? { kind: 'captain' as const, rung, contact, naturalKey } : null;
  };
  const medicoach = await tryKey(
    await captainRefNaturalKey(repo, opts.captainRef, tenant),
    'medicoach',
  );
  if (medicoach) return medicoach;
  const squad = await tryKey(opts.squadCaptainKey, 'squad-link');
  if (squad) return squad;
  if (scope !== null) {
    const designated = await repo.getTeamCaptain(tenant, club.id, teamId, scope);
    const d = await tryKey(designated?.playerKey, 'designated');
    if (d) return d;
    const last = await repo.getTeamLastCaptain(tenant, club.id, teamId, scope);
    const l = await tryKey(last?.naturalKey, 'last-captain');
    if (l) return l;
  }
  return { kind: 'chair', rung: 'chair', contact: chairContactOf(club) };
}

const RUNG_RANK: Record<CaptainLadderRung, number> = {
  chair: 0,
  'last-captain': 1,
  designated: 2,
  'squad-link': 3,
  medicoach: 4,
};

/** The ladder rung a stored report was addressed from; null = never re-targeted. */
function currentRungOf(r: CaptainsReport): CaptainLadderRung | null {
  // A chair's "Send to captain" is an explicit human choice: never overridden.
  if (r.recipient.forwardedBy) return null;
  if (r.recipient.rung) return r.recipient.rung;
  // Rows opened before the ladder: a captain recipient could only come from medicoach.
  if (r.recipient.kind === 'captain') return 'medicoach';
  return r.recipient.kind === 'chair' ? 'chair' : null;
}

const normText = (v: string | undefined) => (v ?? '').trim().toLowerCase();
const samePerson = (
  a: { name: string; email?: string; cell?: string },
  b: { name: string; email?: string; cell?: string },
) =>
  normText(a.name) === normText(b.name) &&
  normText(a.email) === normText(b.email) &&
  (toE164(a.cell) ?? '') === (toE164(b.cell) ?? '');

/**
 * Re-target a still-PENDING auto report when a medicoach or squad-link captain now wins the
 * ladder: only to an equal or higher rung than the one it was addressed from, only to a
 * DIFFERENT person (same contact ⇒ no-op), never a forwarded or portal report. The re-address
 * rotates the memberId (the previous recipient's link — chair's included — stops working; a
 * kept chair link from an earlier forward is untouched), so the NOTIFY# audience is new and
 * the new captain is notified exactly once. Conditional on the memberId the caller read: a
 * concurrent change returns 'conflict' (nothing written or sent): the caller re-reads and
 * retries once. Returns the updated report, null (nothing to do) or 'conflict'.
 *
 * By design a re-target can rotate a chair's link out mid-fill (the chair was the recipient
 * and a captain now wins): the chair's draft link 410s; the portal still lets the chair file.
 * A squad RE-submission that flips the captain (A → B → A) re-targets and notifies each time —
 * bounded by human action (each flip is a captain's submit), not by a loop.
 */
async function retargetPendingReport(
  repo: RepoModule,
  tenant: string,
  existing: CaptainsReport,
  ladder: CaptainLadderResult,
  chair: { name: string; email?: string; cell?: string },
): Promise<CaptainsReport | null | 'conflict'> {
  if (existing.status !== 'pending' || existing.source !== 'auto') return null;
  if (ladder.kind !== 'captain' || (ladder.rung !== 'medicoach' && ladder.rung !== 'squad-link'))
    return null;
  const cur = currentRungOf(existing);
  if (cur === null || RUNG_RANK[ladder.rung] < RUNG_RANK[cur]) return null;
  const current =
    existing.recipient.kind === 'captain'
      ? { name: existing.recipient.name, ...existing.recipientContact }
      : chair;
  if (samePerson(current, ladder.contact)) return null;
  try {
    return await repo.readdressCaptainsReport(
      tenant,
      existing,
      {
        recipient: {
          kind: 'captain',
          memberId: randomUUID(),
          name: ladder.contact.name,
          rung: ladder.rung,
        },
        recipientContact: contactOnly(ladder.contact),
        captainName: ladder.contact.name,
      },
      { expectedMemberId: existing.recipient.memberId },
    );
  } catch (err) {
    if (err instanceof repo.CaptainsReportForwardConflict) return 'conflict';
    throw err;
  }
}

/**
 * `retargetPendingReport` with ONE bounded retry on a concurrent change (re-read, re-judge).
 * `report` is the freshest row read (null = gone or no longer pending/auto). A second
 * conflict is returned as 'conflict' for the caller to fail loudly (never notify off a stale
 * memberId).
 */
async function retargetWithRetry(
  repo: RepoModule,
  tenant: string,
  existing: CaptainsReport,
  ladder: CaptainLadderResult,
  chair: { name: string; email?: string; cell?: string },
): Promise<{ report: CaptainsReport | null; retargeted: boolean } | 'conflict'> {
  let cur: CaptainsReport | null = existing;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await retargetPendingReport(repo, tenant, cur, ladder, chair);
    if (res !== 'conflict')
      return res ? { report: res, retargeted: true } : { report: cur, retargeted: false };
    cur = await repo.getCaptainsReport(tenant, cur.seriesId, cur.fixtureId, cur.clubId);
    if (!cur || cur.status !== 'pending' || cur.source !== 'auto')
      return { report: null, retargeted: false };
  }
  return 'conflict';
}

/**
 * A squad-submit re-target whose notice did not go out (failed / deferred / conflict): queue a
 * REPORTOPEN# retry for the fixture (the existing retry drains it: the ladder re-runs, finds
 * the same captain, and the stored-recipient notify resends under the released claim) and tell
 * Sentry. Only possible when the fixture has a stored result (the retry re-reads it; without
 * one it would drop the marker) — otherwise Sentry alone. An existing marker is left as is (it
 * may carry the result's captain ref). No natural key is logged.
 */
async function queueRetargetRetry(
  deps: CaptainsReportDeps,
  tenant: string,
  report: Pick<CaptainsReport, 'id' | 'seriesId' | 'fixtureId' | 'fixtureRef'>,
  reason: string,
): Promise<void> {
  const { repo } = deps;
  const now = deps.now ?? (() => new Date());
  let queued = false;
  try {
    const stored = await repo.getFixtureResult(tenant, report.seriesId, report.fixtureId);
    const ref = report.fixtureRef ?? stored?.ref;
    if (stored && !stored.cleared && stored.recordedAt && ref) {
      const markers = await repo.listReportOpenMarkers(tenant);
      if (!markers.some((m) => m.ref === ref))
        await repo.putReportOpenMarker(tenant, {
          ref,
          seriesId: report.seriesId,
          fixtureId: report.fixtureId,
          recordedAt: stored.recordedAt,
          createdAt: now().toISOString(),
          attempts: 0,
        });
      queued = true;
    }
  } finally {
    const capture =
      deps.captureException ?? (await import('./instrument.js')).Sentry.captureException;
    capture(new Error(`captain's report re-target notice not delivered (${reason})`), {
      tags: { tenant, job: 'captains-report-retarget' },
      extra: { reportId: report.id, retryQueued: queued },
    });
  }
}

/**
 * After a squad-link SUBMIT: if the fixture side's captain's report is already open and still
 * pending, let the submitted captain take it over (`retargetPendingReport`; never over a
 * medicoach-sourced report). Gated like an opening: kill switch, series exclusion and the
 * series' notice window (shut ⇒ nothing now; a later result for the fixture re-runs the
 * ladder and re-targets then). Best-effort for the caller.
 */
export async function retargetReportForSquadCaptain(
  deps: CaptainsReportDeps,
  tenant: string,
  req: Pick<SquadRequest, 'seriesId' | 'fixtureId' | 'clubId' | 'teamId' | 'status' | 'selection'>,
): Promise<'retargeted' | 'none' | 'window-closed'> {
  const { repo } = deps;
  const now = deps.now ?? (() => new Date());
  const captainKey = req.status === 'submitted' ? req.selection?.captainKey : undefined;
  if (!captainKey) return 'none';
  const report = await repo.getCaptainsReport(tenant, req.seriesId, req.fixtureId, req.clubId);
  if (!report || report.status !== 'pending' || report.source !== 'auto') return 'none';
  // An abandoned match gets no notice (the result hook voids its pending reports).
  if (isAbandonedResult(await repo.getFixtureResult(tenant, req.seriesId, req.fixtureId)))
    return 'none';
  const config = await repo.getTenantConfig(tenant);
  if (!config || !captainsReportsEnabled(config)) return 'none';
  const series = await repo.getSeries(tenant, req.seriesId);
  if (!series || seriesExcludedFromCaptainsReports(config, series.name)) return 'none';
  const league = hasCaptainsReportLeagueOverrides(config)
    ? await noticeLeagueResolver(repo, tenant, config).forSeries(series)
    : undefined;
  if (!reportNoticeWindowOpenFor(now(), league)) return 'window-closed';
  const club = await repo.getClub(tenant, req.clubId);
  if (!club) return 'none';
  const chair = chairContactOf(club);
  const scope = await captainScopeOfSeries(repo, tenant, series).catch(() => null);
  const ladder = await resolveCaptainLadder(repo, tenant, club, req.teamId, scope, {
    squadCaptainKey: captainKey,
  });
  const res = await retargetWithRetry(repo, tenant, report, ladder, chair);
  if (res === 'conflict') {
    await queueRetargetRetry(deps, tenant, report, 'conflict');
    return 'none';
  }
  if (!res.retargeted || !res.report) return 'none';
  const sent = await notifyRecipient(deps, tenant, config, res.report, {
    contact: ladder.contact,
    ccChair: chair,
    purpose: 'opened',
  });
  if (sent !== 'sent' && sent !== 'undelivered' && sent !== 'already')
    await queueRetargetRetry(deps, tenant, res.report, sent);
  return 'retargeted';
}

/**
 * A club's player (by natural key) as a FRESH notify contact, or null: not on the club's
 * roster (veterans: through the VETAFFIL# record), a minor, or no usable email/cell. Shared by
 * the captain's report and the squad-link recipient ladder. The key is never logged.
 */
export async function resolvePlayerContact(
  repo: RepoModule,
  tenant: string,
  clubId: string,
  naturalKey: string,
): Promise<{ name: string; email?: string; cell?: string } | null> {
  let player = await repo.getPlayer(tenant, clubId, naturalKey);
  if (!player) {
    // A veterans side: the player's roster row lives at their PRIMARY club; the veterans club
    // holds only the VETAFFIL# pointer.
    const aff = await repo.getVeteransAffiliation(tenant, clubId, naturalKey);
    if (aff) player = await repo.getPlayer(tenant, aff.primaryClubId, naturalKey);
  }
  if (!player || player.isMinor) return null;
  const contact = {
    name: `${player.firstName ?? ''} ${player.lastName ?? ''}`.trim(),
    email: player.email?.trim(),
    cell: player.cell?.trim(),
  };
  return hasContact(contact) ? contact : null;
}

/**
 * Open the reports for a newly stored result. Idempotent per fixture + club: an existing
 * pending/submitted report is left alone (a void one is re-opened with a NEW recipient id, so
 * old links stay dead). Skipped for imported results, matches before the tenant's
 * `integrations.medicoach.goLiveDate` (unset ⇒ not live ⇒ skipped), and results whose link
 * would already have expired (`reportLinkExpiry`).
 */
export async function openCaptainReports(
  event: ResultEventLike,
  deps: CaptainsReportDeps,
): Promise<OpenOutcome> {
  const { repo } = deps;
  const { tenant, seriesId, fixtureId, result } = event;

  // An abandoned match: nothing opens, and every still-pending auto report of the fixture is
  // voided (its link dies, no reminder). Submitted reports are left exactly as they are — never
  // flagged. Checked first on purpose: before the import skip (an imported abandonment voids
  // too) and regardless of the kill switch / series exclusion (as the cleared-result hook).
  if (isAbandonedResult(result)) {
    for (const r of await repo.listCaptainsReportsForFixture(tenant, seriesId, fixtureId))
      if (r.status === 'pending' && r.source === 'auto')
        await repo.voidPendingCaptainsReport(tenant, r, ABANDONED_VOID_REASON);
    return { opened: [], notified: [], skipped: 'abandoned' };
  }

  if (result.source === 'import') return { opened: [], notified: [], skipped: 'import' };

  // A corrected result (same fixture, newer recordedAt): pending reports take the new
  // summary. Done before the go-live/age rules — they decide whether reports OPEN, not
  // whether an open one shows the right score. Nobody is notified again.
  for (const r of await repo.listCaptainsReportsForFixture(tenant, seriesId, fixtureId))
    if (r.status === 'pending' && (r.resultSummary ?? null) !== (result.summary ?? null))
      await repo.updatePendingCaptainsReportSummary(tenant, r, result.summary ?? null);

  return openReportsForFixture(event, deps);
}

/** What `openReportsForFixture` opens: a result event, or a match-day open with no result. */
export interface OpenReportsTarget {
  tenant: string;
  seriesId: string;
  fixtureId: string;
  /** The medicoach fixture ref; match-day opens have none (`fixtureRef` is then omitted). */
  ref?: string;
  /** null = no result yet: no summary, and no medicoach captain rung. */
  result: SyncResult | null;
  config: TenantConfig;
  /** When the result first arrived (a retry passes its marker's time); default now. */
  receivedAt?: Date;
  /** The stored series, when the caller already holds it (saves a read). */
  series?: Series;
  /** Open only these sides (default both). */
  sides?: ReadonlyArray<'home' | 'away'>;
}

/**
 * The result-optional core of `openCaptainReports` (no import skip, no summary correction).
 * Each side's recipient comes from `resolveCaptainLadder` (with `result: null` the medicoach
 * rung is empty, so the squad-link / designated / last captain or the chair answers). An
 * already-open PENDING auto report keeps its recipient unless a medicoach / squad-link captain
 * now wins the ladder over it (`retargetPendingReport`): then it is re-addressed and that
 * captain notified once. Otherwise a later result fills the summary in silently.
 */
export async function openReportsForFixture(
  target: OpenReportsTarget,
  deps: CaptainsReportDeps,
): Promise<OpenOutcome> {
  const { repo } = deps;
  const now = deps.now ?? (() => new Date());
  const out: OpenOutcome = { opened: [], notified: [] };
  const { tenant, seriesId, fixtureId, result, config } = target;

  // Kill switch: nothing opens (and the caller's REPORTOPEN# marker is then dropped, so a
  // later re-enable never floods old matches).
  if (!captainsReportsEnabled(config)) return { ...out, skipped: 'disabled' };

  const goLive = config.integrations?.medicoach?.goLiveDate;
  if (!goLive) return { ...out, skipped: 'no-go-live' };

  const series = target.series ?? (await repo.getSeries(tenant, seriesId));
  const fixture = (series?.fixtures as StoredFixture[] | undefined)?.find(
    (f) => f?.id === fixtureId,
  );
  // Per-series kill switch: same outcome as the tenant one (the marker is dropped).
  if (series && seriesExcludedFromCaptainsReports(config, series.name))
    return { ...out, skipped: 'disabled' };
  if (!series || !fixture?.date) return { ...out, skipped: 'no-fixture' };
  // An abandoned match never gets a report (match-day opener, backfill, resend, reset --send):
  // judged on the caller's result, else the stored one.
  const judged = result ?? (await repo.getFixtureResult(tenant, seriesId, fixtureId));
  if (isAbandonedResult(judged)) return { ...out, skipped: 'abandoned' };
  const matchDate = fixture.date;
  if (matchDate < goLive) return { ...out, skipped: 'before-go-live' };
  // Too old = the link would already be dead: its expiry (the later of match + 7 days and
  // result received + 3 days, end of that SAST day) has passed. A retry judges this on the
  // time the result first arrived, so a long-failing opening does not stretch the window.
  const receivedAtMs = (target.receivedAt ?? now()).getTime();
  const expiry = reportLinkExpiry(matchDate, receivedAtMs);
  if (expiry * 1000 <= now().getTime()) return { ...out, skipped: 'too-old' };

  const officials = await repo.getFixtureOfficials(tenant, seriesId, fixtureId);
  const umpiresSnapshot: AppointedUmpire[] = (officials?.umpires ?? []).map((u) => ({
    umpireId: u.umpireId,
    name: u.name,
  }));
  const byTeam = new Map((series.participants ?? []).map((p) => [p.teamId, p]));
  const clubs = new Map<string, Club | null>();
  const sides = (['home', 'away'] as const).map((side) => {
    const teamId = fixture[side];
    if (typeof teamId !== 'string' || !teamId || isSlotRef(teamId)) return null;
    return { side, teamId, clubId: byTeam.get(teamId)?.clubId ?? teamId };
  });
  for (const s of sides) if (s) clubs.set(s.clubId, await repo.getClub(tenant, s.clubId));
  // A series withholding its venue (ADR 0011) keeps it off the report: the link and the club
  // portal re-read the live series, so the reveal shows it later.
  const loadedClubs = new Map([...clubs].filter((e): e is [string, Club] => !!e[1]));
  const venue = isWithheld(series, 'venue')
    ? ''
    : (liveFixtureVenue(series, fixtureId, loadedClubs) ?? '');

  const nowIso = now().toISOString();
  const failedNotices: string[] = [];
  // The competition scope of this series' captain rows, once (null = its read failed: the
  // scoped rungs are skipped, the medicoach / squad-link rungs still answer).
  const scope = await captainScopeOfSeries(repo, tenant, series).catch(() => null);
  for (const s of sides) {
    if (!s) continue;
    // A side left out still names the opponent, so it is filtered here, not above.
    if (target.sides && !target.sides.includes(s.side)) continue;
    const club = clubs.get(s.clubId);
    if (!club) continue;
    const other = sides.find((x) => x && x.side !== s.side);
    const opponentName = other
      ? sideName(series, other.teamId, clubs.get(other.clubId) ?? null)
      : 'TBC';
    const chair = chairContactOf(club);
    // A side whose report is already SUBMITTED (or portal-filed) cannot change recipient: skip
    // the ladder reads (a VOID row still goes through — it is re-opened with a new recipient).
    const prior = await repo.getCaptainsReport(tenant, seriesId, fixtureId, club.id);
    if (prior && (prior.status === 'submitted' || prior.source !== 'auto')) continue;
    // A submitted (never a void / pending) squad link for THIS fixture and side.
    const squadReq = await repo.getSquadRequest(tenant, seriesId, fixtureId, s.teamId);
    const squadCaptainKey =
      squadReq?.status === 'submitted' ? (squadReq.selection?.captainKey ?? null) : null;
    const ladder = await resolveCaptainLadder(repo, tenant, club, s.teamId, scope, {
      captainRef: result && result.scoringSide === s.side ? result.captainRef : null,
      squadCaptainKey,
    });
    const captain =
      ladder.kind === 'captain' && ladder.naturalKey
        ? { ...ladder.contact, naturalKey: ladder.naturalKey }
        : null;
    if (captain && ladder.rung === 'medicoach' && scope !== null)
      // The team's last known captain (per TEAM and COMPETITION — a club's sides never share
      // it, even when one teamId plays several leagues), for the squad-link recipient ladder.
      // Written ONLY from the medicoach scorecard captain (never from a designation or from
      // itself). Natural key + name only; best-effort.
      await repo
        .putTeamLastCaptain(tenant, {
          clubId: club.id,
          teamId: s.teamId,
          scope,
          naturalKey: captain.naturalKey,
          name: captain.name,
          seenAt: nowIso,
        })
        .catch(() => {});
    const contact = captain ? contactOnlyNamed(captain) : chair;
    const recipient: CaptainsReportRecipient = {
      kind: captain ? 'captain' : 'chair',
      memberId: randomUUID(),
      name: contact.name,
      rung: captain ? ladder.rung : 'chair',
    };
    const report: CaptainsReport = {
      id: captainsReportId(seriesId, fixtureId, club.id),
      seriesId,
      fixtureId,
      clubId: club.id,
      status: 'pending',
      source: 'auto',
      ...(target.ref ? { fixtureRef: target.ref } : {}),
      matchDate,
      side: s.side,
      clubName: sideName(series, s.teamId, club),
      opponentName,
      competition: series.name ?? '',
      ...(venue ? { venue } : {}),
      resultSummary: result?.summary ?? null,
      umpiresSnapshot,
      recipient,
      captainName: captain?.name ?? '',
      umpires: [],
      general: '',
      linkExpiresAt: new Date(expiry * 1000).toISOString(),
      ...(captain ? { recipientContact: contactOnly(captain) } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    if (!(await repo.openCaptainsReportIfAbsent(tenant, report))) {
      // Already open. A retry (REPORTOPEN#) after a failed notify must still notify — the
      // NOTIFY# ledger claim makes this a no-op when the first send was already claimed.
      const read = await repo.getCaptainsReport(tenant, seriesId, fixtureId, club.id);
      if (!read || read.status !== 'pending' || read.source !== 'auto') continue;
      // A newly winning medicoach / squad-link captain takes over a still-pending report
      // (fresh memberId: the old link dies; new NOTIFY# audience: notified once). A concurrent
      // change is re-read and retried once; a second conflict fails this side (the REPORTOPEN#
      // marker stays) — never a notify off the stale memberId.
      const res = await retargetWithRetry(repo, tenant, read, ladder, chair);
      if (res === 'conflict') {
        failedNotices.push(read.id);
        continue;
      }
      if (!res.report) continue;
      const existing = res.report;
      const retargeted = res.retargeted ? existing : null;
      if (retargeted) {
        const sent = await notifyRecipient(deps, tenant, config, retargeted, {
          contact: ladder.contact,
          ccChair: chair,
          purpose: 'opened',
        });
        if (sent === 'sent') out.notified.push(retargeted.id);
        else if (sent === 'failed') failedNotices.push(retargeted.id);
        else if (sent === 'deferred') (out.deferred ??= []).push(retargeted.id);
        continue;
      }
      const toCaptain = existing.recipient.kind === 'captain';
      const captainContact = existing.recipientContact
        ? { name: existing.recipient.name, ...existing.recipientContact }
        : captain
          ? contactOnlyNamed(captain)
          : null;
      // No captain contact left (e.g. the captain was erased: report contact + marker ref both
      // scrubbed) → the chair gets the notice, as the chair, with the chair's wording.
      const reachCaptain = toCaptain && !!captainContact;
      const sent = await notifyRecipient(deps, tenant, config, existing, {
        contact: reachCaptain && captainContact ? captainContact : chair,
        ccChair: reachCaptain ? chair : null,
        purpose: existing.recipient.forwardedBy ? 'forwarded' : 'opened',
        recipientKind: reachCaptain ? 'captain' : 'chair',
      });
      if (sent === 'sent') out.notified.push(existing.id);
      else if (sent === 'failed') failedNotices.push(existing.id);
      else if (sent === 'deferred') (out.deferred ??= []).push(existing.id);
      continue;
    }
    out.opened.push(report.id);

    const sent = await notifyRecipient(deps, tenant, config, report, {
      contact,
      ccChair: captain ? chair : null,
      purpose: 'opened',
    });
    if (sent === 'sent') out.notified.push(report.id);
    else if (sent === 'failed') failedNotices.push(report.id);
    else if (sent === 'deferred') (out.deferred ??= []).push(report.id);
  }
  // A notice that reached nobody (every channel tried failed) released its ledger claim;
  // throwing keeps the REPORTOPEN# marker, so the next run re-sends it (bounded by
  // REPORT_OPEN_MAX_ATTEMPTS). Both sides were handled first, so one side's failure never
  // stops the other side's report from opening.
  deps.onOpenOutcome?.({ opened: out.opened, notified: out.notified, failed: failedNotices });
  if (failedNotices.length)
    throw new Error(`${NOTICE_FAILED_ERROR} (${failedNotices.length} report(s))`);
  return out;
}

// ───────────────────────── Opening reports on match day ─────────────────────────

/** How far back (days before today, SAST) the match-day opener looks by default. */
export const MATCH_DAY_LOOKBACK_DAYS = 1;

export interface MatchDayOpenSummary {
  /** Fixtures on the target dates that were walked (skips included). */
  fixtures: number;
  /** Reports opened. */
  opened: number;
  /** Reports whose notice reached someone (a channel sent). */
  notified: number;
  /** Reports whose notice failed on every channel, plus fixtures whose opening threw. */
  failed: number;
  /** Fixtures left for the next run (deadline) plus notices deferred by it. */
  deferred: number;
  /** Fixtures or sides passed over: undated, cancelled, already reported, unopenable. */
  skipped: number;
  /** The notice window (default 20:00) was shut: nothing was enumerated. */
  windowClosed?: true;
  /** The tenant's `captainsReports` kill switch is off: nothing was enumerated. */
  disabled?: true;
  /**
   * Fixtures of a `deferMatchDayNotices` league held back for their result (before the
   * Monday 18:00 fallback). Only present when a tenant league carries the override.
   */
  held?: number;
}

/** YYYY-MM-DD `days` before `date`. */
const daysBefore = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);

/**
 * Open the reports of every fixture PLAYED on the target dates (default today and the
 * MATCH_DAY_LOOKBACK_DAYS before it, SAST), result or not. Runs inside the 20:00 notice window
 * only. For a tenant with no league override, a shut window returns at once without reading
 * anything (`windowClosed`); with an override, the series are listed and each is judged against
 * its own league's window (`windowClosed` when none was open).
 *
 * A side that already has a report row of ANY status is left alone: `openCaptainsReportIfAbsent`
 * succeeds on a VOID row, so re-walking it would resurrect a report withdrawn by a cleared
 * result (fresh memberId ⇒ a fresh chair notice every evening). Void → reopen stays the result
 * path's. One exception: a pending auto report whose opening notice never went out and is not
 * settled (no notice recorded, or every channel failed) goes back through the core, whose
 * NOTIFY# claim makes a resend safe.
 *
 * Idempotency is open-if-absent + the NOTIFY# ledger; no marker of its own. A later result
 * fills the summary in (the corrected-summary loop) and notifies nobody again.
 *
 * Per-league timing (`League.captainsReport`): each series is walked only inside ITS league's
 * window. A `deferMatchDayNotices` league gets no card-less match-day open — its report opens
 * when the result lands — except as a bounded fallback: a fixture of the last
 * DEFERRED_FALLBACK_LOOKBACK_DAYS still without a stored result once the following Monday
 * 18:00 SAST has passed opens card-less anyway (scrape failed; an abandoned match has a stored
 * result, so it never opens). A tenant with
 * no league override takes exactly the old path.
 */
export async function openMatchDayReports(
  tenant: string,
  config: TenantConfig,
  deps: CaptainsReportDeps,
  opts?: { targetDates?: string[]; seriesIds?: string[] },
): Promise<MatchDayOpenSummary> {
  const { repo } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((line: string) => console.log(line));
  const sum: MatchDayOpenSummary = {
    fixtures: 0,
    opened: 0,
    notified: 0,
    failed: 0,
    deferred: 0,
    skipped: 0,
  };
  if (!captainsReportsEnabled(config)) return { ...sum, disabled: true };
  const perLeague = hasCaptainsReportLeagueOverrides(config);
  if (!perLeague && !reportNoticeWindowOpen(now())) return { ...sum, windowClosed: true };

  const today = tenantDate(now());
  const dates = new Set(
    opts?.targetDates ??
      Array.from({ length: MATCH_DAY_LOOKBACK_DAYS + 1 }, (_, i) => daysBefore(today, i)),
  );
  // A deferred league's fallback looks further back (its Monday 18:00 is up to a week out).
  const deferredDates = new Set(
    opts?.targetDates ??
      Array.from({ length: DEFERRED_FALLBACK_LOOKBACK_DAYS + 1 }, (_, i) => daysBefore(today, i)),
  );
  const onlySeries = opts?.seriesIds ? new Set(opts.seriesIds) : null;
  // One gsi1 query (no scans). Released + activated only — the projection's gate; reports
  // open from the STORED series (the core withholds the venue itself).
  const series = (await repo.listSeries(tenant)).filter(
    (s) =>
      (!onlySeries || onlySeries.has(s.id)) &&
      !seriesExcludedFromCaptainsReports(config, s.name) &&
      projectSeriesForClub(s, today) !== null,
  );
  // The core's own outcome hook belongs to the sync run's result tally; match-day counts are
  // kept apart (they are not result-driven).
  const { onOpenOutcome: _ignored, ...coreDeps } = deps;
  const leagueOf = noticeLeagueResolver(repo, tenant, config);
  let anyWindowOpen = !perLeague;
  if (perLeague) sum.held = 0;

  for (const s of series) {
    const league = perLeague ? await leagueOf.forSeries(s) : undefined;
    if (perLeague) {
      // Each series is walked only inside its own league's window.
      if (!reportNoticeWindowOpenFor(now(), league)) continue;
      anyWindowOpen = true;
    }
    const deferred = league?.captainsReport?.deferMatchDayNotices === true;
    const byTeam = new Map((s.participants ?? []).map((p) => [p.teamId, p]));
    for (const f of (s.fixtures as StoredFixture[] | undefined) ?? []) {
      if (!f?.id || !f.date || !(deferred ? deferredDates : dates).has(f.date)) continue;
      if (deferred) {
        // Held for the result (which opens the report itself) until the Monday 18:00
        // fallback; past it, only a fixture with no stored result opens card-less.
        if (now().getTime() < deferredFallbackAt(f.date)) {
          if (dates.has(f.date)) sum.held = (sum.held ?? 0) + 1;
          continue;
        }
        const stored = await repo.getFixtureResult(tenant, s.id, f.id);
        if (stored && !stored.cleared) continue;
      }
      sum.fixtures++;
      // Undated postponement keeps its old date + dateTbc; a rescheduled one keeps status
      // 'postponed' with the NEW date — so status 'postponed' alone is not a skip.
      if (f.dateTbc === true || f.status === 'cancelled') {
        sum.skipped++;
        continue;
      }
      if (pastDeadline(deps.deadlineMs)) {
        sum.deferred++;
        continue;
      }
      try {
        const existing = await repo.listCaptainsReportsForFixture(tenant, s.id, f.id);
        const sides = (['home', 'away'] as const).filter((side) => {
          const teamId = f[side];
          if (typeof teamId !== 'string' || !teamId || isSlotRef(teamId)) return false;
          const clubId = byTeam.get(teamId)?.clubId ?? teamId;
          const row = existing.find((r) => r.clubId === clubId);
          if (!row || noticeUnsettled(row)) return true;
          sum.skipped++;
          return false;
        });
        if (!sides.length) continue;
        let outcome = { opened: [] as string[], notified: [] as string[], failed: [] as string[] };
        try {
          const out = await openReportsForFixture(
            {
              tenant,
              seriesId: s.id,
              fixtureId: f.id,
              result: null,
              config,
              receivedAt: now(),
              series: s,
              sides,
            },
            { ...coreDeps, onOpenOutcome: (o) => (outcome = o) },
          );
          if (out.skipped) sum.skipped += sides.length;
          sum.deferred += out.deferred?.length ?? 0;
        } catch (err) {
          // A notice that failed on every channel released its claim; the next run resends.
          if (!outcome.failed.length) throw err;
        }
        sum.opened += outcome.opened.length;
        sum.notified += outcome.notified.length;
        sum.failed += outcome.failed.length;
      } catch (err) {
        sum.failed++;
        log(
          `[captains-report] ${tenant} ${s.id}/${f.id}: match-day open failed — ${
            err instanceof Error ? err.message : 'error'
          }`,
        );
      }
    }
  }
  if (!anyWindowOpen) return { ...sum, windowClosed: true };
  if (sum.opened + sum.notified + sum.failed + sum.deferred)
    log(
      `[captains-report] ${tenant}: match-day fixtures=${sum.fixtures} opened=${sum.opened} notified=${sum.notified} failed=${sum.failed} deferred=${sum.deferred} skipped=${sum.skipped}`,
    );
  return sum;
}

/**
 * A pending auto report whose opening notice may still go out: never notified, and no notice
 * recorded as settled (a 'skipped' delivery — no contact, dry run — completed its claim).
 */
export function noticeUnsettled(r: CaptainsReport): boolean {
  return (
    r.status === 'pending' &&
    r.source === 'auto' &&
    !r.notifiedAt &&
    !(r.deliveries ?? []).some((d) => d.status === 'skipped')
  );
}

/** A resolved captain without its natural key (the key never rides on a notice). */
const contactOnlyNamed = (c: { name: string; email?: string; cell?: string }) => ({
  name: c.name,
  ...(c.email ? { email: c.email } : {}),
  ...(c.cell ? { cell: c.cell } : {}),
});

export const contactOnly = (c: { email?: string; cell?: string }) => ({
  ...(c.email ? { email: c.email } : {}),
  ...(c.cell ? { cell: c.cell } : {}),
});

/** A result's outcome as a stored delivery: a dry-run "send" is recorded as not sent. */
export function deliveryOf(
  r: NoticeResult,
  purpose: CaptainsReportDelivery['purpose'],
  recipientKind: CaptainsReportDelivery['recipientKind'],
  at: string,
): CaptainsReportDelivery {
  const dry = r.status === 'sent' && !!r.messageId?.startsWith('dry-run-');
  const status = dry ? 'skipped' : r.status;
  const reason: CaptainsReportDeliveryReason | undefined = dry
    ? 'dry-run'
    : (r.reason ?? (r.status === 'failed' ? 'send-failed' : undefined));
  return {
    channel: r.channel,
    status,
    ...(reason ? { reason } : {}),
    at,
    ...(status === 'sent' && r.messageId ? { messageId: r.messageId } : {}),
    purpose,
    recipientKind,
  };
}

/**
 * Claim the NOTIFY# ledger row, send, and record the per-channel outcome on the report.
 *
 *  - 'already': the send was already claimed (a replay, a retried run) — nothing sent.
 *  - 'sent': at least one channel actually went out (`notifiedAt` is set).
 *  - 'undelivered': nothing went out but nothing failed either (no contact, dry run, no
 *    approved template) — recorded honestly, and never counted as notified.
 *  - 'failed': nothing went out and a channel FAILED. For the opening/forward audience
 *    (`recipient#<memberId>`) the claim is released so the REPORTOPEN# retry can send again;
 *    a reminder is best-effort and keeps its claim (at most one).
 *  - 'deferred': this invocation's deadline passed before the claim — nothing claimed or
 *    sent; the caller keeps the work queued for the next run.
 */
async function notifyRecipient(
  deps: CaptainsReportDeps,
  tenant: string,
  config: TenantConfig,
  report: CaptainsReport,
  opts: {
    contact: { name: string; email?: string; cell?: string };
    ccChair: { email?: string } | null;
    purpose: CaptainsReportDelivery['purpose'];
    forwardedBy?: string;
    /** Who is actually being reached, when it differs from the report's recipient kind. */
    recipientKind?: 'captain' | 'chair';
  },
): Promise<'sent' | 'undelivered' | 'already' | 'failed' | 'deferred'> {
  const { repo } = deps;
  const now = deps.now ?? (() => new Date());
  const { contact, ccChair, purpose } = opts;
  // Everything that can throw BEFORE a send is resolved before the ledger claim, so a
  // failure (e.g. the link secret unset) leaves the claim free for the REPORTOPEN# retry.
  const secret = (deps.linkSecret ?? captainsReportLinkSecret)();
  const base = (deps.linkBase ?? captainsReportLinkBase)();
  const { token, url } = reportLink(tenant, report, secret, base);
  // The ledger audience is per RECIPIENT (its random memberId), not per report: a report
  // voided by a cleared result and re-opened by a re-recorded one gets a new memberId (a new
  // link) and must be notified again, while a replay of the same opening never is. The one
  // reminder has its own audience.
  const reminder = purpose === 'reminder';
  const audience = `${reminder ? 'reminder' : 'recipient'}#${report.recipient.memberId}`;
  if (pastDeadline(deps.deadlineMs)) return 'deferred';
  if (!(await repo.claimCaptainsReportNotify(tenant, report.id, audience))) {
    await warnIfClaimStuck(deps, tenant, report, audience);
    return 'already';
  }
  const recipientKind: 'captain' | 'chair' =
    opts.recipientKind ?? (report.recipient.kind === 'captain' ? 'captain' : 'chair');
  const home = report.side === 'home' ? report.clubName : report.opponentName;
  const away = report.side === 'home' ? report.opponentName : report.clubName;
  const cc =
    ccChair?.email && EMAIL_RE.test(ccChair.email) && ccChair.email !== contact.email
      ? ccChair.email
      : undefined;
  const notice: ReportNotice = {
    tenant,
    reportId: report.id,
    purpose,
    recipientKind,
    to: contact,
    ...(cc ? { ccEmail: cc } : {}),
    clubName: report.clubName,
    matchLine: `${home} v ${away}`,
    matchDateText: fmtDay(report.matchDate),
    orgName: orgCopy(config).name,
    expiresText: fmtExpiry(reportExpirySeconds(report)),
    token,
    url,
    channels: hasFeature(config, 'whatsappInvites', true) ? ['email', 'whatsapp'] : ['email'],
    ...(reminder ? { reminder: true } : {}),
    ...(opts.forwardedBy ? { forwardedBy: opts.forwardedBy } : {}),
  };
  let results: NoticeResult[];
  if (!hasContact(contact)) {
    // Nobody to send to: say so on every channel instead of calling the providers.
    results = notice.channels.map((channel) => ({
      channel,
      status: 'skipped' as const,
      reason: 'no-contact' as const,
    }));
  } else {
    const send = deps.sendNotice ?? defaultSender;
    try {
      results = await send(notice);
    } catch (err) {
      results = notice.channels.map((channel) => ({
        channel,
        status: 'failed' as const,
        reason: 'send-failed' as const,
        error: err instanceof Error ? err.message : 'send failed',
      }));
    }
  }
  const at = now().toISOString();
  const deliveries = results.map((r) => deliveryOf(r, purpose, recipientKind, at));
  const delivered = deliveries.some((d) => d.status === 'sent');
  const failed = !delivered && deliveries.some((d) => d.status === 'failed');
  await repo.recordCaptainsReportDeliveries(tenant, report, deliveries, {
    ...(delivered ? { notifiedAt: at } : {}),
    // An all-failed reminder (e.g. `dead-link-base`) must not spend the report's one reminder:
    // no stamp, claim released below, so the next in-window run sends it.
    ...(reminder && !failed ? { reminderSentAt: at } : {}),
  });
  for (const d of deliveries)
    if (d.channel === 'whatsapp' && d.status === 'sent' && d.messageId)
      await repo.putWhatsAppMessageRef(d.messageId, {
        tenant,
        seriesId: report.seriesId,
        fixtureId: report.fixtureId,
        clubId: report.clubId,
      });
  if (failed) {
    await repo.releaseCaptainsReportNotify(tenant, report.id, audience);
    return 'failed';
  }
  await repo.completeCaptainsReportNotify(
    tenant,
    report.id,
    audience,
    results.map(({ channel, status, reason }) => ({
      channel,
      status,
      ...(reason ? { error: reason } : {}),
    })),
  );
  return delivered ? 'sent' : 'undelivered';
}

/**
 * A claim this run hit that is still `in_progress` after STUCK_CLAIM_MS means a send crashed
 * between claim and completion: tell Sentry (ids only). It is NEVER re-sent automatically.
 * One GetItem for a report this run touched — no scans. Never throws.
 */
async function warnIfClaimStuck(
  deps: CaptainsReportDeps,
  tenant: string,
  report: CaptainsReport,
  audience: string,
): Promise<void> {
  try {
    const row = await deps.repo.getCaptainsReportNotify(tenant, report.id, audience);
    if (!row || row.status !== 'in_progress' || !row.startedAt) return;
    const age = Date.now() - Date.parse(row.startedAt);
    if (!(age > STUCK_CLAIM_MS)) return;
    console.warn(
      `[captains-report] ${tenant} ${report.id}: notice claim stuck in_progress for ${Math.round(age / 60_000)} min (not resent)`,
    );
    const { Sentry } = await import('./instrument.js');
    Sentry.captureMessage("captain's report notice claim stuck in_progress", {
      level: 'warning',
      tags: { tenant, job: 'captains-report' },
      extra: { reportId: report.id, audience: audience.split('#')[0], startedAt: row.startedAt },
    });
  } catch {
    // Visibility only: never affects the send path.
  }
}

let defaultSender: (n: ReportNotice) => Promise<NoticeResult[]> = (n) => sendReportNotice(n);

/**
 * Replace the sender used when no `deps.sendNotice` is given (the HTTP routes, e.g. "Send to
 * captain"). For integration tests and local tooling only; `undefined` restores SES + Meta.
 */
export function setDefaultReportNoticeSender(
  fn: ((n: ReportNotice) => Promise<NoticeResult[]>) | undefined,
): void {
  defaultSender = fn ?? ((n) => sendReportNotice(n));
}

/**
 * The default sender: SES email (+ cc) and the `captains_report_due` WhatsApp template
 * (v2 copy, edited in place in Meta 4 Oct 2026). Each channel says why it was not
 * sent (`no-email`, `no-cell`, `template-pending`, `send-failed`); a dry-run send returns a
 * `dry-run-` message id, which the caller records as not sent.
 */
export async function sendReportNotice(
  n: ReportNotice,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NoticeResult[]> {
  // A prod notice must never carry a dead link: `captainsReportLinkBase()` silently falls back
  // to localhost when its env is unset (two real sends went out that way). Refuse loudly on
  // every channel, sending nothing. Other stages are unchanged (local dev links are fine).
  if (sstStage(env) === 'prod' && isLoopbackLinkHost(n.url)) {
    console.error(
      `[captains-report] ${n.tenant} ${n.reportId}: refusing prod notice — link base is ${new URL(n.url).origin}`,
    );
    return n.channels.map((channel) => ({
      channel,
      status: 'failed' as const,
      reason: 'dead-link-base' as const,
    }));
  }
  const { sendCaptainsReportDueEmail } = await import('./notify/email.js');
  const { sendCaptainsReportDueWhatsApp, WhatsAppTemplatePendingError } =
    await import('./notify/whatsapp.js');
  const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
  return Promise.all(
    n.channels.map(async (channel): Promise<NoticeResult> => {
      if (channel === 'email') {
        if (!n.to.email || !EMAIL_RE.test(n.to.email))
          return { channel, status: 'skipped', reason: 'no-email' };
        try {
          const { messageId } = await sendCaptainsReportDueEmail({
            to: n.to.email,
            ...(n.ccEmail ? { cc: n.ccEmail } : {}),
            recipientName: n.to.name,
            recipientKind: n.recipientKind,
            clubName: n.clubName,
            matchLine: n.matchLine,
            matchDateText: n.matchDateText,
            expiresText: n.expiresText,
            link: n.url,
            orgName: n.orgName,
            ...(n.reminder ? { reminder: true } : {}),
            ...(n.forwardedBy ? { forwardedBy: n.forwardedBy } : {}),
          });
          return { channel, status: 'sent', messageId };
        } catch (err) {
          return { channel, status: 'failed', reason: 'send-failed', error: errMessage(err) };
        }
      }
      const e164 = toE164(n.to.cell);
      if (!e164) return { channel, status: 'skipped', reason: 'no-cell' };
      try {
        const { messageId } = await sendCaptainsReportDueWhatsApp({
          to: e164,
          recipientName: n.to.name,
          clubName: n.clubName,
          orgName: n.orgName,
          match: `${n.matchLine} on ${n.matchDateText}`,
          token: n.token,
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
 * The puller's result hook: open reports. A failure is logged and RETHROWN — the puller
 * catches it (the sync run never fails on it) and keeps the REPORTOPEN# marker, so the next
 * run retries. Logs ids and counts only.
 */
export function captainsReportResultHook(deps: CaptainsReportDeps) {
  const log = deps.log ?? ((line: string) => console.log(line));
  return async (event: ResultEventLike): Promise<void | 'deferred'> => {
    try {
      const outcome = await openCaptainReports(event, deps);
      // The deadline passed before a notice was claimed: keep the marker for the next run.
      if (outcome.deferred?.length) return 'deferred';
      if (outcome.opened.length || outcome.skipped)
        log(
          `[captains-report] ${event.tenant} ${event.seriesId}/${event.fixtureId}: ` +
            (outcome.skipped
              ? `skipped (${outcome.skipped})`
              : `opened ${outcome.opened.length}, notified ${outcome.notified.length}`),
        );
    } catch (err) {
      console.error(
        `[captains-report] ${event.tenant} ${event.seriesId}/${event.fixtureId}: open failed — ${
          err instanceof Error ? err.name : 'error'
        } (will retry)`,
      );
      throw err;
    }
  };
}

/**
 * A stored result back in the wire shape the report opener reads. The result item carries no
 * player ref (POPIA); the captain's comes from the pending REPORTOPEN# marker.
 */
function syncResultOf(r: StoredFixtureResult, captainRef: string | null): SyncResult {
  return {
    homeScore: r.homeScore ?? null,
    awayScore: r.awayScore ?? null,
    summary: r.summary ?? null,
    winner: r.winner ?? null,
    method: (r.method as SyncResult['method']) ?? null,
    noResult: r.noResult === true,
    source: r.resultSource ?? 'manual',
    recordedAt: r.recordedAt!,
    scoringSide: r.scoringSide ?? null,
    captainRef,
    medicoachMatchUrl: r.medicoachMatchUrl ?? null,
  };
}

export interface ReportRetrySummary {
  retried: number;
  done: number;
  failed: number;
  gaveUp: number;
  /** Markers left queued: the 20:00 window is closed, or the run's deadline passed. */
  deferred: number;
}

/**
 * Retry every pending REPORTOPEN# marker for a tenant (each cron run and "Sync now"). The
 * marker's result is re-read from its FIXRESULT# item, so the usual rules apply unchanged
 * (import source, goLiveDate, the link window — judged on when the result first arrived). A marker whose result is gone, cleared, or
 * older than the one it was written for (the store never happened) is simply dropped.
 * After REPORT_OPEN_MAX_ATTEMPTS failures the marker is dropped and Sentry told.
 */
export async function retryPendingReportOpens(
  tenant: string,
  deps: CaptainsReportDeps,
  /** The tenant config when the caller already holds it (saves a read); else read here. */
  opts?: { config?: TenantConfig | null },
): Promise<ReportRetrySummary> {
  const { repo } = deps;
  const now = deps.now ?? (() => new Date());
  const out: ReportRetrySummary = { retried: 0, done: 0, failed: 0, gaveUp: 0, deferred: 0 };
  let markers = await repo.listReportOpenMarkers(tenant);
  if (!markers.length) return out;
  // Before 20:00 SAST nothing is sent: every marker stays queued, untouched (a deferral is
  // never an attempt — it must not count toward REPORT_OPEN_MAX_ATTEMPTS). A league with its
  // own `noticeFromHour` is judged per marker: a mixed batch drains only the open leagues.
  const config = opts?.config !== undefined ? opts.config : await repo.getTenantConfig(tenant);
  if (config && !captainsReportsEnabled(config)) {
    // Kill switch (checked first, whole-tenant): the queued openings are dropped (never sent
    // later in a burst).
    for (const m of markers) await repo.deleteReportOpenMarker(tenant, m.ref);
    return out;
  }
  // Per-series kill switch: an excluded series' markers are dropped the same way, before any
  // window/deadline deferral (so re-enabling it never bursts a backlog).
  const excluded = seriesExclusionResolver(repo, tenant, config);
  const kept: typeof markers = [];
  for (const m of markers) {
    if (await excluded(m.seriesId)) await repo.deleteReportOpenMarker(tenant, m.ref);
    else kept.push(m);
  }
  if (kept.length !== markers.length) markers = kept;
  if (!markers.length) return out;
  const perLeague = hasCaptainsReportLeagueOverrides(config);
  if (!perLeague && !reportNoticeWindowOpen(now())) return { ...out, deferred: markers.length };
  const leagueOf = noticeLeagueResolver(repo, tenant, config);
  for (const [i, m] of markers.entries()) {
    if (pastDeadline(deps.deadlineMs)) {
      out.deferred += markers.length - i;
      break;
    }
    if (perLeague && !reportNoticeWindowOpenFor(now(), await leagueOf.forSeriesId(m.seriesId))) {
      out.deferred++;
      continue;
    }
    const stored = await repo.getFixtureResult(tenant, m.seriesId, m.fixtureId);
    if (
      !config ||
      !stored ||
      stored.cleared ||
      !stored.recordedAt ||
      Date.parse(stored.recordedAt) < Date.parse(m.recordedAt)
    ) {
      await repo.deleteReportOpenMarker(tenant, m.ref);
      continue;
    }
    out.retried++;
    try {
      const outcome = await openCaptainReports(
        {
          tenant,
          seriesId: m.seriesId,
          fixtureId: m.fixtureId,
          ref: m.ref,
          result: syncResultOf(stored, m.captainRef ?? null),
          config,
          receivedAt: new Date(m.createdAt),
        },
        deps,
      );
      if (outcome.deferred?.length) {
        out.deferred++; // deadline hit mid-opening: the marker stays for the next run
        continue;
      }
      await repo.deleteReportOpenMarker(tenant, m.ref);
      out.done++;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'report open failed';
      const attempts = await repo.markReportOpenFailed(tenant, m.ref, message, now().toISOString());
      // 0 = the marker was already gone (a concurrent run finished it): nothing to give up on.
      if (attempts === 0) continue;
      if (attempts >= REPORT_OPEN_MAX_ATTEMPTS) {
        out.gaveUp++;
        await repo.deleteReportOpenMarker(tenant, m.ref);
        console.error(
          `[captains-report] ${tenant} ${m.seriesId}/${m.fixtureId}: gave up after ${attempts} attempts`,
        );
        const { Sentry } = await import('./instrument.js');
        Sentry.captureException(
          new Error(`captain's reports could not be opened after ${attempts} attempts`),
          {
            tags: { tenant, job: 'captains-report' },
            extra: { seriesId: m.seriesId, fixtureId: m.fixtureId, lastError: message },
          },
        );
      } else out.failed++;
    }
  }
  return out;
}

/** The puller's cleared-result hook: void pending reports, flag submitted ones. */
export function captainsReportClearedHook(deps: CaptainsReportDeps) {
  return async (event: { tenant: string; seriesId: string; fixtureId: string }) => {
    const reports = await deps.repo.listCaptainsReportsForFixture(
      event.tenant,
      event.seriesId,
      event.fixtureId,
    );
    for (const r of reports)
      await deps.repo.voidOrFlagCaptainsReport(event.tenant, r, 'result cleared in medicoach');
  };
}

/** Exported for the link route: a link-safe report lookup. */
export async function loadLinkedReport(
  repo: RepoModule,
  token: string,
  nowMs: number,
  secret: string,
): Promise<
  | {
      ok: true;
      tenant: string;
      report: CaptainsReport;
      memberId: string;
      isChairLink: boolean;
      /**
       * The TOKEN's expiry (epoch seconds). The token is the capability: access and submit
       * gate on it alone, and the link page shows it. The stored `linkExpiresAt` only drives
       * when notices/reminders stop, so a re-signed (extended) link outlives it.
       */
      tokenExpiresAt: number;
    }
  | { ok: false; status: 404 | 410; error: string }
> {
  const check = verifyReportLinkToken(
    token,
    secret,
    nowMs,
    verifyingKeyring('capreport'),
    await legacyRefusedAfterMs(
      'capreport',
      typeof repo.getLinkLegacyConfig === 'function' ? repo.getLinkLegacyConfig : undefined,
    ),
  );
  if (!check.ok)
    return check.reason === 'expired'
      ? {
          ok: false,
          status: 410,
          error:
            'This link has expired. Your club chair can still file the report from the club portal.',
        }
      : { ok: false, status: 404, error: 'not found' };
  const { t: tenant, r: reportId, m: memberId, e: tokenExpiresAt } = check.payload;
  const key = parseCaptainsReportId(reportId);
  if (!key) return { ok: false, status: 404, error: 'not found' };
  const report = await repo.getCaptainsReport(tenant, key.seriesId, key.fixtureId, key.clubId);
  if (!report) return { ok: false, status: 404, error: 'not found' };
  if (report.status === 'submitted')
    return { ok: false, status: 410, error: 'this report has already been submitted' };
  // The current recipient's link, or — after "Send to captain" — the chair's kept link.
  const isCurrent = report.recipient.memberId === memberId;
  const isKeptChairLink = !!report.chairMemberId && report.chairMemberId === memberId;
  if (report.status === 'void' || (!isCurrent && !isKeptChairLink))
    return { ok: false, status: 410, error: 'this link is no longer valid' };
  const isChairLink = isKeptChairLink || (isCurrent && report.recipient.kind === 'chair');
  return { ok: true, tenant, report, memberId, isChairLink, tokenExpiresAt };
}

// ───────────────────────── "Send to captain" ─────────────────────────

/** A refused report action, with the HTTP status the route answers. */
export class ReportFlowError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 429,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ReportFlowError';
  }
}

/**
 * An opaque, report-scoped handle for a forward candidate: HMAC(link secret, tenant | report |
 * roster key). The roster key is a hashed ID number, so it never leaves the server.
 */
export function forwardCandidateId(
  secret: string,
  tenant: string,
  reportId: string,
  naturalKey: string,
): string {
  return createHmac('sha256', secret)
    .update(`capreport-forward.v1|${tenant}|${reportId}|${naturalKey}`)
    .digest('base64url')
    .slice(0, 22);
}

interface ForwardCandidate {
  id: string;
  name: string;
  contact: { name: string; email?: string; cell?: string };
}

/**
 * Who a chair may send a report to: the club's OWN registered players (active roster rows),
 * never minors, and only those with an email or a cell on file. Names only leave the server.
 */
export async function forwardCandidates(
  repo: RepoModule,
  tenant: string,
  report: CaptainsReport,
  secret: string,
): Promise<ForwardCandidate[]> {
  return (await forwardCandidatesWithKeys(repo, tenant, report, secret)).map(
    ({ naturalKey: _nk, ...c }) => c,
  );
}

/** {@link forwardCandidates} plus each player's natural key — server-only, never served. */
async function forwardCandidatesWithKeys(
  repo: RepoModule,
  tenant: string,
  report: CaptainsReport,
  secret: string,
): Promise<Array<ForwardCandidate & { naturalKey: string }>> {
  // Served to the chair's link: through the one canary-safe roster read.
  const players = await rosterForCaller(
    'captains-report-forward',
    await repo.listPlayers(tenant, report.clubId),
    { tenant },
  );
  return players
    .filter((p) => (p.status ?? 'active') === 'active' && !p.isMinor)
    .map((p) => {
      const contact = {
        name: `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim(),
        email: p.email?.trim() || undefined,
        cell: p.cell?.trim() || undefined,
      };
      return {
        id: forwardCandidateId(secret, tenant, report.id, p.naturalKey),
        contact,
        naturalKey: p.naturalKey,
      };
    })
    .filter((c) => c.contact.name && hasContact(c.contact))
    .map((c) => ({ id: c.id, name: c.contact.name, contact: c.contact, naturalKey: c.naturalKey }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The chair sends a PENDING report on to the match captain: a new link (new memberId) for the
 * picked player, the recipient re-pointed (`kind: 'captain'`, `forwardedBy`), and the captain
 * notified (the chair cc'd by email). The chair's own link keeps working until the report is
 * submitted — first submit wins. At most MAX_FORWARDS per report.
 */
export async function forwardReport(
  deps: CaptainsReportDeps,
  input: {
    tenant: string;
    report: CaptainsReport;
    candidateId: string;
    via: 'link' | 'portal';
    /** Filled with the picked player's natural key (server-only: the audit trail's `ref`). */
    out?: { recipientKey?: string };
  },
): Promise<CaptainsReport> {
  const { repo } = deps;
  const now = deps.now ?? (() => new Date());
  const { tenant, report, via } = input;
  if (report.status !== 'pending')
    throw new ReportFlowError(409, "captain's report already submitted", 'report_closed');
  if ((report.forwardCount ?? 0) >= MAX_FORWARDS)
    throw new ReportFlowError(
      429,
      `this report has already been sent on ${MAX_FORWARDS} times`,
      'forward_limit',
    );
  const secret = (deps.linkSecret ?? captainsReportLinkSecret)();
  const picked = (await forwardCandidatesWithKeys(repo, tenant, report, secret)).find(
    (c) => c.id === input.candidateId,
  );
  if (!picked) throw new ReportFlowError(404, 'that player cannot be sent the report');
  if (input.out) input.out.recipientKey = picked.naturalKey;
  const [club, config] = await Promise.all([
    repo.getClub(tenant, report.clubId),
    repo.getTenantConfig(tenant),
  ]);
  if (!club || !config) throw new ReportFlowError(404, 'report not found');
  const chair = chairContactOf(club);
  const byName = chair.name || club.name;
  const chairMemberId =
    report.chairMemberId ??
    (report.recipient.kind === 'chair' ? report.recipient.memberId : undefined);
  let updated: CaptainsReport;
  try {
    updated = await repo.forwardCaptainsReport(
      tenant,
      report,
      {
        recipient: {
          kind: 'captain',
          memberId: randomUUID(),
          name: picked.name,
          forwardedBy: { name: byName, via, at: now().toISOString() },
        },
        ...(chairMemberId ? { chairMemberId } : {}),
        recipientContact: contactOnly(picked.contact),
        captainName: report.captainName || picked.name,
      },
      { expectedMemberId: report.recipient.memberId, maxForwards: MAX_FORWARDS },
    );
  } catch (err) {
    if (!(err instanceof repo.CaptainsReportForwardConflict)) throw err;
    const fresh = await repo.getCaptainsReport(
      tenant,
      report.seriesId,
      report.fixtureId,
      report.clubId,
    );
    if (!fresh || fresh.status !== 'pending')
      throw new ReportFlowError(409, "captain's report already submitted", 'report_closed');
    if ((fresh.forwardCount ?? 0) >= MAX_FORWARDS)
      throw new ReportFlowError(429, `this report has already been sent on ${MAX_FORWARDS} times`);
    throw new ReportFlowError(409, 'the report changed meanwhile — try again');
  }
  await notifyRecipient(deps, tenant, config, updated, {
    contact: picked.contact,
    ccChair: chair,
    purpose: 'forwarded',
    forwardedBy: byName,
  });
  return (
    (await repo.getCaptainsReport(tenant, report.seriesId, report.fixtureId, report.clubId)) ??
    updated
  );
}

// ───────────────────────── The one reminder ─────────────────────────

export interface ReminderSummary {
  /** Pending reports inside the reminder window that had not been reminded yet. */
  due: number;
  /** Reminders that reached someone. */
  sent: number;
  /** Reminders recorded but not delivered (no contact, dry run, every channel failed). */
  undelivered: number;
  /** Due reminders held back: before 20:00 SAST, or the run's deadline passed. */
  deferred?: number;
}

/**
 * Remind the current recipient of every PENDING report whose link expires within
 * REMINDER_LEAD_DAYS — once, at most (NOTIFY# audience `reminder#<memberId>`), on the same
 * channels with the same link. Runs in the 15-minute sync run (sync-enabled tenants only),
 * from 20:00 SAST only (REPORT_NOTICE_HOUR).
 * A captain recipient is reached through the contact stored when the report was addressed
 * to them; a chair through the club's current chair contact.
 */
export async function sendReportReminders(
  tenant: string,
  deps: CaptainsReportDeps,
  /** The tenant config when the caller already holds it (saves a read); else read here. */
  opts?: { config?: TenantConfig | null },
): Promise<ReminderSummary> {
  const { repo } = deps;
  const now = deps.now ?? (() => new Date());
  const out: ReminderSummary = { due: 0, sent: 0, undelivered: 0 };
  // Reminders follow the 20:00 SAST rule too: before it nothing is read or sent, and due
  // reminders stay due (the window runs to midnight, so none is lost to the gate alone).
  // A league with its own `noticeFromHour` is judged per report.
  const defaultOpen = reportNoticeWindowOpen(now());
  let config: TenantConfig | null | undefined = opts?.config;
  if (!defaultOpen) {
    if (config === undefined) config = await repo.getTenantConfig(tenant);
    if (!hasCaptainsReportLeagueOverrides(config)) return out;
  }
  const nowMs = now().getTime();
  const due = (await repo.listCaptainsReports(tenant)).filter((r) => {
    if (r.status !== 'pending' || r.reminderSentAt) return false;
    if (r.recipient.kind !== 'captain' && r.recipient.kind !== 'chair') return false;
    const exp = reportExpirySeconds(r) * 1000;
    return nowMs < exp && nowMs >= exp - REMINDER_LEAD_DAYS * DAY_MS;
  });
  if (!due.length) return out;
  if (config === undefined) config = await repo.getTenantConfig(tenant);
  if (!config || !captainsReportsEnabled(config)) return out;
  const perLeague = hasCaptainsReportLeagueOverrides(config);
  const leagueOf = noticeLeagueResolver(repo, tenant, config);
  const excluded = seriesExclusionResolver(repo, tenant, config);
  const clubs = new Map<string, Club | null>();
  for (const r of due) {
    // Per-series kill switch: an excluded series gets no reminders.
    if (await excluded(r.seriesId)) continue;
    // Not yet this report's league's hour: it stays due for a later run.
    if (perLeague && !reportNoticeWindowOpenFor(now(), await leagueOf.forSeriesId(r.seriesId)))
      continue;
    // The match was abandoned: no reminder, and the row is voided (self-heal for a pending
    // report the result hook's void never reached — a gave-up marker, a run interleave).
    if (isAbandonedResult(await repo.getFixtureResult(tenant, r.seriesId, r.fixtureId))) {
      if (r.source === 'auto')
        await repo.voidPendingCaptainsReport(tenant, r, ABANDONED_VOID_REASON);
      continue;
    }
    if (!clubs.has(r.clubId)) clubs.set(r.clubId, await repo.getClub(tenant, r.clubId));
    const club = clubs.get(r.clubId);
    if (!club) continue;
    const chair = chairContactOf(club);
    const toCaptain = r.recipient.kind === 'captain';
    if (toCaptain && !r.recipientContact) continue; // opened before contacts were kept
    out.due++;
    const contact = toCaptain ? { name: r.recipient.name, ...r.recipientContact } : chair;
    const sent = await notifyRecipient(deps, tenant, config, r, {
      contact,
      ccChair: toCaptain ? chair : null,
      purpose: 'reminder',
    });
    if (sent === 'deferred') {
      out.deferred = (out.deferred ?? 0) + 1;
      continue;
    }
    if (sent === 'sent') out.sent++;
    else if (sent !== 'already') out.undelivered++;
  }
  return out;
}

// ───────────────────────── Scorecard confirmation ─────────────────────────

/** A correction request is capped at this many characters. */
export const SCORECARD_FEEDBACK_MAX = 2000;

/**
 * The card version an answer (confirm OR correction) was given against, stored as the entry's
 * `confirmedAgainstFetchedAt`. The page echoes the `scorecardFetchedAt` it rendered; that echo
 * is client-supplied, so it is trusted only as a plausible PAST value no later than the card
 * stored now — a forged future echo would otherwise defeat every later stale check. Anything
 * else (later than the stored card, in the future, or no echo) falls back to the stored
 * card's `fetchedAt`. No available card stored ⇒ undefined (the stale check then uses
 * `submittedAt`). Returned in `toISOString()` form so DynamoDB's string compare stays sound.
 */
export function answeredAgainstFetchedAt(
  echo: string | undefined,
  card: { available: boolean; fetchedAt?: string } | null,
  now: Date,
): string | undefined {
  const stored = card?.available && card.fetchedAt ? card.fetchedAt : undefined;
  if (!stored) return undefined;
  if (echo === undefined) return stored;
  const ms = Date.parse(echo);
  if (!Number.isFinite(ms) || ms > Date.parse(stored) || ms > now.getTime()) return stored;
  return new Date(ms).toISOString();
}

// ───────────────────────── Scorecard correction → operators ─────────────────────────

export interface ScorecardCorrectionNotice {
  to: string;
  tenantName: string;
  clubName: string;
  ref: string;
  fixtureLine: string;
  feedback: string;
  consoleLink?: string;
}

let defaultCorrectionSender: (
  n: ScorecardCorrectionNotice,
) => Promise<{ messageId: string }> = async (n) =>
  (await import('./notify/email.js')).sendScorecardCorrectionEmail(n);

/** The operator-email sender for correction requests. Tests/local only; `undefined` restores. */
export function setDefaultScorecardCorrectionSender(
  fn: ((n: ScorecardCorrectionNotice) => Promise<{ messageId: string }>) | undefined,
): void {
  defaultCorrectionSender =
    fn ?? (async (n) => (await import('./notify/email.js')).sendScorecardCorrectionEmail(n));
}

/**
 * Email every platform operator about a scorecard correction request, plus the tenant's
 * `extraRecipients` (TenantConfig.scorecardCorrectionRecipients) — lower-cased and deduped
 * against the operators. Extras get the notice WITHOUT `consoleLink` (they can't open the
 * operator console). Best-effort: the caller never fails the submit on it; failures are counted
 * and logged per address (no address, no feedback).
 */
export async function notifyOperatorsOfCorrection(
  deps: {
    repo: Pick<RepoModule, 'listOperators'>;
    send?: (n: ScorecardCorrectionNotice) => Promise<{ messageId: string }>;
    log?: (line: string) => void;
  },
  input: Omit<ScorecardCorrectionNotice, 'to'>,
  extraRecipients: readonly string[] = [],
): Promise<{ sent: number; failed: number }> {
  const { listOperatorEmails } = await import('./notify/operator-emails.js');
  const log = deps.log ?? ((l: string) => console.warn(l));
  const send = deps.send ?? defaultCorrectionSender;
  const out = { sent: 0, failed: 0 };
  const operators = await listOperatorEmails({ repo: deps.repo });
  const seen = new Set(operators);
  const extras: string[] = [];
  for (const raw of extraRecipients) {
    const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!email || seen.has(email)) continue;
    seen.add(email);
    extras.push(email);
  }
  const { consoleLink: _link, ...withoutConsole } = input;
  const recipients = [
    ...operators.map((to) => ({ to, notice: { ...input, to }, kind: 'an operator' })),
    ...extras.map((to) => ({ to, notice: { ...withoutConsole, to }, kind: 'a tenant recipient' })),
  ];
  for (const { notice, kind } of recipients) {
    try {
      await send(notice);
      out.sent++;
    } catch (err) {
      out.failed++;
      log(
        `[scorecard-correction] correction notice ${input.ref}: ${kind} email failed — ${
          err instanceof Error ? err.name : 'error'
        }`,
      );
    }
  }
  return out;
}

/**
 * A submitted scorecard answer, stamped by the server: `againstFetchedAt` is the card version
 * answered against, from the client's echo clamped by {@link answeredAgainstFetchedAt} (an
 * echo later than the stored card or in the future, or no echo ⇒ the stored card's
 * `fetchedAt`). An echo OLDER than the stored card means the captain answered a card that has
 * since been replaced, so the answer is stored `stale` straight away. No available card ⇒ no
 * `againstFetchedAt` (the answer is kept as given). `stale` from the client never survives.
 */
export function stampScorecardAnswer(
  answer: CaptainsReportScorecardAnswer,
  card: Pick<StoredFixtureScorecard, 'available' | 'fetchedAt'> | null,
  now: Date,
): CaptainsReportScorecardAnswer {
  const { againstFetchedAt: echo, stale: _s, ...rest } = answer;
  const against = answeredAgainstFetchedAt(echo, card, now);
  if (!against) return rest;
  const stale = !!card?.available && Date.parse(against) < Date.parse(card.fetchedAt);
  return { ...rest, againstFetchedAt: against, ...(stale ? { stale: true as const } : {}) };
}

/** A draft's scorecard answer: as given, without the submission-only stamps. */
export function draftScorecardAnswer(
  answer: CaptainsReportScorecardAnswer | undefined,
): CaptainsReportScorecardAnswer | undefined {
  if (!answer) return undefined;
  const { againstFetchedAt: _a, stale: _s, ...rest } = answer;
  return rest;
}

/** The match scorecard a report's form shows, and what to show when there is none. */
export interface ScorecardContext {
  /** An AVAILABLE stored card only; `fetchedAt` is echoed back with the answer. */
  scorecard?: { matchState?: string; innings: InningsScorecardWire[]; fetchedAt: string };
  /** The headline result — only a recorded result that was not cleared. */
  result?: {
    homeScore: string | null;
    awayScore: string | null;
    summary?: string;
    winner?: 'home' | 'away' | 'tie' | 'none';
  };
  /** Medicoach's own match page (http(s) only). */
  medicoachMatchUrl?: string;
  /**
   * A MANUAL result with no available card (CSA's published card could not be used): why
   * there is no scorecard, plus the scoring site's page when the result carries one. Never
   * present alongside an available card.
   */
  scorecardAbsentNote?: { text: string; url?: string };
}

/**
 * The scorecard-absent note's copy. CSA-flavoured only when the result points at a scored match
 * (a `medicoachMatchId` or a match url — the CSA scrape path); otherwise the general sentence,
 * which asserts nothing about CSA. "View it on the scoring site." is rendered as the link, and
 * only when a url exists.
 */
export const SCORECARD_ABSENT_NOTE_CSA_TEXT =
  "CSA's published scorecard for this match could not be used.";
export const SCORECARD_ABSENT_NOTE_GENERAL_TEXT = 'No scorecard is available for this match.';

/**
 * Whether a manual, card-less result gets the note (and which copy). Never for a no-result
 * (abandoned / washout: `noResult` or `winner: 'none'`) — there is no card to explain.
 */
function scorecardAbsentNoteFor(
  live: StoredFixtureResult,
  card: StoredFixtureScorecard | null | undefined,
): ScorecardContext['scorecardAbsentNote'] {
  if (live.resultSource !== 'manual' || card?.available) return undefined;
  if (live.noResult || live.winner === 'none') return undefined;
  const url = httpUrlOrNull(live.medicoachMatchUrl);
  const csa = !!live.medicoachMatchId || !!url;
  return {
    text: csa ? SCORECARD_ABSENT_NOTE_CSA_TEXT : SCORECARD_ABSENT_NOTE_GENERAL_TEXT,
    ...(url ? { url } : {}),
  };
}

/**
 * A stored innings as the report's form shows it: the card alone. Medicoach scorecard v2's
 * deliveries (`balls`, up to 350 KB a card), per-over runs and dot counts are for operator
 * scouting; the form shows none of them, so they stay off the payload.
 */
export function formInnings(i: InningsScorecardWire): InningsScorecardWire {
  const { balls: _balls, perOver: _perOver, ...rest } = i;
  return {
    ...rest,
    batters: (rest.batters ?? []).map(({ dots: _dots, ...b }) => b),
    bowlers: (rest.bowlers ?? []).map(({ dots: _dots, ...b }) => b),
  };
}

/**
 * The scorecard context for ONE report's detail view (the `/r/` link and the portal's report
 * route — never lists): two GetItems, or one when the caller already holds the card
 * (`preloaded.card`, `null` meaning "fetched, none stored"). Empty for an unlisted match (it
 * has no fixture).
 */
export async function attachScorecardContext(
  repo: Pick<RepoModule, 'getFixtureScorecard' | 'getFixtureResult'>,
  tenant: string,
  report: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'source'>,
  preloaded?: { card: StoredFixtureScorecard | null },
): Promise<ScorecardContext> {
  if (report.seriesId === UNLISTED_SERIES_ID || report.source === 'manual-unlisted') return {};
  const [card, res] = await Promise.all([
    preloaded
      ? preloaded.card
      : repo.getFixtureScorecard(tenant, report.seriesId, report.fixtureId),
    repo.getFixtureResult(tenant, report.seriesId, report.fixtureId),
  ]);
  const live = res && !res.cleared && res.recordedAt ? res : null;
  const url = live
    ? httpUrlOrNull(live.medicoachMatchUrl)
    : card?.sourceUrl
      ? httpUrlOrNull(card.sourceUrl)
      : null;
  const absentNote = live ? scorecardAbsentNoteFor(live, card) : undefined;
  return {
    ...(card?.available
      ? {
          scorecard: {
            ...(card.matchState !== undefined ? { matchState: card.matchState } : {}),
            innings: (card.innings ?? []).map(formInnings),
            fetchedAt: card.fetchedAt,
          },
        }
      : {}),
    ...(live
      ? {
          result: {
            homeScore: live.homeScore ?? null,
            awayScore: live.awayScore ?? null,
            ...(live.summary ? { summary: live.summary } : {}),
            ...(live.winner ? { winner: live.winner } : {}),
          },
        }
      : {}),
    ...(url ? { medicoachMatchUrl: url } : {}),
    ...(absentNote ? { scorecardAbsentNote: absentNote } : {}),
  };
}

/** "Umzinto CC v African Warriors (Premier T20), Sun 4 Oct 2026" — home side first. */
export function reportFixtureLine(
  r: Pick<CaptainsReport, 'side' | 'clubName' | 'opponentName' | 'competition' | 'matchDate'>,
): string {
  const home = r.side === 'home' ? r.clubName : r.opponentName;
  const away = r.side === 'home' ? r.opponentName : r.clubName;
  return (
    `${home} v ${away}` +
    (r.competition ? ` (${r.competition})` : '') +
    `, ${formatWeekdayDayYear(r.matchDate)}`
  );
}

// ───────────────────────── Operator console ─────────────────────────

/** The console's window: `days` back from the tenant's today (default 14, capped at 60). */
export const CONSOLE_DAYS_DEFAULT = 14;
export const CONSOLE_DAYS_MAX = 60;
/** At most this many fixture rows per response (newest first); `truncated` says when cut. */
export const CONSOLE_ROW_CAP = 500;

export const CONSOLE_STATUSES = [
  'all',
  'pending',
  'confirmed',
  'correction',
  'stale',
  'not-asked',
] as const;
export type ConsoleStatusFilter = (typeof CONSOLE_STATUSES)[number];

/**
 * One side's scorecard state:
 * - `n/a` — no available card for the match (nothing to confirm against);
 * - `pending` — the report is still open and a card is there to answer;
 * - `not-asked` — the report closed (submitted / void) without an answer while a card exists
 *   (incl. reports submitted before the card arrived, and pre-pivot submissions);
 * - `confirmed` / `correction` — the SUBMITTED answer;
 * - `stale` — a submitted answer against a card that has since changed, or whose result was
 *   withdrawn (the report is `flagged`, or no available card is left) — wins over both.
 * A draft answer on an open report does not count — only a submitted one does.
 */
export type ScorecardConsoleStatus =
  | 'n/a'
  | 'pending'
  | 'not-asked'
  | 'confirmed'
  | 'correction'
  | 'stale';

export interface ScorecardConsoleCell {
  reportId: string;
  /** `CR-YYYY-NNNN` — only once submitted. */
  reportRef?: string;
  clubId: string;
  clubName: string;
  reportStatus: CaptainsReport['status'];
  scorecardStatus: ScorecardConsoleStatus;
  /** The submitted answer behind a `stale` status. */
  answeredAction?: CaptainsReportScorecardAnswer['action'];
  /** A submitted correction's text. */
  feedback?: string;
  submittedAt?: string;
}

export interface ScorecardConsoleRow {
  seriesId: string;
  fixtureId: string;
  matchDate: string;
  competition: string;
  homeTeamName: string;
  awayTeamName: string;
  home?: ScorecardConsoleCell;
  away?: ScorecardConsoleCell;
}

export interface ScorecardConsoleTenant {
  tenant: string;
  tenantName: string;
  rows: ScorecardConsoleRow[];
}

export interface ScorecardConsolePayload {
  days: number;
  status: ConsoleStatusFilter;
  /** The one tenant the response is scoped to (`?tenant=`), when it is. */
  tenant?: string;
  /** The first match date in the window (YYYY-MM-DD, tenant time). */
  since: string;
  /** Fixture rows matching the filter before the cap. */
  total: number;
  truncated: boolean;
  /**
   * Rows per status filter in the window and tenant scope, BEFORE the status filter and the
   * cap — so every chip can show its count whichever one is active. `all` = every row.
   */
  counts: Record<ConsoleStatusFilter, number>;
  /** Every tenant on the platform (id + display name, by name), for the client picker. */
  tenantOptions: Array<{ tenant: string; tenantName: string }>;
  tenants: ScorecardConsoleTenant[];
}

export function scorecardConsoleStatus(
  r: Pick<CaptainsReport, 'status' | 'scorecard' | 'flagged'>,
  cardAvailable: boolean,
): ScorecardConsoleStatus {
  if (r.status === 'submitted' && r.scorecard) {
    // A cleared result (report flagged, card gone) leaves the answer about nothing current.
    return r.scorecard.stale || r.flagged || !cardAvailable ? 'stale' : r.scorecard.action;
  }
  if (!cardAvailable) return 'n/a';
  return r.status === 'pending' ? 'pending' : 'not-asked';
}

export function scorecardConsoleCell(
  r: CaptainsReport,
  cardAvailable: boolean,
): ScorecardConsoleCell {
  const scorecardStatus = scorecardConsoleStatus(r, cardAvailable);
  const answered = r.status === 'submitted' ? r.scorecard : undefined;
  return {
    reportId: r.id,
    ...(r.ref ? { reportRef: r.ref } : {}),
    clubId: r.clubId,
    clubName: r.clubName,
    reportStatus: r.status,
    scorecardStatus,
    ...(scorecardStatus === 'stale' && answered ? { answeredAction: answered.action } : {}),
    ...(answered?.action === 'correction' && answered.feedback
      ? { feedback: answered.feedback }
      : {}),
    ...(r.submittedAt ? { submittedAt: r.submittedAt } : {}),
  };
}

/** The first match date a `days` window covers, in tenant time. */
export function consoleSince(days: number, now: Date): string {
  return tenantDate(new Date(now.getTime() - days * 24 * 3600 * 1000));
}

/**
 * One tenant's reports → fixture rows pairing both sides (home / away), newest first. Pairs
 * what it is given: the caller ({@link loadScorecardConsole}) has already dropped reports
 * outside the window and unlisted matches (no fixture, never a card).
 */
export function pairScorecardConsoleRows(
  reports: CaptainsReport[],
  cards: Map<string, { available: boolean }>,
): ScorecardConsoleRow[] {
  const rows = new Map<string, ScorecardConsoleRow>();
  for (const r of reports) {
    const key = `${r.seriesId}#${r.fixtureId}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        seriesId: r.seriesId,
        fixtureId: r.fixtureId,
        matchDate: r.matchDate,
        competition: r.competition,
        homeTeamName: r.side === 'home' ? r.clubName : r.opponentName,
        awayTeamName: r.side === 'home' ? r.opponentName : r.clubName,
      };
      rows.set(key, row);
    }
    row[r.side] = scorecardConsoleCell(r, cards.get(key)?.available === true);
  }
  return [...rows.values()].sort(
    (a, b) =>
      b.matchDate.localeCompare(a.matchDate) ||
      `${a.seriesId}#${a.fixtureId}`.localeCompare(`${b.seriesId}#${b.fixtureId}`),
  );
}

/** A row matches a status filter when EITHER side has that status. */
export function consoleRowMatches(row: ScorecardConsoleRow, status: ConsoleStatusFilter) {
  if (status === 'all') return true;
  return row.home?.scorecardStatus === status || row.away?.scorecardStatus === status;
}

/**
 * Cross-tenant scorecard status of captains reports, for the operator console. Tenants are
 * read one at a time (one CAPREPORT Query each — the partition is not date-keyed, so the
 * window is applied here); scorecards via a projected BatchGet over the window's fixtures.
 * `tenant` scopes the read to that one tenant (the caller has checked it exists). Per-status
 * counts are taken before the status filter; rows are capped at `rowCap` across tenants,
 * newest match first.
 */
export async function loadScorecardConsole(
  repo: Pick<RepoModule, 'listTenants' | 'listCaptainsReports' | 'getFixtureScorecardAvailability'>,
  opts: {
    days: number;
    status: ConsoleStatusFilter;
    now: Date;
    tenant?: string;
    rowCap?: number;
  },
): Promise<ScorecardConsolePayload> {
  const since = consoleSince(opts.days, opts.now);
  const rowCap = opts.rowCap ?? CONSOLE_ROW_CAP;
  const counts = Object.fromEntries(CONSOLE_STATUSES.map((s) => [s, 0])) as Record<
    ConsoleStatusFilter,
    number
  >;
  const configs = await repo.listTenants();
  const tenantOptions = configs
    .map((cfg) => ({ tenant: cfg.tenant, tenantName: orgCopy(cfg).name }))
    .sort((a, b) => a.tenantName.localeCompare(b.tenantName));
  const all: Array<{ tenant: string; tenantName: string; row: ScorecardConsoleRow }> = [];
  for (const cfg of configs) {
    if (opts.tenant && cfg.tenant !== opts.tenant) continue;
    const reports = (await repo.listCaptainsReports(cfg.tenant)).filter(
      (r) =>
        r.matchDate >= since && r.seriesId !== UNLISTED_SERIES_ID && r.source !== 'manual-unlisted',
    );
    if (!reports.length) continue;
    const cards = await repo.getFixtureScorecardAvailability(
      cfg.tenant,
      reports.map((r) => ({ seriesId: r.seriesId, fixtureId: r.fixtureId })),
    );
    const tenantName = orgCopy(cfg).name;
    for (const row of pairScorecardConsoleRows(reports, cards)) {
      for (const s of CONSOLE_STATUSES) if (consoleRowMatches(row, s)) counts[s]++;
      if (consoleRowMatches(row, opts.status)) all.push({ tenant: cfg.tenant, tenantName, row });
    }
  }
  all.sort(
    (a, b) =>
      b.row.matchDate.localeCompare(a.row.matchDate) || a.tenantName.localeCompare(b.tenantName),
  );
  const kept = all.slice(0, rowCap);
  const byTenant = new Map<string, ScorecardConsoleTenant>();
  for (const { tenant, tenantName, row } of kept) {
    let t = byTenant.get(tenant);
    if (!t) byTenant.set(tenant, (t = { tenant, tenantName, rows: [] }));
    t.rows.push(row);
  }
  return {
    days: opts.days,
    status: opts.status,
    ...(opts.tenant ? { tenant: opts.tenant } : {}),
    since,
    total: all.length,
    truncated: all.length > kept.length,
    counts,
    tenantOptions,
    tenants: [...byTenant.values()].sort((a, b) => a.tenantName.localeCompare(b.tenantName)),
  };
}
