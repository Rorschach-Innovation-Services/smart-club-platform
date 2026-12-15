/**
 * One client's data, as the scouting views draw it. Pure: the provider (data.tsx) loads the
 * parts and the files, this turns them into ScoutingEvent[] / ProMatch[] / PathMatch[].
 *
 * Two sources, both the client's own:
 *   1. Derived — synced scorecards (Medicoach / CSA) with their fixtures and the client's clubs.
 *      A v1 card has batting, bowling and fall of wickets only: no dot balls, no overs, no
 *      deliveries. Such matches carry `detail: 'scorecard'`, bowlers' `dots: null`, an empty
 *      `perOver` and no `balls` — unknown, never zero-filled. A v2 card (Medicoach, additive)
 *      may add dots per batter/bowler, `perOver` and `balls`, per innings: each is mapped when
 *      present and stays unknown when absent. A match is `detail: 'balls'` only when every
 *      innings carries its deliveries; otherwise 'scorecard' (dot figures still show where the
 *      card has them; over charts draw from whatever `perOver` there is).
 *   2. Uploaded — the operator's files for the client: franchise scorecard / ball-by-ball CSVs
 *      (pro), union results CSVs (results), WebSports ball-by-ball (websports).
 *
 * Which side batted (`bat`) is matched to the fixture, not trusted from the scorecard's
 * `battingTeamName` (the scorer's team label can differ from the club's name):
 *   a. Name match: the batting team's words against each side's label and its club's name and
 *      short name (normalised; "CC", "Club", "Cricket", "XI" and the like ignored). A side wins
 *      when it scores clearly higher than the other. When one innings of two is matched, the
 *      other innings is the other side.
 *   b. Batting-first signal: if no innings could be matched, the result decides — the fixture's
 *      winner "won by N runs" batted first; "won by N wickets" batted second.
 *   c. Last resort, innings order: first innings home, second away (the source has no toss).
 *      Such matches are counted and the provenance bar says so.
 * Innings beyond the second (two-innings games) are name-matched; unmatched ones alternate
 * from the first innings' side and count as guessed.
 */
import { planImport, readFile, type ReadFile } from './match-import';
import { possessive } from './possessive';
import {
  ageOf,
  clubName,
  formatOf,
  genderOf,
  isResultsExport,
  matchType,
  parseResult,
  parseResults,
  side as sideFromScore,
  sideName,
  tierOf,
  type PathMatch,
  type Site,
} from './pathways';
import type { ProMatch } from './pro-scorecards';
import { eventFromMatches } from './scouting-build';
import type { ScoutBatRow, ScoutBowlRow, ScoutInnings, ScoutMatch } from './scouting-matches';
import type { ScoutingEvent } from './types';
import type {
  ScoutFileKind,
  ScoutSettings,
  SourceClient,
  SourceClub,
  SourceFixture,
  SourceScorecard,
  SourceScorecardInnings,
} from './source-types';
import { parseWebSports } from './websports';

/* ─── Settings ─── */

export const DEFAULT_SETTINGS: ScoutSettings = {
  unions: [],
  tierKeywords: { highSchool: [], premier: [] },
  schoolCompetitions: [],
  websportsMinLeagueGames: 10,
};

/** Settings as stored, with every field present (older or partial items read safely). */
export const withDefaults = (s: Partial<ScoutSettings> | null | undefined): ScoutSettings => ({
  ...DEFAULT_SETTINGS,
  ...(s ?? {}),
  unions: s?.unions ?? [],
  tierKeywords: {
    highSchool: s?.tierKeywords?.highSchool ?? [],
    premier: s?.tierKeywords?.premier ?? [],
  },
  schoolCompetitions: s?.schoolCompetitions ?? [],
  websportsMinLeagueGames: s?.websportsMinLeagueGames ?? DEFAULT_SETTINGS.websportsMinLeagueGames,
});

/* ─── Names ─── */

const GENERIC = new Set([
  'cc',
  'club',
  'cricket',
  'the',
  'of',
  'and',
  'xi',
  'team',
  'side',
  'sports',
]);

const words = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w && !GENERIC.has(w));

