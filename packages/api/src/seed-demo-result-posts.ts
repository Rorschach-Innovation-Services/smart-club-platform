/**
 * Demo data for the admin "Results posts" page (`npm run dev:local:demo`, dolphins only).
 *
 * Seeds one KZN Coastal-style Premier weekend, always the weekend just played (dates are
 * relative to today in SAST), plus earlier rounds so the logs have something to show. It covers
 * every case the page has to explain:
 *
 *   - Group 1 (Medicoach Live results, `resultSource: 'live'`):
 *       f10 a confirmed bonus-point win whose scorecard names the sides differently
 *           ("HMCC 1st XI", "Umzinto Cricket Club"), so innings are matched by score;
 *       f11 an unconfirmed result with a scorecard;
 *       f12 a confirmed result with no scorecard yet.
 *   - Group 2 (CSA-imported Premier results, `resultSource: 'import'`, terminal cards with a
 *     `csa-` match id and a source link), as scripts/import-csa-scorecards.ts writes them.
 *   - The Premier T20 Cup: a knockout (results only, no log), with a semi-final next weekend
 *     still waiting on the winners.
 *
 * And the tenant config the page needs: `features.resultPosts`, `resultPosts.template`
 * ('dolphins-pipeline') and league `points` (KZN Coastal 4/2/2/0 plus the 1.25 run-rate
 * bonus; EMCU 2/1/1/0). The blank `dev:local` seed never calls this.
 *
 * Player names are made up. Writes go straight through the repo (no sync hooks, no notices).
 */
import { fixtureSyncRef } from './fixture-identity.js';
import type { InningsScorecardWire } from './medicoach-sync-contract.js';
import type {
  League,
  ResultConfirmation,
  Series,
  StoredFixtureResult,
  StoredFixtureScorecard,
  TenantConfig,
} from './types.js';

type PointsRules = NonNullable<League['points']>;

/** KZN Coastal leagues: 4 a win, 2 a tie or no result, plus 1 when the winner's run rate is ≥ 1.25× the loser's. */
export const DEMO_KZN_POINTS: PointsRules = {
  win: 4,
  tie: 2,
  noResult: 2,
  loss: 0,
  bonus: { minRunRateRatio: 1.25, points: 1 },
};
/** EMCU: 2 a win, no bonus. */
export const DEMO_EMCU_POINTS: PointsRules = { win: 2, tie: 1, noResult: 1, loss: 0 };

const KZN_COASTAL_LEAGUES = new Set([
  'premier',
  'promotion',
  'premierWomen',
  'promotion-women-s-league',
  'veterans',
]);

export const DEMO_RESULT_POSTS_TEMPLATE = 'dolphins-pipeline';

/* ───────────────────────────── Dates ───────────────────────────── */

