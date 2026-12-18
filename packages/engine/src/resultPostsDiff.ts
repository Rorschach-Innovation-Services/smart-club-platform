/**
 * Change tracking for downloaded results posts (plan "Weekend Results Posts", Change tracking).
 *
 * After an admin downloads a weekend's slides, the API stores a small FINGERPRINT of what was
 * on them (`fingerprintPosts`). Later, `diffPosts` compares that fingerprint with freshly built
 * posts and lists what changed in plain English, with the CURRENT slide ids each change
 * touches (cards can move between pages, so ids are always mapped onto today's slides).
 *
 * Privacy: the fingerprint holds team names, scores, margins and slide titles only. BAT/BOWL
 * lines (player names) and whole slides are kept as HASHES, so a stored fingerprint never
 * names a player. A change's `text` names a player only from the CURRENT posts ("now …"), for
 * the page and the notice sent in the same check; its `stored` form never names one, and is
 * the only form the API persists (RESULTPOSTS#<from> `pendingChanges.lines`).
 *
 * Slide hashes cover only what the templates DRAW: a card's office confirmation, source,
 * summary and bonus verdict are left out, so a confirmation alone changes no slide (its change
 * line has no slide ids). Fingerprints stored before this rule hash those fields too, so their
 * results slides read as changed once (a one-time hash mismatch) until the next download.
 *
 * One drawn change is deliberately NOT notify-worthy: a no-result's (or an abandoned match's)
 * side gaining a score it did not have (null → a score). Medicoach once sent no-results without
 * their innings scores and may send them later; those scores decide nothing (no winner, no
 * points, no NRR). So each slide also carries a QUIET hash `q` (the drawn content with such
 * cards' scores blanked), a slide whose normal hash differs but whose quiet hash matches is
 * unchanged, and no score/overs line is written for a quiet card side whose stored score was
 * null. The slide's normal hash `h` is exactly what was always hashed, so a fingerprint stored
 * before `q` existed still matches unchanged content; it compares `h` alone, so a weekend
 * downloaded before then whose no-result later gains scores reads as changed once.
 *
 * Pure and synchronous (no node:crypto) so the SPA and the API share it. The hash is cyrb53
 * run with two seeds (≈106 bits, 28 hex chars): change detection, not security.
 */
import type { CardSide, CardStatus, ResultCard, WeekendPosts } from './resultPosts';

/* ───────────────────────────── Types ───────────────────────────── */

export const POSTS_FINGERPRINT_VERSION = 1;

/**
 * Limits a fingerprint must stay within (checked by `isPostsFingerprint`). The byte cap keeps
 * the stored item well under DynamoDB's 400 KB item limit; the counts are far above any real
 * weekend (KZN Coastal's biggest: ~60 cards on ~25 slides).
 */
export const POSTS_FINGERPRINT_LIMITS = {
  /** Serialised size (UTF-8 bytes of the JSON). */
  maxBytes: 256 * 1024,
  maxSlides: 300,
  maxCards: 600,
  maxLogs: 200,
  /** Longest label / title / score / margin / id string. */
  maxText: 200,
  /** Slide ids one card or log may list. */
  maxSlideRefs: 20,
} as const;

export interface FingerprintSide {
  /** Team id (not personal). */
  id: string;
  name: string;
  score: string | null;
  overs: string | null;
  /** Hash of the BAT line's text, null when TBC. */
  bat: string | null;
  /** Hash of the BOWL line's text, null when TBC. */
  bowl: string | null;
}

export interface FingerprintCard {
  /** "Delta v Chatsworth United" (sides in the card's order). */
  label: string;
  status: CardStatus;
  sides: [FingerprintSide, FingerprintSide];
  winner: string | null;
  margin: string | null;
  confirmed: boolean;
  /** Slides the card appears on (results page; round-up / performances when referenced). */
  slides: string[];
}

