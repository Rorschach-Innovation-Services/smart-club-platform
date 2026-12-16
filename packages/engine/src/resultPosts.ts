/**
 * Weekend results posts: the model behind the union's social-media carousel (results with
 * BAT/BOWL lines, logs with bonus points, a round-up and top performances). Pure: no repo,
 * no clock, no I/O — the API gathers the data, templates only draw.
 *
 * Inputs mirror the API's stored shapes (StoredFixtureResult, ResultConfirmation,
 * StoredFixtureScorecard — packages/api/src/types.ts) without importing them: only the fields
 * read here are declared, so the API passes its rows straight in.
 *
 * Rules (plan "Design → Data rules"):
 *   - League: `series.leagueKey`, else its season run's `leagueKey`; none ⇒ the "Other"
 *     section (key OTHER_LEAGUE_KEY) and an `unmapped-league` warning. Knockout series get
 *     results only, never a log.
 *   - Cards list the side that batted first first. Innings map to sides by the result's scores,
 *     then by name (performers.ts); unmatched ⇒ BAT/BOWL null (TBC) and a warning. An innings
 *     whose total disagrees with the result gives no BAT/BOWL lines either (TBC + warning).
 *   - Margin: from the result's summary ("won by 63 runs"), else computed.
 *   - A forfeit (`method: 'forfeit'`) wasn't played: no BAT/BOWL, margin, bonus, scorecard or
 *     overs checks. A result with no winner isn't a decision: no BAT/BOWL, no highlights, and a
 *     `no-winner` warning (the log ignores it too).
 *   - All out: "131/10" or "131 all out". The card also shows a score without wickets as all
 *     out when its agreeing scorecard innings is 10 down, but that is display only: the log,
 *     NRR and the card's bonus count only what the score says, so they agree with the in-app
 *     table whichever weekend is posted, and `all-out-not-in-score` asks for the score to be
 *     fixed. Otherwise a score short of the quota with no wickets raises `all-out-unknown`.
 *   - Venue: `venueOverride`, then `venueName`, then the venue registry, then the home ground.
 *   - Logs are as at the `to` date, with `resolvePoints` (bonus points when configured).
 *   - Slides: round-up, top performances, then per league in config order its results
 *     (≤ cardsPerSlide cards, one group per slide) and logs (≤ logGroupsPerSlide groups and
 *     ≤ logRowsPerSlide rows; a bigger group is split). Leagues with no fixture that weekend
 *     are skipped. Slide ids are stable: `kind:league:group:page`; group keys come from the
 *     group label, and labels shared by two series of a league (weekend or not) are suffixed
 *     with the series id.
 */
import { isSlotRef } from './formats.js';
import {
  bestBatter,
  bestBowler,
  isNotOut,
  mapInningsToSides,
  rankBatters,
  rankBowlers,
  type PerformerInnings,
  type Side,
} from './performers.js';
import {
  bonusDecision,
  computeStandings,
  maxOversOf,
  parseScore,
  resolvePoints,
  type ParsedScore,
  type PointsRules,
  type PointsSeriesLike,
  type StandingsFixture,
} from './standings.js';
import type { IsoDate, League, LeaguePlayingCategory, SeasonRun, Series } from './types.js';

/* ───────────────────────────── Inputs ───────────────────────────── */

/** Mirrors the API's StoredFixtureResult (only what is read). */
export interface PostsResultInput {
  seriesId: string;
  fixtureId: string;
  cleared?: boolean;
  homeScore?: string | null;
  awayScore?: string | null;
  summary?: string | null;
  winner?: 'home' | 'away' | 'tie' | 'none' | null;
  method?: string | null;
  noResult?: boolean;
  resultSource?: 'live' | 'manual' | 'import';
  recordedAt?: string;
  storedAt?: string;
}

/** Mirrors the API's ResultConfirmation. */
export interface PostsConfirmationInput {
  seriesId: string;
  fixtureId: string;
  /** The `recordedAt` of the result that was checked. */
  recordedAt: string;
  confirmedAt: string;
  confirmedBy?: string;
}

/** Mirrors the API's StoredFixtureScorecard (innings as InningsScorecardWire). */
export interface PostsScorecardInput {
  seriesId: string;
  fixtureId: string;
  available: boolean;
  terminal?: boolean;
  innings?: PerformerInnings[];
  fetchedAt?: string;
  lastCheckedAt?: string;
}

/** A TenantConfig league: order, label, points and (optionally) category come from here. */
export type PostsLeagueInput = Pick<League, 'key' | 'label'> &
  Partial<Pick<League, 'points' | 'category'>>;

/** A season run: its `leagueKey` (series from runs don't carry one) and group labels. */
export type PostsSeasonRunInput = Pick<SeasonRun, 'id' | 'leagueKey'> &
  Partial<Pick<SeasonRun, 'stages' | 'structureSnapshot'>>;

/** The fixture fields read from `series.fixtures[]`. */
export interface PostsFixtureInput {
  id: string;
  round?: number;
  date?: IsoDate;
  time?: string;
  home?: string;
  away?: string;
  status?: string;
  venueId?: string;
  venueName?: string;
  venueOverride?: string;
}

export interface WeekendPostsInput {
  /** The weekend, inclusive (YYYY-MM-DD). */
  from: IsoDate;
  to: IsoDate;
  series: Series[];
  seasonRuns?: PostsSeasonRunInput[];
  results: PostsResultInput[];
  confirmations?: PostsConfirmationInput[];
  /** Scorecards for the window's fixtures (others are ignored). */
  scorecards?: PostsScorecardInput[];
  /** TenantConfig.leagues, in display order. */
  leagues?: PostsLeagueInput[];
  /** The venue registry, for fixtures that carry only a `venueId`. */
  venues?: Array<{ id: string; name: string }>;
  /** Names for legacy series without `participants`, keyed by team id. */
  teamNames?: Record<string, string>;
  /** Existing short names, keyed by team id (the template truncates otherwise). */
  teamShortNames?: Record<string, string>;
  /** Extra scorecard names per team id, for innings name matching. */
  teamAliases?: Record<string, string[]>;
  /** Fallback for `dataAsAt` when no stored row carries a timestamp. */
  now?: string;
  options?: Partial<PaginationOptions>;
}

export interface PaginationOptions {
  cardsPerSlide: number;
  logGroupsPerSlide: number;
  logRowsPerSlide: number;
  /** Entries per top-performances list. */
  performersPerList: number;
}

export const DEFAULT_POSTS_PAGINATION: PaginationOptions = {
  cardsPerSlide: 3,
  logGroupsPerSlide: 2,
  logRowsPerSlide: 12,
  performersPerList: 3,
};

/** The section key for series with no league. */
export const OTHER_LEAGUE_KEY = '_other';
const RECIPE_KNOCKOUT_SERIES_PREFIX = 's-mc-ko-';

/* ───────────────────────────── Output ───────────────────────────── */

