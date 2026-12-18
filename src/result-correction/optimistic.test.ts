/**
 * The stand-in result written into the cached series list when medicoach accepts a correction
 * (main.tsx), read back through the same `buildFixtureIndex` the Results tab uses.
 */
import { describe, it, expect } from 'vitest';
import { buildFixtureIndex } from '../fixture-index';
import { correctedResultView, withCorrectedResult } from './optimistic';
import type { CorrectedResult } from '../types';

const corrected: CorrectedResult = {
  recordedAt: '2026-12-15T09:00:00Z',
  homeScore: '31/1 (2)',
  awayScore: '20/2 (2)',
  winner: 'home',
  method: 'normal',
  summary: 'Alpha CC won by 11 runs',
};
const by = { label: 'thandi@example.org', at: '2026-12-15T09:00:05.000Z' };

const list = () => [
  {
    id: 's1',
    name: 'Premier T20',
    released: true,
    fixtures: [
      {
        id: 'f1',
        date: '2026-12-13',
        home: 'a',
        away: 'b',
        result: {
          homeScore: '40/1 (2)',
          awayScore: '20/2 (2)',
          summary: 'Alpha CC won by 20 runs',
          winner: 'home',
          method: 'normal',
          noResult: false,
          source: 'live',
          recordedAt: '2026-12-13T15:00:00.000Z',
          medicoachMatchUrl: 'https://live.medicoach.co.za/m/1',
          confirmation: null,
          changedSinceConfirmed: true,
        },
      },
      { id: 'f2', date: '2026-12-13', home: 'c', away: 'd' },
    ],
  },
  { id: 's2', name: 'Other', fixtures: [{ id: 'f1', home: 'x', away: 'y' }] },
];

describe('withCorrectedResult', () => {
  it('replaces just that fixture’s result: the corrected line, confirmed for the corrector', () => {
    const before = list();
    const after = withCorrectedResult(before, 's1', 'f1', corrected, by)!;
    const f1 = (after[0].fixtures as Array<{ result: Record<string, unknown> }>)[0].result;
    expect(f1).toMatchObject({
      homeScore: '31/1 (2)',
      awayScore: '20/2 (2)',
      summary: 'Alpha CC won by 11 runs',
      winner: 'home',
      method: 'normal',
      noResult: false,
      recordedAt: '2026-12-15T09:00:00Z',
      // Kept from the stored result: the link and where it was scored.
      source: 'live',
      medicoachMatchUrl: 'https://live.medicoach.co.za/m/1',
      changedSinceConfirmed: false,
      confirmation: {
        confirmedByLabel: 'thandi@example.org',
        note: 'Corrected in Smart Club',
        corrected: { at: by.at },
      },
    });
    // Nothing else moved, and the input was not mutated.
    expect(after[0].fixtures[1]).toBe(before[0].fixtures[1]);
    expect(after[1]).toBe(before[1]);
    expect((before[0].fixtures[0] as { result: { summary: string } }).result.summary).toBe(
      'Alpha CC won by 20 runs',
    );
  });

  it('the Results tab reads it as confirmed (no longer "to check and confirm")', () => {
    const after = withCorrectedResult(list(), 's1', 'f1', corrected, by)!;
    const row = buildFixtureIndex(after as never, [], [], '2026-12-15').find(
      (r) => r.key === 's1:f1',
    )!;
    expect(row.state).toBe('result');
    expect(row.issues).not.toContain('unconfirmed');
    expect(row.issues).not.toContain('result-changed');
  });

  it('a fixture with no result yet ("Enter result") gets one', () => {
    const after = withCorrectedResult(list(), 's1', 'f2', corrected, by)!;
    expect((after[0].fixtures[1] as { result: { summary: string } }).result.summary).toBe(
      'Alpha CC won by 11 runs',
    );
  });

  it('leaves the list alone when the fixture isn’t in it, or there is no list yet', () => {
    const before = list();
    expect(withCorrectedResult(before, 's1', 'nope', corrected, by)).toBe(before);
    expect(withCorrectedResult(undefined, 's1', 'f1', corrected, by)).toBeUndefined();
  });

  it('a corrected no-result reads as one', () => {
    const v = correctedResultView(
      null,
      { ...corrected, winner: 'none', method: 'abandoned', homeScore: null, awayScore: null },
      by,
    );
    expect(v.noResult).toBe(true);
  });
});
