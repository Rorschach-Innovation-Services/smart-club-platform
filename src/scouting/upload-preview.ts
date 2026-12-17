/**
 * What an operator's CSV is, read in the browser before anything is uploaded (the data page,
 * /platform/tenants/:slug/scouting/data). Uses the same parsers the dashboards read stored
 * files with (match-import, pathways, websports), so the preview is what the dashboards will
 * show. Pure.
 */
import { detectKind, planImport, readFile, type LibraryMatch, type ReadFile } from './match-import';
import { csvRows, isResultsExport, parseResults, type TierKeywords } from './pathways';
import { csvRows as scorecardRows, oversToBalls, shortTeam, type ProMatch } from './pro-scorecards';
import type { ScoutFileKind, ScoutFileSummary } from './source-types';
import { parseWebSports } from './websports';

/** The API's per-file cap (12 MB, the dev:local sink's own limit). */
export const SCOUT_FILE_MAX_BYTES = 12 * 1024 * 1024;

export type Classified =
  | {
      ok: true;
      kind: ScoutFileKind;
      /** Plain words for the kind: "Scorecard", "Ball by ball", "Results", "WebSports". */
      label: string;
      summary: ScoutFileSummary;
      /** Pro files: the reader's result, for the import plan. */
      read?: ReadFile;
      /** Results: data rows that were not a match (no teams or date) or repeated an id. */
      unreadable?: number;
      /**
       * Worth checking, not blocking (the file can still be uploaded): e.g. "This scorecard may be
       * incomplete: …" (scorecardIncomplete).
       */
      warnings?: string[];
    }
  | { ok: false; reason: string };

const range = (dates: string[]): Pick<ScoutFileSummary, 'from' | 'to'> => {
  const ds = dates.filter((d) => /^\d{4}-\d{2}-\d{2}/.test(d)).sort();
  return ds.length ? { from: ds[0].slice(0, 10), to: ds[ds.length - 1].slice(0, 10) } : {};
};

/** A WebSports ball-by-ball export carries these columns (websports.ts). */
const isWebSportsExport = (text: string) => {
  const head = csvRows(text.slice(0, 600))[0]?.map((h) => h.trim()) ?? [];
  return ['GameID', 'Batter', 'Bowler', 'Code'].every((c) => head.includes(c));
};

/** Size and name checks that need no reading. null when the file may be read. */
export function precheck(name: string, bytes: number): string | null {
  if (!/\.csv$/i.test(name)) return 'Only .csv exports can be uploaded.';
  if (bytes === 0) return 'The file is empty.';
  if (bytes > SCOUT_FILE_MAX_BYTES)
    return `The file is ${(bytes / (1024 * 1024)).toFixed(1)} MB — the limit is 12 MB per file. Split the export into smaller files.`;
  return null;
}

/**
 * A Scorecard CSV that stops part-way (a partial download, a copy cut short): an innings with no
 * TOTAL row or no bowling table. The reader is lenient by design and would read such a file as a
 * match with a total of 0 or no bowlers, so an upload checks for it first. null when whole.
 */
export function scorecardCutOff(text: string): string | null {
  const innings: { team: string; total: boolean; bowling: boolean }[] = [];
  for (const r of scorecardRows(text)) {
    if (/^\d(st|nd|rd|th) innings$/i.test(r[1] ?? ''))
      innings.push({ team: r[0], total: false, bowling: false });
    else if (innings.length && r[0] === 'TOTAL') innings[innings.length - 1].total = true;
    else if (innings.length && r[0] === 'Bowler') innings[innings.length - 1].bowling = true;
  }
  const cut = innings.find((i) => !i.total || !i.bowling);
  if (!cut) return null;
  return `This scorecard looks cut off: the ${cut.team} innings has no ${
    cut.total ? 'bowling table' : 'TOTAL row'
  }. Export it again.`;
}