/** How alike two team names are, 0–1: equal words 1; one inside the other 0.9; else overlap. */
export function nameSimilarity(a: string, b: string): number {
  const wa = words(a);
  const wb = words(b);
  if (!wa.length || !wb.length) return 0;
  if (wa.join(' ') === wb.join(' ')) return 1;
  const sa = new Set(wa);
  const sb = new Set(wb);
  const shared = [...sa].filter((w) => sb.has(w)).length;
  if (!shared) return 0;
  if (shared === Math.min(sa.size, sb.size)) return 0.9;
  return shared / new Set([...sa, ...sb]).size;
}

type Side = 'home' | 'away';
const other = (s: Side): Side => (s === 'home' ? 'away' : 'home');

/** The names a fixture side goes by: its label, and its club's name and short name. */
function sideNames(f: SourceFixture, s: Side, clubs: Map<string, SourceClub>): string[] {
  const club = clubs.get((s === 'home' ? f.homeClubId : f.awayClubId) ?? '');
  return [s === 'home' ? f.homeName : f.awayName, club?.name, club?.short].filter(
    (x): x is string => !!x,
  );
}

/** The side a batting team name belongs to, when the names say so clearly (rule a). */
export function matchBattingSide(
  battingTeamName: string,
  f: SourceFixture,
  clubs: Map<string, SourceClub>,
): Side | null {
  const score = (s: Side) =>
    Math.max(0, ...sideNames(f, s, clubs).map((n) => nameSimilarity(battingTeamName, n)));
  const h = score('home');
  const a = score('away');
  if (Math.max(h, a) < 0.5 || Math.abs(h - a) < 0.2) return null;
  return h > a ? 'home' : 'away';
}

/** Rule b: who batted first, from the result ("won by N runs" = batted first). */
function battedFirstFromResult(f: SourceFixture): Side | null {
  const r = f.result;
  if (!r || (r.winner !== 'home' && r.winner !== 'away')) return null;
  const t = r.summary ?? '';
  if (/won by (?:an innings|\d+\s*runs?)/i.test(t)) return r.winner;
  if (/won by \d+\s*wickets?/i.test(t)) return other(r.winner);
  return null;
}

/** Which fixture side batted in each innings, and whether any of it is a guess (rule c). */
export function battingSides(
  sc: SourceScorecard,
  f: SourceFixture,
  clubs: Map<string, SourceClub>,
): { sides: Side[]; guessed: boolean } {
  const named = sc.innings.map((i) => matchBattingSide(i.battingTeamName, f, clubs));
  const n = sc.innings.length;
  const first2 = named.slice(0, 2);
  let firstSide: Side | null = null;
  let guessed = false;
  if (first2[0] && first2[1] && first2[0] === first2[1]) {
    // Both of the first two innings read as one side: the names can't be trusted here.
    first2[0] = first2[1] = null;
  }
  if (first2[0]) firstSide = first2[0];
  else if (first2[1]) firstSide = other(first2[1]);
  else firstSide = battedFirstFromResult(f);
  if (!firstSide) {
    firstSide = 'home';
    guessed = n > 0;
  }
  const sides: Side[] = [];
  for (let k = 0; k < n; k++) {
    if (k < 2) {
      sides.push(k === 0 ? firstSide : other(firstSide));
      continue;
    }
    const s = named[k];
    if (s) sides.push(s);
    else {
      sides.push(k % 2 === 0 ? firstSide : other(firstSide));
      guessed = true;
    }
  }
  return { sides, guessed };
}

/* ─── Scorecards → ScoutMatch ─── */

const notOut = (s: string) => /^not out$/i.test(s.trim());

