/**
 * Club and official signup links (security plan Task 1.2): their lifetime, and where a POST
 * carries the token.
 *
 * Lifetime. A link minted now stores `expiresAt` (epoch seconds) on its TOKEN# item, 30 days
 * out. The routes enforce it themselves; the same attribute is the table's TTL, so DynamoDB
 * also deletes the item some time (up to days) after it expires. A link minted before this
 * change has no `expiresAt`: it expires 30 days after its stored `createdAt` (every signup link
 * has always stored one). A token with neither stays valid and is counted
 * (`SignupLinkWithoutExpiry`).
 *
 * Stored cutoff (owner decision, Dec 2026). Once the row `PLATFORM#SECURITY` / `LINK_LEGACY`
 * holds `refuseUnexpiringAfter.<kind>` (link-legacy.ts), EVERY legacy token of that kind (no
 * `expiresAt`, with or without a `createdAt`) works until that time and is refused after it,
 * counted as `SignupLinkRetired`: the cutoff replaces the derived `createdAt` + 30 days. The owner
 * decided legacy official-signup links stop 30 days after the deploy, so the documented default
 * for that kind is deploy + 30 days; the owner sets the actual date. A token minted with an
 * `expiresAt` keeps its own expiry and ignores the cutoff.
 *
 * Transport. The SPA reads `?t=` once, removes it from the address bar and sends the token in
 * the POST body (`token`). The query string is still read when the body has none, so a page
 * loaded from an older bundle keeps working.
 */
import { emitMetric } from './metrics.js';

/** Days a newly minted signup link stays valid. */
export const SIGNUP_LINK_TTL_DAYS = 30;
const TTL_MS = SIGNUP_LINK_TTL_DAYS * 24 * 60 * 60 * 1000;

/** Metric names this module emits (EMF namespace SmartClub, see metrics.ts). */
export const SIGNUP_LINK_METRICS = {
  /** A signup token with no `expiresAt` and no usable `createdAt` was accepted. */
  withoutExpiry: 'SignupLinkWithoutExpiry',
  /** A signup token was refused because it had expired. */
  expired: 'SignupLinkExpired',
  /** A signup token with no expiry at all was refused: past its kind's stored cutoff. */
  retired: 'SignupLinkRetired',
} as const;

/** Expiry for a link minted at `createdAtMs`: epoch seconds for the TOKEN# item, ISO for the pointer. */
export function signupLinkExpiry(createdAtMs: number): { epochSeconds: number; iso: string } {
  const at = createdAtMs + TTL_MS;
  return { epochSeconds: Math.floor(at / 1000), iso: new Date(at).toISOString() };
}

/**
 * When a stored signup token stops working (epoch ms), or null when it never does (no
 * `expiresAt` and no parseable `createdAt`).
 */
export function signupLinkExpiresAtMs(token: {
  expiresAt?: number;
  createdAt?: string;
}): number | null {
  if (typeof token.expiresAt === 'number' && Number.isFinite(token.expiresAt))
    return token.expiresAt * 1000;
  const created = token.createdAt ? Date.parse(token.createdAt) : NaN;
  return Number.isFinite(created) ? created + TTL_MS : null;
}

/**
 * Whether a stored signup token has expired at `nowMs`. A legacy token (no `expiresAt`) is
 * judged by `unexpiringCutoffMs` (the kind's stored cutoff, link-legacy.ts) when one is stored,
 * else by `createdAt` + 30 days; a token with no expiry at all is let through and counted,
 * labelled with the link kind.
 */
export function signupLinkExpired(
  token: { expiresAt?: number; createdAt?: string },
  kind: 'club-signup' | 'official-signup',
  nowMs = Date.now(),
  unexpiringCutoffMs?: number,
): boolean {
  const legacy = typeof token.expiresAt !== 'number' || !Number.isFinite(token.expiresAt);
  if (legacy && unexpiringCutoffMs !== undefined) {
    // The stored cutoff is this legacy token's expiry (see the module comment).
    if (unexpiringCutoffMs <= nowMs) {
      emitMetric(SIGNUP_LINK_METRICS.retired, { LinkKind: kind });
      return true;
    }
    return false;
  }
  const at = signupLinkExpiresAtMs(token);
  if (at === null) {
    emitMetric(SIGNUP_LINK_METRICS.withoutExpiry, { LinkKind: kind });
    return false;
  }
  if (at <= nowMs) {
    emitMetric(SIGNUP_LINK_METRICS.expired, { LinkKind: kind });
    return true;
  }
  return false;
}

/**
 * The signup token a POST carries: `body.token` (the current SPA), else `?t=` (an older page).
 * A non-string body value is ignored rather than coerced.
 */
export function postedSignupToken(body: unknown, query: string | undefined): string | undefined {
  const fromBody =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as { token?: unknown }).token
      : undefined;
  if (typeof fromBody === 'string' && fromBody.trim()) return fromBody.trim();
  return query || undefined;
}