/** Today's date (YYYY-MM-DD) in South Africa. */
export function todayInSast(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(now);
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * The Saturday of the last weekend that is fully over: Monday to Friday, the weekend just
 * gone; on a Saturday or Sunday, the weekend before (this one is still being played).
 */
export function demoWeekendSaturday(today: string): string {
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 = Sunday … 6 = Saturday
  const sinceSaturday = (dow + 1) % 7;
  return addDays(today, -sinceSaturday - (dow === 6 || dow === 0 ? 7 : 0));
}

/* ───────────────────────────── Builders ───────────────────────────── */

type Team = [id: string, name: string];
interface Fx {
  id: string;
  date: string;
  home: string;
  away: string;
  round: number;
  time?: string;
  venueName?: string;
  venueOverride?: string;
}

const RELEASED_AT = '2026-08-01T00:00:00.000Z';

function series(
  id: string,
  name: string,
  startDate: string,
  teams: Team[],
  fixtures: Fx[],
  competition: Record<string, unknown>,
): Series {
  return {
    id,
    name,
    startDate,
    teams: teams.map(([t]) => t),
    participants: teams.map(([teamId, n]) => ({ teamId, clubId: teamId, name: n })),
    fixtures: fixtures.map((f) => ({ time: '10:00', status: 'scheduled', ...f })),
    leagueKey: 'premier',
    kind: 'series',
    seriesType: 'T20 · 20 overs',
    maxOvers: 20,
    approved: true,
    released: true,
    releasedAt: RELEASED_AT,
    competition,
    version: 1,
  } as Series;
}

const bat = (order: number, name: string, runs: number, balls: number, howOut = 'b Bowler') => ({
  order,
  name,
  runs,
  ballsFaced: balls,
  fours: 0,
  sixes: 0,
  strikeRate: balls ? Math.round((runs / balls) * 10000) / 100 : 0,
  howOut,
});

const bowl = (order: number, name: string, overs: string, runs: number, wickets: number) => ({
  order,
  name,
  overs,
  maidens: 0,
  runsConceded: runs,
  wickets,
  economy: 0,
  wides: 0,
  noBalls: 0,
});

function innings(
  battingTeamName: string,
  totalRuns: number,
  wickets: number,
  overs: string,
  batters: ReturnType<typeof bat>[],
  bowlers: ReturnType<typeof bowl>[],
): InningsScorecardWire {
  return {
    battingTeamName,
    totalRuns,
    wickets,
    overs,
    extras: { byes: 0, legByes: 0, wides: 0, noBalls: 0, penalties: 0, total: 0 },
    batters,
    bowlers,
    fallOfWickets: [],
  };
}

export interface DemoResultPostsData {
  /** The demo weekend (Saturday, Sunday). */
  from: string;
  to: string;
  series: Series[];
  results: StoredFixtureResult[];
  confirmations: ResultConfirmation[];
  scorecards: StoredFixtureScorecard[];
}

/** The demo weekend's rows for `tenant`, relative to `today` (YYYY-MM-DD). Pure. */
export function buildDemoResultPosts(tenant: string, today: string): DemoResultPostsData {
  const sat = demoWeekendSaturday(today);
  const sun = addDays(sat, 1);
  const wk = (n: number) => addDays(sat, 7 * n);

  /* Premier League: two groups of a groups-and-knockout competition, following the league's points. */
  const premierComp = (groupLabel: string) => ({
    id: 'c-demo-rp-premier',
    type: 'tournament',
    name: 'Premier League',
    format: { kind: 'groups-knockout', groups: 2, qualifiers: 2, legs: 1 },
    schedule: { startDate: wk(-4), everyDays: 7, times: ['10:00'] },
    points: { win: 4, tie: 2, noResult: 2, loss: 0 }, // the default stamp: the league's points apply
    role: 'group',
    groupLabel,
  });

  const g1 = series(
    'c-demo-rp-premier-g1',
    'Premier League · Group 1',
    wk(-4),
    [
      ['rp-hm', 'Hillary/Malvern'],
      ['rp-umz', 'Umzinto'],
      ['rp-ukzn', 'UKZN'],
      ['rp-aw', 'African Warriors'],
      ['rp-cu', 'Chatsworth United'],
      ['rp-delta', 'Delta'],
    ],
    [
      { id: 'f1', round: 1, date: wk(-4), home: 'rp-hm', away: 'rp-delta' },
      { id: 'f2', round: 1, date: wk(-4), home: 'rp-aw', away: 'rp-cu' },
      { id: 'f3', round: 2, date: wk(-3), home: 'rp-hm', away: 'rp-ukzn' },
      { id: 'f4', round: 2, date: wk(-3), home: 'rp-delta', away: 'rp-umz' },
      { id: 'f5', round: 3, date: wk(-2), home: 'rp-hm', away: 'rp-aw' },
      { id: 'f6', round: 3, date: wk(-2), home: 'rp-ukzn', away: 'rp-umz' },
      { id: 'f7', round: 4, date: wk(-1), home: 'rp-hm', away: 'rp-cu' },
      { id: 'f8', round: 4, date: wk(-1), home: 'rp-delta', away: 'rp-aw' },
      { id: 'f9', round: 4, date: wk(-1), home: 'rp-umz', away: 'rp-cu' },
      // The demo weekend.
      {
        id: 'f10',
        round: 5,
        date: sat,
        home: 'rp-hm',
        away: 'rp-umz',
        venueName: 'Kingsmead Oval',
      },
      {
        id: 'f11',
        round: 5,
        date: sat,
        home: 'rp-ukzn',
        away: 'rp-aw',
        venueName: 'UKZN Oval',
        venueOverride: 'Amanzimtoti Oval 1',
      },
      {
        id: 'f12',
        round: 5,
        date: sun,
        home: 'rp-cu',
        away: 'rp-delta',
        venueName: 'Chatsworth Oval',
      },
      // Next weekend: not played yet.
      {
        id: 'f13',
        round: 6,
        date: wk(1),
        home: 'rp-hm',
        away: 'rp-cu',
        venueName: 'Kingsmead Oval',
      },
    ],
    premierComp('Group 1'),
  );

  const g2 = series(
    'c-demo-rp-premier-g2',
    'Premier League · Group 2',
    wk(-4),
    [
      ['rp-ama', 'Amanzimtoti'],
      ['rp-cru', 'Crusaders'],
      ['rp-sn', 'Southern Natal'],
      ['rp-har', 'Harlequins'],
      ['rp-hcs', 'Hollywoodbets Chatsworth Sporting'],
      ['rp-dhsob', 'Rhythm DHSOB'],
    ],
    [
      {
        id: 'f1',
        round: 1,
        date: wk(-1),
        home: 'rp-ama',
        away: 'rp-har',
        venueName: 'Amanzimtoti Oval 1',
      },
      {
        id: 'f2',
        round: 1,
        date: wk(-1),
        home: 'rp-cru',
        away: 'rp-dhsob',
        venueName: 'Crusaders 1',
      },
      {
        id: 'f3',
        round: 1,
        date: wk(-1),
        home: 'rp-sn',
        away: 'rp-hcs',
        venueName: 'Southern Natal',
      },
      // The demo weekend (CSA-scored).
      { id: 'f4', round: 2, date: sat, home: 'rp-ama', away: 'rp-cru', venueName: 'Crusaders 1' },
      { id: 'f5', round: 2, date: sat, home: 'rp-sn', away: 'rp-har', venueName: 'Harlequins 1' },
      {
        id: 'f6',
        round: 2,
        date: sun,
        home: 'rp-hcs',
        away: 'rp-dhsob',
        venueName: 'Amanzimtoti Oval 2',
      },
    ],
    premierComp('Group 2'),
  );

  const cup = series(
    'c-demo-rp-cup-ko',
    'Premier T20 Cup · Knockout',
    sun,
    [
      ['rp-cru', 'Crusaders'],
      ['rp-ukzn', 'UKZN'],
      ['rp-har', 'Harlequins'],
      ['rp-aw', 'African Warriors'],
    ],
    [
      {
        id: 'qf1',
        round: 1,
        date: sun,
        time: '13:30',
        home: 'rp-cru',
        away: 'rp-ukzn',
        venueName: 'Crusaders 1',
      },
      {
        id: 'qf2',
        round: 1,
        date: sun,
        time: '13:30',
        home: 'rp-har',
        away: 'rp-aw',
        venueName: 'Harlequins 1',
      },
      {
        id: 'sf1',
        round: 2,
        date: wk(1),
        time: '13:30',
        home: 'win:qf1',
        away: 'win:qf2',
        venueName: 'Kingsmead Oval',
      },
    ],
    {
      id: 'c-demo-rp-cup',
      type: 'tournament',
      name: 'Premier T20 Cup',
      format: { kind: 'knockout' },
      schedule: { startDate: sun, everyDays: 7, times: ['13:30'] },
      points: { win: 4, tie: 2, noResult: 2, loss: 0 },
      role: 'knockout',
      groupLabel: 'T20 Cup',
    },
  );

  const allSeries = [g1, g2, cup];
  const fixtureOf = (s: Series, id: string) =>
    (s.fixtures as Array<Fx & { syncRef?: string }>).find((f) => f.id === id)!;

  /* Results. */
  const results: StoredFixtureResult[] = [];
  const result = (
    s: Series,
    fixtureId: string,
    homeScore: string,
    awayScore: string,
    winner: 'home' | 'away' | 'tie',
    summary: string | null,
    source: 'live' | 'import' = 'live',
  ) => {
    const f = fixtureOf(s, fixtureId);
    const at = `${f.date}T${source === 'import' ? '18:30' : '16:40'}:00.000Z`;
    results.push({
      seriesId: s.id,
      fixtureId,
      ref: fixtureSyncRef(tenant, s.id, f),
      orderAt: at,
      recordedAt: at,
      storedAt: at,
      resultSource: source,
      noResult: false,
      homeScore,
      awayScore,
      winner,
      summary,
      method: winner === 'tie' ? 'tie' : 'normal',
      scoringSide: null,
    });
  };

  // Group 1, earlier rounds.
  result(g1, 'f1', '150/6 (20)', '140/8 (20)', 'home', 'Hillary/Malvern won by 10 runs');
  result(g1, 'f2', '140/6 (20)', '100/9 (20)', 'home', 'African Warriors won by 40 runs');
  result(g1, 'f3', '180/5 (20)', '120/9 (20)', 'home', 'Hillary/Malvern won by 60 runs');
  result(g1, 'f4', '200/4 (20)', '100/10 (17)', 'home', 'Delta won by 100 runs');
  result(g1, 'f5', '91/1 (9)', '90/10 (15.2)', 'home', 'Hillary/Malvern won by 9 wickets');
  result(g1, 'f6', '160/7 (20)', '95/10 (19)', 'home', 'UKZN won by 65 runs');
  result(g1, 'f7', '81/0 (8)', '80/10 (18)', 'home', 'Hillary/Malvern won by 10 wickets');
  result(g1, 'f8', '170/3 (20)', '110/9 (20)', 'home', 'Delta won by 60 runs');
  result(g1, 'f9', '120/8 (20)', '120/9 (20)', 'tie', 'Match tied');
  // Group 1, the demo weekend.
  result(g1, 'f10', '194/4 (20)', '131/10 (16.1)', 'home', 'Hillary/Malvern won by 63 runs');
  result(g1, 'f11', '160/3 (20)', '100/10 (17.1)', 'home', 'UKZN won by 60 runs');
  result(g1, 'f12', '64/9 (20)', '67/1 (5.2)', 'away', 'Delta won by 9 wickets');
  // Group 2: last weekend live, the demo weekend imported from CSA.
  result(g2, 'f1', '151/7 (20)', '139/9 (20)', 'home', 'Amanzimtoti won by 12 runs');
  result(g2, 'f2', '133/8 (20)', '134/6 (18.4)', 'away', 'Rhythm DHSOB won by 4 wickets');
  result(
    g2,
    'f3',
    '120/10 (19.2)',
    '121/2 (14)',
    'away',
    'Hollywoodbets Chatsworth Sporting won by 8 wickets',
  );
  result(g2, 'f4', '142/7 (20)', '143/5 (16.3)', 'away', 'Crusaders won by 5 wickets', 'import');
  result(g2, 'f5', '112/8 (20)', '114/2 (12.2)', 'away', 'Harlequins won by 8 wickets', 'import');
  result(
    g2,
    'f6',
    '194/4 (20)',
    '77/10 (15.1)',
    'home',
    'Hollywoodbets Chatsworth Sporting won by 117 runs',
    'import',
  );
  // The cup.
  result(cup, 'qf1', '170/6 (20)', '120/10 (18)', 'home', 'Crusaders won by 50 runs');
  result(cup, 'qf2', '99/10 (19)', '100/3 (12)', 'away', 'African Warriors won by 7 wickets');

  /* Confirmations: everything before the weekend, and some of it. Unconfirmed: G1 f11, G2's CSA imports, cup qf2. */
  const unconfirmed = new Set([
    `${g1.id}:f11`,
    `${g2.id}:f4`,
    `${g2.id}:f5`,
    `${g2.id}:f6`,
    `${cup.id}:qf2`,
  ]);
  const confirmations: ResultConfirmation[] = results
    .filter((r) => !unconfirmed.has(`${r.seriesId}:${r.fixtureId}`))
    .map((r) => ({
      seriesId: r.seriesId,
      fixtureId: r.fixtureId,
      recordedAt: r.recordedAt!,
      confirmedAt: addDays(r.recordedAt!.slice(0, 10), 1) + 'T07:30:00.000Z',
      confirmedBy: 'admin@dolphins.local',
    }));

  /* Scorecards for the weekend. G1 f12 and cup qf2 have none yet. */
  const fetchedAt = `${sun}T19:00:00.000Z`;
  const live = (
    s: Series,
    fixtureId: string,
    inns: InningsScorecardWire[],
  ): StoredFixtureScorecard => ({
    seriesId: s.id,
    fixtureId,
    medicoachMatchId: `demo-${s.id}-${fixtureId}`,
    medicoachTournamentId: 'demo-premier',
    schemaVersion: 1,
    fetchedAt,
    available: true,
    matchState: 'Complete',
    innings: inns,
  });
  const csa = (s: Series, fixtureId: string, matchId: number, inns: InningsScorecardWire[]) => ({
    ...live(s, fixtureId, inns),
    medicoachMatchId: `csa-${matchId}`,
    medicoachTournamentId: 'csa-613',
    terminal: true,
    sourceUrl: `https://cricketpvcms.co.za/tournaments/completed/613/${matchId}`,
  });

  const scorecards: StoredFixtureScorecard[] = [
    // Smart Club calls them Hillary/Malvern and Umzinto; the scorer's device doesn't.
    live(g1, 'f10', [
      innings(
        'HMCC 1st XI',
        194,
        4,
        '20',
        [
          bat(1, 'Liam Carver', 78, 46),
          bat(2, 'Ethan Moodley', 60, 31, 'not out'),
          bat(3, 'Keegan Hart', 30, 25, 'run out (Mbatha)'),
          bat(4, 'Ruan Visser', 12, 9),
          bat(5, 'Thabo Sithole', 6, 9, 'not out'),
        ],
        [
          bowl(1, 'Sbu Mbatha', '4', 30, 1),
          bowl(2, 'Pip Fabler', '4', 16, 1),
          bowl(3, 'Dean Govender', '4', 45, 1),
          bowl(4, 'Musa Cele', '4', 51, 0),
          bowl(5, 'Arjun Reddy', '4', 52, 0),
        ],
      ),
      innings(
        'Umzinto Cricket Club',
        131,
        10,
        '16.1',
        [
          bat(1, 'Dean Govender', 42, 26),
          bat(2, 'Musa Cele', 42, 30),
          bat(3, 'Arjun Reddy', 20, 15, 'run out (Carver)'),
          bat(4, 'Sbu Mbatha', 10, 8),
          bat(5, 'Pip Fabler', 9, 12, 'not out'),
        ],
        [
          bowl(1, 'Daniel Fourie', '3.1', 19, 3),
          bowl(2, 'Thabo Sithole', '4', 28, 2),
          bowl(3, 'Ruan Visser', '4', 40, 2),
          bowl(4, 'Keegan Hart', '4', 33, 2),
          bowl(5, 'Liam Carver', '1', 8, 0),
        ],
      ),
    ]),
    live(g1, 'f11', [
      innings(
        'UKZN',
        160,
        3,
        '20',
        [
          bat(1, 'Sanele Khumalo', 52, 38, 'not out'),
          bat(2, 'Pranav Singh', 47, 35),
          bat(3, 'Josh Peters', 31, 24),
        ],
        [bowl(1, 'Bongani Zulu', '4', 22, 2), bowl(2, 'Craig Adams', '4', 35, 1)],
      ),
      innings(
        'African Warriors',
        100,
        10,
        '17.1',
        [
          bat(1, 'Bongani Zulu', 33, 29),
          bat(2, 'Sizwe Dube', 21, 18),
          bat(3, 'Craig Adams', 15, 20, 'run out (Singh)'),
        ],
        [
          bowl(1, 'Yusuf Patel', '3.1', 14, 4),
          bowl(2, 'Josh Peters', '4', 20, 3),
          bowl(3, 'Pranav Singh', '4', 31, 2),
        ],
      ),
    ]),
    csa(g2, 'f4', 13660, [
      innings(
        'Amanzimtoti',
        142,
        7,
        '20',
        [bat(1, 'Nathan Pillay', 64, 49), bat(2, 'Kyle Botha', 28, 22)],
        [bowl(1, 'Siya Mkhize', '4', 24, 3), bowl(2, 'Jaden Naidoo', '4', 29, 2)],
      ),
      innings(
        'Crusaders',
        143,
        5,
        '16.3',
        [bat(1, 'Jaden Naidoo', 71, 44, 'not out'), bat(2, 'Ross Muller', 35, 30)],
        [bowl(1, 'Kyle Botha', '4', 27, 2), bowl(2, 'Nathan Pillay', '3.3', 30, 1)],
      ),
    ]),
    csa(g2, 'f5', 13661, [
      innings(
        'Southern Natal',
        112,
        8,
        '20',
        [bat(1, 'Andile Shezi', 40, 37), bat(2, 'Marc du Toit', 22, 25)],
        [bowl(1, 'Tim Erasmus', '4', 18, 3), bowl(2, 'Raees Khan', '4', 21, 2)],
      ),
      innings(
        'Harlequins',
        114,
        2,
        '12.2',
        [bat(1, 'Raees Khan', 58, 33, 'not out'), bat(2, 'Tim Erasmus', 39, 31)],
        [bowl(1, 'Andile Shezi', '3', 25, 1)],
      ),
    ]),
    csa(g2, 'f6', 13662, [
      innings(
        'Hollywoodbets Chatsworth Sporting',
        194,
        4,
        '20',
        [bat(1, 'Kevin Moodley', 102, 58), bat(2, 'Shaun Naicker', 44, 30, 'not out')],
        [bowl(1, 'Luke Jacobs', '4', 33, 2)],
      ),
      innings(
        'Rhythm DHSOB',
        77,
        10,
        '15.1',
        [bat(1, 'Luke Jacobs', 25, 21), bat(2, 'Ben Hughes', 14, 17)],
        [bowl(1, 'Vishen Rampersad', '3.1', 11, 5), bowl(2, 'Shaun Naicker', '4', 20, 3)],
      ),
    ]),
    live(cup, 'qf1', [
      innings(
        'Crusaders',
        170,
        6,
        '20',
        [bat(1, 'Ross Muller', 66, 41), bat(2, 'Siya Mkhize', 38, 27)],
        [bowl(1, 'Yusuf Patel', '4', 28, 3)],
      ),
      innings(
        'UKZN',
        120,
        10,
        '18',
        [bat(1, 'Sanele Khumalo', 45, 36)],
        [bowl(1, 'Jaden Naidoo', '4', 21, 4), bowl(2, 'Siya Mkhize', '4', 26, 3)],
      ),
    ]),
  ];

  return { from: sat, to: sun, series: allSeries, results, confirmations, scorecards };
}

/** The demo league points: KZN Coastal leagues with the bonus, EMCU without. Others unchanged. */
export function withDemoLeaguePoints(leagues: League[]): League[] {
  return leagues.map((l) =>
    KZN_COASTAL_LEAGUES.has(l.key)
      ? { ...l, points: DEMO_KZN_POINTS }
      : l.key.startsWith('emcu')
        ? { ...l, points: DEMO_EMCU_POINTS }
        : l,
  );
}

/**
 * Write the demo weekend for `tenant` and switch Results posts on for it. Run after the tenant
 * config and the demo cohort exist (local/server.ts, SEED_DEMO=1).
 */
export async function seedDemoResultPosts(
  tenant: string,
  now: Date = new Date(),
): Promise<{ from: string; to: string; results: number }> {
  // Imported here so the builders above stay pure (repo needs a table at import time).
  const repo = await import('./repo.js');
  const config = await repo.getTenantConfig(tenant);
  if (!config) throw new Error(`seedDemoResultPosts: no config for tenant "${tenant}"`);
  const next: TenantConfig = {
    ...config,
    features: { ...(config.features ?? {}), resultPosts: true },
    resultPosts: { template: DEMO_RESULT_POSTS_TEMPLATE },
    leagues: withDemoLeaguePoints(config.leagues ?? []),
  };
  await repo.putTenantConfig(next);

  const data = buildDemoResultPosts(tenant, todayInSast(now));
  for (const s of data.series) await repo.putSeries(tenant, s);
  for (const r of data.results) await repo.putFixtureResultIfNewer(tenant, r);
  for (const c of data.confirmations) await repo.putResultConfirmation(tenant, c);
  for (const sc of data.scorecards) await repo.putFixtureScorecard(tenant, sc);
  return { from: data.from, to: data.to, results: data.results.length };
}
