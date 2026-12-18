/**
 * One client's own data → the scouting shapes: synced scorecards placed on their fixtures,
 * honest about what a scorecard lacks, the client's sides marked as its own, and results merged
 * with uploaded exports. Invented names throughout.
 */
import { describe, it, expect } from 'vitest';
import {
  battingSides,
  eventsFromPlatform,
  mergePathMatches,
  ownClubs,
  parseFiles,
  pathMatchesFromFixtures,
  playedOvers,
  scoutMatchFrom,
  withDefaults,
} from './from-platform';
import { hawksPair } from './__fixtures__/pro-csv-fixtures';
import { parseResults, tierOf } from './pathways';
import { phaseSplit } from './scouting';
import { hasOvers, isLegalBall } from './scouting-matches';
import { shotsOf } from './scouting';
import { focusEvents, focusOf } from './scouting-focus';
import type {
  SourceClient,
  SourceClub,
  SourceFixture,
  SourceScorecard,
  SourceScorecardInnings,
} from './source-types';

const CLIENT: SourceClient = { slug: 'medi', name: 'Medi Union' };
// The client's own club; the scorer calls its side "Medicoach Mavericks", the fixture
// "Medicoach CC 1st XI" — neither is the club's name.
const CLUBS: SourceClub[] = [{ id: 'c1', name: 'Medicoach Cricket Club', short: 'MCC' }];

const fixture = (over: Partial<SourceFixture> = {}): SourceFixture => ({
  seriesId: 's1',
  seriesName: 'Premier League 2026',
  leagueName: 'Invented Premier League',
  division: 'Division A',
  fixtureId: 'f1',
  date: '2026-10-04',
  venue: 'Oval',
  homeClubId: 'c1',
  awayClubId: 'c9',
  homeName: 'Medicoach CC 1st XI',
  awayName: 'Rivers CC 1st XI',
  maxOvers: 50,
  result: {
    homeScore: '201/7',
    awayScore: '180/10',
    summary: 'Medicoach CC 1st XI won by 21 runs',
    winner: 'home',
    method: null,
    noResult: false,
  },
  ...over,
});

const innings = (
  battingTeamName: string,
  total: number,
  who: string[],
): SourceScorecardInnings => ({
  battingTeamName,
  totalRuns: total,
  wickets: 7,
  overs: '50.0',
  extras: { byes: 1, legByes: 2, wides: 5, noBalls: 1, penalties: 0, total: 9 },
  batters: [
    {
      order: 1,
      name: who[0],
      runs: 80,
      ballsFaced: 90,
      fours: 8,
      sixes: 2,
      strikeRate: 88.9,
      howOut: 'c Fielder One b Bowler One',
    },
    {
      order: 2,
      name: who[1],
      runs: 40,
      ballsFaced: 50,
      fours: 3,
      sixes: 0,
      strikeRate: 80,
      howOut: 'not out',
    },
  ],
  bowlers: [
    {
      order: 1,
      name: who[2],
      overs: '10.0',
      maidens: 1,
      runsConceded: 40,
      wickets: 3,
      economy: 4,
      wides: 2,
      noBalls: 0,
    },
  ],
  fallOfWickets: [{ wicket: 1, runs: 60, overs: '12.3', batterName: who[0] }],
});

const scorecard = (inns: SourceScorecardInnings[], over: Partial<SourceScorecard> = {}) => ({
  seriesId: 's1',
  fixtureId: 'f1',
  fetchedAt: '2026-10-05T08:00:00Z',
  innings: inns,
  ...over,
});

const MEDI_FIRST = scorecard([
  innings('Medicoach Mavericks', 201, ['Ann Medi', 'Bea Medi', 'Cal River']),
  innings('RCC Firsts', 180, ['Dan River', 'Eve River', 'Fay Medi']),
]);

