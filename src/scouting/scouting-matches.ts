/** Match scorecard types (Medicoach Live). Team fields are team codes. */

export interface ScoutBatRow {
  n: string;
  pos: number;
  r: number;
  b: number;
  f4: number;
  f6: number;
  /** Dismissal as scored, e.g. "c Name b Name", "b Name", "run out", "not out". */
  out: string;
  /** Dot balls faced, when the scorecard records them. */
  dots?: number;
}
export interface ScoutBowlRow {
  n: string;
  o: string;
  m: number;
  r: number;
  w: number;
  wd: number;
  nb: number;
  /** Dot balls bowled; null when the source doesn't record them (synced scorecards). */
  dots: number | null;
}
export interface ScoutInnings {
  bat: string;
  fld: string;
  total: number;
  wkts: number;
  overs: string;
  extras: number;
  exb: { w: number; nb: number; b: number; lb: number };
  batting: ScoutBatRow[];
  bowling: ScoutBowlRow[];
  fow: { wkt: number; score: number; batter: string; over: string }[];
  /**
   * [over number, runs in the over, wickets in the over]. Empty when the source has no
   * over-by-over record (a scorecard alone): unknown, never zeros.
   */
  perOver: [number, number, number][];
  /**
   * Ball by ball, when the source has it (Medicoach Live):
   * [over, ball, batter, bowler, runs off bat, extra type, extra runs, wicket 0/1, zone].
   * Zone is 0–7 in Medicoach's order (third man … fine leg), -1 when no scoring shot.
   */
  balls?: [number, number, string, string, number, string, number, number, number][];
}
export interface ScoutMatch {
  id: string;
  date: string;
  /** Format, e.g. 'T20', '50-Over', 'T50'. */
  event: string;
  stage: string;
  overs: number;
  venue: string;
  home: string;
  away: string;
  winner: string | null;
  result: string;
  innings: ScoutInnings[] | null;
  summary?: { bat: string; total: number; wkts: number; overs: string }[];
  /**
   * How much the source records: 'scorecard' = batting, bowling and fall of wickets, plus dot
   * balls and over-by-over where a v2 synced card has them (no deliveries); 'balls' = every
   * delivery. Absent on
   * older data, which is read by what its innings carry.
   */
  detail?: 'scorecard' | 'balls';
}

/**
 * True when the match has an over-by-over record (worm, Manhattan, phases can be drawn). A
 * scorecard-detail match can have one too (a Medicoach v2 card's `perOver`); one without has an
 * empty `perOver`, never zeros.
 */
export const hasOvers = (m: Pick<ScoutMatch, 'innings'>) =>
  (m.innings ?? []).some((i) => i.perOver.length > 0);

/**
 * A delivery that counts as one of the over's six. Wides and no-balls don't; nor does a
 * penalty entry, which Medicoach scorecard v2 puts between deliveries as
 * `[over, ball, '', '', 0, 'pen', runs, 0, -1]` (no batter, no bowler) — its runs still count
 * to the innings and the over, but it is never a ball faced, bowled or a dot.
 */
export const isLegalBall = (extra: string) => extra !== 'wd' && extra !== 'nb' && extra !== 'pen';

/** Why an over-based chart isn't drawn. */
export const SCORECARD_ONLY = 'n/a — scorecard only';
