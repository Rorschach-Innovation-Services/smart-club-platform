/**
 * Who confirmed a result, for display (ADR 0025, erasure). `RESULTCONF#.confirmedBy` and
 * `RESULTCORR#.correctedBy` hold the admin's opaque id (Cognito `sub`), never an email; it is
 * labelled on read by the profile's sign-in email, as ADR 0023 labels audit actors (never the
 * self-reported `displayName`). No imports: shared by the API, the
 * backfill CLI and its tests.
 */

/** `confirmedBy` of a confirmation the backfill could not map to an account. */
export const FORMER_STAFF = 'former-staff';
/** How a confirmer with no profile left (offboarded, erased, unmapped) is shown. */
export const FORMER_STAFF_LABEL = 'Former staff member';
/** How a confirmer is shown when the profiles could not be read (a neutral, not "former"). */
export const UNRESOLVED_CONFIRMER_LABEL = 'Admin';

/** The profiles' sign-in emails by sub, as `repo.getUserDisplays` reads them. */
export type ConfirmerDisplays = ReadonlyMap<string, { email: string }>;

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
 * A legacy row holding an email shows the email, as before. An id shows its profile's email;
 * with no profile (or `former-staff`), "Former staff member". `users: null` means the profiles
 * could not be read: an id then shows the neutral "Admin", never "Former staff member".
 */
export function confirmerLabel(
  confirmedBy: string,
  users: ConfirmerDisplays | null = new Map(),
): string {
  if (confirmedBy.includes('@')) return confirmedBy;
  if (confirmedBy === FORMER_STAFF) return FORMER_STAFF_LABEL;
  if (!users) return UNRESOLVED_CONFIRMER_LABEL;
  return users.get(confirmedBy)?.email || FORMER_STAFF_LABEL;
}
