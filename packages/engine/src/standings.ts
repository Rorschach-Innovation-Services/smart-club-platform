/**
 * League tables from results (ADR 0022). Pure: no repo, no clock.
 *
 * Results reach smart club from medicoach as display strings ("184/6 (20)") with a winner;
 * this ranks a series' teams from them: points by outcome, then net run rate, then wins.
 *
 *   Win / tie / no result / loss  → the competition's points (cricket default 4 / 2 / 2 / 0).
 *   Net run rate                  → runs scored per over faced minus runs conceded per over
 *                                   bowled, over every game with both innings' runs and overs.
 *                                   A side bowled out ("178 all out (19.2)", or 10 down) is
 *                                   charged its FULL overs quota (the standard rule). The quota
 *                                   is the series' overs per side (`maxOvers`): neither the
 *                                   fixture nor medicoach's result carries a per-game quota, so
 *                                   a rain-shortened game is charged the series' overs too.
 *                                   With no series overs, a bowled-out side is charged the overs
 *                                   it actually faced. A side's score with no overs on it still
 *                                   counts when the side was bowled out and the series has
 *                                   overs ("178 all out" is charged the quota); otherwise a game
 *                                   missing either side's overs doesn't count. No-results and
 *                                   forfeits never count towards it.
 *   Bonus point (optional)        → `points.bonus`: the winner earns `bonus.points` more when
 *                                   its run rate is at least `minRunRateRatio` × the loser's.
 *                                   Run rates use the same overs as NRR (a side bowled out is
 *                                   charged its full quota). A win with no overs on the score
 *                                   can't be judged: no bonus, and the fixture id is listed on
 *                                   the winner's `bonusUndecided`. Absent ⇒ the rows are exactly
 *                                   as before (no `bonusPoints` key at all).
 * Fixtures with an unresolved side (a knockout slot such as `win:f3`) are ignored.
 */
import { isSlotRef } from './formats.js';

export interface BonusPointRule {
  /** The winner's run rate must be at least this multiple of the loser's (e.g. 1.25). */
  minRunRateRatio: number;
  /** Points added for it (e.g. 1). */
  points: number;
}

export interface PointsRules {
  win: number;
  tie: number;
  noResult: number;
  loss: number;
  /** Optional run-rate bonus for the winner. Absent ⇒ no bonus points anywhere. */
  bonus?: BonusPointRule;
}

/** Common South African club cricket points. */
export const DEFAULT_CRICKET_POINTS: PointsRules = { win: 4, tie: 2, noResult: 2, loss: 0 };

export interface ParsedScore {
  runs: number;
  /** null when the score didn't say ("178 all out" names no count). */
  wickets: number | null;
  /** Bowled out: "all out" on the score, or 10 down. */
  allOut: boolean;
  /** Balls faced, from the overs in brackets; null when the score didn't say. */
  balls: number | null;
}

/** "17.3" → 105 (six-ball overs). Null for anything that isn't overs. */
export function oversToBalls(overs: string | number, ballsPerOver = 6): number | null {
  const m = /^(\d{1,3})(?:\.(\d))?$/.exec(String(overs).trim());
  if (!m) return null;
  const part = Number(m[2] ?? 0);
  if (part >= ballsPerOver) return null;
  return Number(m[1]) * ballsPerOver + part;
}

/**
 * A medicoach display score. Medicoach's one side formatter (`formatCricketSideScore`) writes
 * "184/6 (20)", "178 all out (19.2)", "184/6", "178 all out" and "120"; older rows also carry
 * "178/10 (19.2)", "184-6 (19.4 ov)" and "120 (18.2)". Null when there is no run total to read.
 * "120 (18.2)" gives `wickets: null`: the score doesn't say whether it was all out.
 */
/**
 * A series' overs per innings: a positive finite number, or a numeric string ("20") as some
 * stored series carry it; undefined otherwise. The one reading for logs, posts and the API.
 */