describe('which side batted', () => {
  const clubs = new Map(CLUBS.map((c) => [c.id, c]));

  it('matches the scorer’s team name to the fixture side through the club’s name', () => {
    expect(battingSides(MEDI_FIRST, fixture(), clubs)).toEqual({
      sides: ['home', 'away'],
      guessed: false,
    });
  });

  it('falls back to the result when no name matches: the side that won by wickets batted second', () => {
    const sc = scorecard([
      innings('XI One', 150, ['a', 'b', 'c']),
      innings('XI Two', 151, ['d', 'e', 'f']),
    ]);
    const f = fixture({
      result: {
        ...fixture().result!,
        summary: 'Medicoach CC 1st XI won by 5 wickets',
        winner: 'home',
      },
    });
    expect(battingSides(sc, f, clubs)).toEqual({ sides: ['away', 'home'], guessed: false });
  });

  it('uses innings order only as the last resort, and says it guessed', () => {
    const sc = scorecard([
      innings('XI One', 150, ['a', 'b', 'c']),
      innings('XI Two', 150, ['d', 'e', 'f']),
    ]);
    const f = fixture({ result: { ...fixture().result!, summary: 'Match tied', winner: 'tie' } });
    expect(battingSides(sc, f, clubs)).toEqual({ sides: ['home', 'away'], guessed: true });
  });
});

describe('synced scorecards as events', () => {
  const derived = eventsFromPlatform({
    client: CLIENT,
    clubs: CLUBS,
    fixtures: [fixture()],
    scorecards: [MEDI_FIRST],
  });
  const ev = derived.events[0];

  it('makes one league event per series, named for its league, belonging to the client', () => {
    expect(derived.events).toHaveLength(1);
    expect(ev).toMatchObject({
      id: 'platform-s1',
      kind: 'league',
      name: 'Invented Premier League',
      union: 'medi',
      profiles: [],
    });
    expect(ev.source).toMatch(/Medi Union/);
    expect(ev.source).toBe('Medi Union · 1 synced scorecard (batting, bowling, fall of wickets)');
    expect(derived).toMatchObject({ scorecards: 1, guessedSides: 0, from: '2026-10-04' });
  });

  it('marks only the client’s own sides (from the fixture’s club ids) as ours', () => {
    const code = ev.teams.find((t) => t.name === 'Medicoach CC 1st XI')!.code;
    expect(ev.ourTeams).toEqual([code]);
    const m = ev.matches[0];
    expect(m.innings![0].bat).toBe(code);
    expect(m.innings![1].fld).toBe(code);
  });

  it('invents nothing a scorecard doesn’t have: no dot balls, no overs, no deliveries', () => {
    const m = ev.matches[0];
    expect(m.detail).toBe('scorecard');
    for (const inn of m.innings!) {
      expect(inn.perOver).toEqual([]);
      expect(inn.balls).toBeUndefined();
      for (const b of inn.bowling) expect(b.dots).toBeNull();
      for (const b of inn.batting) expect(b.dots).toBeUndefined();
    }
    expect(ev.totals.dotPct).toBeNull();
    expect(ev.byCompetition.every((c) => c.dotPct === null)).toBe(true);
  });

  it('keeps the scorecard’s own numbers and dismissals', () => {
    const inn = ev.matches[0].innings![0];
    expect(inn).toMatchObject({ total: 201, wkts: 7, overs: '50.0', extras: 9 });
    expect(inn.exb).toEqual({ w: 5, nb: 1, b: 1, lb: 2, pen: 0 });
    expect(inn.batting[0]).toMatchObject({
      n: 'Ann Medi',
      r: 80,
      b: 90,
      out: 'c Fielder One b Bowler One',
    });
    expect(inn.fow[0]).toEqual({ wkt: 1, score: 60, batter: 'Ann Medi', over: '12.3' });
  });

  it('carries penalty runs as their own extras part, so the parts add to the total', () => {
    // As a real Medicoach card: w 1, nb 1, b 2, lb 1 and 5 penalty runs = 10.
    const [a, b] = MEDI_FIRST.innings;
    const withPen = {
      ...a,
      extras: { byes: 2, legByes: 1, wides: 1, noBalls: 1, penalties: 5, total: 10 },
    };
    const inn = eventsFromPlatform({
      client: CLIENT,
      clubs: CLUBS,
      fixtures: [fixture()],
      scorecards: [scorecard([withPen, b])],
    }).events[0].matches[0].innings![0];
    expect(inn.exb).toEqual({ w: 1, nb: 1, b: 2, lb: 1, pen: 5 });
    const { w, nb, b: byes, lb, pen } = inn.exb;
    expect(w + nb + byes + lb + (pen ?? 0)).toBe(inn.extras);
  });

  it('stays the client’s when its settings name a union', () => {
    const focus = focusOf('medi', 'Medi Union', withDefaults({ unions: ['Gauteng'] }));
    const shown = focusEvents(focus, derived.events, []);
    expect(shown.map((e) => e.id)).toEqual(['platform-s1']);
    // Its own sides' players only.
    const ours = ev.ourTeams![0];
    expect(shown[0].players.every((p) => p.hub === ours)).toBe(true);
    const names = shown[0].players.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(['Ann Medi', 'Bea Medi', 'Fay Medi']));
    expect(names).not.toContain('Dan River');
  });

  it('leaves out a scorecard with no fixture, and counts it', () => {
    const d = eventsFromPlatform({
      client: CLIENT,
      clubs: CLUBS,
      fixtures: [fixture()],
      scorecards: [MEDI_FIRST, scorecard(MEDI_FIRST.innings, { fixtureId: 'gone' })],
    });
    expect(d.orphans).toBe(1);
    expect(d.events[0].matches).toHaveLength(1);
  });

  it('counts a card with no innings as such — not as an orphan — and keeps it out of the dates', () => {
    const d = eventsFromPlatform({
      client: CLIENT,
      clubs: CLUBS,
      fixtures: [fixture(), fixture({ fixtureId: 'f2', date: '2026-12-20' })],
      scorecards: [MEDI_FIRST, scorecard([], { fixtureId: 'f2' })],
    });
    expect(d).toMatchObject({ orphans: 0, noInnings: 1, scorecards: 1 });
    expect([d.from, d.to]).toEqual(['2026-10-04', '2026-10-04']);
  });

  it('gives each series’ fixtures their own ids: importers number every series f1…fn', () => {
    const d = eventsFromPlatform({
      client: CLIENT,
      clubs: CLUBS,
      fixtures: [fixture(), fixture({ seriesId: 's2', seriesName: 'Cup 2026' })],
      scorecards: [MEDI_FIRST, scorecard(MEDI_FIRST.innings, { seriesId: 's2' })],
    });
    expect(d.events.flatMap((e) => e.matches.map((m) => m.id)).sort()).toEqual([
      'fx-s1-f1',
      'fx-s2-f1',
    ]);
  });

  it('leaves the overs allotted unknown when the fixture doesn’t record them', () => {
    const { match } = scoutMatchFrom(
      fixture({ maxOvers: null }),
      MEDI_FIRST,
      new Map(CLUBS.map((c) => [c.id, c])),
    );
    expect(match.overs).toBeNull();
    const { match: known } = scoutMatchFrom(fixture(), MEDI_FIRST, new Map());
    expect(known.overs).toBe(50);
  });
});