function inningsFrom(inn: SourceScorecardInnings, bat: string, fld: string): ScoutInnings {
  const batting: ScoutBatRow[] = [...inn.batters]
    .sort((a, b) => a.order - b.order)
    .map((b) => ({
      n: b.name,
      pos: b.order,
      r: b.runs,
      b: b.ballsFaced,
      f4: b.fours,
      f6: b.sixes,
      out: notOut(b.howOut) ? 'not out' : b.howOut.trim(),
      // Dots faced only on a v2 card: absent stays left out (unknown), never 0.
      ...(typeof b.dots === 'number' ? { dots: b.dots } : {}),
    }));
  const bowling: ScoutBowlRow[] = [...inn.bowlers]
    .sort((a, b) => a.order - b.order)
    .map((b) => ({
      n: b.name,
      o: b.overs,
      m: b.maidens,
      r: b.runsConceded,
      w: b.wickets,
      wd: b.wides,
      nb: b.noBalls,
      dots: typeof b.dots === 'number' ? b.dots : null,
    }));
  const balls = inn.balls?.length ? inn.balls : undefined;
  return {
    bat,
    fld,
    total: inn.totalRuns,
    wkts: inn.wickets,
    overs: inn.overs,
    extras: inn.extras.total,
    exb: {
      w: inn.extras.wides,
      nb: inn.extras.noBalls,
      b: inn.extras.byes,
      lb: inn.extras.legByes,
    },
    batting,
    bowling,
    fow: inn.fallOfWickets.map((w) => ({
      wkt: w.wicket,
      score: w.runs,
      batter: w.batterName,
      over: w.overs,
    })),
    // The over-by-over record from a v2 card (or its deliveries); absent: unknown (empty),
    // never zeros.
    perOver: inn.perOver?.length ? inn.perOver : balls ? perOverFromBalls(balls) : [],
    ...(balls ? { balls } : {}),
  };
}

/** [over (1-based), runs, wickets] per over, from the deliveries (over is 0-based there). */
function perOverFromBalls(balls: NonNullable<ScoutInnings['balls']>): [number, number, number][] {
  const by = new Map<number, [number, number, number]>();
  for (const [over, , , , bat, , extraRuns, wicket] of balls) {
    const row = by.get(over) ?? [over + 1, 0, 0];
    row[1] += bat + extraRuns;
    row[2] += wicket;
    by.set(over, row);
  }
  return [...by.values()].sort((a, b) => a[0] - b[0]);
}

/** 'balls' when every innings carries its deliveries; else 'scorecard'. */
const detailOf = (sc: SourceScorecard): 'scorecard' | 'balls' =>
  sc.innings.length > 0 && sc.innings.every((i) => (i.balls?.length ?? 0) > 0)
    ? 'balls'
    : 'scorecard';

/** The format word a match is filed under ("T20", "40-Over"); "" when nothing says. */
export function formatLabel(f: SourceFixture): string {
  const o = f.maxOvers ?? null;
  if (o === 20) return 'T20';
  if (o === 10) return 'T10';
  if (o) return `${o}-Over`;
  const t = `${f.seriesName} ${f.leagueName ?? ''} ${f.division ?? ''}`.toLowerCase();
  if (/\bt20\b/.test(t)) return 'T20';
  if (/\bt10\b/.test(t)) return 'T10';
  return '';
}

export function scoutMatchFrom(
  f: SourceFixture,
  sc: SourceScorecard,
  clubs: Map<string, SourceClub>,
): { match: ScoutMatch; guessed: boolean } {
  const { sides, guessed } = battingSides(sc, f, clubs);
  const label = (s: Side) => (s === 'home' ? f.homeName : f.awayName);
  const r = f.result;
  const winner = r?.winner === 'home' ? f.homeName : r?.winner === 'away' ? f.awayName : null;
  return {
    guessed,
    match: {
      id: `fx-${f.fixtureId}`,
      date: f.date,
      event: formatLabel(f),
      stage: f.division || f.seriesName,
      overs: f.maxOvers ?? 0,
      venue: f.venue ?? '',
      home: f.homeName,
      away: f.awayName,
      winner,
      result: r?.summary ?? (r?.noResult ? 'No result' : ''),
      innings: sc.innings.map((inn, k) =>
        inningsFrom(inn, label(sides[k]), label(other(sides[k]))),
      ),
      detail: detailOf(sc),
    },
  };
}

/** The age group for an event, from its names ("U13"; senior sides "Senior"). */
const ageGroupOf = (...names: string[]) => {
  const a = ageOf(...names.filter(Boolean));
  return a === 'Open' ? 'Senior' : a;
};