export interface BatLine {
  name: string;
  runs: number;
  balls: number;
  notOut: boolean;
  /** "Arlo Testwell 78 (46)", "Mika Nobody 47* (30)" */
  text: string;
}

export interface BowlLine {
  name: string;
  wickets: number;
  runs: number;
  overs: string;
  /** "Jasper Mockford 3/19" */
  text: string;
}

export interface CardSide {
  teamId: string;
  name: string;
  shortName: string | null;
  /** "194/4", "131" (all out), null when there's no score. */
  score: string | null;
  /** "20 ov", "all out · 16.1 ov", "all out", null. */
  overs: string | null;
  runs: number | null;
  wickets: number | null;
  balls: number | null;
  allOut: boolean;
  isWinner: boolean;
  /** Null ⇒ TBC. */
  bat: BatLine | null;
  bowl: BowlLine | null;
}

export type CardStatus = 'result' | 'tie' | 'no-result' | 'abandoned' | 'awaiting';

export interface ResultCard {
  /** `${seriesId}:${fixtureId}` — stable. */
  key: string;
  seriesId: string;
  fixtureId: string;
  leagueKey: string;
  groupKey: string;
  groupLabel: string;
  date: IsoDate | null;
  time: string | null;
  round: number | null;
  status: CardStatus;
  /**
   * A forfeit (`method: 'forfeit'`): status 'result' with a winner, but no match was played —
   * no BAT/BOWL lines, no margin, no bonus, no scorecard or overs checks.
   */
  forfeit: boolean;
  /** Batted first, then batted second (home, away when unknown). */
  sides: [CardSide, CardSide];
  /** Whether `sides[0]` is known to have batted first (else it's simply the home side). */
  battingOrderKnown: boolean;
  winnerName: string | null;
  winnerShortName: string | null;
  /** "63 runs", "9 wickets"; null for a tie / no result / unknown. */
  margin: string | null;
  summary: string | null;
  venue: string | null;
  confirmed: boolean;
  changedSinceConfirmed: boolean;
  source: 'live' | 'manual' | 'import' | null;
  /** The winner's run-rate bonus, when the league has one and it could be judged. */
  bonus: { awarded: boolean; ratio: number } | null;
}

export interface LogRow {
  pos: number;
  teamId: string;
  name: string;
  played: number;
  won: number;
  lost: number;
  tied: number;
  noResult: number;
  /** Null when the league has no bonus. */
  bonusPoints: number | null;
  nrr: number | null;
  points: number;
}

export interface LogTable {
  points: PointsRules;
  hasBonus: boolean;
  rows: LogRow[];
}

export interface GroupSection {
  key: string;
  label: string;
  seriesId: string;
  seriesName: string;
  /** "T20", "50 overs", "35 overs" — from `series.maxOvers`; absent when unknown. */
  format?: string;
  knockout: boolean;
  cards: ResultCard[];
  /** Null for a knockout series. */
  log: LogTable | null;
}

export interface LeagueSection {
  key: string;
  label: string;
  /** The format every group shares ("T20"); absent when unknown or the groups differ. */
  format?: string;
  /** From the league's `category`, else inferred from its label. */
  category: PerformanceCategory;
  isOther: boolean;
  groups: GroupSection[];
}

export type WarningCode =
  | 'no-result'
  | 'not-confirmed'
  | 'changed-since-confirmed'
  | 'scorecard-pending'
  | 'scorecard-none'
  | 'missing-overs'
  | 'innings-unmatched'
  | 'totals-disagree'
  | 'chase-overshoot'
  | 'all-out-unknown'
  | 'all-out-not-in-score'
  | 'no-winner'
  | 'unmapped-league'
  | 'roundup-truncated';

/** What the admin can do about it (the SPA maps these to buttons / deep links). */
export type WarningAction =
  | 'refresh'
  | 'review-result'
  | 'fix-in-medicoach'
  | 'set-league'
  | 'none';

export interface PostWarning {
  /** `${code}:${seriesId}:${fixtureId}` (fixtureId `*` for a series-level warning). */
  id: string;
  code: WarningCode;
  seriesId: string;
  /**
   * Null for a series-level warning (`unmapped-league`) or a posts-level one
   * (`roundup-truncated`, whose `seriesId` is `*`).
   */
  fixtureId: string | null;
  /** "Delta v Chatsworth United", or the series name for a series-level warning. */
  label: string;
  leagueKey: string;
  date: IsoDate | null;
  /** What's wrong, in plain English. */
  message: string;
  /** What it means for the posts. */
  effect: string;
  action: WarningAction;
}

export interface LeaderLine {
  leagueKey: string;
  leagueLabel: string;
  groupKey: string;
  groupLabel: string;
  teamId: string;
  name: string;
  points: number;
  played: number;
  won: number;
  lost: number;
  tied: number;
  noResult: number;
}

export type HighlightKind =
  | 'unbeaten-leader'
  | 'biggest-margin'
  | 'fastest-chase'
  | 'highest-score'
  | 'hundred'
  | 'five-for';

export interface Highlight {
  kind: HighlightKind;
  text: string;
  /** The card it comes from (`ResultCard.key`); null for a log-based highlight. */
  cardKey: string | null;
  leagueKey: string;
  /** The group it belongs to (`GroupSection.key`, unique within its league). */
  groupKey: string;
}

export interface PerformanceEntry {
  name: string;
  teamName: string;
  leagueKey: string;
  leagueLabel: string;
  cardKey: string;
  /** "78", "60*" for batting; "6/8" for bowling. */
  figure: string;
  /** "46 balls"; "4.0 overs". */
  detail: string;
}

export type PerformanceCategory = LeaguePlayingCategory;

export interface PerformanceList {
  category: PerformanceCategory;
  batting: PerformanceEntry[];
  bowling: PerformanceEntry[];
}

interface SlideBase {
  /** `kind:league:group:page` — stable across regenerations. */
  id: string;
  /** 1-based position before any hiding (the SPA renumbers after hiding). */
  index: number;
  title: string;
  subtitle: string;
}

export type PostSlide =
  | (SlideBase & { kind: 'roundup'; leaders: LeaderLine[]; highlights: Highlight[] })
  | (SlideBase & { kind: 'performances'; lists: PerformanceList[] })
  | (SlideBase & {
      kind: 'results';
      leagueKey: string;
      groupKey: string;
      groupLabel: string;
      /** The group's match format ("T20"); absent when unknown. */
      format?: string;
      page: number;
      pages: number;
      cards: ResultCard[];
    })
  | (SlideBase & {
      kind: 'logs';
      leagueKey: string;
      groups: Array<{
        groupKey: string;
        groupLabel: string;
        /** The group's match format ("T20"); absent when unknown. */
        format?: string;
        hasBonus: boolean;
        /** Rows on this slide (a big group is split across slides). */
        rows: LogRow[];
        continued: boolean;
      }>;
    });

