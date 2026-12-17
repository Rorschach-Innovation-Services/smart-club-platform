/**
 * After a correction, the corrected result reaches smart club through the sync (queued by the
 * API, or the 15-minute run). The Results tab polls the fixture's result alone (`GET
 * /series/:id/fixtures/:fixtureId/result`), backing off, until it carries the result medicoach
 * stamped — a condition, not a fixed wait.
 */

/** Same instant? (medicoach may send "…T09:00:00Z" where smart club stores "…T09:00:00.000Z".) */
export function sameInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = Date.parse(a);
  const y = Date.parse(b);
  return Number.isFinite(x) && x === y;
}

/**
 * Has the card caught up with a correction stamped `expected`? True for that exact result, and
 * for any LATER one (a scorer saved again since): either way the card no longer shows the
 * result the correction replaced.
 */
export function resultReached(
  held: string | null | undefined,
  expected: string | null | undefined,
): boolean {
  if (!held || !expected) return false;
  const x = Date.parse(held);
  const y = Date.parse(expected);
  return Number.isFinite(x) && Number.isFinite(y) && x >= y;
}

/** The Results tab's poll after a correction: 3, 6, 12 then 24 s apart — 45 s in all. */
export const CORRECTION_POLL_DELAYS_MS = [3_000, 6_000, 12_000, 24_000];

/**
 * Call `check` now and then again after each wait, until it answers true or `timeoutMs` has
 * passed. The waits are `delaysMs` in turn (a backoff; the poll ends when they run out), or
 * `intervalMs` every time. Resolves true when the condition was met, false otherwise. A failing
 * check counts as "not yet". An aborted `signal` (unmount, sign-out, tenant switch) stops it at
 * once: it resolves false and never calls `check` again.
 */
export async function pollUntil(
  check: () => Promise<boolean> | boolean,
  {
    intervalMs = 3_000,
    delaysMs,
    timeoutMs = 45_000,
    signal,
  }: { intervalMs?: number; delaysMs?: number[]; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) return false;
    try {
      if (await check()) return true;
    } catch {
      /* a failed check is just "not yet" */
    }
    const wait = delaysMs ? delaysMs[attempt] : intervalMs;
    if (wait === undefined || signal?.aborted || Date.now() + wait > deadline) return false;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, wait);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}
