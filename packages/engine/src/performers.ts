/**
 * Top performers from a scorecard, and which side batted in which innings. Pure: no I/O.
 *
 * The scorecard shapes mirror the API's stored medicoach/CSA scorecard
 * (`InningsScorecardWire` in packages/api/src/medicoach-sync-contract.ts) — the engine never
 * imports from the API, so only the fields read here are declared.
 *
 *   Best batter  → most runs, then fewest balls, then batting order.
 *   Best bowler  → most wickets, then fewest runs conceded, then bowling order. `wickets` is the
 *                  bowler's own figure on the card (run-outs are never credited to a bowler on
 *                  a scorecard), so dismissals in `howOut` are never counted here.
 *
 * Innings → team: an innings carries only `battingTeamName`, which often differs from the
 * smart club team name ("Hillary/Malvern" vs "Hillary Malvern CC 1st XI"). So innings are
 * matched to the result's home/away scores first (runs, and wickets when the score has them),
 * then by normalised name; a single innings left over takes the side left over.
 */
import { parseScore, type ParsedScore } from './standings.js';

export interface PerformerBatter {
  order: number;
  name: string;
  runs: number;
  ballsFaced: number;
  howOut: string;
}

export interface PerformerBowler {
  order: number;
  name: string;
  overs: string;
  runsConceded: number;
  /** The bowler's credited wickets (run-outs excluded by definition). */
  wickets: number;
}

export interface PerformerInnings {
  battingTeamName: string;
  totalRuns: number;
  wickets: number;
  overs: string;
  batters: PerformerBatter[];
  bowlers: PerformerBowler[];
}

const byOrder = <T extends { order: number }>(rows: T[]): T[] =>
  [...rows].sort((a, b) => a.order - b.order);

/** Batters ranked best first: most runs, then fewest balls, then batting order. */
export function rankBatters<T extends Pick<PerformerBatter, 'order' | 'runs' | 'ballsFaced'>>(
  batters: T[],
): T[] {
  return byOrder(batters).sort((a, b) => b.runs - a.runs || a.ballsFaced - b.ballsFaced);
}

/** Bowlers ranked best first: most wickets, then fewest runs, then bowling order. */
export function rankBowlers<T extends Pick<PerformerBowler, 'order' | 'wickets' | 'runsConceded'>>(
  bowlers: T[],
): T[] {
  return byOrder(bowlers).sort((a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded);
}

/** The innings' top scorer, or null when no one batted. */
export function bestBatter<T extends Pick<PerformerBatter, 'order' | 'runs' | 'ballsFaced'>>(
  batters: T[],
): T | null {
  return rankBatters(batters)[0] ?? null;
}

/** The innings' best bowling, or null when no one bowled. */
export function bestBowler<T extends Pick<PerformerBowler, 'order' | 'wickets' | 'runsConceded'>>(
  bowlers: T[],
): T | null {
  return rankBowlers(bowlers)[0] ?? null;
}

/** "not out", "retired not out" → true. */
export function isNotOut(howOut: string): boolean {
  return /\bnot out$/i.test(howOut.trim());
}

/** Club / team name reduced for matching: lowercase, no punctuation, no "CC"/"Cricket Club". */
export function normTeamName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(cricket club|cc)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Loose name match either way round: equal, or one is a word-boundary prefix of the other. */
function looseNameMatch(a: string, b: string): boolean {
  const x = normTeamName(a);
  const y = normTeamName(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);
}

export type Side = 'home' | 'away';

export interface InningsTeamMap {
  /** Per innings (scorecard order), the side that batted; null when it couldn't be told. */
  sides: (Side | null)[];
  /** How the mapping was made: by the result's scores, by team name, or not at all. */
  method: 'score' | 'name' | 'none';
  /** True when a mapped innings' total doesn't match that side's result score. */
  totalsDisagree: boolean;
}

// "131 all out" gives no wicket count; for matching an innings it means 10 down.
const scoreMatches = (inn: PerformerInnings, s: ParsedScore | null) => {
  const wickets = s?.wickets ?? (s?.allOut ? 10 : null);
  return !!s && s.runs === inn.totalRuns && (wickets === null || wickets === inn.wickets);
};

/**
 * Which side batted in each innings. Scores first (each innings must match exactly one side,
 * and no two innings the same side), then names (with an extra `aliases` list per side),
 * and a single unmatched innings takes the remaining side when the other is known.
 */
export function mapInningsToSides(
  innings: Pick<PerformerInnings, 'battingTeamName' | 'totalRuns' | 'wickets'>[],
  sides: {
    home: { name: string; score?: string | null; aliases?: string[] };
    away: { name: string; score?: string | null; aliases?: string[] };
  },
): InningsTeamMap {
  const parsed = { home: parseScore(sides.home.score), away: parseScore(sides.away.score) };
  const inn = innings.slice(0, 2) as PerformerInnings[];
  const finish = (out: (Side | null)[]): (Side | null)[] => {
    // One innings known, one not, two innings: the other takes the other side.
    if (inn.length === 2 && out.filter(Boolean).length === 1) {
      const known = out.find(Boolean)!;
      return out.map((s) => s ?? (known === 'home' ? 'away' : 'home'));
    }
    return out;
  };
  const distinct = (out: (Side | null)[]) =>
    out.every(Boolean) ? new Set(out).size === out.length : true;
  const disagree = (out: (Side | null)[]) =>
    inn.some((i, k) => {
      const p = out[k] ? parsed[out[k]!] : null;
      return !!p && !scoreMatches(i, p);
    });

  // 1. Scores.
  const byScore = inn.map((i) => {
    const h = scoreMatches(i, parsed.home);
    const a = scoreMatches(i, parsed.away);
    return h === a ? null : h ? 'home' : 'away';
  }) as (Side | null)[];
  const s1 = finish(byScore);
  if (inn.length && s1.every(Boolean) && distinct(s1))
    return { sides: s1, method: 'score', totalsDisagree: disagree(s1) };

  // 2. Names (and aliases).
  const names = (side: Side) => [sides[side].name, ...(sides[side].aliases ?? [])];
  const byName = inn.map((i) => {
    const h = names('home').some((n) => looseNameMatch(i.battingTeamName, n));
    const a = names('away').some((n) => looseNameMatch(i.battingTeamName, n));
    if (h === a) {
      // A derby ("Clares" v "Clares 2nd XI"): only an exact normalised name decides.
      const exact = (side: Side) =>
        names(side).some((n) => normTeamName(n) === normTeamName(i.battingTeamName));
      const eh = exact('home');
      const ea = exact('away');
      return eh === ea ? null : eh ? 'home' : 'away';
    }
    return h ? 'home' : 'away';
  }) as (Side | null)[];
  const s2 = finish(byName);
  if (inn.length && s2.every(Boolean) && distinct(s2))
    return { sides: s2, method: 'name', totalsDisagree: disagree(s2) };
  return { sides: inn.map(() => null), method: 'none', totalsDisagree: false };
}
