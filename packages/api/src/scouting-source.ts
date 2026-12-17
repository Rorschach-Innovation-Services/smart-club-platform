/**
 * The wire contract for the operator Scouting area (ADR 0025), API side. It mirrors
 * src/scouting/source-types.ts (the browser's copy) — keep the two in step: a shape changed
 * here and not there (or the reverse) breaks the Scouting area silently.
 *
 * Everything here is one client's own data, read by platform operators only
 * (`/platform/tenants/:slug/scouting/*`). Projections are ALLOWLISTS: every object below is
 * built field by field from the stored item — never spread — so no player ref, ID number,
 * contact, date of birth or medicoach id can ride along.
 */
import { isSlotRef } from '../../engine/src/formats.js';
import type {
  Club,
  PlayerClearance,
  PlayerRegistration,
  Series,
  StoredFixtureResult,
  StoredFixtureScorecard,
  TenantConfig,
} from './types.js';

/* ─── Derived source: GET /platform/tenants/:slug/scouting/source?part=<part>&cursor=<c> ─── */

export type SourcePart = 'client' | 'clubs' | 'fixtures' | 'scorecards' | 'register' | 'clearances';

export const SOURCE_PARTS: readonly SourcePart[] = [
  'client',
  'clubs',
  'fixtures',
  'scorecards',
  'register',
  'clearances',
];

/** Every part answers a page; `next` continues it (absent on the last page). */
export interface SourcePage<T> {
  part: SourcePart;
  items: T[];
  next?: string;
}

export interface SourceClient {
  slug: string;
  name: string;
}

export interface SourceClub {
  id: string;
  name: string;
  short?: string;
}

export interface SourceFixtureResult {
  homeScore: string | null;
  awayScore: string | null;
  summary: string | null;
  winner: 'home' | 'away' | 'tie' | 'none' | null;
  method: string | null;
  noResult: boolean;
}

export interface SourceFixture {
  seriesId: string;
  seriesName: string;
  /** League name from the catalogue, when the series has one. */
  leagueName?: string;
  /** Division / pool / grade label, when the series has one. */
  division?: string;
  fixtureId: string;
  /** YYYY-MM-DD. */
  date: string;
  venue?: string;
  homeClubId?: string;
  awayClubId?: string;
  /** Side labels as the fixture shows them (club + team). */
  homeName: string;
  awayName: string;
  maxOvers?: number | null;
  /** Null until a result is stored. */
  result: SourceFixtureResult | null;
}

/** As synced from Medicoach / imported from CSA (medicoach-sync-contract.ts). */
export interface SourceScorecardInnings {
  battingTeamName: string;
  totalRuns: number;
  wickets: number;
  overs: string;
  extras: {
    byes: number;
    legByes: number;
    wides: number;
    noBalls: number;
    penalties: number;
    total: number;
  };
  batters: {
    order: number;
    name: string;
    runs: number;
    ballsFaced: number;
    fours: number;
    sixes: number;
    strikeRate: number;
    howOut: string;
    dismissal?: string;
    /** Dot balls faced. Optional (Medicoach scorecard v2, additive): absent = unknown, never 0. */
    dots?: number;
  }[];
  bowlers: {
    order: number;
    name: string;
    overs: string;
    maidens: number;
    runsConceded: number;
    wickets: number;
    economy: number;
    wides: number;
    noBalls: number;
    /** Dot balls bowled. Optional (Medicoach scorecard v2, additive): absent = unknown, never 0. */
    dots?: number;
  }[];
  fallOfWickets: { wicket: number; runs: number; overs: string; batterName: string }[];
  /**
   * Optional (Medicoach scorecard v2, additive): [over number (1-based), runs in the over,
   * wickets in the over] for every over bowled. Absent = unknown.
   */
  perOver?: [number, number, number][];
  /**
   * Optional (Medicoach scorecard v2, additive): every ball-by-ball entry, in order —
   * [over (0-based), ball in over (1-based, every entry counted), batter, bowler, runs off the
   *  bat, extra type ('' | 'wd' | 'nb' | 'b' | 'lb' | 'pen'), extra runs, wicket 0|1, zone].
   * Zone is 0–7 in Medicoach's order (third man … fine leg), -1 when no scoring shot.
   * The same tuple as ScoutInnings.balls (scouting-matches.ts). Absent = unknown.
   *
   * Medicoach sends batter / bowler as `order` numbers in this innings' batters[] / bowlers[];
   * they are resolved to those NAMES here (server-side), '' for order 0 (none). An order that
   * does not resolve to exactly one batter / bowler drops the whole list (absent, never a
   * guessed name). Entries with bowler '' are NOT deliveries (no legal ball, nobody faced it,
   * never in balls faced / dots / bowling figures):
   *  - a batting-side penalty: [o, s, '', '', 0, 'pen', runs, 0, -1];
   *  - an off-ball wicket (retired out, Mankad): [o, s, dismissedBatter, '', 0, '', 0, 1, -1]
   *    (dismissedBatter '' when not on record) — not a bowler's wicket.
   */
  balls?: [number, number, string, string, number, string, number, number, number][];
}