export interface DerivedEvents {
  events: ScoutingEvent[];
  /** Scorecards turned into matches. */
  scorecards: number;
  /** Of those, the ones with every delivery (`detail: 'balls'`). */
  withBalls: number;
  /** Matches whose batting sides were set by innings order (no name or result signal). */
  guessedSides: number;
  /** Scorecards with no fixture to place them. */
  orphans: number;
  /** Date range of the scorecards. */
  from: string | null;
  to: string | null;
}

/**
 * One league event per series, from the client's synced scorecards. The client's own sides
 * (fixture home/away mapped through the client's club ids) are `ourTeams`; the event's union is
 * the client's slug, so it is always the client's.
 */
export function eventsFromPlatform(input: {
  client: SourceClient;
  clubs: SourceClub[];
  fixtures: SourceFixture[];
  scorecards: SourceScorecard[];
}): DerivedEvents {
  const clubs = new Map(input.clubs.map((c) => [c.id, c]));
  const fixtures = new Map(input.fixtures.map((f) => [`${f.seriesId}|${f.fixtureId}`, f]));
  const bySeries = new Map<string, { f: SourceFixture; m: ScoutMatch }[]>();
  let guessedSides = 0;
  let orphans = 0;
  let used = 0;
  let withBalls = 0;
  for (const sc of input.scorecards) {
    const f = fixtures.get(`${sc.seriesId}|${sc.fixtureId}`);
    if (!f || !sc.innings?.length) {
      orphans++;
      continue;
    }
    const { match, guessed } = scoutMatchFrom(f, sc, clubs);
    if (guessed) guessedSides++;
    if (match.detail === 'balls') withBalls++;
    used++;
    bySeries.set(f.seriesId, [...(bySeries.get(f.seriesId) ?? []), { f, m: match }]);
  }
  const events: ScoutingEvent[] = [];
  for (const [seriesId, list] of bySeries) {
    const f0 = list[0].f;
    const ours = new Set<string>();
    for (const { f } of list) {
      if (f.homeClubId && clubs.has(f.homeClubId)) ours.add(f.homeName);
      if (f.awayClubId && clubs.has(f.awayClubId)) ours.add(f.awayName);
    }
    const matches = list
      .map((x) => x.m)
      .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    const ev = eventFromMatches(
      {
        id: `platform-${seriesId}`,
        name: f0.leagueName || f0.seriesName,
        ageGroup: ageGroupOf(f0.seriesName, f0.leagueName ?? '', f0.division ?? ''),
        source: `${input.client.name} · ${matches.length} synced scorecard${matches.length === 1 ? '' : 's'} (batting, bowling, fall of wickets)`,
        union: input.client.slug,
        ourTeams: [...ours],
      },
      matches,
    );
    // A series is a league, whatever its size; no scouting report stands behind it.
    events.push({ ...ev, kind: 'league', profiles: [] });
  }
  events.sort((a, b) => b.dates.to.localeCompare(a.dates.to) || a.name.localeCompare(b.name));
  const dates = input.scorecards
    .map((sc) => fixtures.get(`${sc.seriesId}|${sc.fixtureId}`)?.date)
    .filter((d): d is string => !!d)
    .sort();
  return {
    events,
    scorecards: used,
    withBalls,
    guessedSides,
    orphans,
    from: dates[0] ?? null,
    to: dates[dates.length - 1] ?? null,
  };
}

/* ─── Fixtures with results → PathMatch ─── */

const hasAny = (text: string, list: string[]) =>
  list.some((w) => !!w.trim() && text.toLowerCase().includes(w.trim().toLowerCase()));

export function siteOf(f: SourceFixture, settings: ScoutSettings): Site {
  return hasAny(
    `${f.seriesName} ${f.leagueName ?? ''} ${f.division ?? ''}`,
    settings.schoolCompetitions,
  )
    ? 'school'
    : 'club';
}

