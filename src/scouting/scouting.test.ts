import { describe, it, expect } from 'vitest';
import { SAMPLE_TOURNAMENT } from './__fixtures__/scouting-sample';
import {
  leaderboard,
  batterPoints,
  bowlerPoints,
  oversOf,
  roleOf,
  hubLeaders,
  median,
  MIN_BALLS_FACED,
  isOut,
  dismissalKind,
  phaseSplit,
  spreadLabels,
} from './scouting';
import { eventFromMatches } from './scouting-build';
import type { ScoutMatch } from './scouting-matches';

const ev = SAMPLE_TOURNAMENT;

describe('sample tournament dataset', () => {
  it('has every player, team and fixture from the report', () => {
    expect(ev.players).toHaveLength(77);
    expect(ev.teams.map((t) => t.code).sort()).toEqual(['CEN', 'CST', 'EST', 'NTH', 'STH', 'WST']);
    expect(ev.fixtures).toHaveLength(15); // 14 recorded + the unscored 3rd-place play-off
    expect(ev.profiles).toHaveLength(10);
  });

  it('reconciles with the report headline totals', () => {
    const bowlerWkts = ev.players.reduce((n, p) => n + (p.wkts ?? 0), 0);
    const catches = ev.players.reduce((n, p) => n + (p.ct ?? 0), 0);
    const sixes = ev.players.reduce((n, p) => n + (p.sixes ?? 0), 0);
    expect(bowlerWkts).toBe(212 - 25); // all wickets minus run-outs
    expect(catches).toBe(72);
    expect(sixes).toBe(23);
    // Squad sizes per hub match the register headers.
    const squad = (c: string) => ev.players.filter((p) => p.hub === c).length;
    expect([squad('NTH'), squad('STH'), squad('CST')]).toEqual([12, 13, 16]);
  });

  it('every shortlisted player exists in the register', () => {
    ev.profiles.forEach((p) => {
      expect(ev.players.some((x) => x.name === p.name && x.hub === p.hub)).toBe(true);
    });
  });
});

describe('leaderboards', () => {
  it('matches the report leaders', () => {
    expect(leaderboard(ev.players, 'runs', '', 1)[0].player.name).toBe('Luca Nel');
    expect(leaderboard(ev.players, 'runs', '', 1)[0].value).toBe(163);
    expect(leaderboard(ev.players, 'wkts', '', 1)[0].player.name).toBe('Gabriel Dube');
    expect(leaderboard(ev.players, 'sr', '', 1)[0].player.name).toBe('Isaac Hadebe');
    expect(leaderboard(ev.players, 'econ', '', 1)[0].player.name).toBe('Gabriel Hadebe');
  });

  it('applies sample floors and the hub filter', () => {
    const sr = leaderboard(ev.players, 'sr', '', 50);
    expect(sr.every((r) => (r.player.balls ?? 0) >= MIN_BALLS_FACED)).toBe(true);
    const north = leaderboard(ev.players, 'runs', 'NTH', 50);
    expect(north.every((r) => r.player.hub === 'NTH')).toBe(true);
    expect(north[0].player.name).toBe('Gareth Ochse');
  });

  it('sorts economy ascending', () => {
    const e = leaderboard(ev.players, 'econ', '', 5).map((r) => r.value);
    expect([...e].sort((a, b) => a - b)).toEqual(e);
  });
});

describe('helpers', () => {
  it('formats overs from balls', () => {
    expect(oversOf(133)).toBe('22.1');
    expect(oversOf(48)).toBe('8');
    expect(oversOf(null)).toBe('–');
  });
  it('reads roles from the numbers', () => {
    const allRounder = ev.players.find((p) => p.name === 'Caleb Hadebe')!;
    const batOnly = ev.players.find((p) => p.name === 'Gareth Ochse')!;
    expect(roleOf(allRounder)).toBe('all-rounder');
    expect(roleOf(batOnly)).toBe('batter');
  });
  it('builds map points only for qualifying players', () => {
    expect(batterPoints(ev.players).length).toBeGreaterThan(20);
    expect(bowlerPoints(ev.players).every((p) => (p.player.wkts ?? 0) > 0)).toBe(true);
  });
  it('finds each hub’s leaders', () => {
    const south = hubLeaders(ev, 'STH');
    expect(south.topBat?.player.name).toBe('Luca Nel');
    expect(south.topBowl?.player.name).toBe('Gabriel Dube');
  });
  it('computes a median', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBe(0);
  });
});