describe('Medicoach scorecard v2: dots, overs and deliveries when the card has them', () => {
  type Ball = NonNullable<SourceScorecardInnings['balls']>[number];
  const ball = (over: number, n: number, bat: string, bowl: string, runs: number, w = 0): Ball => [
    over,
    n,
    bat,
    bowl,
    runs,
    '',
    0,
    w,
    runs ? 2 : -1,
  ];
  const v2 = (
    base: SourceScorecardInnings,
    extra: Partial<SourceScorecardInnings>,
  ): SourceScorecardInnings => ({
    ...base,
    batters: base.batters.map((b, i) => ({ ...b, dots: 30 + i })),
    bowlers: base.bowlers.map((b) => ({ ...b, dots: 25 })),
    ...extra,
  });
  const [i1, i2] = MEDI_FIRST.innings;
  const balls1 = [
    ball(0, 1, 'Ann Medi', 'Cal River', 4),
    ball(0, 2, 'Ann Medi', 'Cal River', 0, 1),
  ];
  const balls2 = [ball(0, 1, 'Dan River', 'Fay Medi', 1), ball(1, 1, 'Eve River', 'Fay Medi', 0)];
  const matchOf = (inns: SourceScorecardInnings[]) =>
    eventsFromPlatform({
      client: CLIENT,
      clubs: CLUBS,
      fixtures: [fixture()],
      scorecards: [scorecard(inns)],
    }).events[0];

  it('maps a full v2 card: dots, per-over and deliveries, and the match is ball by ball', () => {
    const ev = matchOf([
      v2(i1, { perOver: [[1, 5, 1]], balls: balls1 }),
      v2(i2, { perOver: [[1, 1, 0]], balls: balls2 }),
    ]);
    const m = ev.matches[0];
    expect(m.detail).toBe('balls');
    expect(hasOvers(m)).toBe(true);
    const [a, b] = m.innings!;
    expect(a.batting.map((x) => x.dots)).toEqual([30, 31]);
    expect(a.bowling[0].dots).toBe(25);
    expect(a.perOver).toEqual([[1, 5, 1]]);
    expect(a.balls).toEqual(balls1);
    expect(b.balls).toEqual(balls2);
    // Dot figures are known, so the event can say its dot-ball rate.
    expect(ev.totals.dotPct).not.toBeNull();
  });

  it('works the overs out from the deliveries when the card has deliveries but no per-over', () => {
    const m = matchOf([v2(i1, { balls: balls1 }), v2(i2, { balls: balls2 })]).matches[0];
    expect(m.innings![0].perOver).toEqual([[1, 4, 1]]);
    expect(m.innings![1].perOver).toEqual([
      [1, 1, 0],
      [2, 0, 0],
    ]);
  });

  it('a mixed card: what one innings has is shown, what the other lacks stays unknown', () => {
    // Innings 1 is v2 with dots and per-over (no deliveries); innings 2 is a plain v1 innings.
    const ev = matchOf([v2(i1, { perOver: [[1, 5, 1]] }), i2]);
    const m = ev.matches[0];
    expect(m.detail).toBe('scorecard');
    // Per-over charts draw from the innings that has an over record.
    expect(hasOvers(m)).toBe(true);
    const [a, b] = m.innings!;
    expect(a.bowling[0].dots).toBe(25);
    expect(a.batting[0].dots).toBe(30);
    expect(a.balls).toBeUndefined();
    expect(b.perOver).toEqual([]);
    expect(b.balls).toBeUndefined();
    for (const x of b.bowling) expect(x.dots).toBeNull();
    for (const x of b.batting) expect(x.dots).toBeUndefined();
    // One innings' dots unknown: the event's dot rate is unknown, not a partial number.
    expect(ev.totals.dotPct).toBeNull();
  });

  it('deliveries on one innings only: still scorecard detail', () => {
    const m = matchOf([v2(i1, { balls: balls1 }), v2(i2, {})]).matches[0];
    expect(m.detail).toBe('scorecard');
    expect(m.innings![0].balls).toEqual(balls1);
    expect(m.innings![1].balls).toBeUndefined();
  });

  it('an off-ball wicket (retired out): an over and innings wicket, never a ball or a shot', () => {
    // Medicoach v2: [over, slot, dismissed batter, '', 0, '', 0, 1, -1] — no bowler.
    const offBall: Ball = [0, 1, 'Ann Medi', '', 0, '', 0, 1, -1];
    const withOff = [balls1[0], offBall, ...balls1.slice(1)];
    const inn = matchOf([v2(i1, { balls: withOff }), v2(i2, { balls: balls2 })]).matches[0]
      .innings![0];
    expect(inn.balls).toEqual(withOff);
    // The over's wickets include it.
    const wkts = (bs: Ball[]) => bs.reduce((n, b) => n + b[7], 0);
    expect(inn.perOver.reduce((n, [, , w]) => n + w, 0)).toBe(wkts(withOff));
    expect(wkts(withOff)).toBe(wkts(balls1) + 1);
    // Not a delivery: not one of the over's legal balls, and no shot.
    const legal = (bs: Ball[]) =>
      bs.filter(([, , , bowler, , extra]) => isLegalBall(extra, bowler)).length;
    expect(legal(withOff)).toBe(legal(balls1));
    expect(isLegalBall('', '')).toBe(false);
    expect(shotsOf([inn])).toEqual(
      shotsOf([matchOf([v2(i1, { balls: balls1 }), v2(i2, {})]).matches[0].innings![0]]),
    );
  });

  it('a penalty entry between deliveries: runs counted, never a player, a ball or a shot', () => {
    // Medicoach v2 puts batting-side penalties among the deliveries: no batter, no bowler,
    // zone -1. A legacy-section shot also comes with zone -1.
    const pen: Ball = [0, 2, '', '', 0, 'pen', 5, 0, -1];
    const legacyShot = ball(0, 3, 'Ann Medi', 'Cal River', 2);
    legacyShot[8] = -1;
    const withPen = [balls1[0], pen, legacyShot, balls1[1]];
    const ev = matchOf([v2(i1, { balls: withPen }), v2(i2, { balls: balls2 })]);
    const inn = ev.matches[0].innings![0];
    expect(inn.balls).toEqual(withPen);
    // The over's runs include the penalty: 4 + 5 + 2, and the wicket.
    expect(inn.perOver).toEqual([[1, 11, 1]]);
    // Nobody named "": players come from the card's batting and bowling only.
    expect(inn.batting.map((b) => b.n)).not.toContain('');
    expect(inn.bowling.map((b) => b.n)).not.toContain('');
    expect(ev.players.map((p) => p.name)).not.toContain('');
    // Not a ball in the over (so never a dot); and no wagon-wheel shot from it or zone -1.
    expect(withPen.filter(([, , , bowler, , extra]) => isLegalBall(extra, bowler)).length).toBe(3);
    expect(shotsOf([inn])).toEqual([{ runs: 4, zone: 2, batter: 'Ann Medi', bowler: 'Cal River' }]);
    expect(shotsOf([inn], { batter: '' })).toEqual(shotsOf([inn]));
  });

  it('a penalty ON a delivery: a legal ball, its runs off the bat a shot, its penalty runs extras', () => {
    // Contract: `pen` with a bowler is a batting-side penalty on an otherwise clean ball.
    const penBall: Ball = [0, 3, 'Ann Medi', 'Cal River', 2, 'pen', 5, 0, 6];
    const withPen = [balls1[0], penBall, balls1[1]];
    const inn = matchOf([v2(i1, { balls: withPen }), v2(i2, { balls: balls2 })]).matches[0]
      .innings![0];
    // One of the over's six.
    expect(isLegalBall('pen', 'Cal River')).toBe(true);
    expect(withPen.filter(([, , , bowler, , extra]) => isLegalBall(extra, bowler)).length).toBe(3);
    // The over's runs: 4 + (2 off the bat + 5 penalty), and the wicket.
    expect(inn.perOver).toEqual([[1, 11, 1]]);
    // The 2 off the bat are the batter's shot.
    expect(shotsOf([inn])).toEqual([
      { runs: 4, zone: 2, batter: 'Ann Medi', bowler: 'Cal River' },
      { runs: 2, zone: 6, batter: 'Ann Medi', bowler: 'Cal River' },
    ]);
  });

  it('says in the event’s source how many of its cards are ball by ball', () => {
    const ev = eventsFromPlatform({
      client: CLIENT,
      clubs: CLUBS,
      fixtures: [fixture(), fixture({ fixtureId: 'f2' })],
      scorecards: [
        scorecard([v2(i1, { balls: balls1 }), v2(i2, { balls: balls2 })]),
        scorecard(MEDI_FIRST.innings, { fixtureId: 'f2' }),
      ],
    }).events[0];
    expect(ev.source).toBe('Medi Union · 2 synced scorecards (1 with ball-by-ball)');
  });

  it('dots alone: dot figures shown, no over charts', () => {
    const m = matchOf([v2(i1, {}), v2(i2, {})]).matches[0];
    expect(m.detail).toBe('scorecard');
    expect(hasOvers(m)).toBe(false);
    expect(m.innings!.every((i) => i.bowling.every((b) => b.dots === 25))).toBe(true);
  });
});