export interface FingerprintLog {
  /** "Premier League Group 1 log". */
  label: string;
  /** Hash of the ordered rows (team, pos, P/W/L/T/NR, BP, NRR, points). */
  rows: string;
  /** Hash of the team order alone (tells "positions changed" from "points updated"). */
  order: string;
  slides: string[];
}

export interface FingerprintSlide {
  /** Hash of the slide's content (its position `index` excluded). */
  h: string;
  /**
   * The same with every quiet card's (no-result / abandoned) scores blanked: a slide whose `h`
   * differs but whose `q` matches changed only by such a card gaining scores. Absent from
   * fingerprints stored before it existed (those compare `h` alone).
   */
  q?: string;
  /** "Premier League · Results · Group 1" — a slide title, never a player. */
  t: string;
}

export interface PostsFingerprint {
  v: typeof POSTS_FINGERPRINT_VERSION;
  from: string;
  to: string;
  /** By slide id. */
  slides: Record<string, FingerprintSlide>;
  /** By `ResultCard.key` (`seriesId:fixtureId`). */
  cards: Record<string, FingerprintCard>;
  /** By series id. */
  logs: Record<string, FingerprintLog>;
}

export type PostChangeKind =
  | 'card-added'
  | 'card-removed'
  | 'status'
  | 'result'
  | 'margin'
  | 'score'
  | 'overs'
  | 'confirmed'
  | 'unconfirmed'
  | 'top-batter'
  | 'best-bowler'
  | 'log-added'
  | 'log-removed'
  | 'log-positions'
  | 'log-points'
  | 'slide-added'
  | 'slide-removed'
  | 'slide-changed';

export interface PostChange {
  /** Stable identity of the change, e.g. `card:s1:f1:score:delta`. */
  key: string;
  kind: PostChangeKind;
  /** What it is about: a card label, a log label or a slide title. */
  subject: string;
  /** The plain-English line, "Delta v Chatsworth United: score 67/1 → 68/1". */
  text: string;
  /**
   * The same line without any player name, safe to store ("Delta v Chatsworth United: top
   * batter changed"). Equal to `text` for every kind that never names a player.
   */
  stored: string;
  /** CURRENT slide ids it touches (empty when the thing is gone). */
  slideIds: string[];
}

export interface PostsDiff {
  changes: PostChange[];
  /** Every current slide that differs from what was downloaded (sorted by slide order). */
  affectedSlides: string[];
  /** Hash of the sorted change keys and lines; `EMPTY_POSTS_DIFF_SIGNATURE` for no changes. */
  signature: string;
}

/* ───────────────────────────── Hashing ───────────────────────────── */

function cyrb53(str: string, seed: number): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

/** Deterministic 28-hex-char hash of a string. */
export function postsHash(s: string): string {
  return cyrb53(s, 0) + cyrb53(s, 0x9e3779b9);
}

/** JSON with object keys sorted, so a hash never depends on property order. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    .join(',')}}`;
}

export const EMPTY_POSTS_DIFF_SIGNATURE = postsHash('posts-diff:none');

/* ───────────────────────────── Fingerprint ───────────────────────────── */

const cardLabel = (c: ResultCard) => `${c.sides[0].name} v ${c.sides[1].name}`;

function slideTitle(s: WeekendPosts['slides'][number]): string {
  return [s.title, s.subtitle].filter(Boolean).join(' · ');
}

/** Card key → slide ids it shows on; log (series id) → slide ids; in slide order. */
function slideRefs(posts: WeekendPosts) {
  const cards = new Map<string, string[]>();
  const logs = new Map<string, string[]>();
  const add = (m: Map<string, string[]>, k: string, id: string) => {
    const list = m.get(k) ?? [];
    if (!list.includes(id)) list.push(id);
    m.set(k, list);
  };
  const seriesOfGroup = new Map<string, string>();
  for (const l of posts.leagues)
    for (const g of l.groups) seriesOfGroup.set(`${l.key}\u0000${g.key}`, g.seriesId);
  for (const s of posts.slides) {
    if (s.kind === 'results') for (const c of s.cards) add(cards, c.key, s.id);
    else if (s.kind === 'roundup') {
      for (const h of s.highlights) if (h.cardKey) add(cards, h.cardKey, s.id);
    } else if (s.kind === 'performances') {
      for (const l of s.lists)
        for (const e of [...l.batting, ...l.bowling]) add(cards, e.cardKey, s.id);
    } else if (s.kind === 'logs') {
      for (const g of s.groups) {
        const sid = seriesOfGroup.get(`${s.leagueKey}\u0000${g.groupKey}`);
        if (sid) add(logs, sid, s.id);
      }
    }
  }
  return { cards, logs };
}