describe('retirements', () => {
  const row = (out: string) => ({ n: 'Ann Hawk', pos: 1, r: 12, b: 10, f4: 0, f6: 0, out });

  it('counts "retired out" as a dismissal (Other), as the Laws do', () => {
    expect(isOut(row('retired out'))).toBe(true);
    expect(dismissalKind('retired out')).toBe('Other');
  });

  it('keeps retired hurt, retired not out and a bare "retired" not out', () => {
    for (const out of ['retired hurt', 'retired not out', 'retired', 'Retired Hurt', 'not out']) {
      expect(isOut(row(out))).toBe(false);
      expect(dismissalKind(out)).toBeNull();
    }
  });

  it('a player’s average and high score count a retired-out innings as out', () => {
    const match = (id: string, r: number, out: string): ScoutMatch => ({
      id,
      date: '2026-01-01',
      event: 'T20',
      stage: '',
      overs: 20,
      venue: '',
      home: 'Hawks',
      away: 'Kestrels',
      winner: null,
      result: '',
      innings: [
        {
          bat: 'Hawks',
          fld: 'Kestrels',
          total: r,
          wkts: 1,
          overs: '20',
          extras: 0,
          exb: { w: 0, nb: 0, b: 0, lb: 0 },
          batting: [{ n: 'Ann Hawk', pos: 1, r, b: 20, f4: 0, f6: 0, out }],
          bowling: [],
          fow: [],
          perOver: [],
        },
      ],
    });
    const ev = eventFromMatches({ id: 'e', name: 'E', ageGroup: 'U13', source: 'test' }, [
      match('1', 30, 'retired out'),
      match('2', 10, 'retired hurt'),
    ]);
    const ann = ev.players.find((p) => p.name === 'Ann Hawk')!;
    expect(ann.avg).toBe(40);
    expect(ann.hs).toBe('30');
  });
});

describe('competition indices (Performance map)', () => {
  it('centres the field on 100 and shrinks small samples towards it', async () => {
    const { eventIndices } = await import('./scouting');
    const rows = eventIndices(ev.players);
    const bats = rows.filter((r) => r.qualifiesBat && r.bat);
    const mean = bats.reduce((n, r) => n + r.bat!.srIdx, 0) / bats.length;
    expect(mean).toBeGreaterThan(80);
    expect(mean).toBeLessThan(130);
    // A short innings at a high strike rate never reads like a long one at the same rate.
    const fast = rows.filter(
      (r) => r.bat && (r.player.balls ?? 0) < 15 && (r.player.sr ?? 0) > 150,
    );
    for (const r of fast) expect(r.bat!.srIdx).toBeLessThan(((r.player.sr ?? 0) / 100) * 100);
    const bowls = rows.filter((r) => r.qualifiesBowl && r.bowl);
    expect(bowls.length).toBeGreaterThan(5);
    expect(bowls.every((r) => r.bowl!.idx > 0)).toBe(true);
  });
});

describe('worm chart end labels', () => {
  const GAP = 13;
  it('leaves labels that already clear each other where they are', () => {
    expect(spreadLabels([60, 200], GAP, 25, 228)).toEqual([60, 200]);
    expect(spreadLabels([100], GAP, 25, 228)).toEqual([100]);
  });
  it('nudges two labels that finish level apart by a label height, around where they were', () => {
    const [a, b] = spreadLabels([100, 102], GAP, 25, 228);
    expect(b - a).toBe(GAP);
    expect((a + b) / 2).toBe(101);
    // Same wanted height: the order given is kept.
    const [c, d] = spreadLabels([100, 100], GAP, 25, 228);
    expect(d - c).toBe(GAP);
  });
  it('keeps the order top to bottom whichever innings comes first', () => {
    const [a, b] = spreadLabels([102, 100], GAP, 25, 228);
    expect(a - b).toBe(GAP);
  });
  it('keeps nudged labels inside the plot', () => {
    expect(spreadLabels([226, 228], GAP, 25, 228)).toEqual([215, 228]);
    expect(spreadLabels([25, 26], GAP, 25, 228)).toEqual([25, 38]);
  });
  it('shrinks the gap rather than leave the plot when the labels cannot all fit', () => {
    const ys = spreadLabels(Array(17).fill(100), GAP, 25, 228);
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(25);
    expect(Math.max(...ys)).toBeLessThanOrEqual(228);
  });
});

describe('phases', () => {
  const inn = { perOver: [[1, 7, 1]] } as unknown as Parameters<typeof phaseSplit>[0];
  it('counts a one-over allotment’s over once', () => {
    const phases = phaseSplit(inn, 1);
    expect(phases.reduce((n, p) => n + p.runs, 0)).toBe(7);
    expect(phases.reduce((n, p) => n + p.wkts, 0)).toBe(1);
  });
  it('keeps the usual split on 20 overs', () => {
    expect(phaseSplit(inn, 20).map((p) => [p.from, p.to])).toEqual([
      [1, 6],
      [7, 16],
      [17, 20],
    ]);
  });
});