/** Results of the client's own fixtures, placed on the pathway. */
export function pathMatchesFromFixtures(
  fixtures: SourceFixture[],
  scorecards: SourceScorecard[],
  settings: ScoutSettings,
  clubList: SourceClub[] = [],
): PathMatch[] {
  const cards = new Map(scorecards.map((s) => [`${s.seriesId}|${s.fixtureId}`, s]));
  const clubs = new Map(clubList.map((c) => [c.id, c]));
  const out: PathMatch[] = [];
  for (const f of fixtures) {
    const r = f.result;
    if (!r) continue;
    const site = siteOf(f, settings);
    const competition = f.leagueName || f.seriesName;
    const division = f.division ?? '';
    // Overs faced from the scorecard when there is one; the allotment from the fixture.
    const sc = cards.get(`${f.seriesId}|${f.fixtureId}`);
    const sides = sc ? battingSides(sc, f, clubs).sides : [];
    const facedOf = (s: Side) =>
      sc?.innings
        .filter((_, k) => sides[k] === s)
        .map((i) => i.overs)
        .join(' & ') ?? '';
    const oversText = (s: Side) => {
      const faced = facedOf(s);
      return f.maxOvers ? `${faced}/${f.maxOvers}` : faced;
    };
    const pair: [ReturnType<typeof sideFromScore>, ReturnType<typeof sideFromScore>] = [
      sideFromScore(f.homeName, r.homeScore ?? '', oversText('home')),
      sideFromScore(f.awayName, r.awayScore ?? '', oversText('away')),
    ];
    for (const x of pair) x.clubKey = `${site}:${x.clubKey}`;
    const parsed = parseResult(r.summary ?? '', pair, 'completed');
    const winner: 0 | 1 | null =
      r.winner === 'home' ? 0 : r.winner === 'away' ? 1 : r.winner === 'tie' ? null : parsed.winner;
    const kind = r.noResult
      ? ('no-result' as const)
      : r.winner === 'tie'
        ? ('tie' as const)
        : parsed.kind;
    const allotted = pair[0].allotted ?? pair[1].allotted;
    const innings = Math.max(pair[0].innings.length, pair[1].innings.length);
    const faced = Math.max(0, ...pair.map((x) => x.balls ?? 0)) || null;
    out.push({
      id: `fx-${f.fixtureId}`,
      site,
      competition,
      division,
      type: matchType(`${f.seriesName} ${division}`),
      date: f.date,
      venue: f.venue ?? '',
      status: 'completed',
      sides: pair,
      result: { ...parsed, kind, winner: r.noResult ? null : winner },
      tier: tierOf(site, competition, division, settings.tierKeywords),
      gender: genderOf(competition, division, f.homeName, f.awayName),
      age: ageOf(division, competition, f.homeName, f.awayName),
      format: formatOf(allotted, innings, faced, division, competition, f.seriesName),
      group: division || competition,
    });
  }
  return out;
}

/** Same game in two sources: same date and the same two sides (names normalised). */
export const pathKey = (m: PathMatch) =>
  `${m.date}|${m.sides
    .map((s) => words(sideName(s.name)).join(''))
    .sort()
    .join('|')}`;

/**
 * Uploaded results first (their exports carry overs and allotments), then the client's own
 * fixtures not already there.
 */
