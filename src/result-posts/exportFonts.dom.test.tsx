/**
 * The export's font-embed CSS is built only from this page's own @font-face rules, so
 * html-to-image never reads a cross-origin stylesheet (the app's Google Fonts link), which
 * logged a SecurityError on every export. Real jsdom stylesheets; only the font fetch is stubbed.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  prepareFontEmbedCSS,
  renderSlidePng,
  renderSlidesPng,
  sameOriginFontFaces,
} from './exportPng';

// html-to-image can't draw in jsdom: record the font CSS each slide is drawn with instead.
const drawnWith = vi.hoisted(() => [] as string[]);
vi.mock('html-to-image', () => ({
  toSvg: vi.fn(async (_node: HTMLElement, opts: { fontEmbedCSS: string }) => {
    drawnWith.push(opts.fontEmbedCSS);
    return 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C%2Fsvg%3E';
  }),
}));

/**
 * jsdom has no canvas or image decoding: an Image that loads at once, and a 2D context whose
 * pixels are whatever `paint(drawCount)` says. The default paints the same complete frame
 * every time, like Chromium.
 */
function stubCanvas(paint: (draw: number) => number[] = () => [10, 10, 8, 255]) {
  vi.stubGlobal(
    'Image',
    class {
      decoding = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      decode = () => Promise.resolve();
      set src(_url: string) {
        queueMicrotask(() => this.onload?.());
      }
    },
  );
  let draws = 0;
  let current: number[] = [];
  const ctx = {
    clearRect: vi.fn(),
    drawImage: vi.fn(() => {
      current = paint(++draws);
    }),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(current) })),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );
  const saved: number[][] = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
    saved.push(current);
    cb(new Blob(['png'], { type: 'image/png' }));
  });
  return { ctx, saved };
}

const ORIGIN = window.location.origin;

const TEMPLATE_CSS = `
@font-face { font-family: 'RP Montserrat'; font-weight: 400; src: url('/fonts/montserrat/montserrat-latin-400-normal.woff2') format('woff2'); }
@font-face { font-family: 'RP Permanent Marker'; src: url('/fonts/pm/pm.woff2') format('woff2'); }
@font-face { font-family: 'RP Montserrat'; font-weight: 900; src: url('https://cdn.example.com/m900.woff2') format('woff2'); }
.slide { color: black; }
`;

function addStyle(css: string): CSSStyleSheet {
  const el = document.createElement('style');
  el.textContent = css;
  document.head.appendChild(el);
  return el.sheet as CSSStyleSheet;
}

/** A stylesheet from another origin: reading its rules throws, as in a real browser. */
function crossOriginSheet() {
  const read = vi.fn(() => {
    throw new DOMException('Cannot access rules', 'SecurityError');
  });
  const sheet = { href: 'https://fonts.googleapis.com/css2?family=Montserrat' } as CSSStyleSheet;
  Object.defineProperty(sheet, 'cssRules', { get: read });
  return { sheet, read };
}

afterEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sameOriginFontFaces', () => {
  it('never reads a cross-origin sheet, and keeps only the used, self-hosted faces', () => {
    const local = addStyle(TEMPLATE_CSS);
    const google = crossOriginSheet();
    const faces = sameOriginFontFaces(
      [google.sheet, local],
      new Set(['RP Montserrat']),
      ORIGIN,
      document.baseURI,
    );
    expect(google.read).not.toHaveBeenCalled();
    // The 400 face only: the marker isn't used, and the 900 lives on another origin.
    expect(faces).toHaveLength(1);
    expect(faces[0].cssText).toContain('montserrat-latin-400-normal.woff2');
  });
});

describe('prepareFontEmbedCSS', () => {
  it('inlines the template’s own font files as data URLs', async () => {
    addStyle(TEMPLATE_CSS);
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array([119, 79, 70, 50]), {
          headers: { 'content-type': 'font/woff2' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const node = document.createElement('div');
    node.style.fontFamily = "'RP Montserrat', sans-serif";
    document.body.appendChild(node);

    const css = await prepareFontEmbedCSS(node);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `${ORIGIN}/fonts/montserrat/montserrat-latin-400-normal.woff2`,
    );
    expect(css).toContain('@font-face');
    expect(css).toContain('data:font/woff2;base64,d09GMg==');
    expect(css).not.toContain('/fonts/montserrat/');
    expect(css).not.toContain('cdn.example.com');
  });
});

describe('renderSlidesPng', () => {
  it('embeds the brush font on every slide even when the first slide has none', async () => {
    addStyle(TEMPLATE_CSS);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(new Uint8Array([119, 79, 70, 50]), {
            headers: { 'content-type': 'font/woff2' },
          }),
      ),
    );
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: Promise.resolve() },
    });
    const slide = (brush: boolean) => {
      const node = document.createElement('div');
      node.style.fontFamily = "'RP Montserrat', sans-serif";
      if (brush) {
        const h = document.createElement('h2');
        h.className = 'brush';
        h.style.fontFamily = "'RP Permanent Marker', cursive";
        node.appendChild(h);
      }
      document.body.appendChild(node);
      return node;
    };
    drawnWith.length = 0;
    stubCanvas();

    await renderSlidesPng([
      { name: '01.png', node: slide(false) },
      { name: '02.png', node: slide(true) },
    ]);

    expect(drawnWith).toHaveLength(2);
    for (const css of drawnWith) {
      expect(css).toContain('RP Permanent Marker');
      expect(css).toContain('RP Montserrat');
    }
    delete (document as { fonts?: unknown }).fonts;
  });

  it('draws every slide on one canvas and releases it at the end', async () => {
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: Promise.resolve() },
    });
    stubCanvas();
    const canvases: HTMLCanvasElement[] = [];
    const create = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = create(tag);
      if (tag === 'canvas') canvases.push(el as HTMLCanvasElement);
      return el;
    }) as typeof document.createElement);
    const node = () => document.body.appendChild(document.createElement('div'));

    const files = await renderSlidesPng([
      { name: '01.png', node: node() },
      { name: '02.png', node: node() },
      { name: '03.png', node: node() },
    ]);

    expect(files).toHaveLength(3);
    expect(canvases).toHaveLength(1);
    expect([canvases[0].width, canvases[0].height]).toEqual([0, 0]);
    delete (document as { fonts?: unknown }).fonts;
  });
});

describe('renderSlidePng', () => {
  it('saves the slide only once its images are drawn, not WebKit’s blank first paint', async () => {
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: Promise.resolve() },
    });
    // WebKit: the first paint of the SVG comes out transparent (its background and logos only
    // start loading then); every later paint is the whole slide.
    const BLANK = [0, 0, 0, 0];
    const SLIDE = [10, 10, 8, 255];
    const { ctx, saved } = stubCanvas((draw) => (draw === 1 ? BLANK : SLIDE));
    const node = document.createElement('div');
    document.body.appendChild(node);

    const blob = await renderSlidePng(node, '');

    expect(blob.type).toBe('image/png');
    // Blank, slide, slide (a match), then one more slide 100 ms later to confirm it.
    expect(ctx.drawImage).toHaveBeenCalledTimes(4);
    expect(saved).toEqual([SLIDE]);
    delete (document as { fonts?: unknown }).fonts;
  });
});