/**
 * A scorecard innings that stops short without the innings being over — fewer than 10
 * wickets, fewer overs than the match's limit (when the limit is known), and either the first
 * innings or a chase that hadn't reached its target. A copy cut short looks like this; so does a
 * rain-reduced game, hence a warning, not a refusal. A chase that got there, a side bowled out
 * or an innings that used its overs is complete. null when nothing looks short.
 */
export function scorecardIncomplete(m: ProMatch): string | null {
  const limit = m.overs;
  if (!limit || !m.innings?.length || m.innings.length > 2) return null;
  const [first, second] = m.innings;
  for (const [k, inn] of m.innings.entries()) {
    const balls = oversToBalls(inn.overs);
    if (inn.wkts >= 10 || balls >= limit * 6) continue;
    if (k === 1 && second && inn.total > first.total) continue;
    const where =
      k === 0
        ? `the first innings (${shortTeam(inn.bat)}) stops at ${inn.total}/${inn.wkts} in ${inn.overs} of ${limit} overs`
        : `the chase (${shortTeam(inn.bat)}) stops at ${inn.total}/${inn.wkts} in ${inn.overs} of ${limit} overs, short of ${first.total + 1}`;
    return `This scorecard may be incomplete: ${where}. Check the export if the game wasn't shortened.`;
  }
  return null;
}

/** Which of the three kinds a CSV is, and what it holds. */
export function classify(name: string, text: string, keywords: TierKeywords): Classified {
  const pro = detectKind(text);
  if (pro === 'scorecard' || pro === 'ball-by-ball') {
    const read = readFile(name, text);
    if (read.error) return { ok: false, reason: read.error };
    const cut = pro === 'scorecard' ? scorecardCutOff(text) : null;
    if (cut) return { ok: false, reason: cut };
    const warnings =
      pro === 'scorecard'
        ? read.matches.map(scorecardIncomplete).filter((w): w is string => !!w)
        : [];
    return {
      ok: true,
      kind: 'pro',
      label: pro === 'scorecard' ? 'Scorecard' : 'Ball by ball',
      read,
      ...(warnings.length ? { warnings } : {}),
      summary: {
        matches: read.matches.length,
        withBalls: pro === 'ball-by-ball' ? read.matches.length : 0,
        ...range(read.matches.map((m) => m.date)),
      },
    };
  }
  if (isResultsExport(text)) {
    const matches = parseResults(text, keywords);
    const dataRows = Math.max(0, csvRows(text).filter((r) => r.some((c) => c.trim())).length - 1);
    if (!matches.length)
      return { ok: false, reason: 'A results export, but no row has both teams and a date.' };
    return {
      ok: true,
      kind: 'results',
      label: 'Results',
      unreadable: Math.max(0, dataRows - matches.length),
      summary: { rows: matches.length, ...range(matches.map((m) => m.date)) },
    };
  }
  if (isWebSportsExport(text)) {
    const games = parseWebSports(text);
    if (!games.length)
      return { ok: false, reason: 'A WebSports export, but no game could be read.' };
    return {
      ok: true,
      kind: 'websports',
      label: 'WebSports',
      summary: {
        matches: games.length,
        withBalls: games.length,
        ...range(games.map((g) => g.date)),
      },
    };
  }
  return {
    ok: false,
    reason:
      'Not a recognised export: expected a franchise Scorecard or Ball-by-Ball CSV, a results export or a WebSports ball-by-ball export.',
  };
}

/**
 * The pro files already uploaded, as the library a new upload is checked against (scorecards
 * and ball-by-ball paired exactly as the dashboards pair them).
 */
export const libraryOf = (stored: { name: string; text: string }[]): LibraryMatch[] =>
  planImport(
    [],
    stored.map((f) => readFile(f.name, f.text)),
  ).save;

/** One line per plan outcome, in plain words. */
export const OUTCOME_LABEL: Record<string, string> = {
  new: 'New match',
  'adds-balls': 'Adds ball by ball',
  'adds-scorecard': 'Adds the scorecard',
  duplicate: 'Already uploaded',
  conflict: 'Conflicts',
  unrecognised: 'Not recognised',
  error: 'Unreadable',
};
