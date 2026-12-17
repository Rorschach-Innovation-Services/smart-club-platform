/**
 * Weekend results posts (plan "Weekend Results Posts", Task 5): gathers a tenant's synced data
 * for one weekend and hands it to the engine's pure `buildWeekendPosts`. Read-only — nothing
 * is stored. Used by `GET /admin/result-posts` and (later) by the sync's change check, so the
 * loading lives here rather than in the route.
 *
 * Data: every series and season run (league mapping and logs need the whole season), every
 * current result and confirmation, the tenant's leagues (order, labels, points) and venues,
 * and scorecards for the window's fixtures only (one GetItem each, at most 8 in flight).
 *
 * Change tracking (Task 10): the helpers at the bottom compute a download's watch window and
 * the live "changed since download" diff; the routes store only the engine's fingerprint
 * (RESULTPOSTS#<from>, repo.putResultPostsDownload), never the posts or any image.
 */
import { isSlotRef } from '../../engine/src/formats.js';
import { buildWeekendPosts, type WeekendPosts } from '../../engine/src/resultPosts.js';
import {
  diffPosts,
  isPostsFingerprint,
  type PostChange,
} from '../../engine/src/resultPostsDiff.js';
import { paginationForTemplate } from '../../engine/src/resultPostTemplates.js';
import { HttpError } from './auth.js';
import type {
  ResultPostsEdits,
  ResultPostsSlideOverride,
  ResultPostsWatch,
  Series,
  StoredFixtureScorecard,
  TenantConfig,
} from './types.js';

type RepoModule = typeof import('./repo.js');

export interface ResultPostsDeps {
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
  >;
  /** The tenant config when the caller already read it (saves a read). */
  config?: TenantConfig | null;
  now?: () => Date;
}

/** Longest window `from`–`to` may span, in days (inclusive of both ends: 14 ⇒ 15 dates). */
export const RESULT_POSTS_MAX_SPAN_DAYS = 14;
/** Scorecard reads in flight at once. */
export const RESULT_POSTS_SCORECARD_CONCURRENCY = 8;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const isRealDate = (d: string) =>
  ISO_DATE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/**
 * The `from`/`to` query: both real YYYY-MM-DD dates, `from` ≤ `to`, at most
 * RESULT_POSTS_MAX_SPAN_DAYS apart. 400 `rp-validation` with a plain message otherwise.
 */
export function parseResultPostsWindow(
  from: string | undefined,
  to: string | undefined,
): { from: string; to: string } {
  const bad = (message: string) => new HttpError(400, message, { code: 'rp-validation' });
  if (!from || !to) throw bad('Choose a weekend: both a first and a last day are needed.');
  if (!isRealDate(from) || !isRealDate(to))
    throw bad('The weekend’s days must be real dates (YYYY-MM-DD).');
  if (from > to) throw bad('The weekend’s first day must not be after its last day.');
  const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (span > RESULT_POSTS_MAX_SPAN_DAYS)
    throw bad(`Choose at most ${RESULT_POSTS_MAX_SPAN_DAYS} days at a time.`);
  return { from, to };
}

type WindowFixture = { id?: string; date?: string; home?: string; away?: string; status?: string };

/** The series' fixtures played in the window between real sides (what the engine shows). */
function windowFixturePairs(series: Series[], from: string, to: string) {
  const pairs: Array<{ seriesId: string; fixtureId: string }> = [];
  for (const s of series)
    for (const f of (s.fixtures ?? []) as WindowFixture[])
      if (
        f?.id &&
        f.date &&
        f.date >= from &&
        f.date <= to &&
        f.status !== 'cancelled' &&
        f.home &&
        f.away &&
        !isSlotRef(f.home) &&
        !isSlotRef(f.away)
      )
        pairs.push({ seriesId: String(s.id), fixtureId: f.id });
  return pairs;
}

/** Map with at most `limit` promises in flight; keeps input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** A tenant's whole-season data behind any weekend's posts (everything but the scorecards). */
export interface TenantPostsData {
  series: Series[];
  runs: Awaited<ReturnType<RepoModule['listSeasonRuns']>>;
  results: Awaited<ReturnType<RepoModule['listFixtureResults']>>;
  confirmations: Awaited<ReturnType<RepoModule['listResultConfirmations']>>;
  venues: Awaited<ReturnType<RepoModule['listVenues']>>;
  clubs: Awaited<ReturnType<RepoModule['listClubs']>>;
  config: TenantConfig | null;
}

/**
 * Read the tenant data every weekend's posts are built from, once: the change check builds
 * several weekends from one read (`loadWeekendPosts`'s `data`). Throws only on a repo failure.
 */
