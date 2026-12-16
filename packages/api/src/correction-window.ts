/**
 * The result-correction window (contract §9, ADR 0025): from 00:00 on the fixture's day until
 * 00:00 eight days later, in the union's wall-clock time (`TENANT_UTC_OFFSET_MINUTES`), so
 * "until 7 days after the match". Medicoach is the authority; smart club pre-checks the same
 * rule so a hidden button and a 409 agree.
 *
 * ONE implementation for both sides: the API's submit check and prefill (`correctionWindow`)
 * and the web app's button (`src/result-correction/window.ts` re-exports this). Its only import
 * is the offset constant from `tenant-time`, itself import-free, so the web bundle pulls in
 * nothing else. An undated fixture, or one whose date is a placeholder (`dateTbc`), is closed.
 */
import { TENANT_UTC_OFFSET_MINUTES } from './tenant-time.js';

const DAY_MS = 86_400_000;
/** Fixture day + this many days, at 00:00, is when the window closes. */
export const CORRECTION_WINDOW_DAYS = 8;

/** When the window opens and closes (epoch ms), or null for a missing / malformed date. */
export function correctionWindowBounds(
  date: string | null | undefined,
): { opensAt: number; closesAt: number } | null {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const midnightUtc = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(midnightUtc)) return null;
  const opensAt = midnightUtc - TENANT_UTC_OFFSET_MINUTES * 60_000;
  return { opensAt, closesAt: opensAt + CORRECTION_WINDOW_DAYS * DAY_MS };
}

/** True while a fixture played on `date` (YYYY-MM-DD, union time) may have its result corrected. */
export function correctionWindowOpen(
  date: string | null | undefined,
  now: number = Date.now(),
  dateTbc = false,
): boolean {
  if (dateTbc) return false;
  const w = correctionWindowBounds(date);
  return !!w && now >= w.opensAt && now < w.closesAt;
}

/** The window as medicoach reports it: ISO instants (null when undated) and whether it is open. */
export function correctionWindowView(
  date: string | null | undefined,
  now: number = Date.now(),
  dateTbc = false,
): { opensAt: string | null; closesAt: string | null; open: boolean } {
  const w = dateTbc ? null : correctionWindowBounds(date);
  if (!w) return { opensAt: null, closesAt: null, open: false };
  return {
    opensAt: new Date(w.opensAt).toISOString(),
    closesAt: new Date(w.closesAt).toISOString(),
    open: now >= w.opensAt && now < w.closesAt,
  };
}