/**
 * A no-result's (or an abandoned match's) innings scores decide nothing (no winner, no log
 * points, no NRR): a side gaining one is drawn but not notify-worthy (see the header). Pure.
 */
const quietStatus = (status: CardStatus) => status === 'no-result' || status === 'abandoned';

/**
 * A slide's content as drawn: a results card's office confirmation, source, summary and bonus
 * verdict are not on the slide (templates: src/result-posts/templates/), so they don't count.
 * `quiet`: also blank every quiet card's scores and what is read off them (the `q` hash).
 */
function drawnContent(s: WeekendPosts['slides'][number], quiet = false): unknown {
  const { index: _index, ...content } = s;
  if (content.kind !== 'results') return content;
  return {
    ...content,
    cards: content.cards.map(
      ({
        confirmed: _confirmed,
        changedSinceConfirmed: _changed,
        source: _source,
        summary: _summary,
        bonus: _bonus,
        ...drawn
      }) =>
        quiet && quietStatus(drawn.status)
          ? {
              ...drawn,
              sides: drawn.sides.map((side) => ({
                ...side,
                score: null,
                overs: null,
                runs: null,
                wickets: null,
                balls: null,
                allOut: false,
              })),
            }
          : drawn,
    ),
  };
}

function sideFingerprint(s: CardSide): FingerprintSide {
  return {
    id: s.teamId,
    name: s.name,
    score: s.score,
    overs: s.overs,
    bat: s.bat ? postsHash(`bat:${s.bat.text}`) : null,
    bowl: s.bowl ? postsHash(`bowl:${s.bowl.text}`) : null,
  };
}

/** The fingerprint of what a download contained. Deterministic for the same posts. */
export function fingerprintPosts(posts: WeekendPosts): PostsFingerprint {
  const refs = slideRefs(posts);
  const slides: Record<string, FingerprintSlide> = {};
  for (const s of posts.slides)
    slides[s.id] = {
      h: postsHash(canonical(drawnContent(s))),
      q: postsHash(canonical(drawnContent(s, true))),
      t: slideTitle(s),
    };
  const cards: Record<string, FingerprintCard> = {};
  const logs: Record<string, FingerprintLog> = {};
  for (const l of posts.leagues)
    for (const g of l.groups) {
      for (const c of g.cards)
        cards[c.key] = {
          label: cardLabel(c),
          status: c.status,
          sides: [sideFingerprint(c.sides[0]), sideFingerprint(c.sides[1])],
          winner: c.winnerName,
          margin: c.margin,
          confirmed: c.confirmed,
          slides: refs.cards.get(c.key) ?? [],
        };
      if (g.log)
        logs[g.seriesId] = {
          label: `${l.label}${l.groups.length > 1 ? ` ${g.label}` : ''} log`,
          rows: postsHash(
            canonical(
              g.log.rows.map((r) => [
                r.teamId,
                r.pos,
                r.played,
                r.won,
                r.lost,
                r.tied,
                r.noResult,
                r.bonusPoints,
                r.nrr,
                r.points,
              ]),
            ),
          ),
          order: postsHash(canonical(g.log.rows.map((r) => r.teamId))),
          slides: refs.logs.get(g.seriesId) ?? [],
        };
    }
  return { v: POSTS_FINGERPRINT_VERSION, from: posts.from, to: posts.to, slides, cards, logs };
}

