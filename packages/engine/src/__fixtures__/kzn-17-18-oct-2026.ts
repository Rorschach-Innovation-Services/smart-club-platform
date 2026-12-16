/**
 * A trimmed KZN Coastal weekend, 17–18 Oct 2026 (kzn-weekly-results posts 03, 04, 05 and 16),
 * shaped like the API's stored rows. Scores, margins, figures, venues and team names follow
 * the published posts; every PLAYER NAME is invented (clearly fictional, no real person), so
 * nothing personal is committed. Earlier Premier Group 1 rounds and the remaining scorecard rows
 * are made up so the log reproduces the published P/W/L/BP/PTS (Hillary/Malvern 5 from 5, 24 pts).
 *
 * Plus a few synthetic series for the cases the real weekend doesn't cover: a Premier Women
 * fixture with no result, one with a score missing its overs, an abandoned one, a knockout
 * cup and a series with no league.
 */
import type { PointsRules } from '../standings';
import type {
  PostsConfirmationInput,
  PostsResultInput,
  PostsScorecardInput,
  PostsSeasonRunInput,
  WeekendPostsInput,
} from '../resultPosts';
import type { PerformerInnings } from '../performers';
import type { Series } from '../types';

export const KZN_POINTS: PointsRules = {
  win: 4,
  tie: 2,
  noResult: 2,
  loss: 0,
  bonus: { minRunRateRatio: 1.25, points: 1 },
};
export const EMCU_POINTS: PointsRules = { win: 2, tie: 1, noResult: 1, loss: 0 };

export const LEAGUES = [
  { key: 'premier', label: 'Premier League', points: KZN_POINTS },
  { key: 'premier-women', label: 'Premier Women’s League', points: KZN_POINTS },
  { key: 'vets-promotion', label: 'Veterans Promotion', points: KZN_POINTS },
  { key: 'ko-cup', label: 'KO Cup', points: KZN_POINTS },
  { key: 'emcu', label: 'EMCU', points: EMCU_POINTS },
];

type Fx = {
  id: string;
  date: string;
  home: string;
  away: string;
  round?: number;
  venueName?: string;
  venueOverride?: string;
  venueId?: string;
  status?: string;
};

const series = (
  id: string,
  name: string,
  teams: Array<[string, string]>,
  fixtures: Fx[],
  extra: Record<string, unknown> = {},
): Series => ({
  id,
  name,
  startDate: '2026-09-19',
  teams: teams.map(([t]) => t),
  participants: teams.map(([teamId, n]) => ({ teamId, clubId: teamId, name: n })),
  fixtures: fixtures.map((f) => ({ status: 'scheduled', ...f })),
  maxOvers: 20,
  released: true,
  releasedAt: '2026-09-01T00:00:00Z',
  version: 1,
  ...extra,
});

/* ── Premier: season-run series (no leagueKey on the series). ── */

export const PREMIER_RUN: PostsSeasonRunInput = {
  id: 'run-premier',
  leagueKey: 'premier',
  stages: [
    {
      specId: 'groups',
      status: 'generated',
      groups: [
        { id: 'g1', label: 'Group 1', entrants: [], seriesId: 's-prem-g1' },
        { id: 'g2', label: 'Group 2', entrants: [], seriesId: 's-prem-g2' },
      ],
    },
  ],
};

const PREM_G1_TEAMS: Array<[string, string]> = [
  ['hm', 'Hillary/Malvern'],
  ['umz', 'Umzinto'],
  ['ukzn', 'UKZN'],
  ['aw', 'African Warriors'],
  ['cu', 'Chatsworth United'],
  ['delta', 'Delta'],
];