export interface WeekendPosts {
  from: IsoDate;
  to: IsoDate;
  /** Newest stored timestamp behind the posts (result, confirmation or scorecard), else `now`. */
  dataAsAt: string | null;
  counts: {
    fixtures: number;
    resultsIn: number;
    confirmed: number;
    withScorecards: number;
    /** Matches played: a result, tie or no result (forfeits weren't played). */
    matches: number;
    /**
     * Competitions with a match played: each league, and each group of the "Other" section
     * (those series share no league, so each is its own competition).
     */
    competitions: number;
  };
  leagues: LeagueSection[];
  roundUp: { leaders: LeaderLine[]; highlights: Highlight[] };
  performances: PerformanceList[];
  warnings: PostWarning[];
  slides: PostSlide[];
}

/* ───────────────────────────── Helpers ───────────────────────────── */

const key2 = (a: string, b: string) => `${a}#${b}`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const natural = (a: string, b: string) =>
  a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });

export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'x'
  );
}

/** "16.1" from 97 balls; "20" for a whole number of overs. */
function ballsToOvers(balls: number, bpo = 6): string {
  const o = Math.floor(balls / bpo);
  const b = balls % bpo;
  return b ? `${o}.${b}` : String(o);
}

/**
 * The match-format label for a series' overs per innings: 20 ⇒ "T20", 50 ⇒ "50 overs",
 * any other N ⇒ "N overs"; undefined when unknown (the label is then omitted).
 */
export function matchFormatLabel(maxOvers: number | null | undefined): string | undefined {
  const n = Number(maxOvers);
  if (maxOvers === null || maxOvers === undefined || !Number.isInteger(n) || n <= 0)
    return undefined;
  return n === 20 ? 'T20' : `${n} overs`;
}

