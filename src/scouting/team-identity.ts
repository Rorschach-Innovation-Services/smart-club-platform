/**
 * Who a side is: the one rule every professional-team view reads (the squads, the page notes,
 * the client's synced franchise games, and the merge of an uploaded and a synced copy of a game).
 * Pure.
 *
 * The franchise is its phrase ("Lions", "Western Province") as whole words, case, accents and
 * punctuation ignored. Words before the phrase may be anything: sponsors and regions come and go
 * ("DP World", "Hollywoodbets", "Central Gauteng"). Words after it may only be gender words (women's
 * or men's) or "Cricket". Anything else after it ("A", "II", "Cubs", "U19", "Academy", "CC", "Club", "XI",
 * "Landbou"…) is another side, and an age marker anywhere makes it an age-group side. Any side
 * that isn't the franchise is its whole name (gender and trailing club words aside), never a
 * single word of it: "Lions A" and "Titans A" are two sides, not two "A"s.
 */
import type { Gender } from './pro-scorecards';

/** Women's words a franchise's own side may carry after its name ("Lions Women's", "Lions (W)"). */
const WOMEN_WORDS = new Set(['women', 'womens', 'ladies', 'female', 'w']);
/**
 * Men's words a franchise's own side may carry after its name ("Lions Men", "Lions Men's"). Kept
 * apart from the women's: they never make a game a women's game.
 */
const MEN_WORDS = new Set(['men', 'mens', 'male']);
/** Gender words of either kind: dropped when reading who a side is. */
const GENDER_WORDS = new Set([...WOMEN_WORDS, ...MEN_WORDS]);
/** Words that may follow the phrase and leave it the franchise. */
const TAIL_OK = new Set([...GENDER_WORDS, 'cricket']);
/** Club words dropped from the end of a name when comparing opponents ("Titans Cricket Club"). */
const CLUB_WORDS = new Set(['cc', 'club', 'cricket']);
/**
 * Words that end a name without being a club's own name: what a candidate phrase must not be
 * built from when no franchise is set ("Lions A" is not the "A"s).
 */
const MARKER_WORDS = new Set([
  'a',
  'b',
  'c',
  'd',
  'ii',
  'iii',
  '2nd',
  '2nds',
  '3rd',
  '3rds',
  'seconds',
  'thirds',
  'reserves',
  'academy',
  'emerging',
  'development',
  'dev',
  'colts',
  'cubs',
  'junior',
  'juniors',
  'youth',
  'boys',
  'girls',
  'school',
  'schools',
  'college',
  'university',
  'varsity',
  'veterans',
  'vets',
  'masters',
  'invitation',
  'invitational',
  'xi',
  'under',
  'u',
  'preparatory',
  'prep',
]);
/** Region words that need the word before them: "Western Province", "Northern Cape". */
const REGION_TAILS = new Set(['province', 'cape', 'state', 'west']);

/** An age marker anywhere: "U19", "U-19", "U/19", "U 19", "Under 19", "Under-19", "U19s". */
const AGE_MARKER = /\b(?:u|under)[\s\-/]?\d{1,2}s?\b/i;

/**
 * Lowercase words, accents and apostrophes dropped, split on anything else: "D.P. World Lions" →
 * ["d","p","world","lions"]; "Lions Women's" → ["lions","womens"]; "Lions (W)" → ["lions","w"].
 */
export const nameWords = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** The key a phrase is known by: its words joined by "-" ("Western Province" → "western-province"). */
export const phraseKey = (phrase: string) => nameWords(phrase).join('-');

const isMarker = (w: string) => MARKER_WORDS.has(w) || /^\d+$/.test(w) || /^u\d{1,2}s?$/.test(w);

/**
 * True when `name` is the side `phrase` names: the phrase as whole words, anything before it,
 * only gender words or "Cricket" after it, and no age marker anywhere. "DP World Lions", "Vitamin
 * D Lions", "Lions Women's", "Lions Men" and "Titans Cricket" are franchises; "Lions A", "Lions U-19",
 * "Lions Cubs", "Western Province Cricket Club" and "Boland Landbou" are not.
 */
export function isFranchiseSide(name: string, phrase: string): boolean {
  const want = nameWords(phrase);
  if (!want.length || AGE_MARKER.test(name)) return false;
  const have = nameWords(name);
  for (let i = 0; i + want.length <= have.length; i++)
    if (
      want.every((w, k) => have[i + k] === w) &&
      have.slice(i + want.length).every((w) => TAIL_OK.has(w))
    )
      return true;
  return false;
}

/**
 * The words of a name with gender words (women's and men's) and trailing club words dropped, in
 * their own case.
 */
