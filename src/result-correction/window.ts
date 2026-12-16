/**
 * The result-correction window as the UI pre-checks it (contract §9; medicoach is the authority):
 * from 00:00 SAST on the fixture day until 00:00 SAST eight days later. The API runs the same
 * rule (`correctionWindow`, packages/api), so a hidden button and a 409 agree. An undated
 * fixture, or one whose date is still TBC, is outside it.
 */

/** South Africa: UTC+2 all year (no daylight saving). */
const SAST_OFFSET_MS = 2 * 3_600_000;
const DAY_MS = 86_400_000;

/** When the window opens and closes (epoch ms), or null for a missing / malformed date. */
export function correctionWindowBounds(
  date: string | null | undefined,
): { opensAt: number; closesAt: number } | null {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const midnightUtc = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(midnightUtc)) return null;
  const opensAt = midnightUtc - SAST_OFFSET_MS;
  return { opensAt, closesAt: opensAt + 8 * DAY_MS };
}

/**
 * True while a fixture played on `date` (YYYY-MM-DD, SAST) may have its result corrected. A
 * `dateTbc` fixture is closed whatever its (placeholder) date says.
 */
export function correctionWindowOpen(
  date: string | null | undefined,
  now: number = Date.now(),
  dateTbc = false,
) {
  if (dateTbc) return false;
  const w = correctionWindowBounds(date);
  return !!w && now >= w.opensAt && now < w.closesAt;
}
