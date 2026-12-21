/**
 * Player registration links (`/register/:clubId?t=<token>`): their lifetime (security plan
 * Task 4.3, following the club and official signup links of Task 1.2, signup-links.ts).
 *
 * Lifetime. A link minted now stores `expiresAt` (epoch seconds) on its TOKEN# item and the ISO
 * time on the club's `playerRegLink` pointer, 30 days out. The public routes refuse an expired
 * link with 410 `link_expired`. `expiresAt` is also the table's TTL attribute, so DynamoDB
 * deletes the expired item some time later; the routes enforce the time themselves, and a
 * deleted item answers 404 like any unknown link.
 *
 * Legacy links. A link minted before this change has no `expiresAt`, and unlike the signup
 * links it does NOT expire 30 days after `createdAt`: chairs shared these links with whole
 * squads, and expiring them all on deploy day would lock players out mid-season. They keep
 * working until the stored cutoff (`refuseUnexpiringAfter.registration` on the
 * `PLATFORM#SECURITY` / `LINK_LEGACY` row, link-legacy.ts), and each use is counted
 * (`RegLinkWithoutExpiry`) so the owner can see how many are still in use. The owner decided
 * (Dec 2026) that they stop 30 days after the deploy: the documented default for the cutoff is
 * deploy + 30 days, and the owner sets the actual date. Past it, a legacy link answers 410
 * `link_expired` with a "retired" message and is counted (`RegLinkRetired`). Regenerating the
 * link in the portal (or the portal's automatic renewal of an expired one) replaces a legacy
 * link with an expiring one.
 *
 * Auto-rotation. The portal renews an expired link when a chair or admin opens it (the SPA's
 * RegLinkModal callers), and the affiliation onboarding send mints a fresh link instead of
 * re-sending an expired one. The previous token is deleted in both cases.
 */
import { emitMetric } from './metrics.js';
import { SIGNUP_LINK_TTL_DAYS, signupLinkExpiry } from './signup-links.js';

/** Days a newly minted registration link stays valid (the same 30 days as signup links). */
export const REG_LINK_TTL_DAYS = SIGNUP_LINK_TTL_DAYS;

/** Metric names this module emits (EMF namespace SmartClub, see metrics.ts). */
export const REG_LINK_METRICS = {
  /** A registration token with no `expiresAt` (minted before Task 4.3) was accepted. */
  withoutExpiry: 'RegLinkWithoutExpiry',
  /** A registration token was refused because it had expired. */
  expired: 'RegLinkExpired',
  /** A legacy registration token (no `expiresAt`) was refused: past the stored cutoff. */
  retired: 'RegLinkRetired',
} as const;

/** Expiry for a link minted at `createdAtMs`: epoch seconds for TOKEN#, ISO for the pointer. */
export const regLinkExpiry = signupLinkExpiry;

/**
 * Whether a stored registration token is refused at `nowMs`: `'expired'` past its own
 * `expiresAt`, `'retired'` for a legacy token (no `expiresAt`) once `unexpiringCutoffMs` (the
 * stored cutoff, link-legacy.ts) has passed, else false. A legacy token before the cutoff, or
 * with no cutoff stored, is let through and counted.
 */
export function regLinkExpired(
  token: { expiresAt?: number },
  nowMs = Date.now(),
  unexpiringCutoffMs?: number,
): false | 'expired' | 'retired' {
  if (typeof token.expiresAt !== 'number' || !Number.isFinite(token.expiresAt)) {
    if (unexpiringCutoffMs !== undefined && unexpiringCutoffMs <= nowMs) {
      emitMetric(REG_LINK_METRICS.retired);
      return 'retired';
    }
    emitMetric(REG_LINK_METRICS.withoutExpiry);
    return false;
  }
  if (token.expiresAt * 1000 <= nowMs) {
    emitMetric(REG_LINK_METRICS.expired);
    return 'expired';
  }
  return false;
}

/**
 * Whether a club's `playerRegLink` pointer needs a new link: absent, or past its `expiresAt`.
 * A legacy pointer (no `expiresAt`) is still usable until `unexpiringCutoffMs` (the stored
 * cutoff) has passed.
 */
export function regLinkNeedsMint(
  link: { token: string; expiresAt?: string } | undefined,
  nowMs = Date.now(),
  unexpiringCutoffMs?: number,
): boolean {
  if (!link?.token) return true;
  if (!link.expiresAt) return unexpiringCutoffMs !== undefined && unexpiringCutoffMs <= nowMs;
  const at = Date.parse(link.expiresAt);
  return Number.isFinite(at) && at <= nowMs;
}