/** Available scorecards only. */
export interface SourceScorecard {
  seriesId: string;
  fixtureId: string;
  fetchedAt: string;
  /** The scoring site's match page, for cards imported from outside Medicoach. */
  sourceUrl?: string;
  innings: SourceScorecardInnings[];
}

/** One registered player (Pro → Exits: where a player is registered now). */
export interface SourceRegisterEntry {
  name: string;
  club: string;
  /** YYYY-MM-DD the registration was created. */
  since?: string;
  /**
   * 'active' (absent = active) or 'clearance-pending': registered at `club` while a clearance
   * to `pendingTo` is open — Pro → Exits shows "moving to <pendingTo> (clearance pending)".
   */
  status?: 'active' | 'clearance-pending';
  pendingTo?: string;
}

export interface SourceClearance {
  name: string;
  from: string;
  to: string;
  /** YYYY-MM-DD requested. */
  date: string;
  status: string;
}

/* ─── Uploaded files: /platform/tenants/:slug/scouting/files ─── */

export type ScoutFileKind = 'pro' | 'results' | 'websports';

export const SCOUT_FILE_KINDS: readonly ScoutFileKind[] = ['pro', 'results', 'websports'];

export interface ScoutFileSummary {
  /** Matches (pro, websports) or rows (results) the browser parsed before upload. */
  matches?: number;
  rows?: number;
  withBalls?: number;
  from?: string;
  to?: string;
}

export interface ScoutFile {
  fileId: string;
  kind: ScoutFileKind;
  name: string;
  bytes: number;
  sha256: string;
  summary: ScoutFileSummary;
  uploadedAt: string;
  uploadedBy: string;
}

/** GET …/files: the manifest with a short-lived download URL per file. */
export interface ScoutFileWithUrl extends ScoutFile {
  url: string;
}

/** POST …/files/presign body → response. */
export interface ScoutPresignRequest {
  kind: ScoutFileKind;
  name: string;
  bytes: number;
}
export interface ScoutPresignResponse {
  fileId: string;
  uploadUrl: string;
}

/** POST …/files body (commit). The server recomputes sha256 from the stored object. */
export interface ScoutCommitRequest {
  fileId: string;
  kind: ScoutFileKind;
  name: string;
  summary: ScoutFileSummary;
}

/* ─── Settings: GET|PUT /platform/tenants/:slug/scouting/settings ─── */

export interface ScoutSettings {
  /**
   * The client's franchise as it appears in pro scorecard team names, e.g. "Lions",
   * "Western Province", "Titans". 2–60 characters: letters, digits, spaces, hyphens, apostrophes,
   * full stops. A team is the franchise when its name has this phrase as whole words
   * (case-insensitive), with only sponsor or region words before it and only gender words or
   * "Cricket" after it, e.g. "DP World Lions" or "Lions Women" for "Lions". A sides,
   * academies, age groups and clubs are not the franchise ("Lions A", "Lions Academy",
   * "Lions U19"). The web app applies this rule; the API only stores the phrase.
   */
  franchise?: string;
  /** Union names as they appear in results / WebSports exports, e.g. "Gauteng". */
  unions: string[];
  /**
   * Client-specific competition words, matched case-insensitively as plain text (not regex) on
   * "competition division". The generic rules stay built in (pathways.ts tierOf); these replace
   * the Gauteng names that were hard-coded there (johnny waite, gauteng cup high, petrian → high
   * school; enza → premier).
   */
  tierKeywords: { highSchool: string[]; premier: string[] };
  /** Words that mark one of the client's own leagues as school cricket (derived fixtures). */
  schoolCompetitions: string[];
  /** WebSports: a player counts for the union from this many league games (default 10). */
  websportsMinLeagueGames: number;
}

/**
 * GET / PUT …/settings response: the settings plus their `version` (0 until first saved).
 * A PUT may carry `ifVersion` (the version it read): when the stored settings have moved on it
 * is a 409 `settings_conflict` and nothing is written. Without `ifVersion` the last writer wins.
 */
export type ScoutSettingsResponse = ScoutSettings & { version: number };

/* ─── Shared lists: /platform/tenants/:slug/scouting/lists ─── */

/**
 * Per-client lists every operator shares (they used to live in one browser's localStorage).
 * watchlist: player keys from Player scouting (`<name>|<hub>`, scouting-player.tsx watchKey);
 * shortlist: club keys from Schools / Pyramid (results-scouting.tsx);
 * tracking: pro player keys → status (pro-team-page.tsx).
 */
export type ScoutListName = 'watchlist' | 'shortlist' | 'tracking';
export type ScoutTrackStatus = 'tracked' | 'called-up';

export const SCOUT_LIST_NAMES: readonly ScoutListName[] = ['watchlist', 'shortlist', 'tracking'];
export const SCOUT_TRACK_STATUSES: readonly ScoutTrackStatus[] = ['tracked', 'called-up'];

export interface ScoutListEntry {
  list: ScoutListName;
  /** ≤ 200 chars. */
  key: string;
  /** tracking only. */
  status?: ScoutTrackStatus;
  /** ISO instant added or last changed. */
  at: string;
  by: string;
}

