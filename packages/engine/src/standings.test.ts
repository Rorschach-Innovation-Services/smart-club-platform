import { describe, it, expect } from 'vitest';
import { planCompetition } from './competition';
import {
  DEFAULT_CRICKET_POINTS,
  bonusDecision,
  computeStandings,
  maxOversOf,
  oversToBalls,
  parseScore,
  resolvePoints,
  type PointsRules,
} from './standings';

describe('parseScore', () => {
  it('reads the scorecard formats medicoach sends', () => {
    expect(parseScore('184/6 (20)')).toEqual({ runs: 184, wickets: 6, balls: 120 });
    expect(parseScore('121/4 (17.3)')).toEqual({ runs: 121, wickets: 4, balls: 105 });
    expect(parseScore('184-6 (19.4 ov)')).toEqual({ runs: 184, wickets: 6, balls: 118 });
    expect(parseScore('120 (18.2)')).toEqual({ runs: 120, wickets: null, balls: 110 });
    expect(parseScore('184/6')).toEqual({ runs: 184, wickets: 6, balls: null });
    expect(parseScore('120')).toEqual({ runs: 120, wickets: null, balls: null });
  });
  it('refuses what isn’t a score', () => {
    for (const bad of [null, undefined, '', 'DNB', '184/11 (20)', 'abc (20)'])
      expect(parseScore(bad as string)).toBeNull();
    // Impossible overs: the runs still count, the game just stays out of the run rate.
    expect(parseScore('184/6 (20.6)')).toEqual({ runs: 184, wickets: 6, balls: null });
    expect(oversToBalls('20.7')).toBeNull();
  });
});

const teams = ['A', 'B', 'C', 'D'].map((t) => ({ teamId: t, name: `Team ${t}` }));
const fx = (
  id: string,
  home: string,
  away: string,
  result: Record<string, unknown> | null,
  status?: string,
) => ({
  id,
  home,
  away,
  ...(status ? { status } : {}),
  result,
});

describe('all out', () => {
  it('reads "all out" as 10 wickets, with or without overs', () => {
    expect(parseScore('131 all out')).toEqual({ runs: 131, wickets: 10, balls: null });
    expect(parseScore('131 all out (18.2)')).toEqual({ runs: 131, wickets: 10, balls: 110 });
    expect(parseScore('87 All Out (15.3 ov)')).toEqual({ runs: 87, wickets: 10, balls: 93 });
    expect(parseScore('131allout')).toEqual({ runs: 131, wickets: 10, balls: null });
    // No wickets in the score: it doesn't say whether the side was bowled out.
    expect(parseScore('120 (18.2)')).toEqual({ runs: 120, wickets: null, balls: 110 });
  });

  it('bonusDecision charges an "all out" side its full overs', () => {
    // 110/120 v 87/120 = 1.264 ⇒ bonus. On 15.3 overs (93 balls) it would be 0.98.
    const d = bonusDecision(
      '110/5 (20)',
      '87 all out (15.3)',
      { minRunRateRatio: 1.25, points: 1 },
      20,
    );
    expect(d).toMatchObject({ decided: true, awarded: true });
    expect(d.decided && d.ratio).toBeCloseTo(110 / 87, 6);
  });
});