/* ───────────────────────────── Validation ───────────────────────────── */

function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

const L = POSTS_FINGERPRINT_LIMITS;
const isObj = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && !Array.isArray(x);
const isText = (x: unknown): x is string => typeof x === 'string' && x.length <= L.maxText;
const isTextOrNull = (x: unknown) => x === null || isText(x);
const isHash = (x: unknown) => typeof x === 'string' && /^[0-9a-f]{1,64}$/.test(x);
const isHashOrNull = (x: unknown) => x === null || isHash(x);
const isRefs = (x: unknown) => Array.isArray(x) && x.length <= L.maxSlideRefs && x.every(isText);
const STATUSES: readonly CardStatus[] = ['result', 'tie', 'no-result', 'abandoned', 'awaiting'];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRecordOf(
  x: unknown,
  max: number,
  ok: (v: Record<string, unknown>) => boolean,
): x is Record<string, unknown> {
  if (!isObj(x)) return false;
  const keys = Object.keys(x);
  return keys.length <= max && keys.every((k) => k.length <= L.maxText && isObj(x[k]) && ok(x[k]));
}

const isSide = (s: unknown) =>
  isObj(s) &&
  isText(s.id) &&
  isText(s.name) &&
  isTextOrNull(s.score) &&
  isTextOrNull(s.overs) &&
  isHashOrNull(s.bat) &&
  isHashOrNull(s.bowl);

/**
 * Shape and size guard for a stored or posted fingerprint: the current version, the expected
 * fields with the expected types, the counts and string lengths within
 * `POSTS_FINGERPRINT_LIMITS`, and at most `maxBytes` once serialised.
 */
export function isPostsFingerprint(x: unknown): x is PostsFingerprint {
  if (!isObj(x) || x.v !== POSTS_FINGERPRINT_VERSION) return false;
  if (typeof x.from !== 'string' || !ISO_DATE.test(x.from)) return false;
  if (typeof x.to !== 'string' || !ISO_DATE.test(x.to)) return false;
  if (
    !isRecordOf(
      x.slides,
      L.maxSlides,
      (s) => isHash(s.h) && (s.q === undefined || isHash(s.q)) && isText(s.t),
    )
  )
    return false;
  if (
    !isRecordOf(
      x.cards,
      L.maxCards,
      (c) =>
        isText(c.label) &&
        STATUSES.includes(c.status as CardStatus) &&
        Array.isArray(c.sides) &&
        c.sides.length === 2 &&
        c.sides.every(isSide) &&
        isTextOrNull(c.winner) &&
        isTextOrNull(c.margin) &&
        typeof c.confirmed === 'boolean' &&
        isRefs(c.slides),
    )
  )
    return false;
  if (
    !isRecordOf(
      x.logs,
      L.maxLogs,
      (g) => isText(g.label) && isHash(g.rows) && isHash(g.order) && isRefs(g.slides),
    )
  )
    return false;
  return utf8Bytes(JSON.stringify(x)) <= L.maxBytes;
}

/* ───────────────────────────── Diff ───────────────────────────── */

const scoreText = (s: string | null) => s ?? 'no score';
const batNow = (s: CardSide) =>
  s.bat ? `${s.bat.name} ${s.bat.runs}${s.bat.notOut ? '*' : ''}` : 'TBC';
const bowlNow = (s: CardSide) => (s.bowl ? s.bowl.text : 'TBC');

function resultText(c: ResultCard): string {
  switch (c.status) {
    case 'result':
      return c.winnerName ? `${c.winnerName} won${c.margin ? ` by ${c.margin}` : ''}` : 'result in';
    case 'tie':
      return 'tied';
    case 'no-result':
      return 'no result';
    case 'abandoned':
      return 'abandoned';
    default:
      return 'awaiting a result';
  }
}

