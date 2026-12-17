/**
 * Names found in the client's data, for the scouting settings to suggest (the data page). Pure,
 * and light: only the readers the upload preview already uses, so the data page's chunk does not
 * pull in the dashboards' builders.
 */
import { readFile } from './match-import';
import { isResultsExport, parseResults, type PathMatch, type TierKeywords } from './pathways';
import type { ProMatch } from './pro-scorecards';
import type { SourceClub, SourceFixture } from './source-types';

/**
 * Distinct names the client's own data uses, for the settings to suggest from. Sorted, deduped
 * (case-insensitively; the first spelling seen is kept).
 *
 * `unions` is always empty: neither upload format carries a union or association column (the
 * results export has Site, Competition, Division, Match Type, Date, Team 1/2 …; WebSports has
 * Competition, League, GameID, teams and deliveries), and no derived part names one.
 */
export interface DetectedNames {
  /** Team names in the uploaded pro scorecards and ball-by-ball (both sides, every match). */
  proTeams: string[];
  unions: string[];
  /** Competition and division names from uploaded results and the client's own series. */
  competitions: string[];
  /** The client's own clubs. */
  clubs: string[];
}

const distinctSorted = (names: Iterable<string | undefined | null>): string[] => {
  const by = new Map<string, string>();
  for (const n of names) {
    const t = n?.trim().replace(/\s+/g, ' ');
    if (!t) continue;
    const k = t.toLocaleLowerCase();
    if (!by.has(k)) by.set(k, t);
  }
  return [...by.values()].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
};

export function detectedNames(input: {
  proMatches: Pick<ProMatch, 'home' | 'away'>[];
  results: Pick<PathMatch, 'competition' | 'division'>[];
  fixtures: Pick<SourceFixture, 'seriesName' | 'leagueName' | 'division'>[];
  clubs: Pick<SourceClub, 'name'>[];
}): DetectedNames {
  return {
    proTeams: distinctSorted(input.proMatches.flatMap((m) => [m.home, m.away])),
    unions: [],
    competitions: distinctSorted([
      ...input.results.flatMap((m) => [m.competition, m.division]),
      ...input.fixtures.flatMap((f) => [f.seriesName, f.leagueName, f.division]),
    ]),
    clubs: distinctSorted(input.clubs.map((c) => c.name)),
  };
}

/**
 * The names straight from the sources the data page loads: the stored pro and results files'
 * text, and the client's fixtures (series, league, division) and clubs. No scorecards, register
 * or clearances (personal data the settings never need).
 */
export function detectedNamesFromSources(input: {
  files: { kind: string; name: string; text: string }[];
  fixtures: Pick<SourceFixture, 'seriesName' | 'leagueName' | 'division'>[];
  clubs: Pick<SourceClub, 'name'>[];
  tierKeywords: TierKeywords;
}): DetectedNames {
  const proMatches: Pick<ProMatch, 'home' | 'away'>[] = [];
  const results: Pick<PathMatch, 'competition' | 'division'>[] = [];
  for (const f of input.files) {
    if (f.kind === 'pro') proMatches.push(...readFile(f.name, f.text).matches);
    else if (f.kind === 'results' && isResultsExport(f.text))
      results.push(...parseResults(f.text, input.tierKeywords));
  }
  return detectedNames({ proMatches, results, fixtures: input.fixtures, clubs: input.clubs });
}