function bareWords(name: string): string[] {
  const words = name
    .replace(/\((w)\)/gi, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((w) => !GENDER_WORDS.has(nameWords(w).join('')) || nameWords(w).join('') === 'w');
  // Club words first, then a bare "W", which only counts as a gender word at the end ("Lions W",
  // "Titans W CC").
  while (words.length > 1 && CLUB_WORDS.has(nameWords(words[words.length - 1]).join('')))
    words.pop();
  if (words.length > 1 && nameWords(words[words.length - 1]).join('') === 'w') words.pop();
  return words;
}

/**
 * The phrase a name would be the franchise under, when no franchise is set: the club's own word
 * ("DP World Lions" → "Lions"; "WSB Western Province" → "Western Province"), or null when the
 * name ends in a marker ("Lions A", "Lions U19", "Lions Academy") — such a side is no franchise.
 */
export function candidatePhrase(name: string): string | null {
  const words = bareWords(name);
  if (!words.length) return null;
  const last = nameWords(words[words.length - 1]);
  if (!last.length || last.some(isMarker)) return null;
  const n = REGION_TAILS.has(last[last.length - 1]) && words.length > 1 ? 2 : 1;
  const phrase = words.slice(-n).join(' ');
  return isFranchiseSide(name, phrase) ? phrase : null;
}

/**
 * A side's short name for display: its own word, read from the name less gender and trailing
 * club words as opponentIdentity reads it ("WSB Western Province Women" → "Western Province",
 * "DP World Lions" → "Lions", "Old Edwardians" and "Old Edwardians CC" → "Edwardians"); a side
 * ending in a marker by its whole name, gender and trailing club words dropped ("Clares CC" →
 * "Clares", "Lions A" → "Lions A", "Titans U19" → "Titans U19"). A name made only of club words
 * ("Cricket Club", "CC") is kept as it was.
 */
export function shortTeam(name: string): string {
  const words = bareWords(name);
  if (!words.length || words.every((w) => CLUB_WORDS.has(nameWords(w).join(''))))
    return name.trim();
  return candidatePhrase(words.join(' ')) ?? words.join(' ');
}

/**
 * Who a side is, for telling one game from another across sources. The franchise (when
 * `franchise` names it) is its phrase key, whatever the sponsor or region; any other side is its
 * whole name, gender words and trailing club words aside ("Titans Cricket Club" = "Titans",
 * "Kestrels CC" = "Kestrels"), never a single marker ("Lions A" ≠ "Titans A").
 */
export function sideIdentity(name: string, franchise?: string | null): string {
  if (franchise && isFranchiseSide(name, franchise)) return phraseKey(franchise);
  const words = nameWords(name).filter((w) => !GENDER_WORDS.has(w) || w === 'w');
  while (words.length > 1 && CLUB_WORDS.has(words[words.length - 1])) words.pop();
  if (words.length > 1 && words[words.length - 1] === 'w') words.pop();
  return words.join(' ');
}

/**
 * Who an opponent is, loosely, for telling whether two copies of one game are the same game once
 * the date, gender, franchise and first innings already agree: its own word when it has one,
 * read from the name less gender and trailing club words (candidatePhrase: "Six Gun Grill
 * Titans" and "Titans" are "titans"; "Coastal Kestrels" is "kestrels"; "Old Edwardians CC" and
 * "Old Edwardians" are both "edwardians"; "Titans Men" is "titans"), else its whole name less
 * gender and trailing club words (sideIdentity). A side ending in a marker has no own word, so
 * "Titans A" stays "titans a": never the Titans, never the Warriors A.
 */
export function opponentIdentity(name: string): string {
  const phrase = candidatePhrase(bareWords(name).join(' '));
  return phrase ? nameWords(phrase).join(' ') : sideIdentity(name);
}

const WOMEN_TEAM = /\b(?:women|womens|women['’]s|ladies|female|girls?)\b|\(w\)/i;
const MEN_TEAM = /\b(?:men|mens|men['’]s|male|boys?)\b/i;
const WOMEN_COMPETITION = /\b(?:women|womens|women['’]s|ladies|female|girls?)\b/i;
const MEN_COMPETITION = /\b(?:men|mens|men['’]s|boys?|mixed)\b/i;

/**
 * True when a team name's last word, trailing club words aside, is a bare "W" ("Lions W",
 * "Lions W.", "Lions-W", "Titans W CC"): the words sideIdentity drops it from.
 */
function endsInW(team: string): boolean {
  const words = nameWords(team);
  while (words.length > 1 && CLUB_WORDS.has(words[words.length - 1])) words.pop();
  return words.length > 1 && words[words.length - 1] === 'w';
}

/**
 * A professional game's gender, one rule for uploads and synced cards: a team name that says
 * women ("Lions Women", "Lions (W)", "Lions W", "Titans W CC", "Lions Girls U19") decides; then a
 * team name that says men ("Lions Men", "Lions Boys U19") makes it men; otherwise a competition
 * name (series, league, division) that says women and not also men, boys or mixed ("Women's T20"
 * yes; "Men & Women Premier League" no); otherwise men.
 */
export function genderOfTeamOrCompetition(teams: string[], competitions: string[] = []): Gender {
  if (teams.some((t) => WOMEN_TEAM.test(t) || endsInW(t))) return 'women';
  if (teams.some((t) => MEN_TEAM.test(t))) return 'men';
  if (competitions.some((c) => WOMEN_COMPETITION.test(c) && !MEN_COMPETITION.test(c)))
    return 'women';
  return 'men';
}