function statusLine(from: CardStatus, c: ResultCard): string {
  switch (c.status) {
    case 'abandoned':
      return 'match now abandoned';
    case 'no-result':
      return 'now no result';
    case 'tie':
      return 'now a tie';
    case 'awaiting':
      return 'result withdrawn (awaiting a result)';
    default:
      return from === 'awaiting'
        ? `result now in (${resultText(c)})`
        : `result changed (now ${resultText(c)})`;
  }
}

/**
 * What changed between a download's fingerprint and the current posts. Lines name the card,
 * log or slide; any slide whose content changed but isn't explained by a specific line gets a
 * "slide updated" line, so nothing visible changes silently. Deterministic: the same inputs
 * give the same changes in the same order and the same signature.
 */
export function diffPosts(fp: PostsFingerprint, current: WeekendPosts): PostsDiff {
  const now = fingerprintPosts(current);
  const order = new Map(current.slides.map((s, i) => [s.id, i]));
  const live = (ids: string[]) => ids.filter((id) => order.has(id));
  const changes: PostChange[] = [];
  const push = (
    key: string,
    kind: PostChangeKind,
    subject: string,
    detail: string,
    slideIds: string[],
    /** The detail without a player name, when `detail` names one. */
    storedDetail: string = detail,
  ) =>
    changes.push({
      key,
      kind,
      subject,
      text: `${subject}: ${detail}`,
      stored: `${subject}: ${storedDetail}`,
      slideIds,
    });

  // Slides whose content differs from the download. A card's own results slide always counts
  // for its change; a round-up / performances slide only when it really changed.
  // A slide that differs only by quiet cards gaining scores (equal `q`) is unchanged; a
  // fingerprint without `q` (stored before it) compares `h` alone.
  const slideChanged = (id: string) => {
    const was = fp.slides[id];
    const cur = now.slides[id];
    if (was?.h === cur.h) return false;
    return !(was?.q !== undefined && was.q === cur.q);
  };
  const changedSlides = current.slides.filter((s) => slideChanged(s.id)).map((s) => s.id);
  const changedSet = new Set(changedSlides);
  const cardSlides = (ids: string[]) =>
    ids.filter((id) => id.startsWith('results:') || changedSet.has(id));

  const currentCards = new Map<string, ResultCard>();
  for (const l of current.leagues)
    for (const g of l.groups) for (const c of g.cards) currentCards.set(c.key, c);

  /* Cards. */
  for (const [key, c] of currentCards) {
    const was = fp.cards[key];
    const cur = now.cards[key];
    const label = cur.label;
    const slides = cardSlides([...new Set([...cur.slides, ...live(was?.slides ?? [])])]);
    if (!was) {
      push(
        `card:${key}:added`,
        'card-added',
        label,
        c.status === 'awaiting' ? 'new fixture added' : `new result added (${resultText(c)})`,
        slides,
      );
      continue;
    }
    if (was.status !== c.status) {
      push(`card:${key}:status`, 'status', label, statusLine(was.status, c), slides);
    } else if (c.status === 'result' && was.winner !== c.winnerName) {
      push(`card:${key}:result`, 'result', label, `result changed (now ${resultText(c)})`, slides);
    } else if (was.margin !== c.margin) {
      push(
        `card:${key}:margin`,
        'margin',
        label,
        `margin ${was.margin ?? 'none'} → ${c.margin ?? 'none'}`,
        slides,
      );
    }
    // Sides are matched by team, so a batting order that became known is not a "change".
    c.sides.forEach((side, i) => {
      const curSide = cur.sides[i];
      const old = was.sides.find((s) => s.id === curSide.id) ?? was.sides[i];
      const k = `card:${key}:${curSide.id}`;
      // A quiet card (no-result / abandoned, before and now) gaining a score it lacked: not a
      // change worth a notice (header). Its value changing or going is still one.
      const gainedQuietScore =
        old.score === null && quietStatus(was.status) && quietStatus(c.status);
      // The status line already says what happened; "score 120/4 → no score" beside it misleads.
      const lostWithStatus = was.status !== c.status && curSide.score === null;
      if (gainedQuietScore || lostWithStatus) {
        /* no score/overs line */
      } else if (old.score !== curSide.score)
        push(
          `${k}:score`,
          'score',
          label,
          `score ${scoreText(old.score)} → ${scoreText(curSide.score)}`,
          slides,
        );
      else if (old.overs !== curSide.overs)
        push(
          `${k}:overs`,
          'overs',
          label,
          `overs ${old.overs ?? 'none'} → ${curSide.overs ?? 'none'}`,
          slides,
        );
      if (old.bat !== curSide.bat)
        push(
          `${k}:bat`,
          'top-batter',
          label,
          `top batter changed (now ${batNow(side)})`,
          slides,
          'top batter changed',
        );
      if (old.bowl !== curSide.bowl)
        push(
          `${k}:bowl`,
          'best-bowler',
          label,
          `best bowling changed (now ${bowlNow(side)})`,
          slides,
          'best bowling changed',
        );
    });
    // Not drawn on any slide: a line of its own, touching no slide.
    if (was.confirmed !== c.confirmed)
      push(
        `card:${key}:confirmed`,
        c.confirmed ? 'confirmed' : 'unconfirmed',
        label,
        c.confirmed
          ? 'result now confirmed by the office'
          : c.changedSinceConfirmed
            ? 'result changed since the office confirmed it'
            : 'no longer confirmed by the office',
        [],
      );
  }
  for (const [key, was] of Object.entries(fp.cards))
    if (!currentCards.has(key))
      push(
        `card:${key}:removed`,
        'card-removed',
        was.label,
        'no longer in the posts',
        cardSlides(live(was.slides)),
      );

  /* Logs. */
  for (const [sid, cur] of Object.entries(now.logs)) {
    const was = fp.logs[sid];
    const slides = [...new Set([...cur.slides, ...live(was?.slides ?? [])])];
    if (!was) push(`log:${sid}:added`, 'log-added', cur.label, 'new log', slides);
    else if (was.order !== cur.order)
      push(`log:${sid}:positions`, 'log-positions', cur.label, 'positions changed', slides);
    else if (was.rows !== cur.rows)
      push(`log:${sid}:points`, 'log-points', cur.label, 'points updated', slides);
  }
  for (const [sid, was] of Object.entries(fp.logs))
    if (!now.logs[sid])
      push(
        `log:${sid}:removed`,
        'log-removed',
        was.label,
        'no longer in the posts',
        live(was.slides),
      );

  /* Slides: anything visibly different that no line above explains. */
  const covered = new Set(changes.flatMap((c) => c.slideIds));
  for (const s of current.slides) {
    if (!changedSet.has(s.id) || covered.has(s.id)) continue;
    const was = fp.slides[s.id];
    const cur = now.slides[s.id];
    if (was) push(`slide:${s.id}:changed`, 'slide-changed', cur.t, 'slide updated', [s.id]);
    else push(`slide:${s.id}:added`, 'slide-added', cur.t, 'new slide', [s.id]);
  }
  for (const [id, was] of Object.entries(fp.slides))
    if (!order.has(id))
      push(`slide:${id}:removed`, 'slide-removed', was.t, 'slide no longer needed', []);

  const affected = new Set([...changedSlides, ...changes.flatMap((c) => c.slideIds)]);
  const affectedSlides = [...affected].sort((a, b) => order.get(a)! - order.get(b)!);
  for (const c of changes) c.slideIds.sort((a, b) => order.get(a)! - order.get(b)!);
  return { changes, affectedSlides, signature: diffSignature(changes) };
}

/** Hash of the sorted change keys + lines; the same change list always signs the same. */
export function diffSignature(changes: Array<Pick<PostChange, 'key' | 'text'>>): string {
  if (!changes.length) return EMPTY_POSTS_DIFF_SIGNATURE;
  return postsHash(
    changes
      .map((c) => `${c.key}\u0000${c.text}`)
      .sort()
      .join('\u0001'),
  );
}
