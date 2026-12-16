import { describe, it, expect } from 'vitest';
import {
  buildCaptions,
  CAPTION_EMOJI,
  CAPTION_LIMITS,
  captionDateRange,
  clip,
  normaliseHashtags,
} from './resultPostCaptions';
import { buildWeekendPosts, type Highlight, type WeekendPosts } from './resultPosts';
import { hashtagsForTemplate, paginationForTemplate } from './resultPostTemplates';
import { KZN_WEEKEND } from './__fixtures__/kzn-17-18-oct-2026';

const posts = buildWeekendPosts({
  ...KZN_WEEKEND,
  options: paginationForTemplate('dolphins-pipeline'),
});
const opts = { unionName: 'KZN Coastal', hashtags: hashtagsForTemplate('dolphins-pipeline') };
const captions = buildCaptions(posts, opts);
const emojiCount = (s: string) => (s.match(/\p{Extended_Pictographic}/gu) ?? []).length;

describe('buildCaptions: KZN Coastal, 17–18 Oct 2026', () => {
  it('carousel: headline with the one emoji, tally, highlights, swipe line, hashtags', () => {
    const lines = captions.carousel.split('\n');
    expect(lines[0]).toBe(`KZN Coastal weekend round-up, Sat 17 – Sun 18 Oct ${CAPTION_EMOJI}`);
    expect(lines[1]).toBe('13 matches across 5 competitions.');
    expect(lines).toContain('Hillary/Malvern made it 5 from 5 in Premier League Group 1.');
    expect(lines).toContain('Hollywoodbets Chatsworth Sporting beat Rhythm DHSOB by 117 runs.');
    expect(lines).toContain('Swipe for every result and log.');
    expect(lines[lines.length - 1]).toBe('#DolphinsPipeline #KZNCricket #KZNCoastal');
    expect(emojiCount(captions.carousel)).toBe(1);
    expect(captions.carousel.length).toBeLessThanOrEqual(CAPTION_LIMITS.carousel);
  });

  it('one caption per slide, each within the limit and emoji-free', () => {
    expect(Object.keys(captions.perSlide)).toEqual(posts.slides.map((s) => s.id));
    for (const text of Object.values(captions.perSlide)) {
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThanOrEqual(CAPTION_LIMITS.perSlide);
      expect(emojiCount(text)).toBe(0);
    }
  });

  it('results slides: league · format · group, the dates, and each result with scores', () => {
    const t = captions.perSlide['results:premier:group-1:1'];
    expect(t).toMatch(/^Premier League · T20 · Group 1 results, Sat 17 – Sun 18 Oct\. /);
    expect(t).toContain('Hillary/Malvern (194/4) beat Umzinto (131) by 63 runs.');
    expect(captions.perSlide['results:premier-women:premier-women:1']).toContain(
      'KwaMashu v Chatsworth Sporting: abandoned.',
    );
  });

  it('logs and performances slides: leaders and the top figures', () => {
    expect(captions.perSlide['logs:premier:group-1:1']).toBe(
      'Premier League · T20 logs after 18 Oct. Hillary/Malvern top Group 1 on 24 points. ' +
        'Hollywoodbets Chatsworth Sporting top Group 2 on 5 points.',
    );
    const perf = captions.perSlide['performances:all:all:1'];
    expect(perf).toContain('Top score: Arlo Testwell 78 for Hillary/Malvern.');
    // The five-for is the highlight, so it isn't repeated as "best bowling".
    expect(perf).toContain('Xan Fauxman 6/8');
    expect(perf).not.toContain('Best bowling');
  });

  it('is deterministic', () => {
    expect(buildCaptions(buildWeekendPosts(KZN_WEEKEND), opts)).toEqual(
      buildCaptions(buildWeekendPosts(KZN_WEEKEND), opts),
    );
  });

  it('without options: no union name and no hashtags', () => {
    const c = buildCaptions(posts);
    expect(c.carousel.startsWith('Weekend round-up, Sat 17 – Sun 18 Oct')).toBe(true);
    expect(c.carousel).not.toContain('#');
    expect(c.carousel.endsWith('Swipe for every result and log.')).toBe(true);
  });
});

describe('edited titles and highlights', () => {
  it('an edited title and highlight replace the automatic ones', () => {
    const c = buildCaptions(posts, {
      ...opts,
      overrides: {
        'roundup:all:all:1': { title: 'Big weekend in KZN', highlight: 'Rain spoilt Sunday' },
        'results:premier:group-1:1': { title: 'Premier', highlight: 'Delta stay alive' },
      },
    });
    expect(c.carousel.split('\n')[0]).toBe(
      `Big weekend in KZN, Sat 17 – Sun 18 Oct ${CAPTION_EMOJI}`,
    );
    expect(c.carousel).toContain('\nRain spoilt Sunday.\n');
    expect(c.carousel).not.toContain('made it 5 from 5');
    expect(c.perSlide['roundup:all:all:1']).toBe(
      'Big weekend in KZN, Sat 17 – Sun 18 Oct. Rain spoilt Sunday.',
    );
    expect(c.perSlide['results:premier:group-1:1']).toMatch(
      /^Premier · T20 · Group 1 results, Sat 17 – Sun 18 Oct\. Delta stay alive\. Hillary/,
    );
  });

  it('an empty highlight hides it', () => {
    const c = buildCaptions(posts, { overrides: { 'roundup:all:all:1': { highlight: '' } } });
    expect(c.carousel).toBe(
      [
        'Weekend round-up, Sat 17 – Sun 18 Oct 🏏',
        '13 matches across 5 competitions.',
        'Swipe for every result and log.',
      ].join('\n'),
    );
  });
});

