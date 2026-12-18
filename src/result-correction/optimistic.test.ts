/**
 * The pending-correction overlay (main.tsx lays it over GET /series on the Fixtures hub) and the
 * reconcile routine that adds and drops it. Read back through the same `buildFixtureIndex` the
 * Results tab uses. Only the network is faked (the stamp read and the series refetch).
 */
import { describe, it, expect, vi } from 'vitest';
import { buildFixtureIndex } from '../fixture-index';
import {
  correctedResultView,
  overlayPendingCorrections,
  reconcileCorrection,
  settledCorrections,
  type PendingCorrection,
  type PendingCorrections,
  type ReconcileDeps,
} from './optimistic';
import type { CorrectedResult, ResultCorrectionResponse } from '../types';

const corrected: CorrectedResult = {
  recordedAt: '2026-12-15T09:00:00Z',
  homeScore: '31/1 (2)',
  awayScore: '20/2 (2)',
  winner: 'home',
  method: 'normal',
  summary: 'Alpha CC won by 11 runs',
};
const by = { label: 'thandi@example.org', at: '2026-12-15T09:00:05.000Z' };
const OLD_AT = '2026-12-13T15:00:00.000Z';

const oldResult = (recordedAt = OLD_AT, summary = 'Alpha CC won by 20 runs') => ({
  homeScore: '40/1 (2)',
  awayScore: '20/2 (2)',
  summary,
  winner: 'home',
  method: 'normal',
  noResult: false,
  source: 'live',
  recordedAt,
  medicoachMatchUrl: 'https://live.medicoach.co.za/m/1',
  confirmation: null,
  changedSinceConfirmed: true,
});

/** GET /series as the server holds it: `f1` with `result`, `f2` without one. */
const serverList = (result: Record<string, unknown> = oldResult()) => [
  {
    id: 's1',
    name: 'Premier T20',
    released: true,
    fixtures: [
      { id: 'f1', date: '2026-12-13', home: 'a', away: 'b', result },
      { id: 'f2', date: '2026-12-13', home: 'c', away: 'd' },
    ],
  },
  { id: 's2', name: 'Other', fixtures: [{ id: 'f1', home: 'x', away: 'y' }] },
];
const pendingFor = (fixtureId = 'f1'): PendingCorrections => ({
  [`s1:${fixtureId}`]: { seriesId: 's1', fixtureId, corrected, by },
});
const resultOf = (list: ReturnType<typeof serverList>, fixtureId = 'f1') =>
  (list[0].fixtures.find((f) => f.id === fixtureId) as { result?: Record<string, unknown> }).result;

