/**
 * How long the operator Scouting provider's parse/map pipeline (src/scouting/data.tsx) takes for
 * a large client: 2,000 uploaded franchise scorecards (one Scorecard CSV per match, the export's
 * own layout) and 3,000 synced scorecards with their fixtures. Everything is invented and made in
 * memory; nothing is read from or written to disk.
 *
 *   npx vite-node scripts/scouting-perf.ts
 *
 * Prints the time per stage, the same stages the provider runs on every load.
 */
import { performance } from 'node:perf_hooks';
import { bat, card } from '../src/scouting/__fixtures__/pro-csv-fixtures';
import {
  detectedNames,
  eventsFromPlatform,
  mergePathMatches,
  parseFiles,
  pathMatchesFromFixtures,
  withDefaults,
  type LoadedFile,
} from '../src/scouting/from-platform';
import { planImport, readFile } from '../src/scouting/match-import';
import type {
  SourceClient,
  SourceClub,
  SourceFixture,
  SourceScorecard,
  SourceScorecardInnings,
} from '../src/scouting/source-types';

const PRO_MATCHES = Number(process.env.PRO_MATCHES ?? 2000);
const SYNCED = Number(process.env.SYNCED ?? 3000);

const day = (n: number) =>
  new Date(Date.UTC(2019, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);

/* ── 2,000 uploaded franchise scorecards ── */

const FRANCHISES = [
  'Highveld Hawks',
  'Coastal Kestrels',
  'Inland Ibises',
  'Western Owls',
  'Bay Gulls',
  'River Herons',
];

function proCard(i: number): LoadedFile {
  const home = FRANCHISES[i % FRANCHISES.length];
  const away =
    FRANCHISES[(i + 1 + (i % 4)) % FRANCHISES.length] === home
      ? FRANCHISES[(i + 2) % FRANCHISES.length]
      : FRANCHISES[(i + 1 + (i % 4)) % FRANCHISES.length];
  const side = (team: string, label: string, total: number) => ({
    bat: team,
    label,
    total,
    extras: ['4w, 1nb, 0b, 2lb, 0p', 7] as [string, number],
    batting: bat(
      Array.from({ length: 11 }, (_, k) => [
        `${team.split(' ')[1]} Player${k + 1}`,
        k < 7 ? `(c) Fielder, (b) Bowler${k % 5}` : 'not out',
        10 + ((i + k) % 30),
        8 + ((i * 3 + k) % 20),
        (i + k) % 4,
        (i + k) % 2,
        3 + (k % 5),
      ]),
    ),
    bowling: Array.from(
      { length: 5 },
      (_, k) =>
        `"${team === home ? away : home} Bowler${k}","4","0","${25 + k}","${k % 3}","6.5","9","1","0"`,
    ).join('\n'),
    overs: '20',
    fow: Array.from(
      { length: 7 },
      (_, k) =>
        `"${team.split(' ')[1]} Player${k + 1}","${20 * (k + 1)}/${k + 1}","${2 * (k + 1)}.3"`,
    ).join('\n'),
  });
  const text = card({
    date: day(i),
    home,
    away,
    innings: [side(home, '1st innings', 150 + (i % 40)), side(away, '2nd innings', 140 + (i % 50))],
  });
  return {
    fileId: `p${i}`,
    kind: 'pro',
    name: `Scorecard CSV (${home} vs ${away}) ${day(i)}.csv`,
    text,
  };
}

/* ── 3,000 synced scorecards ── */

const CLUBS: SourceClub[] = Array.from({ length: 40 }, (_, k) => ({
  id: `c${k}`,
  name: `Club${k} Cricket Club`,
  short: `C${k}`,
}));

function synced(i: number): { f: SourceFixture; sc: SourceScorecard } {
  const h = i % 40;
  const a = (i * 7 + 3) % 40 === h ? (h + 1) % 40 : (i * 7 + 3) % 40;
  const f: SourceFixture = {
    seriesId: `s${i % 30}`,
    seriesName: `League ${i % 30} 2026`,
    leagueName: `Invented League ${i % 30}`,
    division: `Division ${String.fromCharCode(65 + (i % 4))}`,
    fixtureId: `f${i}`,
    date: day(i % 700),
    homeClubId: `c${h}`,
    awayClubId: `c${a}`,
    homeName: `Club${h} CC 1st XI`,
    awayName: `Club${a} CC 1st XI`,
    maxOvers: 40,
    result: {
      homeScore: '201/7',
      awayScore: '180/10',
      summary: `Club${h} CC 1st XI won by 21 runs`,
      winner: 'home',
      method: null,
      noResult: false,
    },
  };
  const inns = (team: string, opp: string, total: number): SourceScorecardInnings => ({
    battingTeamName: team,
    totalRuns: total,
    wickets: 7,
    overs: '40.0',
    extras: { byes: 1, legByes: 2, wides: 5, noBalls: 1, penalties: 0, total: 9 },
    batters: Array.from({ length: 11 }, (_, k) => ({
      order: k + 1,
      name: `${team} P${k}`,
      runs: 10 + k,
      ballsFaced: 12 + k,
      fours: 1,
      sixes: 0,
      strikeRate: 80,
      howOut: k < 7 ? `b ${opp} B${k % 5}` : 'not out',
    })),
    bowlers: Array.from({ length: 6 }, (_, k) => ({
      order: k + 1,
      name: `${opp} B${k}`,
      overs: '7.0',
      maidens: 0,
      runsConceded: 30,
      wickets: 1,
      economy: 4.3,
      wides: 1,
      noBalls: 0,
    })),
    fallOfWickets: Array.from({ length: 7 }, (_, k) => ({
      wicket: k + 1,
      runs: 20 * (k + 1),
      overs: `${4 * (k + 1)}.2`,
      batterName: `${team} P${k}`,
    })),
  });
  const sc: SourceScorecard = {
    seriesId: f.seriesId,
    fixtureId: f.fixtureId,
    fetchedAt: '2026-10-05T08:00:00Z',
    innings: [inns(`Club${h}`, `Club${a}`, 201), inns(`Club${a}`, `Club${h}`, 180)],
  };
  return { f, sc };
}

/* ── Run ── */

const timings: [string, number][] = [];
function time<T>(label: string, fn: () => T): T {
  const t0 = performance.now();
  const out = fn();
  timings.push([label, performance.now() - t0]);
  return out;
}

const files = Array.from({ length: PRO_MATCHES }, (_, i) => proCard(i));
const pairs = Array.from({ length: SYNCED }, (_, i) => synced(i));
const fixtures = pairs.map((p) => p.f);
const scorecards = pairs.map((p) => p.sc);
const client: SourceClient = { slug: 'perf', name: 'Perf Union' };
const settings = withDefaults({ franchise: 'Hawks' });

// The pro stage's parts, apart (parseFiles runs both).
const reads = time('pro: readFile × files', () => files.map((f) => readFile(f.name, f.text)));
time('pro: planImport (pairing, dedupe)', () => planImport([], reads));

const total0 = performance.now();
const derived = time('eventsFromPlatform (synced → events)', () =>
  eventsFromPlatform({ client, clubs: CLUBS, fixtures, scorecards }),
);
const derivedResults = time('pathMatchesFromFixtures', () =>
  pathMatchesFromFixtures(fixtures, scorecards, settings, CLUBS),
);
const parsed = time('parseFiles (read + plan + results + websports)', () =>
  parseFiles(files, derivedResults, settings, client),
);
const path = time('mergePathMatches', () => mergePathMatches(parsed.results, derivedResults));
time('detectedNames', () =>
  detectedNames({ proMatches: parsed.proMatches, results: parsed.results, fixtures, clubs: CLUBS }),
);
const total = performance.now() - total0;

const mb = files.reduce((n, f) => n + f.text.length, 0) / 1e6;
console.log(
  `\n${PRO_MATCHES} uploaded scorecards (${mb.toFixed(1)} MB of CSV) → ${parsed.proMatches.length} pro matches, ` +
    `${SYNCED} synced scorecards → ${derived.scorecards} matches in ${derived.events.length} events, ${path.length} pathway results\n`,
);
for (const [label, ms] of timings)
  console.log(`${label.padEnd(52)} ${ms.toFixed(0).padStart(7)} ms`);
console.log(
  `${'provider pipeline total (excl. the two pro parts above)'.padEnd(52)} ${total.toFixed(0).padStart(7)} ms`,
);
if (parsed.errors.length) console.log('errors:', parsed.errors.slice(0, 3));
