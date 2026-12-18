/**
 * Drops pending corrections (optimistic.ts) once they are settled, as the series data changes.
 * `seriesData` is GET /series's data AS THE QUERY HOLDS IT: undefined while there is none (never
 * `?? []`), so the "fixture left the series" rule never prunes everything before the first load
 * or after a reset. `seriesUpdatedAt` is the query's `dataUpdatedAt`.
 */
import { useEffect, type Dispatch, type SetStateAction } from 'react';
import { settledCorrections, type PendingCorrections } from './optimistic';

export function useSettledCorrections(
  seriesData: Array<{ id: string; fixtures?: unknown }> | undefined,
  pending: PendingCorrections,
  setPending: Dispatch<SetStateAction<PendingCorrections>>,
  seriesUpdatedAt: number,
): void {
  useEffect(() => {
    const done = settledCorrections(seriesData, pending, seriesUpdatedAt);
    if (!done.length) return;
    setPending((m) => {
      const next = { ...m };
      for (const k of done) delete next[k];
      return next;
    });
  }, [seriesData, pending, seriesUpdatedAt, setPending]);
}
