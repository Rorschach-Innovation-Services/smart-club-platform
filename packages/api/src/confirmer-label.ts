/**
 * Who confirmed a result, for display (ADR 0025, erasure). `RESULTCONF#.confirmedBy` and
 * `RESULTCORR#.correctedBy` hold the admin's opaque id (Cognito `sub`), never an email; the
 * name is resolved on read from the user's profile. No imports: shared by the API, the
 * backfill CLI and its tests.
 */

/** `confirmedBy` of a confirmation the backfill could not map to an account. */
export const FORMER_STAFF = 'former-staff';
/** How a confirmer with no profile left (offboarded, erased, unmapped) is shown. */
export const FORMER_STAFF_LABEL = 'Former staff member';

/** A user's display facts, as `repo.getUserDisplays` reads them. */
export type ConfirmerDisplays = ReadonlyMap<string, { email: string; displayName?: string }>;

/**
 * The opaque ids among these `confirmedBy` values that a profile could name: not a legacy
 * email (it has an `@`) and not the backfill's `former-staff`.
 */
export function confirmerIds(confs: Array<{ confirmedBy: string }>): string[] {
  return [
    ...new Set(
      confs
        .map((c) => c.confirmedBy)
        .filter((id) => !!id && !id.includes('@') && id !== FORMER_STAFF),
    ),
  ];
}

/**
 * A legacy row holding an email shows the email, as before. An id shows its profile's
 * `displayName`, else its email; with no profile (or `former-staff`), "Former staff member".
 */
export function confirmerLabel(confirmedBy: string, users: ConfirmerDisplays = new Map()): string {
  if (confirmedBy.includes('@')) return confirmedBy;
  const u = users.get(confirmedBy);
  return u?.displayName || u?.email || FORMER_STAFF_LABEL;
}