export const PREM_G1 = series(
  's-prem-g1',
  'Premier League Group 1',
  PREM_G1_TEAMS,
  [
    { id: 'f1', date: '2026-09-19', home: 'hm', away: 'delta' },
    { id: 'f2', date: '2026-09-19', home: 'aw', away: 'cu' },
    { id: 'f3', date: '2026-09-26', home: 'hm', away: 'ukzn' },
    { id: 'f4', date: '2026-09-26', home: 'delta', away: 'umz' },
    { id: 'f5', date: '2026-10-03', home: 'hm', away: 'aw' },
    { id: 'f6', date: '2026-10-03', home: 'ukzn', away: 'umz' },
    { id: 'f7', date: '2026-10-10', home: 'hm', away: 'cu' },
    { id: 'f8', date: '2026-10-10', home: 'delta', away: 'aw' },
    { id: 'f9', date: '2026-10-10', home: 'umz', away: 'cu' },
    // This weekend.
    { id: 'f10', date: '2026-10-17', home: 'hm', away: 'umz', venueName: 'Kingsmead Oval' },
    {
      id: 'f11',
      date: '2026-10-17',
      home: 'ukzn',
      away: 'aw',
      venueName: 'UKZN Oval',
      venueOverride: 'Amanzimtoti Oval 1',
    },
    { id: 'f12', date: '2026-10-18', home: 'cu', away: 'delta', venueId: 'v-chatsworth' },
    // Next weekend (must not count).
    { id: 'f13', date: '2026-10-24', home: 'hm', away: 'cu' },
  ],
  { seasonRunId: 'run-premier', stageSpecId: 'groups', groupId: 'g1' },
);

export const PREM_G2 = series(
  's-prem-g2',
  'Premier League Group 2',
  [
    ['ama', 'Amanzimtoti'],
    ['cru', 'Crusaders'],
    ['sn', 'Southern Natal'],
    ['har', 'Harlequins'],
    ['cs', 'Hollywoodbets Chatsworth Sporting'],
    ['dhsob', 'Rhythm DHSOB'],
  ],
  [
    { id: 'f1', date: '2026-10-17', home: 'ama', away: 'cru', venueName: 'Crusaders 1' },
    { id: 'f2', date: '2026-10-17', home: 'sn', away: 'har', venueName: 'Harlequins 1' },
    { id: 'f3', date: '2026-10-18', home: 'cs', away: 'dhsob', venueName: 'Amanzimtoti Oval 2' },
  ],
  { seasonRunId: 'run-premier', stageSpecId: 'groups', groupId: 'g2' },
);

/* ── Premier Women: synthetic edge cases. ── */

export const PREM_W = series(
  's-prem-w',
  'Premier Women',
  [
    ['kwm', 'KwaMashu'],
    ['dw', 'Delta'],
    ['csw', 'Chatsworth Sporting'],
    ['dhw', 'Rhythm DHSOB'],
  ],
  [
    { id: 'f1', date: '2026-10-18', home: 'kwm', away: 'dw' }, // no result yet
    { id: 'f2', date: '2026-10-18', home: 'csw', away: 'dhw' }, // score without overs
    { id: 'f3', date: '2026-10-17', home: 'kwm', away: 'csw' }, // abandoned
  ],
  { leagueKey: 'premier-women' },
);

/* ── Veterans Promotion Group 1: a competition series. ── */

export const VETS_PROMO_G1 = series(
  'c-vp-g1',
  'Veterans Promotion · Group 1',
  [
    ['fh', 'Forest Hills'],
    ['ec', 'East Coast'],
    ['hmv', 'Hillary/Malvern'],
    ['sxa', 'Simplex Reservoir Hills Crimson A'],
    ['csb', 'Hollywoodbets Chatsworth Sporting B'],
    ['mra', 'Meadowridge Sporting A'],
    ['dhb', 'Rhythm DHSOB B'],
  ],
  [
    { id: 'f1', date: '2026-10-17', home: 'fh', away: 'ec', venueName: 'Forest Hills SC' },
    { id: 'f2', date: '2026-10-17', home: 'hmv', away: 'sxa', venueName: 'Fairfield Park' },
    { id: 'f3', date: '2026-10-17', home: 'csb', away: 'mra', venueName: 'Chatsworth Oval' },
  ],
  {
    leagueKey: 'vets-promotion',
    competition: {
      id: 'c-vp',
      type: 'tournament',
      name: 'Veterans Promotion',
      format: { kind: 'groups-knockout', groups: 2, qualifiers: 2, legs: 1 },
      schedule: { startDate: '2026-10-10', everyDays: 7, times: [] },
      points: { win: 4, tie: 2, noResult: 2, loss: 0 },
      role: 'group',
      groupLabel: 'Group 1',
    },
  },
);