describe('computeStandings', () => {
  it('awards points, counts W/L/T/NR, ranks on points then net run rate', () => {
    const rows = computeStandings({
      teams,
      maxOvers: 20,
      fixtures: [
        fx('f1', 'A', 'B', { homeScore: '160/5 (20)', awayScore: '140/8 (20)', winner: 'home' }),
        fx('f2', 'C', 'D', { homeScore: '120/9 (20)', awayScore: '121/2 (15)', winner: 'away' }),
        fx('f3', 'A', 'C', {
          homeScore: '150/4 (20)',
          awayScore: '150/7 (20)',
          winner: 'tie',
          method: 'tie',
        }),
        fx('f4', 'B', 'D', {
          homeScore: '30/1 (5)',
          awayScore: null,
          noResult: true,
          winner: 'none',
        }),
        fx('f5', 'B', 'C', null), // not played yet
        fx(
          'f6',
          'D',
          'A',
          { homeScore: '200/3 (20)', awayScore: '99 (14.2)', winner: 'home' },
          'cancelled',
        ),
      ],
    });
    expect(
      rows.map((r) => [r.teamId, r.played, r.won, r.lost, r.tied, r.noResult, r.points]),
    ).toEqual([
      ['D', 2, 1, 0, 0, 1, 6],
      ['A', 2, 1, 0, 1, 0, 6],
      ['C', 2, 0, 1, 1, 0, 2],
      ['B', 2, 0, 1, 0, 1, 2],
    ]);
    // D: 121 off 15 overs v 120 off 20 → 8.067 − 6.000
    expect(rows[0].nrr).toBe(2.067);
    // A: (160+150)/40 − (140+150)/40 = 0.5
    expect(rows[1].nrr).toBe(0.5);
    expect(rows[0].form).toEqual(['W', 'N']);
  });

  it('charges a bowled-out side its full quota, and leaves games without overs out of the run rate', () => {
    const [a, b] = computeStandings({
      teams: teams.slice(0, 2),
      maxOvers: 20,
      fixtures: [
        fx('f1', 'A', 'B', { homeScore: '150/6 (20)', awayScore: '90/10 (12)', winner: 'home' }),
        fx('f2', 'B', 'A', { homeScore: '140', awayScore: '141/3', winner: 'away' }),
      ],
    });
    expect(a).toMatchObject({ teamId: 'A', won: 2, points: 8, ballsBowled: 120, runsAgainst: 90 });
    // 150/20 − 90/20 = 3.0 (the bowled-out side faced its full 20 overs, not 12)
    expect(a.nrr).toBe(3);
    expect(b.nrr).toBe(-3);
  });

  it('uses the competition’s points, skips knockout slots and forfeits from the run rate', () => {
    const rows = computeStandings({
      teams: teams.slice(0, 2),
      points: { win: 3, tie: 1, noResult: 1, loss: 0 },
      fixtures: [
        fx('f1', 'A', 'B', {
          homeScore: '1/0 (1)',
          awayScore: '0/0 (1)',
          winner: 'home',
          method: 'forfeit',
        }),
        fx('f2', 'win:f1', 'B', {
          homeScore: '100/1 (10)',
          awayScore: '99/9 (20)',
          winner: 'home',
        }),
      ],
    });
    expect(rows[0]).toMatchObject({ teamId: 'A', points: 3, nrr: null });
    expect(rows[1]).toMatchObject({ teamId: 'B', points: 0, played: 1 });
  });

  it('lists every team even before a ball is bowled, alphabetically', () => {
    expect(
      computeStandings({ teams: [...teams].reverse(), fixtures: [] }).map((r) => r.teamId),
    ).toEqual(['A', 'B', 'C', 'D']);
  });
});

const KZN: PointsRules = {
  win: 4,
  tie: 2,
  noResult: 2,
  loss: 0,
  bonus: { minRunRateRatio: 1.25, points: 1 },
};
const EMCU: PointsRules = { win: 2, tie: 1, noResult: 1, loss: 0 };