function strOrUndef(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

type CompetitionLike = { role?: string; groupLabel?: string } | null | undefined;

function isKnockoutSeries(s: Series, run: PostsSeasonRunInput | undefined): boolean {
  const comp = s.competition as CompetitionLike;
  if (comp?.role === 'knockout') return true;
  if (String(s.id).startsWith(RECIPE_KNOCKOUT_SERIES_PREFIX)) return true;
  if (run?.structureSnapshot && s.stageSpecId) {
    const stage = run.structureSnapshot.stages?.find((st) => st.id === s.stageSpecId);
    if (stage?.format.kind === 'knockout') return true;
  }
  return ((s.fixtures ?? []) as PostsFixtureInput[]).some(
    (f) => !!f && (isSlotRef(String(f.home ?? '')) || isSlotRef(String(f.away ?? ''))),
  );
}

function groupLabelOf(s: Series, run: PostsSeasonRunInput | undefined): string {
  const comp = s.competition as CompetitionLike;
  if (comp?.groupLabel) return comp.groupLabel;
  for (const st of run?.stages ?? [])
    for (const g of st.groups ?? [])
      if (g.seriesId === s.id || (s.groupId && g.id === s.groupId && st.specId === s.stageSpecId))
        return g.label;
  return s.name;
}

/** "won by 63 runs" → "63 runs"; "by 5 wkts" → "5 wickets". Null when it says neither. */
export function marginFromSummary(
  summary: string | null | undefined,
): { n: number; unit: 'runs' | 'wickets' } | null {
  const m = /\bby\s+(\d+)\s*(runs?|wickets?|wkts?)\b/i.exec(summary ?? '');
  if (!m) return null;
  return { n: Number(m[1]), unit: /^r/i.test(m[2]) ? 'runs' : 'wickets' };
}

const fmtMargin = (m: { n: number; unit: 'runs' | 'wickets' }) =>
  plural(m.n, m.unit === 'runs' ? 'run' : 'wicket');

function batLine(b: { name: string; runs: number; ballsFaced: number; howOut: string }): BatLine {
  const notOut = isNotOut(b.howOut);
  return {
    name: b.name,
    runs: b.runs,
    balls: b.ballsFaced,
    notOut,
    text: `${b.name} ${b.runs}${notOut ? '*' : ''} (${b.ballsFaced})`,
  };
}

function bowlLine(b: {
  name: string;
  wickets: number;
  runsConceded: number;
  overs: string;
}): BowlLine {
  return {
    name: b.name,
    wickets: b.wickets,
    runs: b.runsConceded,
    overs: b.overs,
    text: `${b.name} ${b.wickets}/${b.runsConceded}`,
  };
}

const PERFORMANCE_CATEGORIES: readonly PerformanceCategory[] = ['men', 'women', 'mixed'];

/** The league's configured category; only when absent, a guess from its label. */
function categoryOf(
  league: PostsLeagueInput | null | undefined,
  label: string,
): PerformanceCategory {
  if (league?.category && PERFORMANCE_CATEGORIES.includes(league.category)) return league.category;
  return /\b(women|womens|women's|women’s|ladies|girls)\b/i.test(label) ? 'women' : 'men';
}

const WARNING_COPY: Record<
  WarningCode,
  { message: string; effect: string; action: WarningAction }
> = {
  'no-result': {
    message: 'No result yet.',
    effect: 'The card shows the fixture without a score.',
    action: 'refresh',
  },
  'not-confirmed': {
    message: 'The office hasn’t confirmed this result.',
    effect: 'It is posted as it stands.',
    action: 'review-result',
  },
  'changed-since-confirmed': {
    message: 'The result changed after the office confirmed it.',
    effect: 'The new result is posted; check it again.',
    action: 'review-result',
  },
  'scorecard-pending': {
    message: 'The scorecard hasn’t arrived yet.',
    effect: 'BAT/BOWL will show TBC until it does.',
    action: 'refresh',
  },
  'scorecard-none': {
    message: 'No scorecard will come for this match.',
    effect: 'BAT/BOWL will show TBC.',
    action: 'none',
  },
  'missing-overs': {
    message: 'A score has no overs.',
    effect: 'Net run rate and the bonus point can’t be judged for this match.',
    action: 'fix-in-medicoach',
  },
  'innings-unmatched': {
    message: 'The scorecard’s innings couldn’t be matched to the teams.',
    effect: 'BAT/BOWL will show TBC.',
    action: 'fix-in-medicoach',
  },
  'totals-disagree': {
    message: 'The result and the scorecard totals disagree.',
    effect: 'The result’s score is posted; check which is right.',
    action: 'review-result',
  },
  'chase-overshoot': {
    message: 'The chasing side passed the target by more than 6 runs.',
    effect:
      'Scoring may have continued after the winning run: the margin, BAT/BOWL and bonus point may be off.',
    action: 'review-result',
  },
  'all-out-unknown': {
    // The message names the side(s): see `warn(…, message)`.
    message: 'Can’t tell whether a side was bowled out.',
    effect: 'Net run rate and the bonus point may be off.',
    action: 'review-result',
  },
  'all-out-not-in-score': {
    // The message names the side(s): see `warn(…, message)`.
    message: 'A scorecard shows a side bowled out, but the result score doesn’t.',
    effect: 'The log, net run rate and bonus point count the score as not out until it is fixed.',
    action: 'fix-in-medicoach',
  },
  'no-winner': {
    message: 'The result has no winner.',
    effect: 'It isn’t counted in the log, and the card shows the scores without a winner.',
    action: 'review-result',
  },
  'unmapped-league': {
    message: 'This series isn’t linked to a league.',
    effect: 'Its results are posted under “Other”.',
    action: 'set-league',
  },
  'roundup-truncated': {
    // The message carries the count: see `warn(…, message)`.
    message: 'Not every log leader fits on the round-up.',
    effect: 'The rest are still on their leagues’ log slides.',
    action: 'none',
  },
};

/** Log leaders the round-up has room for (five rows of three); the rest raise a warning. */
export const ROUNDUP_MAX_LEADERS = 15;

/* ───────────────────────────── Build ───────────────────────────── */

interface SeriesCtx {
  series: Series;
  run: PostsSeasonRunInput | undefined;
  leagueKey: string;
  league: PostsLeagueInput | null;
  knockout: boolean;
  groupLabel: string;
  groupKey: string;
  points: PointsRules;
  maxOvers: number | undefined;
  format: string | undefined;
  nameOf: (teamId: string) => string;
  windowFixtures: PostsFixtureInput[];
}

interface BuiltCard {
  card: ResultCard;
  ctx: SeriesCtx;
  /** Per side (home/away), the innings that side batted in, when mapped. */
  inningsOf: Partial<Record<Side, PerformerInnings>>;
  battedFirst: Side | null;
  parsed: Record<Side, ParsedScore | null>;
  winnerSide: Side | null;
  /** A match was played and decided on the field: a result with a winner (not a forfeit), or a tie. */
  played: boolean;
  teamOf: Record<Side, string>;
}

export function buildWeekendPosts(input: WeekendPostsInput): WeekendPosts {
  const opts = { ...DEFAULT_POSTS_PAGINATION, ...(input.options ?? {}) };
  const { from, to } = input;
  const inWindow = (d: string | undefined) => !!d && d >= from && d <= to;

  const leagues = input.leagues ?? [];
  const leagueByKey = new Map(leagues.map((l) => [l.key, l]));
  const runById = new Map((input.seasonRuns ?? []).map((r) => [r.id, r]));
  const results = new Map<string, PostsResultInput>();
  for (const r of input.results)
    if (!r.cleared && r.recordedAt) results.set(key2(r.seriesId, r.fixtureId), r);
  const confs = new Map((input.confirmations ?? []).map((c) => [key2(c.seriesId, c.fixtureId), c]));
  const cards = new Map((input.scorecards ?? []).map((c) => [key2(c.seriesId, c.fixtureId), c]));

  const warnings: PostWarning[] = [];
  const warn = (
    code: WarningCode,
    seriesId: string,
    fixtureId: string | null,
    label: string,
    leagueKey: string,
    date: IsoDate | null,
    message?: string,
    effect?: string,
  ) =>
    warnings.push({
      id: `${code}:${seriesId}:${fixtureId ?? '*'}`,
      code,
      seriesId,
      fixtureId,
      label,
      leagueKey,
      date,
      ...WARNING_COPY[code],
      ...(message ? { message } : {}),
      ...(effect ? { effect } : {}),
    });

  /* Series context. */
  const ctxs: SeriesCtx[] = [];
  for (const s of input.series) {
    const run = s.seasonRunId ? runById.get(s.seasonRunId) : undefined;
    const ownKey = strOrUndef(s.leagueKey);
    const leagueKey = ownKey ?? run?.leagueKey ?? OTHER_LEAGUE_KEY;
    const league = leagueByKey.get(leagueKey) ?? null;
    const names = new Map((s.participants ?? []).map((p) => [p.teamId, p.name]));
    const windowFixtures = ((s.fixtures ?? []) as PostsFixtureInput[]).filter(
      (f) =>
        !!f &&
        inWindow(f.date) &&
        f.status !== 'cancelled' &&
        !!f.home &&
        !!f.away &&
        !isSlotRef(f.home) &&
        !isSlotRef(f.away),
    );
    ctxs.push({
      series: s,
      run,
      leagueKey,
      league,
      knockout: isKnockoutSeries(s, run),
      groupLabel: groupLabelOf(s, run),
      groupKey: '',
      points: resolvePoints(s as unknown as PointsSeriesLike, league),
      maxOvers: maxOversOf(s),
      format: matchFormatLabel(maxOversOf(s)),
      nameOf: (id) => names.get(id) ?? input.teamNames?.[id] ?? id,
      windowFixtures,
    });
  }
  // Group keys are decided over every series of a league, not just the weekend's, so a
  // series' slide ids don't change when another series with the same label gets a fixture.
  // Every series whose label collides is suffixed with its id.
  const slugCount = new Map<string, number>();
  for (const c of ctxs) {
    const k = key2(c.leagueKey, slugify(c.groupLabel));
    slugCount.set(k, (slugCount.get(k) ?? 0) + 1);
  }
  for (const c of ctxs) {
    const slug = slugify(c.groupLabel);
    c.groupKey =
      (slugCount.get(key2(c.leagueKey, slug)) ?? 0) > 1 ? `${slug}-${slugify(c.series.id)}` : slug;
  }
  const active = ctxs.filter((c) => c.windowFixtures.length > 0);

  /* League sections, in config order, then any unknown keys, then Other. */
  const sectionKeys: string[] = [];
  for (const l of leagues) if (active.some((c) => c.leagueKey === l.key)) sectionKeys.push(l.key);
  for (const c of [...active].sort((a, b) => natural(a.leagueKey, b.leagueKey)))
    if (!sectionKeys.includes(c.leagueKey) && c.leagueKey !== OTHER_LEAGUE_KEY)
      sectionKeys.push(c.leagueKey);
  if (active.some((c) => c.leagueKey === OTHER_LEAGUE_KEY)) sectionKeys.push(OTHER_LEAGUE_KEY);
  const labelOf = (k: string) =>
    k === OTHER_LEAGUE_KEY ? 'Other' : (leagueByKey.get(k)?.label ?? k);

  // A league key the tenant config doesn't know is still mapped (the series has a league);
  // only a series with no league at all is "unmapped".
  for (const c of active)
    if (c.leagueKey === OTHER_LEAGUE_KEY)
      warn('unmapped-league', c.series.id, null, c.series.name, OTHER_LEAGUE_KEY, null);

  const built: BuiltCard[] = [];
  const sections: LeagueSection[] = sectionKeys.map((lk) => {
    const inLeague = active
      .filter((c) => c.leagueKey === lk)
      .sort((a, b) => natural(a.groupLabel, b.groupLabel) || natural(a.series.id, b.series.id));
    const groups: GroupSection[] = inLeague.map((c) => {
      const gk = c.groupKey;
      const fixtures = [...c.windowFixtures].sort(
        (a, b) =>
          natural(a.date ?? '', b.date ?? '') ||
          natural(a.time ?? '', b.time ?? '') ||
          natural(a.id, b.id),
      );
      const groupCards = fixtures.map((f) => {
        const b = buildCard(c, f);
        built.push(b);
        return b.card;
      });
      return {
        key: gk,
        label: c.groupLabel,
        seriesId: c.series.id,
        seriesName: c.series.name,
        ...(c.format ? { format: c.format } : {}),
        knockout: c.knockout,
        cards: groupCards,
        log: c.knockout ? null : buildLog(c),
      };
    });
    const formats = new Set(groups.map((g) => g.format));
    const format = formats.size === 1 ? [...formats][0] : undefined;
    return {
      key: lk,
      label: labelOf(lk),
      ...(format ? { format } : {}),
      category: categoryOf(leagueByKey.get(lk), labelOf(lk)),
      isOther: lk === OTHER_LEAGUE_KEY,
      groups,
    };
  });

  function buildLog(c: SeriesCtx): LogTable {
    const s = c.series;
    const teamIds = s.participants?.length ? s.participants.map((p) => p.teamId) : s.teams;
    const fixtures: StandingsFixture[] = ((s.fixtures ?? []) as PostsFixtureInput[])
      .filter((f) => !!f && !!f.date && f.date <= to)
      .sort((a, b) => natural(a.date ?? '', b.date ?? '') || natural(a.id, b.id))
      .map((f) => {
        const r = results.get(key2(s.id, f.id));
        return {
          id: f.id,
          home: f.home,
          away: f.away,
          status: f.status,
          result: r
            ? {
                homeScore: r.homeScore,
                awayScore: r.awayScore,
                winner: r.winner,
                method: r.method,
                noResult: r.noResult,
              }
            : null,
        };
      });
    const rows = computeStandings({
      teams: teamIds.map((id) => ({ teamId: id, name: c.nameOf(id) })),
      fixtures,
      points: c.points,
      maxOvers: c.maxOvers,
    });
    const hasBonus = !!c.points.bonus;
    return {
      points: c.points,
      hasBonus,
      rows: rows.map((r, i) => ({
        pos: i + 1,
        teamId: r.teamId,
        name: r.name,
        played: r.played,
        won: r.won,
        lost: r.lost,
        tied: r.tied,
        noResult: r.noResult,
        bonusPoints: hasBonus ? (r.bonusPoints ?? 0) : null,
        nrr: r.nrr,
        points: r.points,
      })),
    };
  }

  function buildCard(c: SeriesCtx, f: PostsFixtureInput): BuiltCard {
    const s = c.series;
    const k = key2(s.id, f.id);
    const r = results.get(k);
    const conf = confs.get(k);
    const sc = cards.get(k);
    const home = f.home!;
    const away = f.away!;
    const label = `${c.nameOf(home)} v ${c.nameOf(away)}`;
    const date = f.date ?? null;
    const w = (code: WarningCode, message?: string, effect?: string) =>
      warn(code, s.id, f.id, label, c.leagueKey, date, message, effect);
    const bpo = 6;
    const quota = c.maxOvers ? c.maxOvers * bpo : null;

    const parsed: Record<Side, ParsedScore | null> = {
      home: parseScore(r?.homeScore),
      away: parseScore(r?.awayScore),
    };
    const method = (r?.method ?? '').toLowerCase();
    let status: CardStatus;
    if (!r) status = 'awaiting';
    else if (method === 'abandoned') status = 'abandoned';
    else if (r.noResult || method === 'no-result' || r.winner === 'none') status = 'no-result';
    else if (r.winner === 'tie' || method === 'tie') status = 'tie';
    else status = 'result';
    const winnerSide: Side | null =
      status === 'result' && (r?.winner === 'home' || r?.winner === 'away') ? r.winner : null;
    // A forfeit has a winner but no match: nothing on the field to read.
    const forfeit = status === 'result' && method === 'forfeit';
    // A result with no winner (the sync allows `winner: null`) isn't a decision: the log
    // ignores it (standings `outcomeOf`), so the card makes no claims from it either.
    const played = status === 'tie' || (status === 'result' && !!winnerSide && !forfeit);

    // Warnings about the result itself.
    if (!r) w('no-result');
    else if (!conf) w('not-confirmed');
    else if (conf.recordedAt !== r.recordedAt) w('changed-since-confirmed');
    if (status === 'result' && !winnerSide) w('no-winner');

    // Scorecard → innings per side.
    const inningsOf: Partial<Record<Side, PerformerInnings>> = {};
    let battedFirst: Side | null = null;
    let battingOrderKnown = false;
    if (played) {
      const innings = sc?.available ? (sc.innings ?? []) : [];
      if (!sc || (!sc.available && !sc.terminal)) {
        if (r!.resultSource === 'import' || r!.resultSource === 'manual') w('scorecard-none');
        else w('scorecard-pending');
      } else if (!sc.available) w('scorecard-none');
      else {
        const map = mapInningsToSides(innings, {
          home: { name: c.nameOf(home), score: r!.homeScore, aliases: input.teamAliases?.[home] },
          away: { name: c.nameOf(away), score: r!.awayScore, aliases: input.teamAliases?.[away] },
        });
        if (map.method === 'none') w('innings-unmatched');
        else {
          // An innings whose total disagrees with the result (e.g. scoring carried on after
          // the winning run) can't be trusted for BAT/BOWL: those lines stay TBC.
          map.sides.forEach((side, i) => {
            const p = side ? parsed[side] : null;
            const agrees =
              !p ||
              (p.runs === innings[i].totalRuns &&
                (p.wickets === null || p.wickets === innings[i].wickets));
            if (side && agrees) inningsOf[side] = innings[i];
          });
          if (map.sides[0]) {
            battedFirst = map.sides[0];
            battingOrderKnown = true;
          }
          if (map.totalsDisagree) w('totals-disagree');
        }
      }
    }

    // All out: the score says so ("131/10", "131 all out"), or — when the score gives no
    // wickets — the scorecard innings that agrees with it does. The scorecard's word is for
    // the card only: the log (and so the bonus here) counts what the score says, as the in-app
    // table does, and the score is flagged to be fixed.
    const allOut: Record<Side, boolean> = { home: false, away: false };
    const notInScore: Side[] = [];
    for (const side of ['home', 'away'] as Side[]) {
      const p = parsed[side];
      if (p?.wickets === 10) allOut[side] = true;
      else if (p && p.wickets === null && played && inningsOf[side]?.wickets === 10) {
        allOut[side] = true;
        notInScore.push(side);
      }
    }
    if (notInScore.length)
      w(
        'all-out-not-in-score',
        `${notInScore.map((side) => c.nameOf(side === 'home' ? home : away)).join(' and ')}’s scorecard${notInScore.length === 1 ? ' shows them' : 's show them'} bowled out, but the result score${notInScore.length === 1 ? ' doesn’t' : 's don’t'} — fix the score in Medicoach so logs and NRR count it.`,
        // From the score alone, as the log reads it: with no overs either, nothing is judged.
        notInScore.some((side) => parsed[side]!.balls === null)
          ? 'The score has no overs either, so net run rate and the bonus point can’t be judged until it is fixed.'
          : undefined,
      );

    // Batting order without a usable scorecard: the summary, then the scores.
    const summaryMargin = played ? marginFromSummary(r?.summary) : null;
    if (played && !battedFirst && winnerSide) {
      const loserSide: Side = winnerSide === 'home' ? 'away' : 'home';
      if (summaryMargin) {
        battedFirst = summaryMargin.unit === 'runs' ? winnerSide : loserSide;
        battingOrderKnown = true;
      } else {
        const ws = parsed[winnerSide];
        const ls = parsed[loserSide];
        if (ws && ls && !allOut[winnerSide] && ws.balls !== null && quota && ws.balls < quota) {
          const d = ws.runs - ls.runs;
          if (d >= 1 && d <= 6) {
            battedFirst = loserSide;
            battingOrderKnown = true;
          }
        }
        // A chase can't pass the target by more than a six, so a bigger lead batted first.
        if (!battedFirst && ws && ls && ws.runs - ls.runs > 6) {
          battedFirst = winnerSide;
          battingOrderKnown = true;
        }
      }
    }

    if (played) {
      // From the score alone, as bonusDecision and the log read it: the scorecard's all out
      // is display-only.
      const faced = (side: Side) => {
        const p = parsed[side];
        return !p ? null : p.wickets === 10 && quota ? quota : p.balls;
      };
      if (!faced('home') || !faced('away')) w('missing-overs');
      // A score with overs but no wickets, short of the quota, and nothing to say whether the
      // side was bowled out: NRR and the bonus assume it wasn't. A side that won a chase
      // can't have been.
      const unsure = (['home', 'away'] as Side[]).filter((side) => {
        const p = parsed[side];
        if (!p || p.wickets !== null || allOut[side] || p.balls === null) return false;
        if (!quota || p.balls >= quota) return false;
        return !(side === winnerSide && battedFirst && battedFirst !== side);
      });
      if (unsure.length)
        w(
          'all-out-unknown',
          `Can’t tell whether ${unsure.map((side) => c.nameOf(side === 'home' ? home : away)).join(' or ')} ${unsure.length === 1 ? 'was' : 'were'} bowled out.`,
        );
    }

    // Chase overshoot.
    if (played && winnerSide && battedFirst && battedFirst !== winnerSide) {
      const ws = parsed[winnerSide];
      const ls = parsed[battedFirst];
      if (ws && ls && ws.runs - ls.runs > 6) w('chase-overshoot');
    }

    // Margin.
    let margin: string | null = null;
    if (played && winnerSide) {
      if (summaryMargin) margin = fmtMargin(summaryMargin);
      else if (battedFirst) {
        const ws = parsed[winnerSide];
        const ls = parsed[winnerSide === 'home' ? 'away' : 'home'];
        if (ws && ls) {
          if (battedFirst === winnerSide) margin = plural(ws.runs - ls.runs, 'run');
          else if (ws.wickets !== null) margin = plural(10 - ws.wickets, 'wicket');
        }
      }
    }

    // Bonus: from the scores alone, as the log judges it.
    let bonus: ResultCard['bonus'] = null;
    if (played && winnerSide && c.points.bonus) {
      const d = bonusDecision(
        winnerSide === 'home' ? r!.homeScore : r!.awayScore,
        winnerSide === 'home' ? r!.awayScore : r!.homeScore,
        c.points.bonus,
        c.maxOvers,
        bpo,
      );
      if (d.decided) bonus = { awarded: d.awarded, ratio: Math.round(d.ratio * 1000) / 1000 };
    }

    const sideOf = (side: Side): CardSide => {
      const teamId = side === 'home' ? home : away;
      const p = parsed[side];
      const scoreStr = side === 'home' ? r?.homeScore : r?.awayScore;
      const out = allOut[side];
      const other: Side = side === 'home' ? 'away' : 'home';
      const ownInnings = inningsOf[side];
      const oppInnings = inningsOf[other];
      const bat = played && ownInnings ? bestBatter(ownInnings.batters) : null;
      const bowl = played && oppInnings ? bestBowler(oppInnings.bowlers) : null;
      const overs = p?.balls != null ? `${ballsToOvers(p.balls)} ov` : null;
      return {
        teamId,
        name: c.nameOf(teamId),
        shortName: input.teamShortNames?.[teamId] ?? null,
        score: p
          ? out || p.wickets === null
            ? String(p.runs)
            : `${p.runs}/${p.wickets}`
          : (scoreStr ?? null),
        overs: out ? (overs ? `all out · ${overs}` : 'all out') : overs,
        runs: p?.runs ?? null,
        wickets: out ? 10 : (p?.wickets ?? null),
        balls: p?.balls ?? null,
        allOut: out,
        isWinner: winnerSide === side,
        bat: bat ? batLine(bat) : null,
        bowl: bowl ? bowlLine(bowl) : null,
      };
    };
    const first: Side = battedFirst ?? 'home';
    const second: Side = first === 'home' ? 'away' : 'home';
    const winnerId = winnerSide ? (winnerSide === 'home' ? home : away) : null;
    const venue =
      strOrUndef(f.venueOverride)?.trim() ??
      strOrUndef(f.venueName) ??
      (f.venueId ? input.venues?.find((v) => v.id === f.venueId)?.name : undefined) ??
      s.participants?.find((p) => p.teamId === home)?.venue ??
      null;

    const card: ResultCard = {
      key: `${s.id}:${f.id}`,
      seriesId: s.id,
      fixtureId: f.id,
      leagueKey: c.leagueKey,
      groupKey: c.groupKey,
      groupLabel: c.groupLabel,
      date,
      time: f.time ?? null,
      round: typeof f.round === 'number' ? f.round : null,
      status,
      forfeit,
      sides: [sideOf(first), sideOf(second)],
      battingOrderKnown,
      winnerName: winnerId ? c.nameOf(winnerId) : null,
      winnerShortName: winnerId ? (input.teamShortNames?.[winnerId] ?? null) : null,
      margin,
      summary: r?.summary ?? null,
      venue,
      confirmed: !!r && !!conf && conf.recordedAt === r.recordedAt,
      changedSinceConfirmed: !!r && !!conf && conf.recordedAt !== r.recordedAt,
      source: r ? (r.resultSource ?? 'manual') : null,
      bonus,
    };
    return {
      card,
      ctx: c,
      inningsOf,
      battedFirst,
      parsed,
      winnerSide,
      played,
      teamOf: { home, away },
    };
  }

  /* Round-up: log leaders and highlights. */
  const leaders: LeaderLine[] = [];
  const highlights: Highlight[] = [];
  for (const sec of sections)
    for (const g of sec.groups) {
      const top = g.log?.rows[0];
      if (!top || top.played === 0) continue;
      leaders.push({
        leagueKey: sec.key,
        leagueLabel: sec.label,
        groupKey: g.key,
        groupLabel: g.label,
        teamId: top.teamId,
        name: top.name,
        points: top.points,
        played: top.played,
        won: top.won,
        lost: top.lost,
        tied: top.tied,
        noResult: top.noResult,
      });
      if (top.played >= 2 && top.won === top.played)
        highlights.push({
          kind: 'unbeaten-leader',
          text: `${top.name} made it ${top.won} from ${top.played} in ${sec.label}${
            sec.groups.length > 1 ? ` ${g.label}` : ''
          }`,
          cardKey: null,
          leagueKey: sec.key,
          groupKey: g.key,
        });
    }
  if (leaders.length > ROUNDUP_MAX_LEADERS)
    warn(
      'roundup-truncated',
      '*',
      null,
      'Weekend round-up',
      '',
      null,
      `Only ${ROUNDUP_MAX_LEADERS} of ${leaders.length} log leaders fit on the round-up.`,
    );

  const decided = built.filter((b) => b.played && b.card.status === 'result' && b.winnerSide);
  const loserOf = (b: BuiltCard): Side => (b.winnerSide === 'home' ? 'away' : 'home');
  const nameOfSide = (b: BuiltCard, side: Side) => b.ctx.nameOf(b.teamOf[side]);

  // Biggest margin (runs).
  let big: { b: BuiltCard; runs: number } | null = null;
  for (const b of decided) {
    if (b.battedFirst !== b.winnerSide) continue;
    const ws = b.parsed[b.winnerSide!];
    const ls = b.parsed[loserOf(b)];
    if (!ws || !ls) continue;
    const runs = ws.runs - ls.runs;
    if (runs > 0 && (!big || runs > big.runs)) big = { b, runs };
  }
  if (big)
    highlights.push({
      kind: 'biggest-margin',
      text: `${nameOfSide(big.b, big.b.winnerSide!)} beat ${nameOfSide(big.b, loserOf(big.b))} by ${plural(big.runs, 'run')}`,
      cardKey: big.b.card.key,
      leagueKey: big.b.ctx.leagueKey,
      groupKey: big.b.card.groupKey,
    });

  // Fastest chase.
  let fast: { b: BuiltCard; balls: number; target: number } | null = null;
  for (const b of decided) {
    if (!b.battedFirst || b.battedFirst === b.winnerSide) continue;
    const ws = b.parsed[b.winnerSide!];
    const ls = b.parsed[b.battedFirst];
    if (!ws || !ls || ws.balls === null) continue;
    if (!fast || ws.balls < fast.balls) fast = { b, balls: ws.balls, target: ls.runs + 1 };
  }
  if (fast)
    highlights.push({
      kind: 'fastest-chase',
      text: `${nameOfSide(fast.b, fast.b.winnerSide!)} chased ${fast.target} in ${ballsToOvers(fast.balls)} overs`,
      cardKey: fast.b.card.key,
      leagueKey: fast.b.ctx.leagueKey,
      groupKey: fast.b.card.groupKey,
    });

  // Highest score.
  let high: { b: BuiltCard; side: CardSide } | null = null;
  for (const b of built) {
    if (!b.played) continue;
    for (const side of b.card.sides)
      if (side.runs !== null && (!high || side.runs > high.side.runs!)) high = { b, side };
  }
  if (high)
    highlights.push({
      kind: 'highest-score',
      text: `${high.side.name} posted the weekend’s highest score, ${high.side.score}`,
      cardKey: high.b.card.key,
      leagueKey: high.b.ctx.leagueKey,
      groupKey: high.b.card.groupKey,
    });

  // Hundreds and five-fors, best first.
  type Perf<T> = { b: BuiltCard; teamName: string; row: T };
  const batters: Perf<PerformerInnings['batters'][number]>[] = [];
  const bowlers: Perf<PerformerInnings['bowlers'][number]>[] = [];
  for (const b of built) {
    if (!b.played) continue;
    for (const side of ['home', 'away'] as Side[]) {
      const inn = b.inningsOf[side];
      if (!inn) continue;
      const teamName = nameOfSide(b, side);
      const bowlingTeam = nameOfSide(b, side === 'home' ? 'away' : 'home');
      for (const row of inn.batters) batters.push({ b, teamName, row });
      for (const row of inn.bowlers) bowlers.push({ b, teamName: bowlingTeam, row });
    }
  }
  const rankedBat = rankBatters(
    batters.map((p, i) => ({ ...p, order: i, runs: p.row.runs, ballsFaced: p.row.ballsFaced })),
  );
  const rankedBowl = rankBowlers(
    bowlers.map((p, i) => ({
      ...p,
      order: i,
      wickets: p.row.wickets,
      runsConceded: p.row.runsConceded,
    })),
  );
  for (const p of rankedBat.filter((x) => x.runs >= 100))
    highlights.push({
      kind: 'hundred',
      text: `${p.row.name} ${p.row.runs}${isNotOut(p.row.howOut) ? '*' : ''} for ${p.teamName}`,
      cardKey: p.b.card.key,
      leagueKey: p.b.ctx.leagueKey,
      groupKey: p.b.card.groupKey,
    });
  for (const p of rankedBowl.filter((x) => x.wickets >= 5))
    highlights.push({
      kind: 'five-for',
      text: `${p.row.name} ${p.row.wickets}/${p.row.runsConceded} for ${p.teamName}`,
      cardKey: p.b.card.key,
      leagueKey: p.b.ctx.leagueKey,
      groupKey: p.b.card.groupKey,
    });

  /* Top performances per category. */
  const lists: PerformanceList[] = [];
  const categoryByLeague = new Map(sections.map((sec) => [sec.key, sec.category]));
  for (const category of PERFORMANCE_CATEGORIES) {
    const inCat = <T extends { b: BuiltCard }>(x: T) =>
      categoryByLeague.get(x.b.ctx.leagueKey) === category;
    const entry = (
      p: { b: BuiltCard; teamName: string; row: { name: string } },
      figure: string,
      detail: string,
    ): PerformanceEntry => ({
      name: p.row.name,
      teamName: p.teamName,
      leagueKey: p.b.ctx.leagueKey,
      leagueLabel: labelOf(p.b.ctx.leagueKey),
      cardKey: p.b.card.key,
      figure,
      detail,
    });
    const batting = rankedBat
      .filter(inCat)
      .slice(0, opts.performersPerList)
      .map((p) =>
        entry(
          p,
          `${p.row.runs}${isNotOut(p.row.howOut) ? '*' : ''}`,
          plural(p.row.ballsFaced, 'ball'),
        ),
      );
    const bowling = rankedBowl
      .filter(inCat)
      .filter((p) => p.wickets > 0)
      .slice(0, opts.performersPerList)
      .map((p) => entry(p, `${p.row.wickets}/${p.row.runsConceded}`, `${p.row.overs} overs`));
    if (batting.length || bowling.length) lists.push({ category, batting, bowling });
  }

  /* Slides. */
  const slides: PostSlide[] = [];
  type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
  const push = (s: DistributiveOmit<PostSlide, 'index'>) =>
    slides.push({ ...s, index: slides.length + 1 } as PostSlide);
  if (sections.length) {
    push({
      kind: 'roundup',
      id: 'roundup:all:all:1',
      title: 'Weekend round-up',
      subtitle: 'Log leaders',
      leaders,
      highlights,
    });
    if (lists.length)
      push({
        kind: 'performances',
        id: 'performances:all:all:1',
        title: 'Top performances',
        subtitle: '',
        lists,
      });
  }
  for (const sec of sections) {
    for (const g of sec.groups) {
      const pages = Math.max(1, Math.ceil(g.cards.length / opts.cardsPerSlide));
      for (let p = 0; p < pages; p++)
        push({
          kind: 'results',
          id: `results:${sec.key}:${g.key}:${p + 1}`,
          title: sec.label,
          subtitle: sec.groups.length > 1 ? `Results · ${g.label}` : 'Results',
          leagueKey: sec.key,
          groupKey: g.key,
          groupLabel: g.label,
          ...(g.format ? { format: g.format } : {}),
          page: p + 1,
          pages,
          cards: g.cards.slice(p * opts.cardsPerSlide, (p + 1) * opts.cardsPerSlide),
        });
    }
    // Logs: chunks of at most logRowsPerSlide rows per group, packed ≤ logGroupsPerSlide
    // groups and ≤ logRowsPerSlide rows to a slide.
    type Chunk = {
      g: GroupSection;
      rows: LogRow[];
      part: number;
      continued: boolean;
    };
    const chunks: Chunk[] = [];
    for (const g of sec.groups) {
      if (!g.log) continue;
      const rows = g.log.rows;
      for (let i = 0, part = 1; i < Math.max(rows.length, 1); i += opts.logRowsPerSlide, part++)
        chunks.push({ g, rows: rows.slice(i, i + opts.logRowsPerSlide), part, continued: i > 0 });
    }
    const logPages: Chunk[][] = [];
    for (const ch of chunks) {
      const cur = logPages[logPages.length - 1];
      const curRows = cur?.reduce((n, x) => n + x.rows.length, 0) ?? 0;
      if (
        cur &&
        cur.length < opts.logGroupsPerSlide &&
        curRows + ch.rows.length <= opts.logRowsPerSlide
      )
        cur.push(ch);
      else logPages.push([ch]);
    }
    for (const pg of logPages) {
      const lead = pg[0];
      push({
        kind: 'logs',
        id: `logs:${sec.key}:${lead.g.key}:${lead.part}`,
        title: sec.label,
        subtitle: 'Logs',
        leagueKey: sec.key,
        groups: pg.map((ch) => ({
          groupKey: ch.g.key,
          groupLabel: ch.g.label,
          ...(ch.g.format ? { format: ch.g.format } : {}),
          hasBonus: ch.g.log!.hasBonus,
          rows: ch.rows,
          continued: ch.continued,
        })),
      });
    }
  }

  /* Counts and freshness. */
  const all = built.map((b) => b.card);
  const stamps: string[] = [];
  for (const b of built) {
    const k = key2(b.card.seriesId, b.card.fixtureId);
    const r = results.get(k);
    if (r) stamps.push(r.storedAt ?? r.recordedAt ?? '');
    const c = confs.get(k);
    if (c) stamps.push(c.confirmedAt);
    const sc = cards.get(k);
    if (sc) stamps.push(sc.lastCheckedAt ?? sc.fetchedAt ?? '');
  }
  const dataAsAt = stamps.filter(Boolean).sort().pop() ?? input.now ?? null;

  const leagueOrder = new Map(sectionKeys.map((k, i) => [k, i]));
  const codeOrder = Object.keys(WARNING_COPY);
  warnings.sort(
    (a, b) =>
      (leagueOrder.get(a.leagueKey) ?? 99) - (leagueOrder.get(b.leagueKey) ?? 99) ||
      natural(a.date ?? '', b.date ?? '') ||
      natural(a.seriesId, b.seriesId) ||
      natural(a.fixtureId ?? '', b.fixtureId ?? '') ||
      codeOrder.indexOf(a.code) - codeOrder.indexOf(b.code),
  );

  return {
    from,
    to,
    dataAsAt,
    counts: {
      fixtures: all.length,
      resultsIn: all.filter((c) => c.status !== 'awaiting').length,
      confirmed: all.filter((c) => c.confirmed).length,
      withScorecards: built.filter(
        (b) => cards.get(key2(b.card.seriesId, b.card.fixtureId))?.available,
      ).length,
      matches: all.filter(matchPlayed).length,
      competitions: sections.reduce(
        (n, sec) =>
          n +
          (sec.isOther
            ? sec.groups.filter((g) => g.cards.some(matchPlayed)).length
            : sec.groups.some((g) => g.cards.some(matchPlayed))
              ? 1
              : 0),
        0,
      ),
    },
    leagues: sections,
    roundUp: { leaders, highlights },
    performances: lists,
    warnings,
    slides,
  };
}

/** A match was played: a result, tie or no result — not a forfeit, nor one still to come. */
export function matchPlayed(c: ResultCard): boolean {
  return (c.status === 'result' && !c.forfeit) || c.status === 'tie' || c.status === 'no-result';
}

/**
 * The round-up highlights that belong on a results slide: those from its cards, plus (on its
 * first page) an unbeaten leader of its own group — matched by league and group key, never by
 * name. At most `max`: the round-up already carries the weekend's top-line facts. The slide
 * and its caption both use this, so they always agree.
 */
export function resultsSlideHighlights(
  posts: Pick<WeekendPosts, 'roundUp'>,
  slide: Pick<Extract<PostSlide, { kind: 'results' }>, 'cards' | 'leagueKey' | 'groupKey' | 'page'>,
  max = 2,
): Highlight[] {
  const keys = new Set(slide.cards.map((c) => c.key));
  return posts.roundUp.highlights
    .filter((h) =>
      h.cardKey
        ? keys.has(h.cardKey)
        : h.kind === 'unbeaten-leader' &&
          slide.page === 1 &&
          h.leagueKey === slide.leagueKey &&
          h.groupKey === slide.groupKey,
    )
    .slice(0, max);
}
