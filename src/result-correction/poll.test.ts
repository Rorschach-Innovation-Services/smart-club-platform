import { afterEach, describe, expect, it, vi } from 'vitest';
import { CORRECTION_POLL_DELAYS_MS, pollUntil, resultReached, sameInstant } from './poll';

afterEach(() => vi.useRealTimers());

describe('sameInstant', () => {
  it('matches the same instant with or without millis', () => {
    expect(sameInstant('2026-12-14T09:00:00Z', '2026-12-14T09:00:00.000Z')).toBe(true);
    expect(sameInstant('2026-12-14T09:00:00Z', '2026-12-14T09:00:01.000Z')).toBe(false);
    expect(sameInstant(undefined, '2026-12-14T09:00:00Z')).toBe(false);
  });
});

describe('resultReached', () => {
  it('the stamped result, or any later one, has reached the card; an older one has not', () => {
    const stamp = '2026-12-14T09:00:00Z';
    expect(resultReached('2026-12-14T09:00:00.000Z', stamp)).toBe(true);
    expect(resultReached('2026-12-14T09:05:00.000Z', stamp)).toBe(true);
    expect(resultReached('2026-12-14T08:59:59.000Z', stamp)).toBe(false);
    expect(resultReached(undefined, stamp)).toBe(false);
    expect(resultReached('not a date', stamp)).toBe(false);
  });
});

describe('pollUntil', () => {
  it('backs off: checks at 0, 3, 9, 21 and 45 s, then gives up (45 s in all)', async () => {
    vi.useFakeTimers();
    const at: number[] = [];
    const start = Date.now();
    const done = pollUntil(() => (at.push(Date.now() - start), false), {
      delaysMs: CORRECTION_POLL_DELAYS_MS,
      timeoutMs: 45_000,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(done).resolves.toBe(false);
    expect(at).toEqual([0, 3_000, 9_000, 21_000, 45_000]);
  });

  it('backing off, it stops as soon as the condition holds', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const done = pollUntil(() => ++calls >= 3, { delaysMs: CORRECTION_POLL_DELAYS_MS });
    await vi.advanceTimersByTimeAsync(9_000);
    await expect(done).resolves.toBe(true);
    expect(calls).toBe(3);
  });

  it('checks at once, then every interval, and stops when the condition holds', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const done = pollUntil(() => ++calls >= 3, { intervalMs: 3000, timeoutMs: 45000 });
    await vi.advanceTimersByTimeAsync(6000);
    await expect(done).resolves.toBe(true);
    expect(calls).toBe(3);
  });

  it('gives up after the timeout; a throwing check is "not yet"', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const done = pollUntil(
      () => {
        calls++;
        throw new Error('network');
      },
      { intervalMs: 3000, timeoutMs: 9000 },
    );
    await vi.advanceTimersByTimeAsync(20000);
    await expect(done).resolves.toBe(false);
    expect(calls).toBe(4);
  });

  it('stops at once when aborted (unmount, sign-out, tenant switch): no further checks', async () => {
    vi.useFakeTimers();
    const ctrl = new AbortController();
    let calls = 0;
    const done = pollUntil(() => (++calls, false), {
      intervalMs: 3000,
      timeoutMs: 45000,
      signal: ctrl.signal,
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toBe(2);
    ctrl.abort();
    await expect(done).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(45000);
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never checks when the signal is already aborted', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const check = vi.fn(() => true);
    await expect(pollUntil(check, { signal: ctrl.signal })).resolves.toBe(false);
    expect(check).not.toHaveBeenCalled();
  });
});