export async function loadTenantPostsData(
  tenant: string,
  deps: Pick<ResultPostsDeps, 'repo' | 'config'>,
): Promise<TenantPostsData> {
  const { repo } = deps;
  const [series, runs, results, confirmations, venues, clubs, config] = await Promise.all([
    repo.listSeries(tenant),
    repo.listSeasonRuns(tenant),
    repo.listFixtureResults(tenant),
    repo.listResultConfirmations(tenant),
    repo.listVenues(tenant),
    repo.listClubs(tenant),
    deps.config !== undefined ? deps.config : repo.getTenantConfig(tenant),
  ]);
  return { series, runs, results, confirmations, venues, clubs, config };
}

/**
 * Build one weekend's posts for `tenant` from its stored data (`data` when the caller already
 * read it with `loadTenantPostsData`; the window's scorecards are always read). The window must
 * already be validated (`parseResultPostsWindow`). Throws only on a repo failure.
 */
export async function loadWeekendPosts(
  tenant: string,
  from: string,
  to: string,
  deps: ResultPostsDeps & { data?: TenantPostsData },
): Promise<WeekendPosts> {
  const { repo } = deps;
  const { series, runs, results, confirmations, venues, clubs, config } =
    deps.data ?? (await loadTenantPostsData(tenant, deps));
  const cards = await mapLimit(
    windowFixturePairs(series, from, to),
    RESULT_POSTS_SCORECARD_CONCURRENCY,
    (p) => repo.getFixtureScorecard(tenant, p.seriesId, p.fixtureId),
  );
  return buildWeekendPosts({
    from,
    to,
    series,
    seasonRuns: runs,
    results,
    confirmations,
    scorecards: cards.filter((c): c is StoredFixtureScorecard => !!c),
    leagues: config?.leagues ?? [],
    venues: venues.map((v) => ({ id: v.id, name: v.name })),
    // Legacy series without `participants` name their sides by club id.
    teamNames: Object.fromEntries(clubs.map((c) => [c.id, c.name])),
    now: (deps.now?.() ?? new Date()).toISOString(),
    // The tenant's template decides how slides are paginated (and so their stable ids).
    options: paginationForTemplate(config?.resultPosts?.template),
  });
}

/* ───────────────────── Change tracking (after download) ───────────────────── */

/** Days after a weekend's last day that its downloaded posts are watched for changes. */
export const RESULT_POSTS_WATCH_DAYS = 7;

/**
 * When a weekend stops being watched: `to` + 7 days at 23:59 SAST (UTC+2, no DST), i.e.
 * 21:59:59.999Z that day. Always computed on the server, never taken from a client.
 */
