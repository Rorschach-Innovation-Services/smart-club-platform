/**
 * The client's synced franchise games on the professional team: a synced scorecard with a side
 * named by settings.franchise becomes a professional match, carrying what the card has and
 * nothing it doesn't; a game also uploaded is kept once; and the views that read both the
 * events and the professional matches count such a game once.
 */
import { describe, it, expect } from 'vitest';
import {
  eventsFromPlatform,
  mergeProMatches,
  proMatchFromSynced,
  syncedProMatches,
} from './from-platform';
import { SYNCED_BALL_CARD, SYNCED_BALL_FIXTURE } from './__fixtures__/synced-ball-card';
import { hawksPair } from './__fixtures__/pro-csv-fixtures';
import { planImport, readFile } from './match-import';
import { parseScorecard, shortTeam, type ProMatch } from './pro-scorecards';
import { scoringByPhase, squadPlayers, teamComparisons, type Squad } from './pro-team';
import { allLines } from './milestones';
import { exitReport } from './pro-exits';
import type { SourceClient, SourceFixture, SourceScorecard } from './source-types';

const CLIENT: SourceClient = { slug: 'clares-pro', name: 'Clares Pro' };

const derive = (fixtures: SourceFixture[], scorecards: SourceScorecard[]) =>
  eventsFromPlatform({ client: CLIENT, clubs: [], fixtures, scorecards });

/** The real card, as a synced v1 card would have it: no dots, no overs, no deliveries. */
const scorecardOnly = (sc: SourceScorecard): SourceScorecard => ({
  ...sc,
  innings: sc.innings.map((i) => ({
    ...i,
    batters: i.batters.map(({ dots: _d, ...b }) => b),
    bowlers: i.bowlers.map(({ dots: _d, ...b }) => b),
    perOver: undefined,
    balls: undefined,
  })),
});

const squadOf = (key: string, name: string, matches: ProMatch[]): Squad => ({
  id: `${key}-men`,
  gender: 'men',
  key,
  name,
  matches,
});

