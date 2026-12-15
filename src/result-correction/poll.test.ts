import { afterEach, describe, expect, it, vi } from 'vitest';
import { pollUntil, sameInstant } from './poll';

afterEach(() => vi.useRealTimers());

describe('sameInstant', () => {
  it('matches the same instant with or without millis', () => {
    expect(sameInstant('2026-12-14T09:00:00Z', '2026-12-14T09:00:00.000Z')).toBe(true);
    expect(sameInstant('2026-12-14T09:00:00Z', '2026-12-14T09:00:01.000Z')).toBe(false);
    expect(sameInstant(undefined, '2026-12-14T09:00:00Z')).toBe(false);
  });
});

describe('pollUntil', () => {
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
