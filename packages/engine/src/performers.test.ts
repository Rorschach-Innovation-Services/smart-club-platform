import { describe, it, expect } from 'vitest';
import { bestBatter, bestBowler, mapInningsToSides } from './performers';

const b = (order: number, name: string, runs: number, ballsFaced: number, howOut = 'b X') => ({
  order,
  name,
  runs,
  ballsFaced,
  howOut,
});
const w = (order: number, name: string, wickets: number, runsConceded: number) => ({
  order,
  name,
  overs: '4',
  wickets,
  runsConceded,
});

describe('best batter / best bowler', () => {
  it('most runs, then fewest balls, then batting order', () => {
    expect(bestBatter([b(1, 'A', 40, 30), b(2, 'B', 42, 35), b(3, 'C', 42, 26)])?.name).toBe('C');
    expect(bestBatter([b(2, 'Second', 30, 20), b(1, 'First', 30, 20)])?.name).toBe('First');
    expect(bestBatter([])).toBeNull();
  });

  it('most wickets, then fewest runs, then bowling order', () => {
    expect(bestBowler([w(1, 'A', 3, 25), w(2, 'B', 3, 19), w(3, 'C', 2, 4)])?.name).toBe('B');
    expect(bestBowler([w(2, 'Second', 1, 10), w(1, 'First', 1, 10)])?.name).toBe('First');
    expect(bestBowler([])).toBeNull();
  });

  it('run-outs are never bowler wickets: only the card’s bowling figures count', () => {
    // Mockford has 2 wickets in his figures and effected two run-outs; Stubbs has 3 wickets.
    const batters = [
      b(1, 'P', 10, 8, 'run out (Mockford)'),
      b(2, 'Q', 12, 9, 'run out (Mockford)'),
      b(3, 'R', 5, 4, 'c X b Mockford'),
    ];
    const bowlers = [w(1, 'Mockford', 2, 12), w(2, 'Stubbs', 3, 30)];
    // Counting dismissals would credit Mockford with 3 (and pick him); the figures say 2.
    expect(batters.filter((x) => x.howOut.includes('Mockford')).length).toBe(3);
    expect(bestBowler(bowlers)?.name).toBe('Stubbs');
  });
});

describe('mapInningsToSides', () => {
  const inn = (battingTeamName: string, totalRuns: number, wickets: number) => ({
    battingTeamName,
    totalRuns,
    wickets,
  });

  it('matches innings to sides by the result’s scores when the names differ', () => {
    const m = mapInningsToSides(
      [inn('HMCC 1st XI', 194, 4), inn('Umzinto Cricket Club', 131, 10)],
      {
        home: { name: 'Hillary/Malvern', score: '194/4 (20)' },
        away: { name: 'Umzinto', score: '131/10 (16.1)' },
      },
    );
    expect(m).toEqual({ sides: ['home', 'away'], method: 'score', totalsDisagree: false });
  });

  it('finds the away side batting first by score', () => {
    const m = mapInningsToSides([inn('X', 64, 7), inn('Y', 67, 1)], {
      home: { name: 'Delta', score: '67/1 (5.2)' },
      away: { name: 'Chatsworth United', score: '64/7 (19.4)' },
    });
    expect(m.sides).toEqual(['away', 'home']);
  });

  it('falls back to names (and aliases) when the scores can’t tell the sides apart', () => {
    // A tie at 120/8 each, so only the names decide.
    const m = mapInningsToSides([inn('Umzinto CC', 120, 8), inn('Chatsworth Utd', 120, 8)], {
      home: { name: 'Chatsworth United', score: '120/8 (20)', aliases: ['Chatsworth Utd'] },
      away: { name: 'Umzinto', score: '120/8 (20)' },
    });
    expect(m).toEqual({ sides: ['away', 'home'], method: 'name', totalsDisagree: false });
  });

  it('a lone matched innings gives the other innings the other side, and flags the mismatch', () => {
    // Meadowridge A's chase was scored on to 150/9 under Simplex B's name.
    const m = mapInningsToSides(
      [
        inn('Hollywoodbets Chatsworth Sporting B', 136, 4),
        inn('Simplex Reservoir Hills Crimson B', 150, 9),
      ],
      {
        home: { name: 'Hollywoodbets Chatsworth Sporting B', score: '136/4 (20)' },
        away: { name: 'Meadowridge Sporting A', score: '137/5 (16.1)' },
      },
    );
    expect(m).toEqual({ sides: ['home', 'away'], method: 'score', totalsDisagree: true });
  });

  it('a derby resolves only on an exact name; otherwise nothing is mapped', () => {
    const sides = {
      home: { name: 'Clares', score: null },
      away: { name: 'Clares 2nd XI', score: null },
    };
    expect(
      mapInningsToSides([inn('Clares 2nd XI', 100, 5), inn('Clares', 101, 2)], sides).sides,
    ).toEqual(['away', 'home']);
    expect(mapInningsToSides([inn('Team One', 1, 0), inn('Team Two', 2, 0)], sides)).toEqual({
      sides: [null, null],
      method: 'none',
      totalsDisagree: false,
    });
  });
});