describe('synced scorecards → the professional team', () => {
  const derived = derive([SYNCED_BALL_FIXTURE], [SYNCED_BALL_CARD]);

  it('turns a match with a franchise side into a professional match, with everything the card has', () => {
    const [m, ...rest] = syncedProMatches(derived.matches, 'Clares');
    expect(rest).toHaveLength(0);
    expect(m).toMatchObject({
      id: 'fx-s-e2e-ball-f1',
      date: '2026-12-13',
      home: 'Clares',
      away: 'Chatsworth',
      format: 'T20',
      gender: 'men',
      season: '2026/27',
      winner: 'Clares',
      result: 'Clares won by 11 runs',
      resultKind: 'runs',
      detail: 'balls',
      synced: true,
      syncedId: 'fx-s-e2e-ball-f1',
    });
    const [first, second] = m.innings!;
    expect([first.bat, first.total, first.wkts, first.overs]).toEqual(['Clares', 34, 3, '3.0']);
    expect(second.bat).toBe('Chatsworth');
    // Extras with penalties, dots, fall of wickets and the over-by-over record, as carded.
    expect(first.exb).toEqual({ w: 1, nb: 1, b: 2, lb: 1, pen: 5 });
    expect(first.extras).toBe(10);
    expect(first.bowling.map((b) => b.dots)).toEqual([6, 3]);
    expect(first.batting[0]).toMatchObject({ n: 'Sipho Mthembu', out: 'retired out', dots: 4 });
    expect(first.fow).toHaveLength(3);
    expect(first.perOver).toEqual([
      [1, 9, 0],
      [2, 19, 2],
      [3, 6, 1],
    ]);
    // Deliveries renumbered from over 1, as an uploaded ball-by-ball is; nothing else changes.
    expect(first.balls).toHaveLength(22);
    expect(first.balls![0]).toEqual([1, 1, 'Sipho Mthembu', 'Ravi Govender', 4, '', 0, 0, 2]);
    expect(first.balls!.map((d) => d[0])).toEqual(
      SYNCED_BALL_CARD.innings[0].balls!.map((d) => d[0] + 1),
    );
    // The match Player scouting draws is untouched (it numbers overs from 0).
    expect(derived.matches[0].innings![0].balls![0][0]).toBe(0);
  });

  it('leaves out matches with no franchise side, and everything when no franchise is set', () => {
    expect(syncedProMatches(derived.matches, 'Lions')).toEqual([]);
    // Whole words: "Clare" is not "Clares".
    expect(syncedProMatches(derived.matches, 'Clare')).toEqual([]);
    expect(syncedProMatches(derived.matches, null)).toEqual([]);
    expect(syncedProMatches(derived.matches, '  ')).toEqual([]);
    // Case and punctuation don't matter.
    expect(syncedProMatches(derived.matches, 'CHATSWORTH!')).toHaveLength(1);
  });

  it('a card without deliveries is scorecard detail: no overs, no balls, no dots — never zeros', () => {
    const d = derive([SYNCED_BALL_FIXTURE], [scorecardOnly(SYNCED_BALL_CARD)]);
    const [m] = syncedProMatches(d.matches, 'Clares');
    expect(m.detail).toBe('scorecard');
    for (const inn of m.innings!) {
      expect(inn.perOver).toEqual([]);
      expect(inn.balls).toBeUndefined();
      expect(inn.bowling.every((b) => b.dots === null)).toBe(true);
      expect(inn.batting.every((b) => b.dots === undefined)).toBe(true);
    }
    // The squad's dot figures are unknown, not 0%.
    const squad = squadOf('clares', 'Clares', [m]);
    const [bowler] = squadPlayers(squad, { format: 'all', season: 'all' }, [m]).filter(
      (p) => p.bowl.balls > 0,
    );
    expect(bowler.bowl.dotPct).toBeNull();
    expect(bowler.bowl.dotBalls).toBe(0);
    expect(teamComparisons(squad, [m]).dotPct).toEqual({ ours: null, theirs: null });
    // Phases from deliveries: none to read.
    expect(scoringByPhase(squad, [m], 'T20').innings).toEqual({ ours: 0, theirs: 0 });
  });

  it('reads the phases from the renumbered deliveries (over 1 is the powerplay)', () => {
    const [m] = syncedProMatches(derived.matches, 'Clares');
    const squad = squadOf('clares', 'Clares', [m]);
    const { rows, innings } = scoringByPhase(squad, [m], 'T20');
    expect(innings).toEqual({ ours: 1, theirs: 1 });
    // 3 overs = 18 legal balls, all in the powerplay; 34 runs (penalties included).
    expect(rows[0].ours.balls).toBe(18);
    expect(rows[0].ours.rate).toBeCloseTo((34 / 18) * 6);
    // Bowlers' dots are carded: a known dot share.
    expect(teamComparisons(squad, [m]).dotPct.ours).toBeCloseTo(
      ((SYNCED_BALL_CARD.innings[1].bowlers.reduce((n, b) => n + (b.dots ?? 0), 0) as number) /
        18) *
        100,
    );
  });

  it('works the result out from the totals when the fixture has none recorded', () => {
    // A three-over game: the chase used its overs, so the side that batted first won.
    const d = derive([{ ...SYNCED_BALL_FIXTURE, result: null, maxOvers: 3 }], [SYNCED_BALL_CARD]);
    const m = proMatchFromSynced(d.matches[0]);
    expect(m.winner).toBe('Clares');
    expect(m.resultKind).toBe('runs');
    expect(m.result).toBe('Clares won by 11 runs');
    // Of 20 overs, a chase stopped after 3 with wickets in hand: not guessed.
    const cut = derive([{ ...SYNCED_BALL_FIXTURE, result: null }], [SYNCED_BALL_CARD]);
    expect(proMatchFromSynced(cut.matches[0])).toMatchObject({
      winner: null,
      resultKind: 'unknown',
    });
  });

  it('files a match by the allotment: 50 overs is one-day; two innings a side is multi-day', () => {
    // The card's first innings is 3 complete overs, not all out: in a 50-over league that is a
    // short match (playedOvers), filed by the 3 overs played, not the league's 50.
    const short = derive([{ ...SYNCED_BALL_FIXTURE, maxOvers: 50 }], [SYNCED_BALL_CARD]);
    expect(short.matches[0].overs).toBe(3);
    expect(proMatchFromSynced(short.matches[0]).format).toBe('T20');
    // All out in its 3 overs, the league's 50 stands.
    const [first, ...rest] = SYNCED_BALL_CARD.innings;
    const fifty = derive(
      [{ ...SYNCED_BALL_FIXTURE, maxOvers: 50 }],
      [{ ...SYNCED_BALL_CARD, innings: [{ ...first, wickets: 10 }, ...rest] }],
    );
    expect(fifty.matches[0].overs).toBe(50);
    expect(proMatchFromSynced(fifty.matches[0]).format).toBe('One-Day');
    const four = derive(
      [{ ...SYNCED_BALL_FIXTURE, maxOvers: undefined }],
      [
        {
          ...SYNCED_BALL_CARD,
          innings: [...SYNCED_BALL_CARD.innings, ...SYNCED_BALL_CARD.innings],
        },
      ],
    );
    expect(proMatchFromSynced(four.matches[0]).format).toBe('Multi-day');
  });

  it('reads a women’s side from the names', () => {
    const d = derive(
      [{ ...SYNCED_BALL_FIXTURE, homeName: 'Clares Women', awayName: 'Chatsworth Women' }],
      [SYNCED_BALL_CARD],
    );
    expect(syncedProMatches(d.matches, 'Clares')[0].gender).toBe('women');
  });
});