describe('bonus points', () => {
  it('a run-rate ratio of exactly 1.25 earns the bonus; 1.246 does not', () => {
    // 150 off 20 (7.5) v 120 off 20 (6.0): exactly 1.25.
    expect(bonusDecision('150/5 (20)', '120/9 (20)', KZN.bonus!, 20)).toEqual({
      decided: true,
      awarded: true,
      ratio: 1.25,
    });
    // Meadowridge A 137/5 (16.1) v Chatsworth B 136/4 (20), 17 Oct 2026: 8.474 / 6.8 = 1.246.
    const d = bonusDecision('137/5 (16.1)', '136/4 (20)', KZN.bonus!, 20);
    expect(d).toMatchObject({ decided: true, awarded: false });
    expect(d.decided && Math.round(d.ratio * 1000) / 1000).toBe(1.246);

    const rows = computeStandings({
      teams: teams.slice(0, 4),
      maxOvers: 20,
      points: KZN,
      fixtures: [
        fx('f1', 'A', 'B', { homeScore: '150/5 (20)', awayScore: '120/9 (20)', winner: 'home' }),
        fx('f2', 'C', 'D', { homeScore: '136/4 (20)', awayScore: '137/5 (16.1)', winner: 'away' }),
      ],
    });
    const by = Object.fromEntries(rows.map((r) => [r.teamId, r]));
    expect(by.A).toMatchObject({ won: 1, bonusPoints: 1, points: 5 });
    expect(by.D).toMatchObject({ won: 1, bonusPoints: 0, points: 4 });
    expect(by.B).toMatchObject({ lost: 1, bonusPoints: 0, points: 0 });
  });

  it('charges a bowled-out loser its full quota, as NRR does', () => {
    // Winner 100/2 off 15 (6.67). Loser 90 all out in 12: 7.5 an over if charged 12 overs
    // (no bonus), 4.5 when charged the full 20 (ratio 1.48 → bonus).
    const d = bonusDecision('100/2 (15)', '90/10 (12)', KZN.bonus!, 20);
    expect(d).toMatchObject({ decided: true, awarded: true });
    expect(bonusDecision('100/2 (15)', '90/10 (12)', KZN.bonus!)).toMatchObject({
      decided: true,
      awarded: false,
    });
    const [a] = computeStandings({
      teams: teams.slice(0, 2),
      maxOvers: 20,
      points: KZN,
      fixtures: [
        fx('f1', 'B', 'A', { homeScore: '90/10 (12)', awayScore: '100/2 (15)', winner: 'away' }),
      ],
    });
    expect(a).toMatchObject({ teamId: 'A', points: 5, bonusPoints: 1, ballsBowled: 120 });
  });

  it('can’t judge a bonus without overs: no bonus, and the fixture is flagged', () => {
    const [a] = computeStandings({
      teams: teams.slice(0, 2),
      maxOvers: 20,
      points: KZN,
      fixtures: [fx('f1', 'A', 'B', { homeScore: '200/2', awayScore: '80/9', winner: 'home' })],
    });
    expect(a).toMatchObject({ teamId: 'A', points: 4, bonusPoints: 0, bonusUndecided: ['f1'] });
    expect(bonusDecision('200/2', '80/9', KZN.bonus!, 20)).toEqual({
      decided: false,
      reason: 'missing-overs',
    });
  });

  it('EMCU: two points a win and no bonus, however big the win', () => {
    const [a, b] = computeStandings({
      teams: teams.slice(0, 2),
      maxOvers: 20,
      points: EMCU,
      fixtures: [
        fx('f1', 'A', 'B', { homeScore: '220/1 (20)', awayScore: '60/10 (11)', winner: 'home' }),
      ],
    });
    expect(a).toMatchObject({ teamId: 'A', won: 1, points: 2 });
    expect(b).toMatchObject({ teamId: 'B', lost: 1, points: 0 });
    expect('bonusPoints' in a).toBe(false);
  });

  it('a tie and a no-result earn their points and never a bonus', () => {
    const rows = computeStandings({
      teams,
      maxOvers: 20,
      points: KZN,
      fixtures: [
        fx('f1', 'A', 'B', { homeScore: '150/4 (20)', awayScore: '150/7 (20)', winner: 'tie' }),
        fx('f2', 'C', 'D', {
          homeScore: '30/1 (5)',
          awayScore: null,
          noResult: true,
          winner: 'none',
        }),
      ],
    });
    for (const r of rows)
      expect(r).toMatchObject({ points: 2, bonusPoints: 0, bonusUndecided: [] });
    expect(rows.map((r) => [r.teamId, r.tied, r.noResult])).toEqual(
      expect.arrayContaining([
        ['A', 1, 0],
        ['B', 1, 0],
        ['C', 0, 1],
        ['D', 0, 1],
      ]),
    );
  });

  it('with no bonus configured the rows are exactly as before (no bonus keys)', () => {
    const input = {
      teams,
      maxOvers: 20,
      fixtures: [
        fx('f1', 'A', 'B', { homeScore: '200/1 (20)', awayScore: '60/10 (11)', winner: 'home' }),
        fx('f2', 'C', 'D', { homeScore: '120', awayScore: '121/2', winner: 'away' }),
      ],
    };
    const plain = computeStandings(input);
    expect(computeStandings({ ...input, points: DEFAULT_CRICKET_POINTS })).toEqual(plain);
    for (const r of plain) {
      expect(Object.keys(r)).not.toContain('bonusPoints');
      expect(Object.keys(r)).not.toContain('bonusUndecided');
    }
    expect(plain[0]).toMatchObject({ teamId: 'A', points: 4 });
  });
});