/** GET …/lists → every entry of the three lists. */
export interface ScoutLists {
  entries: ScoutListEntry[];
}

/**
 * POST …/lists/:list — one change, so two operators never overwrite each other:
 * add (or update a tracking status) or remove one key. Answers the stored entry, or
 * { removed: key }. At most 2,000 entries per list.
 */
export interface ScoutListChange {
  op: 'add' | 'remove';
  key: string;
  status?: ScoutTrackStatus;
}

/* ─────────────────────────── Server-side only (not wire) ─────────────────────────── */

/** The stored manifest row: the wire file plus the object key (never sent to the browser). */
export interface StoredScoutFile extends ScoutFile {
  objectKey: string;
}

export const DEFAULT_SCOUT_SETTINGS: ScoutSettings = {
  unions: [],
  tierKeywords: { highSchool: [], premier: [] },
  schoolCompetitions: [],
  websportsMinLeagueGames: 10,
};

/** Wire projection of a manifest row (drops objectKey and anything else stored). */
export function toScoutFile(f: StoredScoutFile): ScoutFile {
  return {
    fileId: f.fileId,
    kind: f.kind,
    name: f.name,
    bytes: f.bytes,
    sha256: f.sha256,
    summary: toScoutFileSummary(f.summary),
    uploadedAt: f.uploadedAt,
    uploadedBy: f.uploadedBy,
  };
}

function toScoutFileSummary(s: ScoutFileSummary | undefined): ScoutFileSummary {
  const out: ScoutFileSummary = {};
  if (!s) return out;
  if (typeof s.matches === 'number') out.matches = s.matches;
  if (typeof s.rows === 'number') out.rows = s.rows;
  if (typeof s.withBalls === 'number') out.withBalls = s.withBalls;
  if (typeof s.from === 'string') out.from = s.from;
  if (typeof s.to === 'string') out.to = s.to;
  return out;
}

/** Settings projection: stored row (or nothing) → the wire shape with defaults filled. */
export function toScoutSettings(stored: Partial<ScoutSettings> | null | undefined): ScoutSettings {
  const strs = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const out: ScoutSettings = {
    unions: strs(stored?.unions),
    tierKeywords: {
      highSchool: strs(stored?.tierKeywords?.highSchool),
      premier: strs(stored?.tierKeywords?.premier),
    },
    schoolCompetitions: strs(stored?.schoolCompetitions),
    websportsMinLeagueGames:
      typeof stored?.websportsMinLeagueGames === 'number'
        ? stored.websportsMinLeagueGames
        : DEFAULT_SCOUT_SETTINGS.websportsMinLeagueGames,
  };
  if (typeof stored?.franchise === 'string' && stored.franchise) out.franchise = stored.franchise;
  return out;
}

/* ─── Validation (400 messages are returned as-is) ─── */

/** 2–60 chars: a letter or digit, then letters, digits, spaces, apostrophes, hyphens, full stops. */
const FRANCHISE_RE = /^[\p{L}\p{N}][\p{L}\p{N} '\-.]{1,59}$/u;
const SUMMARY_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const SUMMARY_MAX_COUNT = 10_000_000;

/** A validation failure; the route maps it to a 400 with this message. */
export class ScoutValidationError extends Error {}

function stringList(v: unknown, label: string, maxItems: number, maxLen = 80): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new ScoutValidationError(`${label} must be a list of words`);
  if (v.length > maxItems)
    throw new ScoutValidationError(`${label}: no more than ${maxItems} entries`);
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string') throw new ScoutValidationError(`${label}: every entry must be text`);
    const t = x.trim();
    if (!t) continue;
    if (t.length > maxLen)
      throw new ScoutValidationError(`${label}: entries must be ${maxLen} characters or fewer`);
    out.push(t);
  }
  return out;
}

/** Validate a PUT …/settings body into the stored shape (unknown fields dropped). */
export function parseScoutSettings(body: unknown): ScoutSettings {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new ScoutValidationError('settings must be an object');
  const b = body as Record<string, unknown>;
  const out: ScoutSettings = {
    unions: stringList(b.unions, 'unions', 20),
    tierKeywords: { highSchool: [], premier: [] },
    schoolCompetitions: stringList(b.schoolCompetitions, 'schoolCompetitions', 30),
    websportsMinLeagueGames: DEFAULT_SCOUT_SETTINGS.websportsMinLeagueGames,
  };
  if (b.franchise !== undefined && b.franchise !== null && b.franchise !== '') {
    const franchise =
      typeof b.franchise === 'string' ? b.franchise.trim().replace(/\s+/g, ' ') : null;
    // Whitespace only reads as "no franchise", like an empty string.
    if (franchise !== '') {
      if (franchise === null || !FRANCHISE_RE.test(franchise))
        throw new ScoutValidationError(
          'franchise must be 2–60 characters: letters, digits, spaces, hyphens, apostrophes or full stops, starting with a letter or digit',
        );
      out.franchise = franchise;
    }
  }
  if (b.tierKeywords !== undefined) {
    const tk = b.tierKeywords;
    if (!tk || typeof tk !== 'object' || Array.isArray(tk))
      throw new ScoutValidationError('tierKeywords must be { highSchool: [...], premier: [...] }');
    const t = tk as Record<string, unknown>;
    out.tierKeywords = {
      highSchool: stringList(t.highSchool, 'tierKeywords.highSchool', 30),
      premier: stringList(t.premier, 'tierKeywords.premier', 30),
    };
  }
  if (b.websportsMinLeagueGames !== undefined) {
    const n = b.websportsMinLeagueGames;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 100)
      throw new ScoutValidationError(
        'websportsMinLeagueGames must be a whole number from 1 to 100',
      );
    out.websportsMinLeagueGames = n;
  }
  return out;
}

