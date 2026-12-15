/**
 * Data shapes the scouting views draw: one ScoutingEvent per league, tournament or report.
 * In the operator portal they are built from one client's own data (data.tsx, from-platform.ts)
 * — synced scorecards and the operator's uploads — never from bundled datasets.
 */
import type { ScoutMatch } from './scouting-matches';

export type HubCode = string;

export interface ScoutPlayer {
  name: string;
  hub: HubCode;
  /** Matches in which the player batted, bowled or fielded. */
  m: number;
  runs: number | null;
  balls: number | null;
  /** High score; a trailing * means not out. */
  hs: string | null;
  avg: number | null;
  sr: number | null;
  fours: number | null;
  sixes: number | null;
  ballsBowled: number | null;
  wkts: number | null;
  runsConceded: number | null;
  econ: number | null;
  best: string | null;
  ct: number | null;
  st: number | null;
  ro: number | null;
}

export interface ScoutTeamResult {
  date: string;
  event: string;
  stage: string;
  opp: HubCode;
  /** Overs allotted; null when the source doesn't record it. */
  overs: number | null;
  batted: string;
  scored: string;
  conceded: string;
  result: string;
}

export interface ScoutTeam {
  code: HubCode;
  name: string;
  placing: string;
  played: number;
  won: number;
  lost: number;
  runsScored: number;
  runRate: number;
  runsConceded: number;
  concededRate: number;
  wickets: number;
  extrasConceded: number;
  /** League-table position — tournaments only. */
  fiftyOver?: { pos: number; p: number; w: number; l: number; pts: number; nrr: string };
  t20Placing?: string;
  discipline: {
    legalBalls: number;
    wides: number;
    noBalls: number;
    extras: number;
    extrasPer10: number;
  };
  results: ScoutTeamResult[];
}

export interface ScoutFixture {
  date: string;
  event: string;
  stage: string;
  /** Overs allotted; null when the source doesn't record it. */
  overs: number | null;
  venue: string;
  battingFirst: string;
  chasing: string;
  result: string;
}

export type Recommendation = 'Priority selection' | 'Extended squad' | 'Monitor';

export interface ScoutProfile {
  kind: 'batter' | 'bowler';
  rank: number;
  name: string;
  hub: HubCode;
  role: string;
  /** Scout index (0–100) from the source report's group-stage scouting profiles. */
  index: number;
  recommendation: Recommendation;
  nextStep: string;
}

export interface ScoutingEvent {
  id: string;
  /** A report is players only (no matches), e.g. a union's club players from the national report. */
  kind: 'tournament' | 'league' | 'report';
  name: string;
  ageGroup: string;
  competitions: string[];
  dates: { from: string; to: string };
  venue: string;
  source: string;
  totals: {
    matches: number;
    hubs: number;
    players: number;
    legalBalls: number;
    overs: string;
    runs: number;
    wickets: number;
    runRate: number;
    extras: number;
    fours: number;
    sixes: number;
    /** Null when any scorecard behind it doesn't record dot balls (synced scorecards). */
    dotPct: number | null;
  };
  /** Per-competition comparison (source report §1.1). */
  byCompetition: {
    label: string;
    matches: number;
    players: number;
    runs: number;
    wickets: number;
    runRate: number;
    dotPct: number | null;
    extrasPct: number;
  }[];
  champions: { competition: string; team: HubCode }[];
  players: ScoutPlayer[];
  teams: ScoutTeam[];
  fixtures: ScoutFixture[];
  profiles: ScoutProfile[];
  /** Match-by-match scorecards (summary-only where the source has none). */
  matches: ScoutMatch[];
  /** The provincial union the event belongs to, when known (a union's own dashboard). */
  union?: string;
  /** Codes of the sides that belong to that union; the rest are opponents. */
  ourTeams?: HubCode[];
}