describe('results on the pathway', () => {
  const settings = withDefaults({
    schoolCompetitions: ['schools league'],
    tierKeywords: { highSchool: ['johnny waite'], premier: ['invented premier'] },
  });

  it('places the client’s fixtures by its settings, with what the names say', () => {
    const [m] = pathMatchesFromFixtures([fixture()], [MEDI_FIRST], settings, CLUBS);
    expect(m).toMatchObject({
      site: 'club',
      tier: 'premier',
      gender: 'men',
      age: 'Open',
      format: 'long',
      status: 'completed',
    });
    expect(m.result).toMatchObject({ winner: 0, kind: 'runs', margin: 21 });
    expect(m.sides[0]).toMatchObject({ runs: 201, wkts: 7, allotted: 50 });
  });

  it('reads school cricket and the client’s tier words from settings', () => {
    const f = fixture({
      seriesName: 'Johnny Waite Schools League',
      leagueName: undefined,
      division: 'Section A',
      maxOvers: null,
    });
    const [m] = pathMatchesFromFixtures([f], [], settings, CLUBS);
    expect(m).toMatchObject({ site: 'school', tier: 'high-school', format: 'unknown' });
    const [plain] = pathMatchesFromFixtures(
      [f],
      [],
      withDefaults({ schoolCompetitions: ['schools league'] }),
      CLUBS,
    );
    expect(plain.tier).toBe('primary');
  });

  it('takes tier words as plain text, not patterns, and keeps the generic rules', () => {
    expect(tierOf('school', 'Petrian Cup', '')).toBe('primary');
    expect(tierOf('school', 'Petrian Cup', '', { highSchool: ['PETRIAN'], premier: [] })).toBe(
      'high-school',
    );
    expect(tierOf('club', 'Enza League', '', { highSchool: [], premier: ['enza'] })).toBe(
      'premier',
    );
    expect(tierOf('club', 'Enza League', '')).toBe('other');
    expect(tierOf('club', 'Dot.Star League', '', { highSchool: [], premier: ['.*'] })).toBe(
      'other',
    );
    expect(tierOf('club', 'CGL Pres A 25/26', '')).toBe('presidents');
  });

  it('keeps one row per game when an uploaded export has it too', () => {
    const derived = pathMatchesFromFixtures([fixture()], [MEDI_FIRST], settings, CLUBS);
    const uploaded = parseResults(
      [
        'Site,Competition,Division,Match Type,Date,Team 1,Team 1 Score,Team 1 Overs,Team 2,Team 2 Score,Team 2 Overs,Result,Venue,Status,Match ID',
        'Club,Invented Premier League 2026,Division A,League,2026-10-04,Medicoach CC 1st XI 2026,201/7,50/50,Rivers CC 1st XI 2026,180/10,48.2/50,Medicoach CC 1st XI 2026 won by 21 runs,Oval,Completed,u1',
        'Club,Invented Premier League 2026,Division A,League,2026-10-11,Medicoach CC 1st XI 2026,150/9,50/50,Hills CC,151/3,30.1/50,Hills CC won by 7 wickets,Oval,Completed,u2',
      ].join('\n'),
    );
    const all = mergePathMatches(uploaded, derived);
    expect(all.map((m) => m.id)).toEqual(['u1', 'u2']);
  });

  it('keeps every series’ results though fixture ids repeat across series', () => {
    const fixtures = ['s1', 's2', 's3'].flatMap((seriesId, k) =>
      ['f1', 'f2'].map((fixtureId, j) =>
        fixture({ seriesId, fixtureId, date: `2026-10-${String(k * 2 + j + 1).padStart(2, '0')}` }),
      ),
    );
    const derived = pathMatchesFromFixtures(fixtures, [], settings, CLUBS);
    const all = mergePathMatches([], derived);
    expect(all).toHaveLength(6);
    expect(new Set(all.map((m) => m.id)).size).toBe(6);
    expect(all[0].id).toBe('fx-s1-f1');
  });

  it('keeps both games of a same-day double-header from one source', () => {
    const twice = [fixture(), fixture({ fixtureId: 'f2' })];
    expect(mergePathMatches([], pathMatchesFromFixtures(twice, [], settings, CLUBS))).toHaveLength(
      2,
    );
    const header =
      'Site,Competition,Division,Match Type,Date,Team 1,Team 1 Score,Team 1 Overs,Team 2,Team 2 Score,Team 2 Overs,Result,Venue,Status,Match ID';
    const row = (id: string) =>
      `Club,Invented Premier League,Division A,League,2026-10-04,Medicoach CC 1st XI,201/7,50/50,Rivers CC 1st XI,180/10,48.2/50,Medicoach CC 1st XI won by 21 runs,Oval,Completed,${id}`;
    const uploaded = parseResults([header, row('u1'), row('u2')].join('\n'));
    expect(mergePathMatches(uploaded, []).map((m) => m.id)).toEqual(['u1', 'u2']);
  });

  it('pairs each uploaded game with one derived game at most', () => {
    // The client's own fixtures hold a double-header; the uploaded export only the first game.
    const derived = pathMatchesFromFixtures(
      [fixture(), fixture({ fixtureId: 'f2' })],
      [],
      settings,
      CLUBS,
    );
    const uploaded = parseResults(
      [
        'Site,Competition,Division,Match Type,Date,Team 1,Team 1 Score,Team 1 Overs,Team 2,Team 2 Score,Team 2 Overs,Result,Venue,Status,Match ID',
        'Club,Invented Premier League,Division A,League,2026-10-04,Medicoach CC 1st XI,201/7,50/50,Rivers CC 1st XI,180/10,48.2/50,Medicoach CC 1st XI won by 21 runs,Oval,Completed,u1',
      ].join('\n'),
    );
    expect(mergePathMatches(uploaded, derived).map((m) => m.id)).toEqual(['fx-s1-f2', 'u1']);
  });
});