/** How one ScoutSettings field is compared by {@link sameScoutSettings}. */
type ScoutSettingsComparison =
  /** Optional text: absent and empty are the same. */
  | 'text'
  /** A plain value (number, string), compared exactly. */
  | 'value'
  /** An ordered list. */
  | 'list'
  /** A keyword list: a set, so order and repeats don't count. */
  | 'set'
  /** A record of keyword lists, each a set. */
  | 'sets';

/**
 * Every ScoutSettings field and how {@link sameScoutSettings} compares it. The `satisfies`
 * makes TypeScript refuse a new ScoutSettings field until it is given a rule here. The keyword
 * lists are sets (a competition matches when any word appears); `unions` is ordered: the first
 * union names the client's WebSports sides.
 */
export const SCOUT_SETTINGS_COMPARISON = {
  franchise: 'text',
  unions: 'list',
  tierKeywords: 'sets',
  schoolCompetitions: 'set',
  websportsMinLeagueGames: 'value',
} as const satisfies Record<keyof ScoutSettings, ScoutSettingsComparison>;

const asSet = (v: unknown) =>
  JSON.stringify(Array.isArray(v) ? [...new Set(v.map(String))].sort() : (v ?? null));

function sameField(rule: ScoutSettingsComparison, a: unknown, b: unknown): boolean {
  switch (rule) {
    case 'text':
      return (a ?? '') === (b ?? '');
    case 'set':
      return asSet(a) === asSet(b);
    case 'sets': {
      const ra = (a ?? {}) as Record<string, unknown>;
      const rb = (b ?? {}) as Record<string, unknown>;
      const subkeys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
      return [...subkeys].every((k) => asSet(ra[k]) === asSet(rb[k]));
    }
    case 'value':
    case 'list':
      return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  }
}

/**
 * True when two settings (both normalised: `parseScoutSettings` / `toScoutSettings`) mean the
 * same thing, so saving one over the other changes nothing (the PUT is then a 200 with no
 * audit row). Every key either side carries is compared, by its rule in
 * {@link SCOUT_SETTINGS_COMPARISON}; a key without a rule is compared exactly, so a field
 * the table was never told about still counts as a change.
 */
export function sameScoutSettings(a: ScoutSettings, b: ScoutSettings): boolean {
  const rules: Record<string, ScoutSettingsComparison> = SCOUT_SETTINGS_COMPARISON;
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
  return [...keys].every((k) => sameField(rules[k] ?? 'value', ra[k], rb[k]));
}

/** Validate a commit body's `summary` (numbers, date strings; unknown fields dropped). */
export function parseScoutFileSummary(v: unknown): ScoutFileSummary {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v))
    throw new ScoutValidationError('summary must be an object');
  const s = v as Record<string, unknown>;
  const out: ScoutFileSummary = {};
  for (const k of ['matches', 'rows', 'withBalls'] as const) {
    const n = s[k];
    if (n === undefined) continue;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > SUMMARY_MAX_COUNT)
      throw new ScoutValidationError(`summary.${k} must be a whole number of 0 or more`);
    out[k] = n;
  }
  for (const k of ['from', 'to'] as const) {
    const d = s[k];
    if (d === undefined) continue;
    if (typeof d !== 'string' || d.length > 40 || !SUMMARY_DATE_RE.test(d))
      throw new ScoutValidationError(`summary.${k} must be a date (YYYY-MM-DD)`);
    out[k] = d;
  }
  return out;
}

/* ─── Projections for the derived source ─── */

/*
 * The stored fields each projection reads. The repo's scouting reads (listScout* in repo.ts)
 * fetch exactly these through a ProjectionExpression, so the rest of a club, series, result,
 * player or clearance item (contacts, ID numbers, documents, medicoach ids) never leaves
 * DynamoDB for this area. Keep each list and the function that reads it in step.
 */
export const SOURCE_CLUB_FIELDS = ['id', 'name'] as const;
export type SourceClubRow = Pick<Club, (typeof SOURCE_CLUB_FIELDS)[number]>;

export const SOURCE_SERIES_FIELDS = [
  'id',
  'name',
  'participants',
  'teams',
  'seasonRunId',
  'leagueKey',
  'maxOvers',
  'fixtures',
] as const;
/** `leagueKey` / `maxOvers` ride on Series' open index signature (`unknown`, checked on read). */
export type SourceSeriesRow = Pick<
  Series,
  'id' | 'name' | 'participants' | 'teams' | 'seasonRunId' | 'fixtures'
