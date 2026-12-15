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
  }[];
  fallOfWickets: { wicket: number; runs: number; overs: string; batterName: string }[];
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
  /** One lowercase word that names the client's franchise in pro scorecards, e.g. "lions". */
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
