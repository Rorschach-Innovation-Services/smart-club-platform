/**
 * A name's possessive, with the typographic apostrophe: "Hollywoodbets Dolphins" →
 * "Hollywoodbets Dolphins’", "Test Club" → "Test Club’s".
 */
export function possessive(name: string): string {
  return /s$/i.test(name) ? `${name}’` : `${name}’s`;
}