> & { leagueKey?: unknown; maxOvers?: unknown };

export const SOURCE_RESULT_FIELDS = [
  'seriesId',
  'fixtureId',
  'cleared',
  'recordedAt',
  'homeScore',
  'awayScore',
  'summary',
  'winner',
  'method',
  'noResult',
] as const;
export type SourceResultRow = Pick<StoredFixtureResult, (typeof SOURCE_RESULT_FIELDS)[number]>;

/** Player fields the register reads (`naturalKey` comes back from the sort key). */
export const SOURCE_PLAYER_FIELDS = [
  'firstName',
  'lastName',
  'status',
  'placeholder',
  'createdAt',
] as const;
export type SourcePlayerRow = Pick<
  PlayerRegistration,
  'naturalKey' | (typeof SOURCE_PLAYER_FIELDS)[number]
>;

/** Clearance fields the register (openOutboundClearances) and the clearances part read. */
export const SOURCE_CLEARANCE_FIELDS = [
  'playerName',
  'playerNaturalKey',
  'fromClubId',
  'fromClubName',
  'toClubName',
  'requestedAt',
  'status',
] as const;
export type SourceClearanceRow = Pick<PlayerClearance, (typeof SOURCE_CLEARANCE_FIELDS)[number]>;

/** Scorecard fields toSourceScorecard reads (`available = true` is also filtered server-side). */
export const SOURCE_SCORECARD_FIELDS = [
  'seriesId',
  'fixtureId',
  'fetchedAt',
  'available',
  'innings',
  'sourceUrl',
] as const;

export function toSourceClient(slug: string, cfg: TenantConfig): SourceClient {
  return { slug, name: cfg.branding?.name || cfg.branding?.title || slug };
}

export function toSourceClub(club: SourceClubRow): SourceClub {
  // Clubs carry no short code today; `short` stays absent until they do.
  return { id: club.id, name: club.name };
}

export function toSourceFixtureResult(r: SourceResultRow): SourceFixtureResult | null {
  if (r.cleared || !r.recordedAt) return null;
  return {
    homeScore: typeof r.homeScore === 'string' ? r.homeScore : null,
    awayScore: typeof r.awayScore === 'string' ? r.awayScore : null,
    summary: typeof r.summary === 'string' ? r.summary : null,
    winner:
      r.winner === 'home' || r.winner === 'away' || r.winner === 'tie' || r.winner === 'none'
        ? r.winner
        : null,
    method: typeof r.method === 'string' ? r.method : null,
    noResult: r.noResult === true,
  };
}

/**
 * The group part of a series name ("Premier League · T20 · Group 1" → "Group 1"), the same
 * reading as medicoach-export-build's parseSeriesName (not imported: repo.ts imports this
 * module, and that one would drag the export builder into every repo consumer).
 */
function seriesGroupLabel(name: string): string | undefined {
  const parts = String(name || '')
    .split('·')
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length >= 3 ? parts.slice(2).join(' · ') : undefined;
}

interface StoredFixtureLike {
  id?: unknown;
  home?: unknown;
  away?: unknown;
  date?: unknown;
  venue?: unknown;
  status?: unknown;
}

/**
 * Flatten every series' fixtures, joined to their stored result. A fixture is skipped when a
 * side is missing or still a forward reference (winner-of / TBD slot), when it has no date, or
 * when it is cancelled — none of those is a match that was (or will be) played between two
 * named sides. A side resolves through the series' participants snapshot, else (legacy series,
 * team id = club id) through the live club list; a side neither knows is skipped too.
 */