/* ── A knockout (no log) and a series with no league ("Other"). ── */

export const KO_CUP = series(
  'c-ko-ko',
  'KO Cup · Knockout',
  [
    ['k1', 'Crusaders'],
    ['k2', 'Delta'],
    ['k3', 'Saints'],
    ['k4', 'Phoenix'],
  ],
  [
    { id: 'f1', date: '2026-10-18', home: 'k1', away: 'k2', venueName: 'Crusaders 1' },
    { id: 'f2', date: '2026-10-18', home: 'k3', away: 'k4' },
    { id: 'f3', date: '2026-10-25', home: 'win:f1', away: 'win:f2' },
  ],
  {
    leagueKey: 'ko-cup',
    competition: {
      id: 'c-ko',
      type: 'tournament',
      name: 'KO Cup',
      format: { kind: 'knockout' },
      schedule: { startDate: '2026-10-18', everyDays: 7, times: [] },
      points: { win: 4, tie: 2, noResult: 2, loss: 0 },
      role: 'knockout',
    },
  },
);

export const FRIENDLY = series(
  's-friendly',
  'Union friendlies',
  [
    ['o1', 'Union XI'],
    ['o2', 'Press XI'],
  ],
  [{ id: 'f1', date: '2026-10-18', home: 'o1', away: 'o2', venueName: 'Kingsmead Oval' }],
);

/* ── Results. ── */

const at = (d: string) => `${d}T17:00:00.000Z`;
const res = (
  seriesId: string,
  fixtureId: string,
  homeScore: string | null,
  awayScore: string | null,
  winner: PostsResultInput['winner'],
  extra: Partial<PostsResultInput> = {},
): PostsResultInput => ({
  seriesId,
  fixtureId,
  homeScore,
  awayScore,
  winner,
  summary: null,
  method: null,
  noResult: false,
  resultSource: 'live',
  recordedAt: at('2026-10-18'),
  storedAt: at('2026-10-18'),
  ...extra,
});

export const RESULTS: PostsResultInput[] = [
  // Premier G1, earlier rounds.
  res('s-prem-g1', 'f1', '150/6 (20)', '140/8 (20)', 'home'), // no bonus (1.07)
  res('s-prem-g1', 'f2', '140/6 (20)', '100/9 (20)', 'home'), // AW bonus (1.4)
  res('s-prem-g1', 'f3', '180/5 (20)', '120/9 (20)', 'home'), // bonus (1.5)
  res('s-prem-g1', 'f4', '200/4 (20)', '100/10 (17)', 'home'), // bonus
  res('s-prem-g1', 'f5', '91/1 (9)', '90/10 (15.2)', 'home'), // bonus (chase)
  res('s-prem-g1', 'f6', '160/7 (20)', '95/10 (19)', 'home'), // bonus
  res('s-prem-g1', 'f7', '81/0 (8)', '80/10 (18)', 'home'), // bonus (chase)
  res('s-prem-g1', 'f8', '170/3 (20)', '110/9 (20)', 'home'), // bonus (1.545)
  res('s-prem-g1', 'f9', '120/8 (20)', '120/9 (20)', 'tie'),
  // Premier G1, this weekend.
  res('s-prem-g1', 'f10', '194/4 (20)', '131/10 (16.1)', 'home', {
    summary: 'Hillary/Malvern won by 63 runs',
    recordedAt: '2026-10-17T15:40:00.000Z',
    storedAt: '2026-10-17T15:41:00.000Z',
  }),
  res('s-prem-g1', 'f11', '160/3 (20)', '100/10 (17.1)', 'home', {
    summary: 'UKZN won by 60 runs',
    recordedAt: '2026-10-17T16:10:00.000Z',
  }),
  res('s-prem-g1', 'f12', '64/7 (19.4)', '67/1 (5.2)', 'away', {
    summary: 'Delta won by 9 wickets',
  }),
  // Premier G2 (CSA).
  res('s-prem-g2', 'f1', '142/7 (20)', '143/5 (16.3)', 'away', {
    summary: 'Crusaders won by 5 wickets',
  }),
  res('s-prem-g2', 'f2', '112/8 (20)', '114/2 (12.2)', 'away', {
    summary: 'Harlequins won by 8 wickets',
    resultSource: 'import',
  }),
  res('s-prem-g2', 'f3', '194/4 (20)', '77/10 (15.1)', 'home', {
    summary: 'Hollywoodbets Chatsworth Sporting won by 117 runs',
    resultSource: 'import',
  }),
  // Premier Women.
  res('s-prem-w', 'f2', '120/5', '100/9', 'home'),
  res('s-prem-w', 'f3', null, null, 'none', { method: 'abandoned', noResult: true }),
  // Veterans Promotion G1 — no summaries: margins and batting order are computed.
  res('c-vp-g1', 'f1', '163/6 (20)', '118/8 (20)', 'home'),
  res('c-vp-g1', 'f2', '131/4 (15)', '130/8 (20)', 'home'),
  res('c-vp-g1', 'f3', '136/4 (20)', '137/5 (16.1)', 'away'),
  // KO Cup and the friendly.
  res('c-ko-ko', 'f1', '170/6 (20)', '120/10 (18)', 'home', {
    summary: 'Crusaders won by 50 runs',
  }),
  res('c-ko-ko', 'f2', '99/10 (19)', '100/3 (12)', 'away', { summary: 'Phoenix won by 7 wickets' }),
  res('s-friendly', 'f1', '150/5 (20)', '149/7 (20)', 'home', { summary: 'Union XI won by 1 run' }),
  // A cleared result is ignored.
  { seriesId: 's-prem-g1', fixtureId: 'f13', cleared: true, storedAt: at('2026-10-18') },
];

