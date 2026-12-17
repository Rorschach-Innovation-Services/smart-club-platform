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
  /**
   * The extras by kind. `pen` = penalty runs awarded to the batting side, when the source
   * records them (a synced card's `extras.penalties`, a "5p" in an export); absent = none
   * recorded. The parts add up to `extras`.
   */
  exb: { w: number; nb: number; b: number; lb: number; pen?: number };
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
  /**
   * A synced match's competition names, as the fixture has them (series; league and division
   * when recorded): what its gender is read from. Absent on uploads.
   */
  series?: string;
  league?: string;
  division?: string;
  /** Overs allotted a side; null when the source doesn't record it (never guessed). */
  overs: number | null;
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
 * Whether a `balls` entry is a delivery at all: it has a bowler. Medicoach scorecard v2 puts two
 * kinds of entry between deliveries, both with bowler '':
 * - a penalty, `[over, ball, '', '', 0, 'pen', runs, 0, -1]` — its runs count to the innings
 *   and the over;
 * - an off-ball wicket (retired out, run out backing up before the ball),
 *   `[over, ball, dismissedBatter, '', 0, '', 0, 1, -1]` — its wicket counts to the over and the
 *   innings (the worm's and Manhattan's fall-of-wicket markers).
 * Neither is a ball faced or bowled, a dot, or a bowler's wicket.
 */
export const isDelivery = (bowler: string) => bowler !== '';

/**
 * A delivery that counts as one of the over's six: one with a bowler (isDelivery) that isn't a
 * wide or a no-ball. A `pen` ON a delivery (it has a bowler) is a batting-side penalty on an
 * otherwise clean ball: a legal ball, its runs off the bat the batter's, its extra runs penalty
 * extras. A `pen` with no bowler is not a delivery at all.
 */
export const isLegalBall = (extra: string, bowler: string) =>
  isDelivery(bowler) && extra !== 'wd' && extra !== 'nb';

/**
 * Whether a dismissal text says the batter was NOT out: "not out", "retired hurt", "retired not
 * out" or a bare "retired" (some uploads). "retired out" IS a dismissal under the Laws, so it is
 * out (dismissalKind 'Other').
 */
export const isNotOutText = (out: string) => /^(?:not out|retired(?!\s+out\b))/i.test(out.trim());

/** Why an over-based chart isn't drawn. */
export const SCORECARD_ONLY = 'n/a — scorecard only';
