/**
 * PNG / ZIP export for results posts. Rendering happens in the browser (ADR 0004):
 * html-to-image turns each mounted 1080 × 1080 slide into an SVG, one at a time, with one shared
 * font-embed CSS so the self-hosted template fonts are inlined once rather than per slide; this
 * module draws that SVG to a canvas itself (see drawUntilStable for why) and saves it as a PNG.
 *
 * html-to-image is imported lazily so it code-splits out of the main bundle (exports are
 * rare, admin-only actions) — the same reason exportXlsx imports exceljs dynamically.
 */
import { zipSync } from 'fflate';
import { slugify, type PostSlide } from '../../packages/engine/src/resultPosts';

export const SLIDE_SIZE = 1080;

const loadHtmlToImage = () => import('html-to-image');

const unquote = (family: string) => family.trim().replace(/["']/g, '');

/** Every font family `node` and its descendants ask for (as html-to-image collects them). */
function usedFontFamilies(node: HTMLElement): Set<string> {
  const out = new Set<string>();
  const walk = (el: Element) => {
    const family = (el as HTMLElement).style?.fontFamily || getComputedStyle(el).fontFamily;
    for (const f of family.split(',')) if (f.trim()) out.add(unquote(f));
    for (const child of Array.from(el.children)) walk(child);
  };
  walk(node);
  return out;
}

/** A sheet served from another origin: reading its rules throws a SecurityError, so never try. */
function isCrossOrigin(sheet: CSSStyleSheet, origin: string): boolean {
  if (!sheet.href) return false; // a <style> element: always this page's own CSS
  try {
    return new URL(sheet.href).origin !== origin;
  } catch {
    return true;
  }
}

/**
 * The same-origin `@font-face` rules for `families`, each with the URL its `url()`s resolve
 * against. Cross-origin sheets (the app's Google Fonts link) are skipped without reading them,
 * and so is any rule whose font file lives on another origin: the template's fonts are
 * self-hosted, so nothing it needs is lost.
 */
export function sameOriginFontFaces(
  sheets: ArrayLike<CSSStyleSheet>,
  families: Set<string>,
  origin: string,
  baseUrl: string,
): Array<{ cssText: string; base: string }> {
  const out: Array<{ cssText: string; base: string }> = [];
  const visit = (rules: CSSRuleList, base: string) => {
    for (const rule of Array.from(rules)) {
      // CSSRule.FONT_FACE_RULE (5): `instanceof CSSFontFaceRule` isn't available everywhere.
      if (rule.type === 5) {
        const style = (rule as CSSFontFaceRule).style;
        if (!families.has(unquote(style.getPropertyValue('font-family')))) continue;
        const urls = [
          ...style.getPropertyValue('src').matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g),
        ];
        const local = urls.every((m) => {
          if (m[1].startsWith('data:')) return true;
          try {
            return new URL(m[1], base).origin === origin;
          } catch {
            return false;
          }
        });
        if (local) out.push({ cssText: rule.cssText, base });
      } else if ('cssRules' in rule && (rule as CSSGroupingRule).cssRules) {
        visit((rule as CSSGroupingRule).cssRules, base);
      }
    }
  };
  for (const sheet of Array.from(sheets)) {
    if (isCrossOrigin(sheet, origin)) continue;
    visit(sheet.cssRules, sheet.href ?? baseUrl);
  }
  return out;
}

async function toDataUrl(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Font failed to load (${res.status}): ${url}`);
  const type = res.headers.get('content-type')?.split(';')[0].trim() || 'font/woff2';
  const bytes = new Uint8Array(await res.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(bin)}`;
}

/** `cssText` with every non-data `url()` replaced by the file inlined as a data URL. */
async function inlineUrls(cssText: string, base: string): Promise<string> {
  const urls = [
    ...new Set([...cssText.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map((m) => m[1])),
  ];
  let out = cssText;
  for (const u of urls) {
    if (u.startsWith('data:')) continue;
    const data = await toDataUrl(new URL(u, base).href);
    out = out.split(u).join(data);
  }
  return out;
}

/**
 * The @font-face CSS (fonts inlined as data URLs) for everything the given nodes use, built only
 * from this page's own stylesheets. Build it once per export from every node being exported (one
 * slide may use a font another doesn't, e.g. the brush heading) and pass it to every
 * `renderSlidePng` call: with `fontEmbedCSS` set, html-to-image never reads the stylesheets
 * itself, so the Google Fonts sheet (cross-origin) is never touched and the console stays free
 * of SecurityErrors.
 */
export async function prepareFontEmbedCSS(nodes: HTMLElement | HTMLElement[]): Promise<string> {
  await document.fonts?.ready;
  const families = new Set<string>();
  for (const node of Array.isArray(nodes) ? nodes : [nodes])
    for (const f of usedFontFamilies(node)) families.add(f);
  const faces = sameOriginFontFaces(
    document.styleSheets,
    families,
    window.location.origin,
    document.baseURI,
  );
  const css = await Promise.all(faces.map((f) => inlineUrls(f.cssText, f.base)));
  return css.join('\n');
}

/** Wait until every <img> in `node` has decoded, so an image that failed to load stops the export early. */
async function decodeImages(node: HTMLElement): Promise<void> {
  const imgs = Array.from(node.querySelectorAll('img'));
  await Promise.all(
    imgs.map(async (img) => {
      if (!img.complete)
        await new Promise<void>((resolve) => {
          img.addEventListener('load', () => resolve(), { once: true });
          img.addEventListener('error', () => resolve(), { once: true });
        });
      if (img.naturalWidth === 0) throw new Error(`Image failed to load: ${img.src}`);
      await img.decode();
    }),
  );
}

/**
 * The shortest gap between two draws `drawUntilStable` compares: WebKit can repeat an
 * incomplete frame on a redraw that follows at once (measured with a 2 MB background).
 */
const MIN_REDRAW_GAP_MS = 50;

/**
 * The shortest gap before the confirming draw: a matching opaque pair proves the background
 * has landed, not the logos, so one more draw at least this much later must match too.
 */
const CONFIRM_GAP_MS = 100;

/** Waits between draws in `drawUntilStable`: about 1.6 s in all before it gives up. */
const REDRAW_DELAYS_MS = [50, 50, 66, 100, 150, 200, 250, 250, 250, 250];

/** Thrown when the frames settle but the artboard's edges stay transparent. */
export const SEE_THROUGH_MESSAGE =
  "This template has see-through edges, so the image can't be checked. Ask your Smart Club contact.";

function samePixels(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.length !== b.length) return false;
  const x = new Uint32Array(a.buffer, a.byteOffset, a.length >> 2);
  const y = new Uint32Array(b.buffer, b.byteOffset, b.length >> 2);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

/**
 * Whether the artboard's corners and edge midpoints are fully opaque (alpha 255). The pixels
 * are a square artboard's RGBA, row by row. Templates are opaque edge to edge (see
 * docs/guides/result-post-templates.md), so a transparent sample means images still loading.
 */
function edgesOpaque(px: Uint8ClampedArray): boolean {
  const size = Math.round(Math.sqrt(px.length / 4));
  if (!size || size * size * 4 !== px.length) return false;
  const last = size - 1;
  const mid = size >> 1;
  const points: Array<[number, number]> = [
    [0, 0],
    [last, 0],
    [0, last],
    [last, last],
    [mid, 0],
    [0, mid],
    [last, mid],
    [mid, last],
  ];
  return points.every(([x, y]) => px[(y * size + x) * 4 + 3] === 255);
}

/**
 * Draw until two draws in a row give the same pixels with the artboard's corners and edges
 * opaque, and one more draw at least 100 ms later matches them too, waiting `wait(ms)` (never
 * less than 50 ms) between draws, and return the number of draws made. The first draw never
 * counts on its own.
 *
 * Why: WebKit lays out an SVG image's <foreignObject> and starts loading the <img>s inside it
 * (the slide's background and logos, inlined as data URLs) only when the SVG image is first
 * painted, and those loads finish asynchronously. So the first drawImage of a fresh slide
 * comes out without them, and the artboard is transparent: it is white in a viewer, so every
 * white element vanishes. Waiting before the first draw does not help; only a later draw does.
 * A redraw straight after can still be the same incomplete, transparent frame, so draws are
 * compared only across at least 50 ms and a transparent frame is never accepted. Opaque edges
 * prove only the background has landed, not the logos, hence the confirming draw. Chromium's
 * first draw is already complete, so there it costs two extra draws.
 *
 * Throws `SEE_THROUGH_MESSAGE` when the draws settled but the edges were never opaque (a
 * template that breaks the opaque-artboard rule), and "kept changing" otherwise.
 */
export async function drawUntilStable(
  draw: () => Uint8ClampedArray,
  wait: (ms: number) => Promise<void>,
  delays: readonly number[] = REDRAW_DELAYS_MS,
): Promise<number> {
  let prev = draw();
  let draws = 1;
  let candidate = false;
  let stableTransparent = false;
  let everOpaque = edgesOpaque(prev);
  for (const ms of delays) {
    await wait(Math.max(candidate ? CONFIRM_GAP_MS : MIN_REDRAW_GAP_MS, ms));
    const next = draw();
    draws++;
    const opaque = edgesOpaque(next);
    everOpaque ||= opaque;
    const same = samePixels(prev, next);
    if (same && opaque) {
      if (candidate) return draws;
      candidate = true;
    } else {
      candidate = false;
      if (same) stableTransparent = true;
    }
    prev = next;
  }
  if (stableTransparent && !everOpaque) throw new Error(SEE_THROUGH_MESSAGE);
  throw new Error('The slide kept changing while it was drawn. Try again.');
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => img.decode().then(() => resolve(img), reject);
    img.onerror = () => reject(new Error('The slide could not be drawn as an image.'));
    img.src = url;
  });
}