export const CONFIRMATIONS: PostsConfirmationInput[] = [
  {
    seriesId: 's-prem-g1',
    fixtureId: 'f10',
    recordedAt: '2026-10-17T15:40:00.000Z',
    confirmedAt: '2026-10-18T08:00:00.000Z',
    confirmedBy: 'office@kzncu',
  },
  {
    // Confirmed an earlier version of the UKZN result.
    seriesId: 's-prem-g1',
    fixtureId: 'f11',
    recordedAt: '2026-10-17T15:00:00.000Z',
    confirmedAt: '2026-10-17T15:30:00.000Z',
    confirmedBy: 'office@kzncu',
  },
];

/* ── Scorecards. ── */

const bat = (order: number, name: string, runs: number, balls: number, howOut = 'b X') => ({
  order,
  name,
  runs,
  ballsFaced: balls,
  fours: 0,
  sixes: 0,
  strikeRate: 0,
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
const innings = (
  battingTeamName: string,
  totalRuns: number,
  wickets: number,
  overs: string,
  batters: ReturnType<typeof bat>[],
  bowlers: ReturnType<typeof bowl>[],
): PerformerInnings =>
  ({
    battingTeamName,
    totalRuns,
    wickets,
    overs,
    extras: { byes: 0, legByes: 0, wides: 0, noBalls: 0, penalties: 0, total: 0 },
    batters,
    bowlers,
    fallOfWickets: [],
  }) as PerformerInnings;

const card = (
  seriesId: string,
  fixtureId: string,
  inns: PerformerInnings[],
  extra: Partial<PostsScorecardInput> = {},
): PostsScorecardInput => ({
  seriesId,
  fixtureId,
  available: true,
  innings: inns,
  fetchedAt: '2026-10-18T18:52:00.000Z',
  ...extra,
});

export const SCORECARDS: PostsScorecardInput[] = [
  // Hillary/Malvern v Umzinto: the medicoach team names don't match smart club's.
  card('s-prem-g1', 'f10', [
    innings(
      'HMCC 1st XI',
      194,
      4,
      '20',
      [
        bat(1, 'Arlo Testwell', 78, 46),
        bat(2, 'Benji Sample', 60, 31, 'not out'),
        bat(3, 'Cody Fakir', 30, 25, 'run out (Dummett)'),
      ],
      [
        bowl(1, 'Alex Example', '4', 30, 1),
        bowl(2, 'Elias Notreal', '4', 16, 1),
        bowl(3, 'Fynn Dummett', '4', 45, 1),
      ],
    ),
    innings(
      'Umzinto Cricket Club',
      131,
      10,
      '16.1',
      [
        bat(1, 'Fynn Dummett', 42, 26),
        bat(2, 'Gus Inventa', 42, 30),
        bat(3, 'Hal Fictio', 20, 15, 'run out (Mockford)'),
        bat(4, 'Ivo Pretend', 10, 8, 'run out (Mockford)'),
      ],
      [
        // Mockford ran out two more batters: run-outs are never bowler wickets.
        bowl(1, 'Jasper Mockford', '4', 19, 3),
        bowl(2, 'Kit Stubbs', '4', 25, 3),
        bowl(3, 'Lex Fixture', '3.1', 30, 2),
      ],
    ),
  ]),
  // UKZN v African Warriors.
  card('s-prem-g1', 'f11', [
    innings(
      'UKZN',
      160,
      3,
      '20',
      [bat(1, 'Mika Nobody', 47, 30, 'not out'), bat(2, 'Ned Example', 40, 33)],
      [bowl(1, 'Otto Unreal', '4', 15, 1), bowl(2, 'Pip Fabler', '4', 33, 1)],
    ),
    innings(
      'African Warriors',
      100,
      10,
      '17.1',
      [bat(1, 'Sol Pseudo', 46, 41), bat(2, 'Tad Invent', 12, 14)],
      [bowl(1, 'Quinn Storybook', '4', 14, 3), bowl(2, 'Rex Dummy', '4', 20, 2)],
    ),
  ]),
  // Chatsworth United v Delta (f12): no card row yet → scorecard still coming.
  // Premier G2 f3, imported from CSA.
  card(
    's-prem-g2',
    'f3',
    [
      innings(
        'Hollywoodbets Chatsworth Sporting',
        194,
        4,
        '20',
        [bat(1, 'Uri Madeupson', 45, 31, 'not out')],
        [bowl(1, 'Vic Testcase', '4', 16, 2)],
      ),
      innings(
        'Rhythm DHSOB',
        77,
        10,
        '15.1',
        [bat(1, 'Wes Standin', 21, 18)],
        [bowl(1, 'Xan Fauxman', '4', 8, 6)],
      ),
    ],
    { fetchedAt: '2026-10-19T06:00:00.000Z' },
  ),
  // Vets Promotion: Forest Hills v East Coast — medicoach knows it, but no card will come.
  card('c-vp-g1', 'f1', [], { available: false, terminal: true }),
  // Chatsworth B v Meadowridge A: the chase was captured under Simplex B and scoring carried
  // on to 150/9 — that innings disagrees with the result, so Meadowridge's lines stay TBC.
  card('c-vp-g1', 'f3', [
    innings(
      'Hollywoodbets Chatsworth Sporting B',
      136,
      4,
      '20',
      [bat(1, 'Yuri Mockett', 31, 22, 'not out')],
      [bowl(1, 'Zed Sampleton', '4', 22, 2)],
    ),
    innings(
      'Simplex Reservoir Hills Crimson B',
      150,
      9,
      '20',
      [bat(1, 'Wrong Name', 40, 30)],
      [bowl(1, 'Abe Notaname', '4', 44, 3)],
    ),
  ]),
  // KO Cup f1: innings names that match nothing, and totals that match nothing either.
  card('c-ko-ko', 'f1', [
    innings('Team One', 1, 0, '1', [bat(1, 'A', 1, 1)], [bowl(1, 'B', '1', 1, 0)]),
    innings('Team Two', 2, 0, '1', [bat(1, 'C', 2, 1)], [bowl(1, 'D', '1', 0, 0)]),
  ]),
];

export const KZN_WEEKEND: WeekendPostsInput = {
  from: '2026-10-17',
  to: '2026-10-18',
  series: [PREM_G1, PREM_G2, PREM_W, VETS_PROMO_G1, KO_CUP, FRIENDLY],
  seasonRuns: [PREMIER_RUN],
  results: RESULTS,
  confirmations: CONFIRMATIONS,
  scorecards: SCORECARDS,
  leagues: LEAGUES,
  venues: [{ id: 'v-chatsworth', name: 'Chatsworth Oval' }],
  now: '2026-10-19T07:00:00.000Z',
};
