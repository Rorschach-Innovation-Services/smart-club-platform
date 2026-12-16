/**
 * A console user's display name (`UserProfile.displayName`): the actor name medicoach shows for
 * a result correction. Shared by the API and the web app, so this module has NO imports.
 */

/** Longest display name kept (characters, after trimming). */
export const DISPLAY_NAME_MAX = 80;

/**
 * Normalise a typed name: control characters removed, runs of whitespace collapsed, trimmed,
 * capped at {@link DISPLAY_NAME_MAX} characters. '' when nothing is left.
 */
export function normalizeDisplayName(raw: string): string {
  const clean = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // By code point, so a cap never splits a surrogate pair.
  return Array.from(clean).slice(0, DISPLAY_NAME_MAX).join('').trim();
}

/** Why a typed name is refused, in the admin's words (the API's 400 and the dialog's inline note). */
export const DISPLAY_NAME_REFUSED =
  "Use just your name: it can't contain @, <, >, brackets or a web address.";

/**
 * Characters and shapes a name never needs, refused so a self-typed name cannot pose as an
 * identity next to the real one ("ceo@club.org", "x (ceo@club.org)", "<b>", a link): `@ < > ( )`,
 * a scheme (`://`, `http:`), `www.` or a host with a common top-level domain. A host label needs at
 * least two letters before the dot, so an initial is not a host: "T.Me Khumalo" and "A.Co Pillay"
 * pass, "evil.com" and "x.co.za" (its "co.za") do not.
 */
const NOT_A_NAME =
  /[@<>()]|:\/\/|\bhttps?:|\bwww\.|\b(?=[\w-]*[a-z][\w-]*[a-z])[\w-]+\.(?:com|org|net|io|co|za|gov|edu|info|biz|app|dev|me|uk|us|africa)\b/i;

/**
 * {@link DISPLAY_NAME_REFUSED} when a (normalised) name contains anything {@link NOT_A_NAME}
 * refuses, else null. Shared by the API (400) and the dialog (inline), so both refuse the same.
 */
export function displayNameProblem(name: string): string | null {
  return NOT_A_NAME.test(name) ? DISPLAY_NAME_REFUSED : null;
}
