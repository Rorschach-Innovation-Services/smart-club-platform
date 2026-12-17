/**
 * The wire contract for the operator Scouting area (ADR 0025). The API mirrors these shapes in
 * packages/api/src/scouting-source.ts; keep the two in step.
 *
 * Everything here is one client's own data, read by platform operators only
 * (`/platform/tenants/:slug/scouting/*`). Projections are allowlists: no player refs, ID
 * numbers, contacts or dates of birth.
 */

/* ─── Derived source: GET /platform/tenants/:slug/scouting/source?part=<part>&cursor=<c> ─── */

export type SourcePart = 'client' | 'clubs' | 'fixtures' | 'scorecards' | 'register' | 'clearances';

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
   * Optional (Medicoach scorecard v2, additive): every entry of the innings, in order —
   * [over (0-based), slot in over (1-based, counts every entry), batter, bowler, runs off the bat,
   *  extra type ('' | 'wd' | 'nb' | 'b' | 'lb' | 'pen'), extra runs, wicket 0|1, zone].
   * Names are resolved server-side from Medicoach's batter/bowler orders; '' = none.
   * An entry with bowler '' is NOT a delivery: a batting-side penalty ([o,s,'','',0,'pen',runs,0,-1])
   * or a wicket off the ball, e.g. retired out or Mankad ([o,s,batter,'',0,'',0,1,-1]). The slot
   * is therefore not a legal-ball count. A `pen` WITH a bowler is a batting-side penalty on an
   * otherwise clean (legal) ball: its runs off the bat are the batter's. On a delivery, `wicket: 1` is not always the striker —
   * the n-th `wicket: 1` entry pairs with the fallOfWickets entry whose `wicket === n` (never by
   * index: a wicket with no batter on record has no fallOfWickets entry).
   * Zone is 0–7 in Medicoach's order (third man … fine leg), -1 when no scoring shot.
   * The same tuple as ScoutInnings.balls (scouting-matches.ts). Absent = unknown.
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
   * full stops. A team is the franchise when its name has this phrase as whole words (case,
   * accents and punctuation ignored) with only sponsor or region words before it and only gender
   * words or "Cricket" after it (team-identity isFranchiseSide): "DP World Lions" and "Lions
   * Women" for "Lions"; not "Lions A", "Lions U19", "Lions Academy" or "Lions Cricket Club".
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
 * GET / PUT …/settings response: the settings plus their `version` (0 until first saved; absent
 * on rows stored before versions existed). A PUT may carry `ifVersion` (the version it read):
 * when the stored settings have moved on it is a 409 `settings_conflict` and nothing is written.
 * Without `ifVersion` the last writer wins.
 */
export type ScoutSettingsResponse = ScoutSettings & { version?: number };
/** PUT …/settings body. */
export type ScoutSettingsUpdate = ScoutSettings & { ifVersion?: number };

/* ─── Shared lists: /platform/tenants/:slug/scouting/lists ─── */

/**
 * Per-client lists every operator shares (they used to live in one browser's localStorage).
 * watchlist: player keys from Player scouting (`<name>|<hub>`, scouting-player.tsx watchKey);
 * shortlist: club keys from Schools / Pyramid (results-scouting.tsx);
 * tracking: pro player keys → status (pro-team-page.tsx).
 */
export type ScoutListName = 'watchlist' | 'shortlist' | 'tracking';
export type ScoutTrackStatus = 'tracked' | 'called-up';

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
 * { removed: key }. At most 2,000 entries per list. A change that loses a race with another
 * operator's change to the same entry is a 409 `list_conflict` (nothing written).
 */
export interface ScoutListChange {
  op: 'add' | 'remove';
  key: string;
  status?: ScoutTrackStatus;
}
