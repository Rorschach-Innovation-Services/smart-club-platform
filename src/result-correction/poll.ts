/**
 * After a correction, the corrected result reaches smart club through the sync (queued by the
 * API, or the 15-minute run). The Results tab polls briefly until the fixture carries the exact
 * result medicoach stamped — a condition, not a fixed wait.
 */

/** Same instant? (medicoach may send "…T09:00:00Z" where smart club stores "…T09:00:00.000Z".) */
export function sameInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = Date.parse(a);
  const y = Date.parse(b);
  return Number.isFinite(x) && x === y;
}

/**
 * Call `check` now and then every `intervalMs` until it answers true or `timeoutMs` has passed.
 * Resolves true when the condition was met, false on timeout. A failing check counts as "not yet".
 */
export async function pollUntil(
  check: () => Promise<boolean> | boolean,
  { intervalMs = 3_000, timeoutMs = 45_000 }: { intervalMs?: number; timeoutMs?: number } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await check()) return true;
    } catch {
      /* a failed refetch is just "not yet" */
    }
    if (Date.now() + intervalMs > deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
