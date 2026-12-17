import { describe, it, expect } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { buildWeekendPosts } from '../../packages/engine/src/resultPosts';
import { KZN_WEEKEND } from '../../packages/engine/src/__fixtures__/kzn-17-18-oct-2026';
import { drawUntilStable, exportZip, slideFileName } from './exportPng';

const posts = buildWeekendPosts(KZN_WEEKEND);
const slide = (id: string) => posts.slides.find((s) => s.id === id)!;

describe('slideFileName', () => {
  it('names slides by date, display position and content', () => {
    expect(slideFileName('2026-10-18', 3, slide('results:premier:group-1:1'))).toBe(
      '2026-10-18_03_premier-results-group-1.png',
    );
    expect(slideFileName('2026-10-18', 1, slide('roundup:all:all:1'))).toBe(
      '2026-10-18_01_round-up.png',
    );
    expect(slideFileName('2026-10-18', 2, slide('performances:all:all:1'))).toBe(
      '2026-10-18_02_top-performances.png',
    );
    // Two groups on one logs slide: named for the league.
    expect(slideFileName('2026-10-18', 5, slide('logs:premier:group-1:1'))).toBe(
      '2026-10-18_05_premier-logs.png',
    );
    // A single-group league doesn't repeat itself; "_other" becomes "other".
    expect(slideFileName('2026-10-18', 12, slide('results:premier-women:premier-women:1'))).toBe(
      '2026-10-18_12_premier-women-results.png',
    );
    expect(slideFileName('2026-10-18', 14, slide('results:_other:union-friendlies:1'))).toBe(
      '2026-10-18_14_other-results-union-friendlies.png',
    );
  });

  it('adds the page for a group split across results slides', () => {
    const tight = buildWeekendPosts({ ...KZN_WEEKEND, options: { cardsPerSlide: 2 } });
    const second = tight.slides.find((s) => s.id === 'results:premier:group-1:2')!;
    expect(slideFileName('2026-10-18', 4, second)).toBe(
      '2026-10-18_04_premier-results-group-1-2.png',
    );
  });
});

describe('exportZip', () => {
  it('packs every file into one zip', async () => {
    const files = [
      { name: 'a.png', blob: new Blob(['first']) },
      { name: 'b.png', blob: new Blob(['second']) },
      { name: 'c.png', blob: new Blob([new Uint8Array([137, 80, 78, 71])]) },
    ];
    const zip = await exportZip(files);
    expect(zip.type).toBe('application/zip');
    const out = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    expect(Object.keys(out).sort()).toEqual(['a.png', 'b.png', 'c.png']);
    expect(strFromU8(out['b.png'])).toBe('second');
    expect(Array.from(out['c.png'])).toEqual([137, 80, 78, 71]);
  });
});

describe('drawUntilStable', () => {
  const px = (...v: number[]) => new Uint8ClampedArray(v);
  const BLANK = px(0, 0, 0, 0);
  const SLIDE = px(10, 10, 8, 255);

  it('draws again after a first draw that came out without its images (WebKit)', async () => {
    // WebKit: the first paint of the SVG starts its images loading; they land a task later.
    let loaded = false;
    const frames: Uint8ClampedArray[] = [];
    const draw = () => {
      const f = loaded ? SLIDE : BLANK;
      frames.push(f);
      return f;
    };
    const waits: number[] = [];
    const wait = async (ms: number) => {
      waits.push(ms);
      loaded = true;
    };

    const draws = await drawUntilStable(draw, wait);

    expect(draws).toBe(4);
    expect(frames).toEqual([BLANK, SLIDE, SLIDE, SLIDE]);
    // The canvas is left holding the last (complete) draw.
    expect(frames.at(-1)).toEqual(SLIDE);
    expect(waits).toEqual([50, 50, 100]);
  });

  it('stops after one confirming check when the first draw is already complete (Chromium)', async () => {
    const draw = () => px(10, 10, 8, 255);
    expect(await drawUntilStable(draw, async () => {})).toBe(3);
  });

  it('does not accept a matching opaque pair until a draw 100 ms later matches too: logos land after the background', async () => {
    const BACKGROUND = px(10, 10, 8, 255);
    const WITH_LOGOS = px(200, 200, 200, 255);
    const stages = [BLANK, BACKGROUND, BACKGROUND, WITH_LOGOS];
    let t = 0;
    const frames: Uint8ClampedArray[] = [];
    const waits: number[] = [];
    const draw = () => {
      const f = stages[Math.min(t, stages.length - 1)];
      frames.push(f);
      return f;
    };
    const draws = await drawUntilStable(draw, async (ms) => {
      waits.push(ms);
      t++;
    });
    expect(frames.at(-1)).toEqual(WITH_LOGOS);
    expect(draws).toBe(6);
    // The draw after the first matching background pair waited at least 100 ms.
    expect(waits[2]).toBeGreaterThanOrEqual(100);
  });

  it('keeps drawing while images are still arriving one by one', async () => {
    const stages = [BLANK, px(9, 11, 9, 255), SLIDE];
    let t = 0;
    const draw = () => stages[Math.min(t, stages.length - 1)];
    const draws = await drawUntilStable(draw, async () => {
      t++;
    });
    expect(draws).toBe(5);
  });

  it('gives up with an error instead of saving a slide that never settles', async () => {
    let n = 0;
    const draw = () => px(n++ % 256, 0, 0, 255);
    await expect(drawUntilStable(draw, async () => {}, [0, 0, 0])).rejects.toThrow(/kept changing/);
    expect(n).toBe(4);
  });

  it('does not accept two identical transparent draws: WebKit can repeat an incomplete frame', async () => {
    // Measured with a 2 MB background in WebKit: the first redraw came out just as blank.
    const stages = [BLANK, BLANK, BLANK, SLIDE];
    let t = 0;
    const frames: Uint8ClampedArray[] = [];
    const draw = () => {
      const f = stages[Math.min(t, stages.length - 1)];
      frames.push(f);
      return f;
    };
    const draws = await drawUntilStable(draw, async () => {
      t++;
    });
    expect(frames.at(-1)).toEqual(SLIDE);
    expect(draws).toBe(6);
  });

  it('checks the artboard’s corners and edges, not just one pixel, for opacity', async () => {
    // 3 × 3, opaque but for the middle of the right edge: still loading.
    const frame = (edgeAlpha: number) => {
      const f = new Uint8ClampedArray(3 * 3 * 4).fill(255);
      f[(1 * 3 + 2) * 4 + 3] = edgeAlpha;
      return f;
    };
    let t = 0;
    const draws = await drawUntilStable(
      () => frame(t < 3 ? 0 : 255),
      async () => {
        t++;
      },
    );
    expect(draws).toBe(6);
  });

  it('never compares two draws less than 50 ms apart', async () => {
    const waits: number[] = [];
    await drawUntilStable(
      () => SLIDE,
      async (ms) => {
        waits.push(ms);
      },
      [0, 16],
    );
    expect(waits).toEqual([50, 100]);
  });

  it('says the template has see-through edges when the draws settle but stay transparent', async () => {
    await expect(
      drawUntilStable(
        () => BLANK,
        async () => {},
        [0, 0, 0],
      ),
    ).rejects.toThrow(
      "This template has see-through edges, so the image can't be checked. Ask your Smart Club contact.",
    );
  });

  it('says the slide kept changing when transparent draws never settle', async () => {
    let n = 0;
    const draw = () => px(n++ % 256, 0, 0, 0);
    await expect(drawUntilStable(draw, async () => {}, [0, 0, 0])).rejects.toThrow(/kept changing/);
  });
});