export function resultPostsWatchUntil(to: string): string {
  const d = new Date(`${to}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + RESULT_POSTS_WATCH_DAYS);
  return `${d.toISOString().slice(0, 10)}T21:59:59.999Z`;
}

/** `GET /admin/result-posts` → `sinceDownload`: the live diff against the latest download. */
export interface ResultPostsSinceDownload {
  downloadedAt: string;
  by: { name?: string; email?: string };
  changes: PostChange[];
  affectedSlides: string[];
  signature: string;
  watchUntil: string;
  /** `now > watchUntil`: the weekend is no longer watched (posts considered out). */
  final: boolean;
  /** An admin marked exactly these changes as handled. */
  handled: boolean;
}

/**
 * The live diff between a weekend's stored download fingerprint and freshly built posts. Null
 * when nothing was downloaded for this window (a watch for the same `from` but another `to`
 * fingerprinted different slides, so it doesn't count) or the stored fingerprint is unreadable.
 */
export function sinceDownloadOf(
  watch: ResultPostsWatch | null,
  posts: WeekendPosts,
  now: Date,
): ResultPostsSinceDownload | null {
  if (!watch || watch.to !== posts.to) return null;
  if (!isPostsFingerprint(watch.fingerprint)) {
    console.warn('result-posts: stored fingerprint failed validation', { from: watch.from });
    return null;
  }
  const diff = diffPosts(watch.fingerprint, posts);
  const { sub: _sub, ...by } = watch.downloadedBy;
  return {
    downloadedAt: watch.downloadedAt,
    by,
    changes: diff.changes,
    affectedSlides: diff.affectedSlides,
    signature: diff.signature,
    watchUntil: watch.watchUntil,
    final: now.toISOString() > watch.watchUntil,
    handled: diff.changes.length > 0 && watch.handledSignature === diff.signature,
  };
}

/* ───────────────────── Shared slide edits (RESULTPOSTEDITS#) ───────────────────── */

/** Longest hand-written slide headline, in characters. */
export const RESULT_POSTS_TITLE_MAX = 80;
/** Longest hand-written highlight line, in characters. */
export const RESULT_POSTS_HIGHLIGHT_MAX = 240;
/** Most slides one weekend's edits may name (orphans included). */
export const RESULT_POSTS_MAX_EDITED_SLIDES = 400;
/**
 * Largest serialised size of one weekend's edits (UTF-8 bytes of the overrides' JSON): keeps
 * the RESULTPOSTEDITS# item well under DynamoDB's 400 KB item limit (400 slides of 80 + 240
 * four-byte characters would not fit).
 */
export const RESULT_POSTS_EDITS_MAX_BYTES = 300 * 1024;

/**
 * A stable slide id as the engine makes it: `kind:league:group:page`, e.g.
 * `results:premier:group-1:2`, `roundup:all:all:1`. Each part is plain (no spaces, colons or
 * control characters); the whole id is at most 200 characters.
 */
const SLIDE_ID = /^[a-z][a-z-]{0,30}:[^\s:]{1,80}:[^\s:]{1,80}:\d{1,4}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// A highlight may run over lines; nothing else that's invisible.
// eslint-disable-next-line no-control-regex
const CONTROL_BUT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

const editBad = (message: string) => new HttpError(400, message, { code: 'rp-validation' });

/** Is `id` shaped like a stable slide id? */
export function isSlideId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 200 && SLIDE_ID.test(id);
}

/** One validated text field of a patch: a string (trimmed; empty ⇒ automatic) or null. */
function patchText(
  value: unknown,
  label: string,
  max: number,
  control: RegExp,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string')
    throw editBad(`The ${label} must be text, or null to go back to the automatic one.`);
  const text = value.trim();
  if (!text) return null;
  if ([...text].length > max) throw editBad(`The ${label} can be at most ${max} characters.`);
  if (control.test(text)) throw editBad(`The ${label} has characters that can't be shown.`);
  return text;
}

/**
 * Apply one slide's patch (`{ hidden?, title?, highlight? }`; null or empty text ⇒ back to
 * automatic, `hidden: false` ⇒ shown) to a weekend's overrides and return the new overrides.
 * A slide left with no edit is dropped. Throws 400 `rp-validation` with a plain message for a
 * bad slide id, an unknown or ill-typed field, text over its limit, or more than
 * RESULT_POSTS_MAX_EDITED_SLIDES edited slides or RESULT_POSTS_EDITS_MAX_BYTES of edits. Other
 * slides' entries (orphans included) are kept as they are.
 */
export function applySlidePatch(
  overrides: Record<string, ResultPostsSlideOverride>,
  slideId: unknown,
  patch: unknown,
): Record<string, ResultPostsSlideOverride> {
  if (!isSlideId(slideId))
    throw editBad('That slide is not recognised. Reload the page and try again.');
  if (!patch || typeof patch !== 'object' || Array.isArray(patch))
    throw editBad('Send the change as { hidden, title, highlight }.');
  const p = patch as Record<string, unknown>;
  const unknownKey = Object.keys(p).find((k) => !['hidden', 'title', 'highlight'].includes(k));
  if (unknownKey) throw editBad(`"${unknownKey.slice(0, 40)}" can't be edited on a slide.`);
  if (p.hidden !== undefined && typeof p.hidden !== 'boolean')
    throw editBad('Hidden must be true or false.');
  const title = patchText(p.title, 'headline', RESULT_POSTS_TITLE_MAX, CONTROL);
  const highlight = patchText(
    p.highlight,
    'highlight',
    RESULT_POSTS_HIGHLIGHT_MAX,
    CONTROL_BUT_NEWLINE,
  );
  if (p.hidden === undefined && title === undefined && highlight === undefined)
    throw editBad('Nothing to change: send hidden, title or highlight.');

  const next: ResultPostsSlideOverride = { ...(overrides[slideId] ?? {}) };
  if (p.hidden === true) next.hidden = true;
  else if (p.hidden === false) delete next.hidden;
  if (title === null) delete next.title;
  else if (title !== undefined) next.title = title;
  if (highlight === null) delete next.highlight;
  else if (highlight !== undefined) next.highlight = highlight;

  const out = { ...overrides };
  if (Object.keys(next).length) out[slideId] = next;
  else delete out[slideId];
  if (Object.keys(out).length > RESULT_POSTS_MAX_EDITED_SLIDES && !(slideId in overrides))
    throw editBad(
      `At most ${RESULT_POSTS_MAX_EDITED_SLIDES} slides can be edited for one weekend. Undo some edits first.`,
    );
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > RESULT_POSTS_EDITS_MAX_BYTES)
    throw editBad(
      'Too many edits for one weekend: shorten some headlines or highlights, or undo some edits first.',
    );
  return out;
}

/** The `edits` the GET and PUT answer with (the stored item without its key fields). */
export interface ResultPostsEditsView {
  overrides: Record<string, ResultPostsSlideOverride>;
  updatedAt: string;
  updatedBy: { name?: string; email?: string };
  rev: number;
}

/** The client view of a weekend's stored edits (the editor's sub is not exposed), or null. */
export function editsView(edits: ResultPostsEdits | null): ResultPostsEditsView | null {
  if (!edits) return null;
  const { sub: _sub, ...by } = edits.updatedBy;
  return { overrides: edits.overrides, updatedAt: edits.updatedAt, updatedBy: by, rev: edits.rev };
}