describe('resolvePoints', () => {
  const league = { points: KZN };
  it('uses the league’s points over a default-stamped competition', () => {
    const plan = planCompetition({
      id: 'c1',
      type: 'league',
      name: 'Premier',
      overs: 20,
      teams: [
        { teamId: 'a', clubId: 'a', name: 'A' },
        { teamId: 'b', clubId: 'b', name: 'B' },
      ],
      format: { kind: 'round-robin', legs: 1 },
      schedule: { startDate: '2026-10-17', everyDays: 7, times: [] },
    });
    if (!plan.ok) throw new Error('plan refused');
    const s = plan.series[0];
    expect(s.competition.points).toEqual(DEFAULT_CRICKET_POINTS);
    expect(s.competition.pointsExplicit).toBeUndefined();
    expect(resolvePoints(s, league)).toEqual(KZN);
  });

  it('an explicit competition override wins, even when it equals the default', () => {
    const plan = planCompetition({
      id: 'c1',
      type: 'league',
      name: 'Premier',
      overs: 20,
      teams: [
        { teamId: 'a', clubId: 'a', name: 'A' },
        { teamId: 'b', clubId: 'b', name: 'B' },
      ],
      format: { kind: 'round-robin', legs: 1 },
      schedule: { startDate: '2026-10-17', everyDays: 7, times: [] },
      points: { ...DEFAULT_CRICKET_POINTS },
    });
    if (!plan.ok) throw new Error('plan refused');
    expect(plan.series[0].competition.pointsExplicit).toBe(true);
    expect(resolvePoints(plan.series[0], league)).toEqual(DEFAULT_CRICKET_POINTS);
  });

  it('legacy competitions (no marker): only a non-default value counts as an override', () => {
    expect(resolvePoints({ competition: { points: EMCU } }, league)).toEqual(EMCU);
    expect(resolvePoints({ competition: { points: DEFAULT_CRICKET_POINTS } }, league)).toEqual(KZN);
  });

  it('falls back to the league, then the default', () => {
    expect(resolvePoints({}, league)).toEqual(KZN);
    expect(resolvePoints(undefined, { points: EMCU })).toEqual(EMCU);
    expect(resolvePoints({ competition: null }, null)).toEqual(DEFAULT_CRICKET_POINTS);
  });

  it('a competition can’t be planned with a nonsense bonus', () => {
    const plan = planCompetition({
      id: 'c1',
      type: 'league',
      name: 'Premier',
      overs: 20,
      teams: [
        { teamId: 'a', clubId: 'a', name: 'A' },
        { teamId: 'b', clubId: 'b', name: 'B' },
      ],
      format: { kind: 'round-robin', legs: 1 },
      schedule: { startDate: '2026-10-17', everyDays: 7, times: [] },
      points: { ...KZN, bonus: { minRunRateRatio: 0.5, points: 1 } },
    });
    expect(plan.ok).toBe(false);
  });
});

describe('maxOversOf', () => {
  it('reads a positive number or a numeric string, and nothing else', () => {
    expect(maxOversOf({ maxOvers: 20 })).toBe(20);
    expect(maxOversOf({ maxOvers: '20' })).toBe(20);
    expect(maxOversOf({ maxOvers: ' 50 ' })).toBe(50);
    for (const bad of [undefined, null, '', '  ', 'twenty', 0, -5, '0', Infinity, NaN, true, {}])
      expect(maxOversOf({ maxOvers: bad })).toBeUndefined();
    expect(maxOversOf({})).toBeUndefined();
  });
});