export function mergePathMatches(uploaded: PathMatch[], derived: PathMatch[]): PathMatch[] {
  const seen = new Set<string>();
  const ids = new Set<string>();
  const out: PathMatch[] = [];
  for (const m of [...uploaded, ...derived]) {
    const k = pathKey(m);
    if (seen.has(k) || ids.has(m.id)) continue;
    seen.add(k);
    ids.add(m.id);
    out.push(m);
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/* ─── WebSports: keep the client's sides' games ─── */

const clubWords = (team: string) => words(clubName(team)).join('');

/**
 * The clubs and schools that are the client's: those with `minGames`+ league games (not
 * representative) in its results, so a touring side that met it once is an opponent.
 */
export function ownClubs(results: PathMatch[], minGames: number): Set<string> {
  const games = new Map<string, number>();
  for (const m of results)
    if (m.type === 'league' && m.tier !== 'representative')
      for (const s of m.sides) {
        const k = clubWords(s.name);
        games.set(k, (games.get(k) ?? 0) + 1);
      }
  return new Set([...games].filter(([, n]) => n >= minGames).map(([k]) => k));
}

/** A WebSports export as the client's event: only games one of its sides played. */
export function websportsEvent(
  text: string,
  file: { fileId: string; name: string },
  results: PathMatch[],
  settings: ScoutSettings,
  client: SourceClient,
): { event: ScoutingEvent | null; games: number; note?: string } {
  const own = ownClubs(results, settings.websportsMinLeagueGames);
  const isOurs = (team: string) => own.has(clubWords(team));
  const games = parseWebSports(text, (g) => g.teams.some(isOurs));
  if (!games.length)
    return {
      event: null,
      games: 0,
      note: own.size
        ? `${file.name}: no game by a ${client.name} side — nothing kept.`
        : `${file.name}: no side has ${settings.websportsMinLeagueGames}+ league games in ${possessive(client.name)} results, so none of its games can be told apart — upload a results export first.`,
    };
  const sides = [
    ...new Set(games.flatMap((g) => [g.home, g.away, ...(g.innings ?? []).map((i) => i.bat)])),
  ]
    .filter(isOurs)
    .sort();
  const label = settings.unions[0] || client.name;
  const event = eventFromMatches(
    {
      id: `websports-${file.fileId}`,
      name: `WebSports — ${label} sides (${file.name})`,
      ageGroup: ageGroupOf(...games.map((g) => `${g.competition} ${g.league}`)),
      source: `${client.name} · uploaded ${file.name} (WebSports Match Centre, ball by ball)`,
      union: client.slug,
      ourTeams: sides,
    },
    games,
  );
  return { event, games: games.length };
}

/* ─── Uploaded files ─── */

export interface LoadedFile {
  fileId: string;
  kind: ScoutFileKind;
  name: string;
  text: string;
}

export interface ParsedFiles {
  proMatches: ProMatch[];
  results: PathMatch[];
  events: ScoutingEvent[];
  /** Files whose ball-by-ball is in use (pro ball-by-ball actually attached, WebSports kept). */
  withBalls: number;
  errors: string[];
  notes: string[];
}

/** Every uploaded file, read with the same parsers the upload page previews with. */
export function parseFiles(
  files: LoadedFile[],
  derivedResults: PathMatch[],
  settings: ScoutSettings,
  client: SourceClient,
): ParsedFiles {
  const errors: string[] = [];
  const notes: string[] = [];
  let withBalls = 0;

  // Pro: scorecards and ball-by-ball paired exactly as an upload is.
  const reads: ReadFile[] = files
    .filter((f) => f.kind === 'pro')
    .map((f) => readFile(f.name, f.text));
  const plan = planImport([], reads);
  for (const it of plan.items) {
    if (it.outcome === 'error' || it.outcome === 'unrecognised')
      errors.push(`${it.name}: ${it.summary || 'not a scorecard or ball-by-ball file'}`);
    else if (it.outcome === 'conflict') notes.push(`${it.name}: ${it.warnings.join(' ')}`);
  }
  // A ball-by-ball file counts only when the plan attached it (a new match, or the deliveries
  // of a stored scorecard) — not when it conflicts with its scorecard and is left out.
  withBalls += new Set(
    plan.items
      .filter(
        (it) => it.kind === 'ball-by-ball' && (it.outcome === 'new' || it.outcome === 'adds-balls'),
      )
      .map((it) => it.name),
  ).size;
  const proMatches = plan.save.sort(
    (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id),
  );

  // Results exports.
  const results: PathMatch[] = [];
  for (const f of files.filter((x) => x.kind === 'results')) {
    if (!isResultsExport(f.text)) {
      errors.push(`${f.name}: not a results export (columns missing).`);
      continue;
    }
    results.push(...parseResults(f.text, settings.tierKeywords));
  }

  // WebSports: the client's sides, told apart by its results (uploaded and its own fixtures).
  const allResults = mergePathMatches(results, derivedResults);
  const events: ScoutingEvent[] = [];
  for (const f of files.filter((x) => x.kind === 'websports')) {
    const r = websportsEvent(f.text, f, allResults, settings, client);
    if (r.event) {
      events.push(r.event);
      withBalls++;
    }
    if (r.note) notes.push(r.note);
  }
  return { proMatches, results, events, withBalls, errors, notes };
}

/* ─── Names found in the client's data (settings suggestions) ─── */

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
