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