describe('WebSports: telling the client’s sides apart', () => {
  it('counts a club as the client’s from enough league games in its results', () => {
    const visitors = [
      'Ash',
      'Birch',
      'Cedar',
      'Elm',
      'Fir',
      'Hazel',
      'Larch',
      'Oak',
      'Pine',
      'Yew',
    ];
    const rows = visitors.map(
      (v, i) =>
        `Club,League 2026,,League,2026-10-${String(i + 1).padStart(2, '0')},Hawks 1st XI,100/5,,${v} CC,90/9,,Hawks 1st XI won by 10 runs,,Completed,g${i}`,
    );
    const results = parseResults(
      [
        'Site,Competition,Division,Match Type,Date,Team 1,Team 1 Score,Team 1 Overs,Team 2,Team 2 Score,Team 2 Overs,Result,Venue,Status,Match ID',
        ...rows,
      ].join('\n'),
    );
    expect([...ownClubs(results, 10)]).toEqual(['hawks']);
    expect(ownClubs(results, 11).size).toBe(0);
  });
});

describe('uploaded files: ball-by-ball counted only when attached', () => {
  const pair = hawksPair();
  const file = (kind: 'pro', name: string, text: string, n: number) => ({
    fileId: `f${n}`,
    kind,
    name,
    text,
  });

  it('counts a ball-by-ball that pairs with its scorecard', () => {
    const r = parseFiles(
      [
        file('pro', pair.scorecard.name, pair.scorecard.text, 1),
        file('pro', pair.ballByBall.name, pair.ballByBall.text, 2),
      ],
      [],
      withDefaults({}),
      CLIENT,
    );
    expect(r.withBalls).toBe(1);
    expect(r.proMatches[0].innings?.some((i) => (i.balls?.length ?? 0) > 0)).toBe(true);
  });

  it('does not count a ball-by-ball that conflicts with its scorecard (not attached)', () => {
    const wrong = pair.scorecard.text.replace('"TOTAL","","20"', '"TOTAL","","160"');
    const r = parseFiles(
      [
        file('pro', pair.scorecard.name, wrong, 1),
        file('pro', pair.ballByBall.name, pair.ballByBall.text, 2),
      ],
      [],
      withDefaults({}),
      CLIENT,
    );
    expect(r.notes.join(' ')).toMatch(/doesn.t add up/);
    expect(r.withBalls).toBe(0);
    expect(r.proMatches.every((m) => !m.innings?.some((i) => i.balls?.length))).toBe(true);
  });
});