describe('a game both synced and uploaded is kept once', () => {
  const pair = hawksPair();
  const upload = parseScorecard(pair.scorecard.text, 'upload-1')!;
  // The same game, synced: the names differ from the export's ("Hawks" for "Highveld Hawks",
  // "Kestrels" for "Coastal Kestrels"; the merge reads the franchise by settings.franchise and
  // the opponent by its own word), and the first innings is the same side's and total.
  const syncedFixture: SourceFixture = {
    ...SYNCED_BALL_FIXTURE,
    seriesId: 's-pro',
    fixtureId: 'f9',
    date: upload.date,
    homeName: 'Hawks',
    awayName: 'Kestrels',
  };
  const syncedCard = (sc: SourceScorecard): SourceScorecard => ({
    ...sc,
    seriesId: 's-pro',
    fixtureId: 'f9',
    innings: sc.innings.map((i, k) => ({
      ...i,
      battingTeamName: k ? 'Kestrels' : 'Hawks',
      totalRuns: k ? 11 : 20,
    })),
  });
  const synced = (sc: SourceScorecard) =>
    syncedProMatches(derive([syncedFixture], [syncedCard(sc)]).matches, 'Hawks');

  it('keeps the upload when neither or both have ball-by-ball, and links the synced copy', () => {
    const [s] = synced(scorecardOnly(SYNCED_BALL_CARD));
    const out = mergeProMatches([upload], [s], 'Hawks');
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('upload-1');
    expect(out[0].synced).toBeUndefined();
    expect(out[0].syncedId).toBe('fx-s-pro-f9');

    // An upload with every delivery beats a synced one with every delivery too.
    const withBalls = planImport(
      [],
      [pair.scorecard, pair.ballByBall].map((f) => readFile(f.name, f.text)),
    ).save[0];
    expect(withBalls.innings!.every((i) => i.balls?.length)).toBe(true);
    const [sb] = synced(SYNCED_BALL_CARD);
    const both = mergeProMatches([withBalls], [sb], 'Hawks');
    expect(both.map((m) => m.id)).toEqual([withBalls.id]);
    expect(both[0].syncedId).toBe('fx-s-pro-f9');
  });

  it('keeps the synced copy when only it has ball-by-ball', () => {
    const [s] = synced(SYNCED_BALL_CARD);
    const out = mergeProMatches([upload], [s], 'Hawks');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'fx-s-pro-f9', synced: true, detail: 'balls' });
  });

  it('keeps games apart on another day or for the other gender', () => {
    const [s] = synced(SYNCED_BALL_CARD);
    expect(mergeProMatches([upload], [{ ...s, date: '2025-10-13' }])).toHaveLength(2);
    expect(mergeProMatches([upload], [{ ...s, gender: 'women' }])).toHaveLength(2);
    // Each upload stands in for one synced game at most (a double header keeps both).
    expect(mergeProMatches([upload], [s, { ...s, id: 'fx-s-pro-f10' }], 'Hawks')).toHaveLength(2);
  });
});

describe('views that read the events and the professional matches count a synced game once', () => {
  const derived = derive([SYNCED_BALL_FIXTURE], [SYNCED_BALL_CARD]);
  const pro = syncedProMatches(derived.matches, 'Clares');

  it('Milestones: a franchise player’s synced game is a professional line only', () => {
    const { lines } = allLines(derived.events, [], pro);
    const liam = lines.filter((l) => l.name === 'Liam Naidoo');
    expect(liam).toHaveLength(1);
    expect(liam[0].stage.key).toBe('pro');
    // Without the professional matches it is the event's line, as before.
    const before = allLines(derived.events, [], []).lines.filter((l) => l.name === 'Liam Naidoo');
    expect(before).toHaveLength(1);
    expect(before[0].stage.key).not.toBe('pro');
  });

  it('Exits: the squad’s own synced game is no sighting elsewhere', () => {
    const squad = squadOf('clares', 'Clares', pro);
    const { rows } = exitReport(squad, pro, { events: derived.events });
    const sipho = rows.find((r) => r.name === 'Sipho Mthembu')!;
    expect(sipho.sightings.filter((s) => s.kind === 'scouting')).toEqual([]);
  });
});

describe('team names on synced fixtures', () => {
  it('drops a trailing club word, so the club’s own name is the squad', () => {
    expect(shortTeam('Clares CC')).toBe('Clares');
    expect(shortTeam('Lions Cricket Club')).toBe('Lions');
    // An XI is a side of its own, not the club: its whole name.
    expect(shortTeam('Hawks XI')).toBe('Hawks XI');
    expect(shortTeam('DP World Lions')).toBe('Lions');
    expect(shortTeam('CC')).toBe('CC');
  });
});