export function maxOversOf(series: object): number | undefined {
  // `object`, not `{ maxOvers?: unknown }`: an engine Series doesn't declare the field.
  const v = 'maxOvers' in series ? series.maxOvers : undefined;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function parseScore(score: string | null | undefined, ballsPerOver = 6): ParsedScore | null {
  if (typeof score !== 'string') return null;
  const m =
    /^\s*(\d{1,4})\s*(?:[/-]\s*(\d{1,2})|(all\s*out))?\s*(?:\(\s*(\d{1,3}(?:\.\d)?)\s*(?:ov(?:ers?)?)?\s*\))?\s*$/i.exec(
      score,
    );
  if (!m) return null;
  const wickets = m[2] !== undefined ? Number(m[2]) : m[3] !== undefined ? 10 : null;
  if (wickets !== null && wickets > 10) return null;
  return {
    runs: Number(m[1]),
    wickets,
    allOut: m[3] !== undefined || wickets === 10,
    balls: m[4] !== undefined ? oversToBalls(m[4], ballsPerOver) : null,
  };
}

export interface StandingsResult {
  homeScore?: string | null;
  awayScore?: string | null;
  winner?: 'home' | 'away' | 'tie' | 'none' | null;
  method?: string | null;
  noResult?: boolean;
}

export interface StandingsFixture {
  id: string;
  home?: string;
  away?: string;
  status?: string;
  result?: StandingsResult | null;
}

export interface StandingsTeam {
  teamId: string;
  name: string;
}

export type FormLetter = 'W' | 'L' | 'T' | 'N';

export interface StandingRow {
  teamId: string;
  name: string;
  played: number;
  won: number;
  lost: number;
  tied: number;
  noResult: number;
  points: number;
  runsFor: number;
  ballsFaced: number;
  runsAgainst: number;
  ballsBowled: number;
  /** Net run rate to 3 decimals; null until a game with both innings' overs is in. */
  nrr: number | null;
  /** Last five outcomes, oldest first. */
  form: FormLetter[];
  /** Bonus points earned (already included in `points`). Present only when a bonus is configured. */
  bonusPoints?: number;
  /**
   * Fixture ids this side won where the bonus couldn't be judged (a score without overs).
   * Present only when a bonus is configured.
   */
  bonusUndecided?: string[];
}

export interface StandingsInput {
  teams: StandingsTeam[];
  /** In playing order (round, then date) — the form guide reads it in this order. */
  fixtures: StandingsFixture[];
  points?: PointsRules;
  /**
   * The series' overs per side: an all-out innings is charged this full quota. Absent, an
   * all-out innings counts the overs it faced.
   */
  maxOvers?: number;
  ballsPerOver?: number;
}

type Outcome = 'home' | 'away' | 'tie' | 'nr' | null;

function outcomeOf(r: StandingsResult): Outcome {
  const method = (r.method ?? '').toLowerCase();
  if (r.noResult || method === 'no-result' || method === 'abandoned' || r.winner === 'none')
    return 'nr';
  if (r.winner === 'tie' || method === 'tie') return 'tie';
  if (r.winner === 'home' || r.winner === 'away') return r.winner;
  return null;
}

export type BonusDecision =
  | { decided: true; awarded: boolean; ratio: number }
  | { decided: false; reason: 'missing-overs' };

/**
 * Whether the winner earns the run-rate bonus: its run rate ≥ `rule.minRunRateRatio` × the
 * loser's. Balls faced follow NRR — a side bowled out is charged the full quota (when
 * `maxOvers` is known), otherwise the overs in brackets; without them it can't be judged.
 * `ratio` is the winner's run rate over the loser's (Infinity when the loser scored none).
 */
export function bonusDecision(
  winnerScore: string | null | undefined,
  loserScore: string | null | undefined,
  rule: BonusPointRule,
  maxOvers?: number,
  ballsPerOver = 6,
): BonusDecision {
  const quota = maxOvers && maxOvers > 0 ? maxOvers * ballsPerOver : null;
  const w = parseScore(winnerScore, ballsPerOver);
  const l = parseScore(loserScore, ballsPerOver);
  const faced = (s: ParsedScore | null) => (!s ? null : s.allOut && quota ? quota : s.balls);
  const wb = faced(w);
  const lb = faced(l);
  if (!w || !l || !wb || !lb) return { decided: false, reason: 'missing-overs' };
  // Cross-multiplied so an exact 1.25 isn't lost to floating point: w/wb ≥ r · l/lb.
  const lhs = w.runs * lb;
  const rhs = rule.minRunRateRatio * l.runs * wb;
  const ratio = l.runs === 0 ? Infinity : w.runs / wb / (l.runs / lb);
  return { decided: true, awarded: lhs >= rhs - 1e-9, ratio };
}

export function computeStandings(input: StandingsInput): StandingRow[] {
  const pts = input.points ?? DEFAULT_CRICKET_POINTS;
  const bpo = input.ballsPerOver ?? 6;
  const quota = input.maxOvers && input.maxOvers > 0 ? input.maxOvers * bpo : null;
  const bonus = pts.bonus;
  const rows = new Map<string, StandingRow>();
  for (const t of input.teams)
    rows.set(t.teamId, {
      teamId: t.teamId,
      name: t.name,
      played: 0,
      won: 0,
      lost: 0,
      tied: 0,
      noResult: 0,
      points: 0,
      runsFor: 0,
      ballsFaced: 0,
      runsAgainst: 0,
      ballsBowled: 0,
      nrr: null,
      form: [],
      ...(bonus ? { bonusPoints: 0, bonusUndecided: [] } : {}),
    });
  const nrrGames = new Map<string, number>();

  for (const f of input.fixtures) {
    if (!f.result || !f.home || !f.away || isSlotRef(f.home) || isSlotRef(f.away)) continue;
    if (f.status === 'cancelled') continue;
    const home = rows.get(f.home);
    const away = rows.get(f.away);
    if (!home || !away) continue;
    const outcome = outcomeOf(f.result);
    if (!outcome) continue;
    home.played++;
    away.played++;
    const mark = (row: StandingRow, letter: FormLetter, add: number) => {
      row.points += add;
      row.form.push(letter);
      if (letter === 'W') row.won++;
      else if (letter === 'L') row.lost++;
      else if (letter === 'T') row.tied++;
      else row.noResult++;
    };
    if (outcome === 'nr') {
      mark(home, 'N', pts.noResult);
      mark(away, 'N', pts.noResult);
      continue;
    }
    if (outcome === 'tie') {
      mark(home, 'T', pts.tie);
      mark(away, 'T', pts.tie);
    } else {
      const [w, l] = outcome === 'home' ? [home, away] : [away, home];
      mark(w, 'W', pts.win);
      mark(l, 'L', pts.loss);
      if (bonus && (f.result.method ?? '').toLowerCase() !== 'forfeit') {
        const r = f.result;
        const d =
          outcome === 'home'
            ? bonusDecision(r.homeScore, r.awayScore, bonus, input.maxOvers, bpo)
            : bonusDecision(r.awayScore, r.homeScore, bonus, input.maxOvers, bpo);
        if (!d.decided) w.bonusUndecided!.push(f.id);
        else if (d.awarded) {
          w.bonusPoints! += bonus.points;
          w.points += bonus.points;
        }
      }
    }
    // Net run rate: only when both innings give runs AND overs (or an all-out with a quota).
    if ((f.result.method ?? '').toLowerCase() === 'forfeit') continue;
    const h = parseScore(f.result.homeScore, bpo);
    const a = parseScore(f.result.awayScore, bpo);
    // Bowled out: the full quota, or — with no series overs — the overs actually faced.
    const faced = (s: ParsedScore | null) => (!s ? null : s.allOut && quota ? quota : s.balls);
    const hb = faced(h);
    const ab = faced(a);
    if (!h || !a || !hb || !ab) continue;
    home.runsFor += h.runs;
    home.ballsFaced += hb;
    home.runsAgainst += a.runs;
    home.ballsBowled += ab;
    away.runsFor += a.runs;
    away.ballsFaced += ab;
    away.runsAgainst += h.runs;
    away.ballsBowled += hb;
    nrrGames.set(home.teamId, (nrrGames.get(home.teamId) ?? 0) + 1);
    nrrGames.set(away.teamId, (nrrGames.get(away.teamId) ?? 0) + 1);
  }

  for (const r of rows.values()) {
    if (nrrGames.get(r.teamId) && r.ballsFaced && r.ballsBowled)
      r.nrr =
        Math.round(
          ((r.runsFor / r.ballsFaced) * bpo - (r.runsAgainst / r.ballsBowled) * bpo) * 1000,
        ) / 1000;
    r.form = r.form.slice(-5);
  }
  return [...rows.values()].sort(
    (x, y) =>
      y.points - x.points ||
      (y.nrr ?? -Infinity) - (x.nrr ?? -Infinity) ||
      y.won - x.won ||
      x.name.localeCompare(y.name),
  );
}

/** Same win/tie/no-result/loss values and the same bonus rule (or both without one). */
export function samePointsRules(a: PointsRules, b: PointsRules): boolean {
  return (
    a.win === b.win &&
    a.tie === b.tie &&
    a.noResult === b.noResult &&
    a.loss === b.loss &&
    (a.bonus?.minRunRateRatio ?? null) === (b.bonus?.minRunRateRatio ?? null) &&
    (a.bonus?.points ?? null) === (b.bonus?.points ?? null)
  );
}

/** The bits of a series `resolvePoints` reads (a CompetitionSeries, or any stored series). */
export interface PointsSeriesLike {
  competition?: {
    points?: PointsRules | null;
    /** Set by `planCompetition` when the admin chose the points (see CompetitionMeta). */
    pointsExplicit?: boolean;
  } | null;
}

/**
 * The one points rule every table uses (posts, the in-app tables, knockout seeding):
 *   1. the competition's own points, when they are an explicit override — `pointsExplicit`,
 *      or (for competitions stored before that marker) any value that differs from the
 *      default stamp `planCompetition` writes when no points were given;
 *   2. the league's `points`;
 *   3. DEFAULT_CRICKET_POINTS.
 */
export function resolvePoints(
  series: PointsSeriesLike | null | undefined,
  league: { points?: PointsRules | null } | null | undefined,
): PointsRules {
  const comp = series?.competition;
  if (comp?.points) {
    const explicit =
      comp.pointsExplicit === true ||
      (comp.pointsExplicit === undefined && !samePointsRules(comp.points, DEFAULT_CRICKET_POINTS));
    if (explicit) return comp.points;
  }
  return league?.points ?? DEFAULT_CRICKET_POINTS;
}
