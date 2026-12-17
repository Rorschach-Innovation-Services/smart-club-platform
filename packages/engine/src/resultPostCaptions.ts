/**
 * Suggested captions for a weekend's results posts: one for the whole carousel and one per
 * slide. Pure and deterministic — built only from the posts model (the same highlights, log
 * leaders and cards the slides draw), so the same posts always give the same text.
 *
 * Rules:
 *   - Factual: every sentence restates something on the slides; nothing is invented.
 *   - The carousel caption is at most CAPTION_LIMITS.carousel characters (Instagram's limit),
 *     each slide's at most CAPTION_LIMITS.perSlide. Whole sentences are dropped from the end
 *     to fit; a single sentence that is still too long is cut with "…".
 *   - At most one emoji: the cricket bat on the carousel's first line.
 *   - Edited text wins: `overrides[slideId].title` replaces a slide's title, and
 *     `overrides[slideId].highlight` replaces its automatic highlight (empty ⇒ none), exactly
 *     as on the slides themselves.
 */
import {
  resultsSlideHighlights,
  type LeaderLine,
  type PerformanceCategory,
  type PerformanceEntry,
  type PostSlide,
  type ResultCard,
  type WeekendPosts,
} from './resultPosts.js';

export const CAPTION_LIMITS = {
  /** Instagram's caption limit. */
  carousel: 2200,
  perSlide: 300,
} as const;

/** The one emoji a caption may carry. */
export const CAPTION_EMOJI = '🏏';

/** Per-slide text the admin edited (mirrors the SPA's SlideOverrides). */
export interface CaptionSlideOverride {
  title?: string;
  /** Undefined ⇒ automatic; an empty string hides it. */
  highlight?: string;
}

export interface CaptionOptions {
  /** Appended to the carousel caption ("#DolphinsPipeline"); the "#" is optional. */
  hashtags?: readonly string[];
  /** "KZN Coastal" ⇒ "KZN Coastal weekend round-up, …". */
  unionName?: string;
  /** By slide id. */
  overrides?: Record<string, CaptionSlideOverride | undefined>;
}

export interface PostCaptions {
  carousel: string;
  /** By slide id. */
  perSlide: Record<string, string>;
}

/* ───────────────────────────── Text helpers ───────────────────────────── */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function dateParts(iso: string) {
  const [y, m, d] = iso.split('-').map(Number);
  return { y, m, d, dow: new Date(Date.UTC(y, m - 1, d)).getUTCDay() };
}

/** "Sat 17 – Sun 18 Oct"; "Sat 31 Oct – Sun 1 Nov"; one day ⇒ "Sat 17 Oct". No year. */
export function captionDateRange(from: string, to: string): string {
  const a = dateParts(from);
  const b = dateParts(to);
  const day = (p: { dow: number; d: number }) => `${DAYS[p.dow]} ${p.d}`;
  if (from === to) return `${day(a)} ${MONTHS[a.m - 1]}`;
  if (a.y === b.y && a.m === b.m) return `${day(a)} – ${day(b)} ${MONTHS[b.m - 1]}`;
  return `${day(a)} ${MONTHS[a.m - 1]} – ${day(b)} ${MONTHS[b.m - 1]}`;
}