describe('limits', () => {
  it('drops whole highlight lines to stay within 2,200 characters, keeping hashtags', () => {
    const many: Highlight[] = Array.from({ length: 60 }, (_, i) => ({
      kind: 'hundred',
      text: `Player number ${i} scored a hundred and the crowd went home very happy indeed`,
      cardKey: null,
      leagueKey: 'premier',
      groupKey: 'group-1',
    }));
    const big: WeekendPosts = { ...posts, roundUp: { ...posts.roundUp, highlights: many } };
    const c = buildCaptions(big, opts);
    expect(c.carousel.length).toBeLessThanOrEqual(CAPTION_LIMITS.carousel);
    expect(c.carousel.length).toBeGreaterThan(CAPTION_LIMITS.carousel - 120);
    expect(c.carousel.endsWith('#DolphinsPipeline #KZNCricket #KZNCoastal')).toBe(true);
    for (const line of c.carousel.split('\n').filter((l) => l.startsWith('Player')))
      expect(line).toMatch(/indeed\.$/);
    expect(c.perSlide['roundup:all:all:1'].length).toBeLessThanOrEqual(CAPTION_LIMITS.perSlide);
  });

  it('clips one over-long sentence with an ellipsis', () => {
    const c = buildCaptions(posts, {
      overrides: { 'logs:premier:group-1:1': { title: 'Long '.repeat(80) } },
    });
    const t = c.perSlide['logs:premier:group-1:1'];
    expect(t.length).toBe(CAPTION_LIMITS.perSlide);
    expect(t.endsWith('…')).toBe(true);
  });
});

describe('surrogate pairs', () => {
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it('clip never cuts an emoji in half, and never exceeds the limit', () => {
    const s = `${'a'.repeat(5)}🏏${'b'.repeat(10)}`;
    for (let max = 2; max <= s.length; max++) {
      const out = clip(s, max);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(out).not.toMatch(loneSurrogate);
    }
    expect(clip(s, 7)).toBe('aaaaa…');
    expect(clip(s, 8)).toBe('aaaaa🏏…');
  });

  it('an emoji at the per-slide boundary is dropped whole', () => {
    // "Long🏏" is 6 UTF-16 units: the 300-unit cut lands inside an emoji.
    const c = buildCaptions(posts, {
      overrides: { 'logs:premier:group-1:1': { title: 'Long🏏'.repeat(80) } },
    });
    const t = c.perSlide['logs:premier:group-1:1'];
    expect(t.length).toBeLessThanOrEqual(CAPTION_LIMITS.perSlide);
    expect(t).not.toMatch(loneSurrogate);
    expect(t.endsWith('Long…')).toBe(true);
  });
});

describe('counts', () => {
  it('a weekend with only “Other” matches counts each of its series as a competition', () => {
    const p = buildWeekendPosts({
      ...KZN_WEEKEND,
      series: KZN_WEEKEND.series.filter((s) => s.id === 's-friendly'),
    });
    expect(p.leagues.map((l) => l.isOther)).toEqual([true]);
    expect(p.counts).toMatchObject({ matches: 1, competitions: 1 });
    expect(buildCaptions(p).carousel.split('\n')[1]).toBe('1 match across 1 competition.');
  });
});

describe('helpers', () => {
  it('captionDateRange: same month, across months, one day', () => {
    expect(captionDateRange('2026-10-17', '2026-10-18')).toBe('Sat 17 – Sun 18 Oct');
    expect(captionDateRange('2026-10-31', '2026-11-01')).toBe('Sat 31 Oct – Sun 1 Nov');
    expect(captionDateRange('2026-10-18', '2026-10-18')).toBe('Sun 18 Oct');
  });

  it('normaliseHashtags adds "#", strips spaces and duplicates', () => {
    expect(
      normaliseHashtags(['DolphinsPipeline', '#KZN Cricket', '#dolphinspipeline', '', '#']),
    ).toEqual(['#DolphinsPipeline', '#KZNCricket']);
  });

  it('per-template default hashtags; none for an unknown template', () => {
    expect(hashtagsForTemplate('dolphins-pipeline')).toEqual([
      '#DolphinsPipeline',
      '#KZNCricket',
      '#KZNCoastal',
    ]);
    expect(hashtagsForTemplate('nope')).toEqual([]);
    expect(hashtagsForTemplate(null)).toEqual([]);
  });
});