export function toSourceFixtures(
  series: SourceSeriesRow[],
  results: SourceResultRow[],
  clubs: SourceClubRow[],
  runLeagueKeys: Map<string, string>,
  cfg: TenantConfig,
): SourceFixture[] {
  const resultBy = new Map<string, SourceFixtureResult>();
  for (const r of results) {
    const view = toSourceFixtureResult(r);
    if (view) resultBy.set(`${r.seriesId}#${r.fixtureId}`, view);
  }
  const clubById = new Map(clubs.map((c) => [c.id, c]));
  const leagueLabel = new Map((cfg.leagues ?? []).map((l) => [l.key, l.label]));
  const out: SourceFixture[] = [];
  for (const s of series) {
    const sides = new Map<string, { clubId?: string; name: string }>();
    if (Array.isArray(s.participants)) {
      for (const p of s.participants)
        sides.set(p.teamId, { clubId: p.clubId || undefined, name: p.name });
    } else {
      for (const id of Array.isArray(s.teams) ? s.teams : []) {
        const club = clubById.get(id);
        if (club) sides.set(id, { clubId: club.id, name: club.name });
      }
    }
    const leagueKey =
      (s.seasonRunId ? runLeagueKeys.get(s.seasonRunId) : undefined) ??
      (typeof s.leagueKey === 'string' ? s.leagueKey : undefined);
    const leagueName = leagueKey ? leagueLabel.get(leagueKey) : undefined;
    const division = seriesGroupLabel(s.name);
    const maxOvers =
      typeof s.maxOvers === 'number' && Number.isFinite(s.maxOvers) ? s.maxOvers : undefined;
    for (const raw of Array.isArray(s.fixtures) ? s.fixtures : []) {
      if (!raw || typeof raw !== 'object') continue;
      const f = raw as StoredFixtureLike;
      if (typeof f.id !== 'string' || !f.id) continue;
      if (f.status === 'cancelled') continue;
      if (typeof f.home !== 'string' || typeof f.away !== 'string') continue;
      if (isSlotRef(f.home) || isSlotRef(f.away)) continue;
      if (typeof f.date !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(f.date)) continue;
      const home = sides.get(f.home);
      const away = sides.get(f.away);
      if (!home || !away) continue;
      const fx: SourceFixture = {
        seriesId: s.id,
        seriesName: s.name,
        fixtureId: f.id,
        date: f.date.slice(0, 10),
        homeName: home.name,
        awayName: away.name,
        result: resultBy.get(`${s.id}#${f.id}`) ?? null,
      };
      if (leagueName) fx.leagueName = leagueName;
      if (division) fx.division = division;
      if (typeof f.venue === 'string' && f.venue) fx.venue = f.venue;
      if (home.clubId) fx.homeClubId = home.clubId;
      if (away.clubId) fx.awayClubId = away.clubId;
      if (maxOvers !== undefined) fx.maxOvers = maxOvers;
      out.push(fx);
    }
  }
  return out;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const isInt = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

const BALL_EXTRA_TYPES: ReadonlySet<string> = new Set(['', 'wd', 'nb', 'b', 'lb', 'pen']);
type PerOverTuple = NonNullable<SourceScorecardInnings['perOver']>[number];
type BallTuple = NonNullable<SourceScorecardInnings['balls']>[number];

/** [over ≥ 1, runs ≥ 0, wickets ≥ 0] rebuilt element by element, or null when malformed. */
function toPerOverTuple(v: unknown): PerOverTuple | null {
  if (!Array.isArray(v) || v.length !== 3) return null;
  const [over, runs, wickets] = v as unknown[];
  if (!isInt(over, 1) || !isInt(runs, 0) || !isInt(wickets, 0)) return null;
  return [over, runs, wickets];
}

/** A stored entry as Medicoach sends it: batter / bowler are `order` numbers (0 = none). */
type StoredBallTuple = [number, number, number, number, number, string, number, number, number];

/**
 * One stored ball-by-ball entry rebuilt element by element (contract §3 "Ball-level detail"), or
 * null when malformed. A name in the batter / bowler slot (a pre-order shape) is malformed too.
 */
function toStoredBallTuple(v: unknown): StoredBallTuple | null {
  if (!Array.isArray(v) || v.length !== 9) return null;
  const [over, ball, batter, bowler, runs, extra, extraRuns, wicket, zone] = v as unknown[];
  if (!isInt(over, 0) || !isInt(ball, 1) || !isInt(batter, 0) || !isInt(bowler, 0)) return null;
  if (!isInt(runs, 0) || typeof extra !== 'string' || !BALL_EXTRA_TYPES.has(extra)) return null;
  if (!isInt(extraRuns, 0) || !isInt(wicket, 0, 1) || !isInt(zone, -1, 7)) return null;
  return [over, ball, batter, bowler, runs, extra, extraRuns, wicket, zone];
}

/** order → name; an order listed twice is left out (ambiguous, so it never resolves). */
function namesByOrder(people: { order: number; name: string }[]): Map<number, string> {
  const out = new Map<number, string>();
  const dup = new Set<number>();
  for (const p of people) {
    if (out.has(p.order)) dup.add(p.order);
    out.set(p.order, p.name);
  }
  for (const o of dup) out.delete(o);
  return out;
}

/**
 * The stored ball-by-ball list with each batter / bowler order replaced by that innings' name
 * ('' for order 0), or undefined when absent, any entry is malformed, or any non-zero order does
 * not resolve to exactly one batter / bowler (absent = unknown; never a guessed name).
 */
function resolveBalls(
  v: unknown,
  batters: { order: number; name: string }[],
  bowlers: { order: number; name: string }[],
): BallTuple[] | undefined {
  const list = tupleList(v, toStoredBallTuple);
  if (!list) return undefined;
  const batterNames = namesByOrder(batters);
  const bowlerNames = namesByOrder(bowlers);
  const out: BallTuple[] = [];
  for (const [over, ball, batterOrder, bowlerOrder, ...rest] of list) {
    const batter = batterOrder === 0 ? '' : batterNames.get(batterOrder);
    const bowler = bowlerOrder === 0 ? '' : bowlerNames.get(bowlerOrder);
    if (batter === undefined || bowler === undefined) return undefined;
    out.push([over, ball, batter, bowler, ...rest]);
  }
  return out;
}

/**
 * A whole optional per-over / per-ball list, or undefined when absent or ANY element is
 * malformed: a list with a hole would read as a complete record (absent = unknown, never wrong).
 */
function tupleList<T>(v: unknown, one: (x: unknown) => T | null): T[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: T[] = [];
  for (const x of v) {
    const t = one(x);
    if (!t) return undefined;
    out.push(t);
  }
  return out;
}

/** An available scorecard → its wire shape, or null (not available / no innings). */
export function toSourceScorecard(card: StoredFixtureScorecard): SourceScorecard | null {
  if (card.available !== true || !Array.isArray(card.innings) || !card.innings.length) return null;
  const innings: SourceScorecardInnings[] = card.innings.map((inn) => ({
    battingTeamName: str(inn.battingTeamName),
    totalRuns: num(inn.totalRuns),
    wickets: num(inn.wickets),
    overs: str(inn.overs),
    extras: {
      byes: num(inn.extras?.byes),
      legByes: num(inn.extras?.legByes),
      wides: num(inn.extras?.wides),
      noBalls: num(inn.extras?.noBalls),
      penalties: num(inn.extras?.penalties),
      total: num(inn.extras?.total),
    },
    batters: (inn.batters ?? []).map((b) => {
      const out: SourceScorecardInnings['batters'][number] = {
        order: num(b.order),
        name: str(b.name),
        runs: num(b.runs),
        ballsFaced: num(b.ballsFaced),
        fours: num(b.fours),
        sixes: num(b.sixes),
        strikeRate: num(b.strikeRate),
        howOut: str(b.howOut),
      };
      if (typeof b.dismissal === 'string') out.dismissal = b.dismissal;
      if (isInt(b.dots, 0)) out.dots = b.dots;
      return out;
    }),
    bowlers: (inn.bowlers ?? []).map((b) => {
      const out: SourceScorecardInnings['bowlers'][number] = {
        order: num(b.order),
        name: str(b.name),
        overs: str(b.overs),
        maidens: num(b.maidens),
        runsConceded: num(b.runsConceded),
        wickets: num(b.wickets),
        economy: num(b.economy),
        wides: num(b.wides),
        noBalls: num(b.noBalls),
      };
      if (isInt(b.dots, 0)) out.dots = b.dots;
      return out;
    }),
    fallOfWickets: (inn.fallOfWickets ?? []).map((w) => ({
      wicket: num(w.wicket),
      runs: num(w.runs),
      overs: str(w.overs),
      batterName: str(w.batterName),
    })),
  }));
  card.innings.forEach((inn, i) => {
    const perOver = tupleList(inn.perOver, toPerOverTuple);
    if (perOver) innings[i].perOver = perOver;
    const balls = resolveBalls(inn.balls, innings[i].batters, innings[i].bowlers);
    if (balls) innings[i].balls = balls;
  });
  const out: SourceScorecard = {
    seriesId: card.seriesId,
    fixtureId: card.fixtureId,
    fetchedAt: card.fetchedAt,
    innings,
  };
  if (typeof card.sourceUrl === 'string' && /^https?:\/\//i.test(card.sourceUrl))
    out.sourceUrl = card.sourceUrl;
  return out;
}

/** `<fromClubId>#<playerNaturalKey>` → destination club name, for every OPEN (pending) clearance. */
export function openOutboundClearances(clearances: SourceClearanceRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const x of clearances)
    if (x.status === 'pending' && x.fromClubId && x.playerNaturalKey)
      out.set(`${x.fromClubId}#${x.playerNaturalKey}`, str(x.toClubName));
  return out;
}

/**
 * A club's CURRENT registrations (absent status ⇒ active). A `clearance-pending` row is listed
 * only at the ORIGIN of an open clearance (`openOutbound`, see openOutboundClearances): the
 * player is still registered there, moving to `pendingTo`. The same status at the destination
 * is the pending arrival — not registered there yet — and is left out, as is a
 * `clearance-pending` row with no open clearance from this club. Left (inactive) and rejected
 * rows and backfill placeholders are never "registered here now". Erased players have no row at
 * all (player erasure deletes them).
 */
export function toSourceRegister(
  club: SourceClubRow,
  players: SourcePlayerRow[],
  openOutbound: Map<string, string> = new Map(),
): SourceRegisterEntry[] {
  const out: SourceRegisterEntry[] = [];
  for (const p of players) {
    if (p.placeholder === true) continue;
    const status = p.status ?? 'active';
    const pendingTo =
      status === 'clearance-pending' ? openOutbound.get(`${club.id}#${p.naturalKey}`) : undefined;
    if (status !== 'active' && pendingTo === undefined) continue;
    const name = `${str(p.firstName).trim()} ${str(p.lastName).trim()}`.trim();
    if (!name) continue;
    const entry: SourceRegisterEntry = { name, club: club.name };
    if (pendingTo !== undefined) {
      entry.status = 'clearance-pending';
      if (pendingTo) entry.pendingTo = pendingTo;
    }
    if (typeof p.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(p.createdAt))
      entry.since = p.createdAt.slice(0, 10);
    out.push(entry);
  }
  return out;
}

export function toSourceClearance(x: SourceClearanceRow): SourceClearance {
  return {
    name: str(x.playerName),
    from: str(x.fromClubName),
    to: str(x.toClubName),
    date: str(x.requestedAt).slice(0, 10),
    status: str(x.status),
  };
}

/* ─── Shared lists ─── */

/** Longest list key (characters). */
export const SCOUT_LIST_KEY_MAX = 200;
/** Most entries one list holds; an add past it is a 409 `list_full`. */
export const SCOUT_LIST_MAX_ENTRIES = 2_000;

/** The stored row: the wire entry (the item also carries pk/sk, stripped by the repo). */
export type StoredScoutListEntry = ScoutListEntry;

export const isScoutListName = (v: unknown): v is ScoutListName =>
  typeof v === 'string' && (SCOUT_LIST_NAMES as readonly string[]).includes(v);

/** Wire projection of a stored list row (field by field; tracking alone carries a status). */
export function toScoutListEntry(e: StoredScoutListEntry): ScoutListEntry {
  const out: ScoutListEntry = { list: e.list, key: e.key, at: e.at, by: e.by };
  if (e.list === 'tracking' && (SCOUT_TRACK_STATUSES as readonly string[]).includes(e.status ?? ''))
    out.status = e.status;
  return out;
}

/** Validate a POST …/lists/:list body for `list` (unknown fields dropped). */
export function parseScoutListChange(list: ScoutListName, body: unknown): ScoutListChange {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new ScoutValidationError('the change must be an object');
  const b = body as Record<string, unknown>;
  if (b.op !== 'add' && b.op !== 'remove')
    throw new ScoutValidationError('op must be "add" or "remove"');
  if (typeof b.key !== 'string' || !b.key.trim())
    throw new ScoutValidationError('key must be non-empty text');
  if (b.key.length > SCOUT_LIST_KEY_MAX)
    throw new ScoutValidationError(`key must be ${SCOUT_LIST_KEY_MAX} characters or fewer`);
  const out: ScoutListChange = { op: b.op, key: b.key };
  if (b.op === 'remove') return out;
  if (list === 'tracking') {
    if (!(SCOUT_TRACK_STATUSES as readonly unknown[]).includes(b.status))
      throw new ScoutValidationError(
        `tracking needs a status: ${SCOUT_TRACK_STATUSES.join(' or ')}`,
      );
    out.status = b.status as ScoutTrackStatus;
  } else if (b.status !== undefined) {
    throw new ScoutValidationError(`${list} entries have no status`);
  }
  return out;
}

/* ─── Paging ─── */

/** Default page budget: well under API Gateway's / Lambda's 6 MB response cap. */
export const SOURCE_PAGE_BYTES_DEFAULT = 3.5 * 1024 * 1024;

/**
 * The page budget in serialized bytes. `SCOUT_SOURCE_PAGE_BYTES` overrides it (read per
 * request) so the int tests can drive multi-page reads without seeding megabytes.
 */
export function sourcePageBytes(): number {
  const env = Number(process.env.SCOUT_SOURCE_PAGE_BYTES);
  return Number.isFinite(env) && env > 0 ? env : SOURCE_PAGE_BYTES_DEFAULT;
}

/** Every scorecard sort key starts with this (keys.ts fixtureScorecardKey). */
const SCORECARD_SK_PREFIX = 'FIXSCORECARD#';

/** The opaque cursor: an offset (`o`, in-memory parts) or the last sk handled (scorecards). */
export interface SourceCursor {
  p: SourcePart;
  o?: number;
  sk?: string;
}

export function encodeSourceCursor(c: SourceCursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

/** Decode a cursor for `part`; null for a malformed one or one minted for another part. */
export function decodeSourceCursor(raw: string, part: SourcePart): SourceCursor | null {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as SourceCursor;
    if (!c || typeof c !== 'object' || c.p !== part) return null;
    if (c.o !== undefined && (!Number.isInteger(c.o) || c.o < 0)) return null;
    if (c.sk !== undefined && (typeof c.sk !== 'string' || c.sk.length > 512)) return null;
    // An sk only ever resumes the scorecards partition, and only one of its own keys: anything
    // else as an ExclusiveStartKey is a DynamoDB ValidationException (a 500), not a page.
    if (c.sk !== undefined && (part !== 'scorecards' || !c.sk.startsWith(SCORECARD_SK_PREFIX)))
      return null;
    return c;
  } catch {
    return null;
  }
}

/**
 * Take items from `items[start…]` until the next one would push the page past `budget`
 * serialized bytes (always at least one, so a page can never stall). Returns how many.
 */
export function takeWithinBudget(items: unknown[], start: number, budget: number): number {
  let used = 2; // "[]"
  let n = 0;
  for (let i = start; i < items.length; i++) {
    const size = Buffer.byteLength(JSON.stringify(items[i])) + 1;
    if (n > 0 && used + size > budget) break;
    used += size;
    n++;
  }
  return n;
}

/** Offset-page an in-memory list. */
export function pageInMemory<T>(
  part: SourcePart,
  items: T[],
  cursor: SourceCursor | null,
): SourcePage<T> {
  const start = Math.min(cursor?.o ?? 0, items.length);
  const n = takeWithinBudget(items, start, sourcePageBytes());
  const page: SourcePage<T> = { part, items: items.slice(start, start + n) };
  if (start + n < items.length) page.next = encodeSourceCursor({ p: part, o: start + n });
  return page;
}
