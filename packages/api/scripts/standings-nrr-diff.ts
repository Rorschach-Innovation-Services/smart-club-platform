/**
 * READ-ONLY: what the all-out NRR fix (fix/standings-nrr-all-out) changes in a stage's league
 * tables. For every series of a tenant that has a result, the table is computed twice: with the
 * old `parseScore` and with the new one. Every team whose net run rate or position differs is
 * printed. Writes nothing and imports no notify module.
 *
 *   sst shell --stage <stage> -- npx tsx packages/api/scripts/standings-nrr-diff.ts \
 *     --stage=<stage> [--tenant=<id>]       (every tenant when --tenant is left out)
 *
 * Reads per tenant: one Query of the series partition (repo.listSeries) and one of the
 * FIXRESULT partition (repo.listFixtureResults); the tenant list is the registry GSI.
 *
 * "Old" is the engine before the fix, emulated exactly: the old score regex refused any score
 * with "all out" in it (medicoach's "178 all out (19.2)"), so that game dropped out of NRR, and
 * nothing else in the NRR path changed ("178/10" was all out before and after). The old table is
 * therefore today's engine with those scores hidden from it (`hideAllOut`); points, wins and
 * form never read the scores.
 *
 * Positions also feed knockout seeding: `advanceCompetition` fills a knockout from the same
 * group rows, so a changed group order here is a changed seeding the next time it runs.
 *
 * Exit status: 1 for a bad flag or a stage mismatch; else 0 (differences are not failures).
 */
import { pathToFileURL } from 'node:url';
import { sstStage } from '../src/env.js';
import type { Series, StoredFixtureResult } from '../src/types.js';

const USAGE = 'usage: standings-nrr-diff --stage=<stage> [--tenant=<id>]';

export interface NrrDiffArgs {
  stage: string;
  tenant: string | null;
}

/** Parse the CLI flags; throws (message = the reason) on anything bad or unknown. Pure. */
export function parseNrrDiffArgs(argv: string[]): NrrDiffArgs {
  const out: Partial<NrrDiffArgs> = { tenant: null };
  for (const arg of argv) {
    const [flag, ...rest] = arg.split('=');
    const value = rest.join('=').trim();
    if (flag === '--stage' && value) out.stage = value;
    else if (flag === '--tenant' && value) out.tenant = value;
    else throw new Error(`unknown or empty flag "${arg}"`);
  }
  if (!out.stage) throw new Error('--stage is required');
  return out as NrrDiffArgs;
}

/** A score the OLD regex could not read (an "all out" line) is hidden; anything else is kept. */
export const hideAllOut = (score: string | null | undefined) =>
  typeof score === 'string' && /all\s+out/i.test(score) ? null : (score ?? null);

/** The results as the old engine saw them. Pure. */
export const asBeforeFix = (results: StoredFixtureResult[]): StoredFixtureResult[] =>
  results.map((r) => ({
    ...r,
    homeScore: hideAllOut(r.homeScore) as StoredFixtureResult['homeScore'],
    awayScore: hideAllOut(r.awayScore) as StoredFixtureResult['awayScore'],
  }));

export interface TeamDiff {
  team: string;
  posBefore: number;
  posAfter: number;
  nrrBefore: number | null;
  nrrAfter: number | null;
}

export interface SeriesDiff {
  seriesId: string;
  label: string;
  /** Results with an "all out" score: the games the fix brings into NRR. */
  allOutGames: number;
  teams: TeamDiff[];
  /** The team order changed (not only an NRR figure). */
  reordered: boolean;
}

type Competitions = typeof import('../src/competitions.js');

/** One series' before/after, or null when nothing differs. Pure. */
export function diffSeries(
  s: Series,
  results: StoredFixtureResult[],
  seriesTable: Competitions['seriesTable'],
): SeriesDiff | null {
  const mine = results.filter((r) => r.seriesId === s.id);
  const allOutGames = mine.filter(
    (r) =>
      hideAllOut(r.homeScore) !== (r.homeScore ?? null) ||
      hideAllOut(r.awayScore) !== (r.awayScore ?? null),
  ).length;
  if (!allOutGames) return null;
  type Table = ReturnType<Competitions['seriesTable']>;
  const before = seriesTable(
    s as Parameters<Competitions['seriesTable']>[0],
    asBeforeFix(mine),
  ) as Table;
  const after = seriesTable(s as Parameters<Competitions['seriesTable']>[0], mine) as Table;
  const posOf = (t: Table) => new Map(t.rows.map((r, i) => [r.teamId, i + 1]));
  const nrrOf = (t: Table) => new Map(t.rows.map((r) => [r.teamId, r.nrr]));
  const [pb, pa, nb, na] = [posOf(before), posOf(after), nrrOf(before), nrrOf(after)];
  const teams: TeamDiff[] = after.rows
    .map((r) => ({
      team: r.name,
      posBefore: pb.get(r.teamId) ?? 0,
      posAfter: pa.get(r.teamId) ?? 0,
      nrrBefore: nb.get(r.teamId) ?? null,
      nrrAfter: na.get(r.teamId) ?? null,
    }))
    .filter((t) => t.posBefore !== t.posAfter || t.nrrBefore !== t.nrrAfter);
  if (!teams.length) return null;
  return {
    seriesId: String(s.id),
    label: before.label,
    allOutGames,
    teams,
    reordered: teams.some((t) => t.posBefore !== t.posAfter),
  };
}

const fmt = (n: number | null) => (n === null ? '—' : (n >= 0 ? '+' : '') + n.toFixed(3));

export async function runNrrDiff(
  args: NrrDiffArgs,
  repo: typeof import('../src/repo.js'),
  log: (l: string) => void = console.log,
): Promise<number> {
  const { seriesTable } = await import('../src/competitions.js');
  const tenants = args.tenant
    ? [args.tenant]
    : (await repo.listTenants()).map((t) => t.tenant).filter(Boolean);
  let changedSeries = 0;
  let reorderedSeries = 0;
  for (const tenant of tenants) {
    const [series, results] = await Promise.all([
      repo.listSeries(tenant),
      repo.listFixtureResults(tenant),
    ]);
    const withResults = series.filter((s) => results.some((r) => r.seriesId === s.id));
    const diffs = withResults
      .map((s) => diffSeries(s, results, seriesTable))
      .filter((d): d is SeriesDiff => d !== null);
    log(
      `${tenant}: ${series.length} series, ${withResults.length} with results, ` +
        `${diffs.length} whose table changes`,
    );
    for (const d of diffs) {
      changedSeries++;
      if (d.reordered) reorderedSeries++;
      log(
        `  ${d.label} (${d.seriesId}) — ${d.allOutGames} all-out game(s) now count` +
          (d.reordered ? ' — ORDER CHANGES' : ''),
      );
      for (const t of d.teams)
        log(
          `    ${t.team}: pos ${t.posBefore} → ${t.posAfter}, NRR ${fmt(t.nrrBefore)} → ${fmt(t.nrrAfter)}`,
        );
    }
  }
  log(`total: ${changedSeries} series change, ${reorderedSeries} of them reorder`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  let args: NrrDiffArgs;
  try {
    args = parseNrrDiffArgs(argv);
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : err}\n${USAGE}`);
    return 1;
  }
  const actual = sstStage();
  if (actual !== args.stage) {
    console.error(`REFUSED: --stage=${args.stage} but sst shell stage is ${actual ?? '(none)'}`);
    return 1;
  }
  return runNrrDiff(args, await import('../src/repo.js'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((status) => process.exit(status))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