/** A fresh 1080 × 1080 canvas for `renderSlidePng`. */
function slideCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = SLIDE_SIZE;
  canvas.height = SLIDE_SIZE;
  return canvas;
}

/** Let the browser free a canvas's backing store now (iOS caps total canvas memory). */
function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * One slide as a 1080 × 1080 PNG. Call sequentially, never in parallel. Pass `canvas` to draw
 * several slides on one canvas (the caller releases it); without it, a canvas is made for this
 * slide and released after.
 */
export async function renderSlidePng(
  node: HTMLElement,
  fontEmbedCSS: string,
  canvas?: HTMLCanvasElement,
): Promise<Blob> {
  if (!canvas) {
    const own = slideCanvas();
    try {
      return await renderSlidePng(node, fontEmbedCSS, own);
    } finally {
      releaseCanvas(own);
    }
  }
  const { toSvg } = await loadHtmlToImage();
  await document.fonts.ready;
  await decodeImages(node);
  const svg = await toSvg(node, {
    width: SLIDE_SIZE,
    height: SLIDE_SIZE,
    fontEmbedCSS,
    // Size the clone to the artboard even if the preview scales it down with a transform.
    style: { transform: 'none', margin: '0' },
  });
  const img = await loadImage(svg);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('The slide could not be drawn as a PNG.');
  await drawUntilStable(
    () => {
      ctx.clearRect(0, 0, SLIDE_SIZE, SLIDE_SIZE);
      ctx.drawImage(img, 0, 0, SLIDE_SIZE, SLIDE_SIZE);
      return ctx.getImageData(0, 0, SLIDE_SIZE, SLIDE_SIZE).data;
    },
    (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  );
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('The slide could not be drawn as a PNG.');
  return blob;
}

/** Render several mounted slides, one after the other, sharing one font-embed CSS. */
export async function renderSlidesPng(
  nodes: Array<{ name: string; node: HTMLElement }>,
  onProgress?: (done: number, total: number) => void,
): Promise<Array<{ name: string; blob: Blob }>> {
  if (!nodes.length) return [];
  const css = await prepareFontEmbedCSS(nodes.map((n) => n.node));
  const out: Array<{ name: string; blob: Blob }> = [];
  // One canvas for every slide: a canvas per slide raises peak memory on iOS.
  const canvas = slideCanvas();
  try {
    for (const { name, node } of nodes) {
      out.push({ name, blob: await renderSlidePng(node, css, canvas) });
      onProgress?.(out.length, nodes.length);
    }
  } finally {
    releaseCanvas(canvas);
  }
  return out;
}

/** A ZIP of the given files (stored, not deflated: PNGs are already compressed). */
export async function exportZip(files: Array<{ name: string; blob: Blob }>): Promise<Blob> {
  const entries: Record<string, [Uint8Array, { level: 0 }]> = {};
  for (const f of files) {
    entries[f.name] = [new Uint8Array(await f.blob.arrayBuffer()), { level: 0 }];
  }
  return new Blob([zipSync(entries)], { type: 'application/zip' });
}

/**
 * Save a Blob as a download. Append to the DOM before click() (older Firefox) and defer
 * revocation so the download has started (src/exportXlsx.ts pattern).
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** The descriptive part of a slide's file name, from its stable id `kind:league:group:page`. */
function slideSlug(slide: PostSlide): string {
  const [, league = '', group = '', page = '1'] = slide.id.split(':');
  const lg = slugify(league);
  const gp = slugify(group);
  switch (slide.kind) {
    case 'roundup':
      return 'round-up';
    case 'performances':
      return 'top-performances';
    case 'results': {
      const grp = gp && gp !== lg ? `-${gp}` : '';
      return `${lg}-results${grp}${slide.pages > 1 ? `-${slide.page}` : ''}`;
    }
    case 'logs': {
      const grp = slide.groups.length === 1 && gp && gp !== lg ? `-${gp}` : '';
      return `${lg}-logs${grp}${page !== '1' ? `-${page}` : ''}`;
    }
  }
}

/** "2026-10-18_03_premier-results-group-1.png" */
export function slideFileName(date: string, displayIndex: number, slide: PostSlide): string {
  return `${date}_${String(displayIndex).padStart(2, '0')}_${slideSlug(slide)}.png`;
}
