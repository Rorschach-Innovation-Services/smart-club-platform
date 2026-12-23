/**
 * Tenant-slug validation for platform tenant creation. The slug becomes the
 * DynamoDB partition prefix, the leftmost-label host fallback, and — since the
 * wildcard platform — a LIVE hostname `<slug>.club.medicoach.co.za`. So it must be a
 * valid DNS label (LDH: no trailing hyphen — `demo-.club.…` is not resolvable) and
 * must never shadow a platform-reserved name (or the PLATFORM_TENANT sentinel '*').
 */
import { isSport, SPORTS } from './vertical.js';

/**
 * Lowercase DNS-label shape: leading letter, a-z 0-9 hyphen in the middle, and a
 * trailing alphanumeric (no trailing hyphen), 2–32 chars total.
 */
export const TENANT_SLUG_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;

/**
 * Names a tenant may never claim ('*' is the PLATFORM_TENANT sentinel). `scouting-pending` is
 * the Uploads bucket's top-level staging prefix for scouting CSVs, which a lifecycle rule
 * expires after a day: a tenant of that name would have its own objects under the rule.
 * `staging` is the same for public link uploads (register-player.ts
 * PUBLIC_UPLOAD_STAGING_PREFIX), expired after 2 days.
 */
export const RESERVED_TENANT_SLUGS = [
  'www',
  'api',
  'platform',
  'admin',
  'scouting-pending',
  'staging',
  '*',
] as const;

/**
 * Validate a candidate tenant slug. Returns null when valid, else a
 * human-readable reason (callers map it to HTTP 400).
 */
export function validateTenantSlug(slug: string): string | null {
  if (!TENANT_SLUG_RE.test(slug)) {
    return 'slug must be 2–32 chars: a lowercase letter, then lowercase letters, digits or hyphens, ending in a letter or digit (it becomes the club’s web address)';
  }
  if ((RESERVED_TENANT_SLUGS as readonly string[]).includes(slug)) {
    return `slug "${slug}" is reserved`;
  }
  return null;
}

export const SEASON_LABEL_MAX = 20;

/** Validate an operator-supplied sport vertical. Null when valid, else a 400 reason. */
export function validateSport(sport: unknown): string | null {
  return isSport(sport) ? null : `sport must be one of: ${SPORTS.join(', ')}`;
}

/**
 * An explicit "remove the season label" on the operator PUT: `null` or the empty string
 * (what a cleared input sends). Whitespace-only is NOT a clear — it still 400s as junk.
 */
export function isSeasonLabelClear(label: unknown): boolean {
  return label === null || label === '';
}

/** Validate an operator-supplied season label (short free text, e.g. '2027'). */
export function validateSeasonLabel(label: unknown): string | null {
  if (typeof label !== 'string' || !label.trim()) return 'seasonLabel must be a non-empty string';
  if (label.trim().length > SEASON_LABEL_MAX)
    return `seasonLabel must be ${SEASON_LABEL_MAX} characters or fewer`;
  return null;
}
