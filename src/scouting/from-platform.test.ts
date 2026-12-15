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
  pathMatchesFromFixtures,
  withDefaults,
} from './from-platform';
import { parseResults, tierOf } from './pathways';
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
    expect(ev.source).toMatch(/synced scorecard/);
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
    expect(inn.exb).toEqual({ w: 5, nb: 1, b: 1, lb: 2 });
    expect(inn.batting[0]).toMatchObject({
      n: 'Ann Medi',
      r: 80,
      b: 90,
      out: 'c Fielder One b Bowler One',
    });
    expect(inn.fow[0]).toEqual({ wkt: 1, score: 60, batter: 'Ann Medi', over: '12.3' });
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