/** "18 Oct" */
function shortDate(iso: string): string {
  const p = dateParts(iso);
  return `${p.d} ${MONTHS[p.m - 1]}`;
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Ends a sentence with a full stop unless it already has terminal punctuation. */
function sentence(s: string): string {
  const t = clean(s);
  if (!t) return '';
  return /[.!?…]$/.test(t) ? t : `${t}.`;
}

/**
 * Cuts `s` to `max` characters, ending in "…". Cuts between code points, never inside an
 * emoji's surrogate pair, and the result is never longer than `max` UTF-16 units (the
 * length the limits are checked in).
 */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  let out = '';
  for (const ch of s) {
    if (out.length + ch.length > max - 1) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

/**
 * Joins parts with `sep`, adding them in order while the whole stays within `max`. The first
 * part is always kept (clipped when it alone is too long); later parts that don't fit are
 * dropped, so the text never ends mid-sentence.
 */
function fit(parts: string[], max: number, sep = ' '): string {
  const kept = parts.filter(Boolean);
  if (!kept.length) return '';
  let out = clip(kept[0], max);
  for (const p of kept.slice(1)) {
    const next = `${out}${sep}${p}`;
    if (next.length <= max) out = next;
  }
  return out;
}

/** "#DolphinsPipeline" from "DolphinsPipeline", "#Dolphins Pipeline" etc.; deduplicated. */
export function normaliseHashtags(tags: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags ?? []) {
    const body = String(raw ?? '')
      .replace(/^#+/, '')
      .replace(/[\s#]+/g, '');
    if (!body) continue;
    const k = body.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(`#${body}`);
  }
  return out;
}

const capitalise = (s: string) => (s ? `${s[0].toUpperCase()}${s.slice(1)}` : s);

const CATEGORY_WORD: Record<PerformanceCategory, string> = {
  men: 'Men’s',
  women: 'Women’s',
  mixed: 'Mixed',
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/* ───────────────────────────── Sentences from the model ───────────────────────────── */

function resultSentence(c: ResultCard): string {
  const [a, b] = c.sides;
  const withScore = (s: ResultCard['sides'][number]) =>
    s.score ? `${s.name} (${s.score})` : s.name;
  switch (c.status) {
    case 'result': {
      const w = c.sides.find((s) => s.isWinner);
      const l = c.sides.find((s) => !s.isWinner);
      if (!w || !l) return sentence(`${a.name} v ${b.name}: result in`);
      if (c.forfeit) return sentence(`${a.name} v ${b.name}: forfeit, ${w.name} awarded the match`);
      return sentence(`${withScore(w)} beat ${withScore(l)}${c.margin ? ` by ${c.margin}` : ''}`);
    }
    case 'tie':
      return sentence(`${withScore(a)} and ${withScore(b)} tied`);
    case 'no-result':
      return sentence(`${a.name} v ${b.name}: no result`);
    case 'abandoned':
      return sentence(`${a.name} v ${b.name}: abandoned`);
    default:
      return sentence(`${a.name} v ${b.name}: result to come`);
  }
}

function leaderSentence(groupLabel: string | null, l: Pick<LeaderLine, 'name' | 'points'>) {
  const who = `${l.name} top${groupLabel ? ` ${groupLabel}` : ''}`;
  return sentence(`${who} on ${plural(l.points, 'point')}`);
}

/** The highlight shown on a slide: the edited one when set ('' ⇒ none), else `auto`. */
function highlightOf(override: CaptionSlideOverride | undefined, auto: () => string[]): string[] {
  if (override?.highlight !== undefined) {
    const t = sentence(override.highlight);
    return t ? [t] : [];
  }
  return auto().map(sentence).filter(Boolean);
}

/* ───────────────────────────── Build ───────────────────────────── */

type Slide<K extends PostSlide['kind']> = Extract<PostSlide, { kind: K }>;

/**
 * Suggested captions for `posts`: `carousel` for the whole post and `perSlide` by slide id.
 * See the module comment for the rules.
 */
export function buildCaptions(posts: WeekendPosts, opts: CaptionOptions = {}): PostCaptions {
  const overrides = opts.overrides ?? {};
  const union = clean(opts.unionName ?? '');
  const weekend = captionDateRange(posts.from, posts.to);
  const titleOf = (s: PostSlide) => clean(overrides[s.id]?.title ?? '') || s.title;
  const leagueOf = (key: string) => posts.leagues.find((l) => l.key === key);
  const roundUp = posts.slides.find((s): s is Slide<'roundup'> => s.kind === 'roundup');

  const roundUpHeading = () => {
    const edited = roundUp ? clean(overrides[roundUp.id]?.title ?? '') : '';
    if (edited) return edited;
    return union ? `${union} weekend round-up` : 'Weekend round-up';
  };
  const roundUpHighlights = () =>
    highlightOf(roundUp ? overrides[roundUp.id] : undefined, () =>
      posts.roundUp.highlights.map((h) => h.text),
    );

  /* Per slide. */
  const perSlide: Record<string, string> = {};
  for (const s of posts.slides) {
    const ov = overrides[s.id];
    let parts: string[];
    switch (s.kind) {
      case 'roundup':
        parts = [sentence(`${roundUpHeading()}, ${weekend}`), ...roundUpHighlights()];
        break;
      case 'performances': {
        const highlight = highlightOf(ov, () =>
          posts.roundUp.highlights
            .filter((h) => h.kind === 'hundred' || h.kind === 'five-for')
            .slice(0, 2)
            .map((h) => h.text),
        );
        // A top performance the highlight already names isn't repeated.
        const named = (e: PerformanceEntry) =>
          highlight.some((h) => h.includes(`${e.name} ${e.figure}`));
        const tops = s.lists.flatMap((l) => {
          const who = s.lists.length > 1 ? `${CATEGORY_WORD[l.category]} ` : '';
          const line = (what: string, e: PerformanceEntry | undefined) =>
            e && !named(e)
              ? sentence(`${who}${what}: ${e.name} ${e.figure} for ${e.teamName}`)
              : '';
          return [line('top score', l.batting[0]), line('best bowling', l.bowling[0])];
        });
        parts = [sentence(`${titleOf(s)}, ${weekend}`), ...highlight, ...tops.map(capitalise)];
        break;
      }
      case 'results': {
        const league = leagueOf(s.leagueKey);
        const named = (league?.groups.length ?? 1) > 1 || !!league?.isOther;
        const head = [titleOf(s), s.format, named ? s.groupLabel : null]
          .filter(Boolean)
          .join(' · ');
        const dates = [
          ...new Set(s.cards.map((c) => c.date).filter((d): d is string => !!d)),
        ].sort();
        const when = dates.length ? captionDateRange(dates[0], dates[dates.length - 1]) : weekend;
        const page = s.pages > 1 ? ` (${s.page} of ${s.pages})` : '';
        const highlight = highlightOf(ov, () =>
          resultsSlideHighlights(posts, s).map((h) => h.text),
        );
        const results = s.cards.map(resultSentence);
        // Edited text leads; automatic highlights come after the results they summarise.
        parts = [
          sentence(`${head} results${page}, ${when}`),
          ...(ov?.highlight !== undefined
            ? [...highlight, ...results]
            : [...results, ...highlight]),
        ];
        break;
      }
      case 'logs': {
        const league = leagueOf(s.leagueKey);
        const named = (league?.groups.length ?? 1) > 1 || !!league?.isOther;
        const formats = new Set(s.groups.map((g) => g.format));
        const format = formats.size === 1 ? [...formats][0] : undefined;
        const head = [titleOf(s), format].filter(Boolean).join(' · ');
        parts = [
          sentence(`${head} logs after ${shortDate(posts.to)}`),
          ...highlightOf(ov, () => []),
          ...s.groups.map((g) => {
            const top = g.rows.find((r) => r.pos === 1);
            return top && top.played > 0 ? leaderSentence(named ? g.groupLabel : null, top) : '';
          }),
        ];
        break;
      }
    }
    perSlide[s.id] = fit(parts, CAPTION_LIMITS.perSlide);
  }

  /* Carousel. */
  // The same counts as the round-up slide's tiles (the engine's).
  const { matches, competitions } = posts.counts;
  const headline = `${roundUpHeading()}, ${weekend} ${CAPTION_EMOJI}`;
  const tally =
    matches > 0
      ? sentence(
          `${plural(matches, 'match', 'matches')}${
            competitions > 0 ? ` across ${plural(competitions, 'competition')}` : ''
          }`,
        )
      : '';
  const swipe = 'Swipe for every result and log.';
  const tags = normaliseHashtags(opts.hashtags).join(' ');

  // Fixed lines first; highlights fill the room that's left, in order, whole lines only.
  const max = CAPTION_LIMITS.carousel;
  const tail = [swipe, tags ? `\n${tags}` : ''].filter(Boolean).join('\n');
  const head = [headline, tally].filter(Boolean).join('\n');
  let body = '';
  for (const line of roundUpHighlights()) {
    const next = body ? `${body}\n${line}` : line;
    if (`${head}\n${next}\n${tail}`.length <= max) body = next;
  }
  const carousel = clip([head, body, tail].filter(Boolean).join('\n'), max);

  return { carousel, perSlide };
}
