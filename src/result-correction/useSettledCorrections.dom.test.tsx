/**
 * The settle effect main.tsx's Shell runs over the series query's data. Rendered as a hook with
 * real React state: the query's data starts absent (undefined, as before the first load or after
 * a reset), then arrives.
 */
import { describe, it, expect } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { useSettledCorrections } from './useSettledCorrections';
import type { PendingCorrections } from './optimistic';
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
const start: PendingCorrections = {
  's1:f1': { seriesId: 's1', fixtureId: 'f1', corrected, by },
};
type List = Array<{ id: string; fixtures?: unknown }> | undefined;

function setup(initial: List) {
  return renderHook(
    ({ data, at }: { data: List; at: number }) => {
      const [pending, setPending] = useState<PendingCorrections>(start);
      useSettledCorrections(data, pending, setPending, at);
      return pending;
    },
    { initialProps: { data: initial, at: 0 } },
  );
}

describe('useSettledCorrections', () => {
  it('no series data yet (undefined): nothing is pruned, then the real data decides', () => {
    const h = setup(undefined);
    expect(Object.keys(h.result.current)).toEqual(['s1:f1']);
    // The data arrives still holding the old result: the stand-in stays.
    act(() =>
      h.rerender({
        data: [
          { id: 's1', fixtures: [{ id: 'f1', result: { recordedAt: '2026-12-13T15:00:00Z' } }] },
        ],
        at: 10,
      }),
    );
    expect(Object.keys(h.result.current)).toEqual(['s1:f1']);
    // Back to no data (a reset): still nothing pruned.
    act(() => h.rerender({ data: undefined, at: 0 }));
    expect(Object.keys(h.result.current)).toEqual(['s1:f1']);
    // The result lands: settled.
    act(() =>
      h.rerender({
        data: [
          { id: 's1', fixtures: [{ id: 'f1', result: { recordedAt: corrected.recordedAt } }] },
        ],
        at: 20,
      }),
    );
    expect(h.result.current).toEqual({});
  });

  it('an empty list from the server does prune a fixture that left the series', () => {
    const h = setup([]);
    expect(h.result.current).toEqual({});
  });
});