describe('the allotment really played: a short match inside a longer league', () => {
  // A first innings of `wickets` down in `overs`, its card listing everyone who batted (the
  // wickets plus the two at the crease, or `batters` when given: a side short of players).
  const short = (wickets: number, overs: string, batters = Math.min(11, wickets + 2)) => {
    const first = innings('Medicoach Mavericks', 87, ['Gus Medi', 'Hal Medi', 'Ivy River']);
    const row = first.batters[0];
    return scorecard([
      {
        ...first,
        wickets,
        overs,
        batters: Array.from({ length: batters }, (_, k) => ({
          ...row,
          order: k + 1,
          name: `Batter ${k + 1}`,
        })),
      },
      {
        ...innings('RCC Firsts', 80, ['Jo River', 'Kit River', 'Lou Medi']),
        wickets: 6,
        overs: '10.0',
      },
    ]);
  };
  const clubs = new Map(CLUBS.map((c) => [c.id, c]));

  it('reads a T10 in a 50-over league as 10 overs, filed T10, phases split on 10', () => {
    const { match } = scoutMatchFrom(fixture(), short(1, '10.0'), clubs);
    expect(match.overs).toBe(10);
    expect(match.event).toBe('T10');
    // By phase on 10 overs (powerplay 1–3, death 9–10), not on the league's 50.
    const phases = phaseSplit(match.innings![0], match.overs!);
    expect(phases.map((p) => [p.from, p.to])).toEqual([
      [1, 3],
      [4, 8],
      [9, 10],
    ]);
    const [path] = pathMatchesFromFixtures(
      [fixture()],
      [short(1, '10.0')],
      withDefaults({}),
      CLUBS,
    );
    expect(path.sides[0]).toMatchObject({ allotted: 10 });
  });

  it('keeps the league allotment for a full first innings', () => {
    expect(playedOvers(fixture(), MEDI_FIRST)).toBe(50);
    expect(scoutMatchFrom(fixture(), MEDI_FIRST, clubs).match.event).toBe('50-Over');
  });

  it('keeps the league allotment when the first innings was all out early', () => {
    expect(playedOvers(fixture(), short(10, '30.0'))).toBe(50);
    // A side of eight: seven down is all out.
    expect(playedOvers(fixture(), short(7, '30.0', 8))).toBe(50);
    expect(playedOvers(fixture(), short(7, '30.0', 9))).toBe(30);
  });

  it('keeps the league allotment for a no-result or abandoned match', () => {
    const noResult = fixture({
      result: {
        homeScore: '87/1',
        awayScore: null,
        summary: 'No result',
        winner: 'none',
        method: null,
        noResult: true,
      },
    });
    expect(playedOvers(noResult, short(1, '10.0'))).toBe(50);
    const abandoned = fixture({
      result: {
        homeScore: '87/1',
        awayScore: null,
        summary: 'Match abandoned',
        winner: null,
        method: null,
        noResult: false,
      },
    });
    expect(playedOvers(abandoned, short(1, '10.0'))).toBe(50);
    expect(playedOvers(fixture({ result: null }), short(1, '10.0'))).toBe(50);
  });

  it('keeps null when the fixture records no allotment, and never goes above it', () => {
    expect(playedOvers(fixture({ maxOvers: null }), short(1, '10.0'))).toBeNull();
    expect(playedOvers(fixture({ maxOvers: 20 }), short(1, '40.0'))).toBe(20);
  });

  it('ignores a part over and a second innings that ended early', () => {
    expect(playedOvers(fixture(), short(1, '9.4'))).toBe(50);
    const chase = scorecard([
      innings('Medicoach Mavericks', 201, ['Gus Medi', 'Hal Medi', 'Ivy River']),
      {
        ...innings('RCC Firsts', 202, ['Jo River', 'Kit River', 'Lou Medi']),
        wickets: 2,
        overs: '30.0',
      },
    ]);
    expect(playedOvers(fixture(), chase)).toBe(50);
  });
});