describe('overlayPendingCorrections', () => {
  it('lays the corrected line over that fixture, confirmed for the corrector and pending', () => {
    const before = serverList();
    const after = overlayPendingCorrections(before, pendingFor());
    expect(resultOf(after)).toMatchObject({
      homeScore: '31/1 (2)',
      summary: 'Alpha CC won by 11 runs',
      recordedAt: corrected.recordedAt,
      // Kept from the stored result: the link and where it was scored.
      source: 'live',
      medicoachMatchUrl: 'https://live.medicoach.co.za/m/1',
      changedSinceConfirmed: false,
      pending: true,
      confirmation: {
        confirmedByLabel: 'thandi@example.org',
        note: 'Corrected in Smart Club',
        corrected: { at: by.at },
      },
    });
    expect(after[0].fixtures[1]).toBe(before[0].fixtures[1]);
    expect(after[1]).toBe(before[1]);
    expect(resultOf(before)?.summary).toBe('Alpha CC won by 20 runs');
  });

  it('a refetch (focus, navigation, an in-flight request) that still holds the old result does not clobber it', () => {
    const pending = pendingFor();
    // Each refetch is a brand-new list from the server, still with the old result.
    for (let i = 0; i < 3; i++) {
      const refetched = serverList();
      expect(resultOf(overlayPendingCorrections(refetched, pending))?.summary).toBe(
        'Alpha CC won by 11 runs',
      );
      expect(settledCorrections(refetched, pending)).toEqual([]);
    }
  });

  it('the server’s data wins once it holds the corrected result or a later one', () => {
    const pending = pendingFor();
    const landed = serverList({ ...oldResult(corrected.recordedAt, 'Alpha CC won by 11 runs') });
    expect(overlayPendingCorrections(landed, pending)).toBe(landed);
    expect(settledCorrections(landed, pending)).toEqual(['s1:f1']);
    const later = serverList(oldResult('2026-12-15T10:00:00.000Z', 'Alpha CC won by 12 runs'));
    expect(resultOf(overlayPendingCorrections(later, pending))?.summary).toBe(
      'Alpha CC won by 12 runs',
    );
  });

  it('the Results tab reads the stand-in as confirmed (no longer "to check and confirm")', () => {
    const after = overlayPendingCorrections(serverList(), pendingFor());
    const row = buildFixtureIndex(after as never, [], [], '2026-12-15').find(
      (r) => r.key === 's1:f1',
    )!;
    expect(row.state).toBe('result');
    expect(row.issues).not.toContain('unconfirmed');
    expect(row.issues).not.toContain('result-changed');
    expect(row.result?.pending).toBe(true);
  });

  it('a correction whose fixture left the series is pruned; no list yet prunes nothing', () => {
    const gone = { 's1:f9': { seriesId: 's1', fixtureId: 'f9', corrected, by } };
    expect(settledCorrections(serverList(), gone)).toEqual(['s1:f9']);
    expect(settledCorrections(undefined, gone)).toEqual([]);
    expect(settledCorrections(serverList(), pendingFor())).toEqual([]);
  });

  it('a fixture with no result yet ("Enter result") gets one; no pending ⇒ the same list', () => {
    const before = serverList();
    expect(resultOf(overlayPendingCorrections(before, pendingFor('f2')), 'f2')?.summary).toBe(
      'Alpha CC won by 11 runs',
    );
    expect(overlayPendingCorrections(before, {})).toBe(before);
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

describe('reconcileCorrection', () => {
  const response = (over: Partial<ResultCorrectionResponse['corrected']> = {}) =>
    ({
      ok: true,
      syncQueued: true,
      corrected: {
        confirmed: {},
        rev: 4,
        resultText: corrected.summary,
        previousResultText: null,
        result: corrected,
        replay: false,
        currentRev: null,
        ...over,
      },
    }) as ResultCorrectionResponse;

  /** A tiny model of main.tsx's state: the overlay, the notices, and the series cache. */
  function harness(
    res: ResultCorrectionResponse,
    stamps: Array<string | null>,
    refetch: () => Promise<unknown> = async () => {},
    start: PendingCorrections = {},
  ) {
    let pending: PendingCorrections = { ...start };
    const awaiting: Record<string, string> = {};
    const seen: Array<PendingCorrections> = [];
    const ctrl = new AbortController();
    let i = 0;
    const deps: ReconcileDeps = {
      seriesId: 's1',
      fixtureId: 'f1',
      res,
      by,
      cancelSeries: vi.fn(async () => {}),
      refetchSeries: vi.fn(refetch),
      getStamp: vi.fn(async () => stamps[Math.min(i++, stamps.length - 1)]),
      addPending: (k: string, p: PendingCorrection) => {
        pending = { ...pending, [k]: p };
        seen.push(pending);
      },
      // As main.tsx: only this correction's own entry.
      dropPending: (k: string, recordedAt: string) => {
        if (pending[k]?.corrected.recordedAt !== recordedAt) return;
        const next = { ...pending };
        delete next[k];
        pending = next;
      },
      markArrived: (k: string, recordedAt: string) => {
        if (pending[k]?.corrected.recordedAt !== recordedAt) return;
        pending = { ...pending, [k]: { ...pending[k], arrivedAt: 1_000 } };
      },
      markAwaiting: (k: string, e: string) => void (awaiting[k] = e),
      clearAwaiting: (k: string) => void delete awaiting[k],
      signal: ctrl.signal,
      delaysMs: [0, 0],
      timeoutMs: 1_000,
    };
    return { deps, ctrl, get: () => ({ pending, awaiting, seen }) };
  }

  it('arrives: the stand-in is laid first (after cancelling an in-flight fetch), then one refetch', async () => {
    const h = harness(response(), [OLD_AT, corrected.recordedAt]);
    expect(await reconcileCorrection(h.deps)).toBe('arrived');
    // Before laying the stand-in, and again before marking it arrived.
    expect(h.deps.cancelSeries).toHaveBeenCalledTimes(2);
    expect(h.get().seen).toHaveLength(1);
    expect(h.deps.refetchSeries).toHaveBeenCalledTimes(1);
    expect(h.get().awaiting).toEqual({});
  });

  it('a replay superseded by a newer card (currentRev) lays no stand-in', async () => {
    const h = harness(response({ replay: true, currentRev: 6 }), [corrected.recordedAt]);
    expect(await reconcileCorrection(h.deps)).toBe('superseded');
    expect(h.get().seen).toHaveLength(0);
    expect(h.deps.cancelSeries).not.toHaveBeenCalled();
    expect(h.deps.refetchSeries).toHaveBeenCalledTimes(1);
  });

  it('gives up: the stand-in goes, the card says "Saved in Medicoach", the series is refetched', async () => {
    const h = harness(response(), [OLD_AT]);
    expect(await reconcileCorrection(h.deps)).toBe('gave-up');
    expect(h.get().pending).toEqual({});
    expect(h.get().awaiting).toEqual({ 's1:f1': corrected.recordedAt });
    expect(h.deps.refetchSeries).toHaveBeenCalledTimes(1);
    // The card, from the old data with no overlay: the old result and the notice's stamp.
    const list = overlayPendingCorrections(serverList(), h.get().pending);
    expect(resultOf(list)?.summary).toBe('Alpha CC won by 20 runs');
  });

  it('gives up and the refetch fails: the stand-in still goes and the notice still shows', async () => {
    const h = harness(response(), [null], () => Promise.reject(new Error('offline')));
    expect(await reconcileCorrection(h.deps)).toBe('gave-up');
    expect(h.get().pending).toEqual({});
    expect(h.get().awaiting).toEqual({ 's1:f1': corrected.recordedAt });
  });

  it('aborted (sign-out, tenant switch): stops and leaves no overlay', async () => {
    const h = harness(response(), [OLD_AT]);
    h.deps.delaysMs = [50, 50];
    const run = reconcileCorrection(h.deps);
    await vi.waitFor(() => expect(h.get().seen).toHaveLength(1));
    h.ctrl.abort();
    expect(await run).toBe('aborted');
    expect(h.get().pending).toEqual({});
    expect(h.get().awaiting).toEqual({});
  });

  it('arrived but its refetch failed: the stand-in stays only until the next successful fetch', async () => {
    const h = harness(response(), [corrected.recordedAt], () =>
      Promise.reject(new Error('offline')),
    );
    expect(await reconcileCorrection(h.deps)).toBe('arrived');
    // Still laid (the cache is old), but marked as seen stored.
    expect(h.get().pending['s1:f1']?.arrivedAt).toBe(1_000);
    // Any fetch begun before was cancelled first, so one landing at or before the stamp is not
    // the one to trust...
    expect(h.deps.cancelSeries).toHaveBeenCalledTimes(2);
    expect(settledCorrections(serverList(), h.get().pending, 999)).toEqual([]);
    expect(settledCorrections(serverList(), h.get().pending, 1_000)).toEqual([]);
    // ...a fetch that succeeded strictly later (even one still showing the old result) is.
    expect(settledCorrections(serverList(), h.get().pending, 1_001)).toEqual(['s1:f1']);
  });

  it('overlapping corrections: the first one giving up never drops the second one’s stand-in', async () => {
    const second: PendingCorrection = {
      seriesId: 's1',
      fixtureId: 'f1',
      corrected: { ...corrected, recordedAt: '2026-12-15T09:30:00Z', summary: 'Second' },
      by,
    };
    // The first correction's poll is still running when a second one (a later stamp) has
    // replaced its entry: the state already holds the second, and the first's add is spent.
    const run = harness(response(), [OLD_AT], undefined, { 's1:f1': second });
    expect(await reconcileCorrection({ ...run.deps, addPending: () => {} })).toBe('gave-up');
    // The second correction's stand-in is untouched; the notice is the first one's.
    expect(run.get().pending['s1:f1']).toBe(second);
    expect(run.get().awaiting).toEqual({ 's1:f1': corrected.recordedAt });
  });

  it('a request answered after the session ended (aborted signal) lays nothing', async () => {
    const h = harness(response(), [corrected.recordedAt]);
    h.ctrl.abort();
    expect(await reconcileCorrection(h.deps)).toBe('aborted');
    expect(h.get().seen).toHaveLength(0);
    expect(h.deps.getStamp).not.toHaveBeenCalled();
  });

  it('no corrected result (a cleared card): nothing laid, one refetch', async () => {
    const h = harness(response({ result: null }), []);
    expect(await reconcileCorrection(h.deps)).toBe('no-result');
    expect(h.get().seen).toHaveLength(0);
    expect(h.deps.refetchSeries).toHaveBeenCalledTimes(1);
  });
});
