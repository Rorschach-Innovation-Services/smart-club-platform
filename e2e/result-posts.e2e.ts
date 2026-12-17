import {
  test,
  expect,
  type APIRequestContext,
  type Browser,
  type Page,
  type Route,
} from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { API_BASE, adminAuthHeader, apiHeaders, signInAsAdmin } from './helpers';

/**
 * Results posts, rendered for real: the admin page on the demo seed's Premier weekend
 * (packages/api/src/seed-demo-result-posts.ts), one slide downloaded as a PNG and checked
 * pixel by pixel. This is the check the DOM tests can't make: that html-to-image draws the slide
 * at 1080 × 1080 with the template's own fonts and background in a real browser engine.
 *
 * Run it on both engines (Safari drops foreignObject images and fonts in ways Chromium doesn't):
 *   npx playwright test e2e/result-posts.e2e.ts
 *   npx playwright test --config e2e/webkit.config.ts e2e/result-posts.e2e.ts
 *
 * Asserts on what a person sees (status lines, captions, the downloaded image), never on
 * internal state. The PNG is decoded in the page itself (canvas), so no image library is needed.
 */

const SIZE = 1080;
/** The brush font's file, and the file the font-swap check serves in its place. */
const BRUSH_FONT = '**/permanent-marker-latin-400-normal.woff2';
const OTHER_FONT = path.join(
  process.cwd(),
  'public/fonts/montserrat/montserrat-latin-400-normal.woff2',
);

/**
 * The demo weekend's Saturday, read from the running stack (the date of Premier Group 1's
 * round-5 fixture, which the seed puts on the demo Saturday), so it is the weekend the stack
 * seeded at boot even if the date has moved on since.
 */
async function demoSaturday(request: APIRequestContext): Promise<string> {
  const res = await request.get(`${API_BASE}/series`, { headers: apiHeaders(adminAuthHeader()) });
  expect(res.ok(), `GET /series → ${res.status()}`).toBeTruthy();
  const all = (await res.json()) as Array<{
    id: string;
    fixtures?: Array<{ id: string; date?: string }>;
  }>;
  const date = all
    .find((s) => s.id === 'c-demo-rp-premier-g1')
    ?.fixtures?.find((f) => f.id === 'f10')?.date;
  if (!date) throw new Error('the stack has no demo results-posts weekend (dev:local:demo seed)');
  return date;
}

let SATURDAY: string;

test.beforeAll(async ({ request }) => {
  SATURDAY = await demoSaturday(request);
});

/** The demo weekend's posts page, ready to export (fonts and images loaded). */
async function openDemoWeekend(page: Page): Promise<void> {
  await signInAsAdmin(page);
  await page.goto(`/admin/result_posts?from=${SATURDAY}`);
  await expect(page.getByText('Union office / Results posts')).toBeVisible();
  // Readiness: the demo weekend has unconfirmed results and a missing scorecard to flag.
  await expect(
    page.getByRole('status').filter({ hasText: /Ready\W+\d+ things? worth checking/ }),
  ).toBeVisible();
  await expect(page.getByRole('list', { name: 'This weekend’s data' })).toBeVisible();
  // Round-up, top performances, Premier results for Group 1, Group 2 and the cup, then the logs.
  // At least those: other root specs may add their own Premier fixtures to the same weekend.
  const tiles = page.getByTestId('rp-tile');
  for (const caption of ['Results · Group 1', 'Results · Group 2', 'Results · T20 Cup'])
    await expect(tiles.filter({ hasText: caption })).toHaveCount(1);
  const n = await tiles.count();
  expect(n).toBeGreaterThanOrEqual(6);
  await expect(page.getByRole('button', { name: `Download ${n} posts (ZIP)` })).toBeEnabled();
}

interface SlideDownload {
  png: Buffer;
  /** The "Results" brush heading's text box, in the PNG's pixels. */
  brush: { x: number; y: number; w: number; h: number };
}

/** Download the Premier Group 1 results slide as a single PNG. */
async function downloadGroup1Results(page: Page): Promise<SlideDownload> {
  const tile = page.getByTestId('rp-tile').filter({ hasText: 'Results · Group 1' });
  await expect(tile).toHaveCount(1);
  await expect(tile.getByTestId('rp-card')).toHaveCount(3);
  const brush = await tile.locator('[data-rp-slide]').evaluate((slide, size) => {
    const heading = Array.from(slide.querySelectorAll<HTMLElement>('.brush')).find(
      (el) => el.textContent === 'Results',
    );
    if (!heading) throw new Error('no "Results" brush heading on the slide');
    // The preview scales the artboard down; map the text's own box back to artboard pixels.
    const s = slide.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(heading);
    const t = range.getBoundingClientRect();
    const k = size / s.width;
    return { x: (t.left - s.left) * k, y: (t.top - s.top) * k, w: t.width * k, h: t.height * k };
  }, SIZE);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    tile.getByRole('button', { name: /^Download PNG/ }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.png$/);
  const path = await download.path();
  if (!path) throw new Error('the download has no file');
  return { png: await readFile(path), brush };
}

/** Width and height from the PNG's IHDR chunk. */
function pngSize(png: Buffer): { width: number; height: number } {
  expect(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
  expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

interface RegionStats {
  /** Near-white pixels (the brush heading is white on the dark artboard). */
  white: number;
  /** Gold pixels (#f2c230 family). */
  gold: number;
  /** Standard deviation of luminance: ~0 for a flat fill, higher for the patterned background. */
  lumaSd: number;
  /** The region's pixels, for comparing two renders. */
  rgba: number[];
}

/** Decode the PNG in the page (canvas) and measure a region of it. */
async function regionStats(
  page: Page,
  png: Buffer,
  r: { x: number; y: number; w: number; h: number },
): Promise<RegionStats> {
  return page.evaluate(
    async ({ b64, r }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const x = Math.max(0, Math.floor(r.x));
      const y = Math.max(0, Math.floor(r.y));
      const w = Math.min(canvas.width - x, Math.ceil(r.w));
      const h = Math.min(canvas.height - y, Math.ceil(r.h));
      const d = ctx.getImageData(x, y, w, h).data;
      let white = 0;
      let gold = 0;
      let sum = 0;
      let sumSq = 0;
      for (let i = 0; i < d.length; i += 4) {
        const [R, G, B] = [d[i], d[i + 1], d[i + 2]];
        if (R > 200 && G > 200 && B > 200) white++;
        if (R > 200 && G > 150 && G < 225 && B < 110) gold++;
        const l = 0.2126 * R + 0.7152 * G + 0.0722 * B;
        sum += l;
        sumSq += l * l;
      }
      const n = d.length / 4;
      const mean = sum / n;
      return {
        white,
        gold,
        lumaSd: Math.sqrt(Math.max(0, sumSq / n - mean * mean)),
        rgba: Array.from(d),
      };
    },
    { b64: png.toString('base64'), r },
  );
}

/** Share of pixels (0–1) whose colour differs noticeably between two same-size regions. */
function differingShare(a: number[], b: number[]): number {
  expect(a.length).toBe(b.length);
  let differ = 0;
  for (let i = 0; i < a.length; i += 4)
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 60)
      differ++;
  return differ / (a.length / 4);
}

/** The same slide downloaded in a fresh context where the brush font's file is `font`'s bytes. */
async function downloadWithBrushFontSwapped(
  browser: Browser,
  font: string,
): Promise<{ png: Buffer; page: Page; close: () => Promise<void> }> {
  const body = await readFile(font);
  const context = await browser.newContext();
  await context.route(BRUSH_FONT, (route: Route) =>
    route.fulfill({ status: 200, contentType: 'font/woff2', body }),
  );
  const page = await context.newPage();
  await openDemoWeekend(page);
  const { png } = await downloadGroup1Results(page);
  return { png, page, close: () => context.close() };
}

test('a results slide downloads as a 1080 × 1080 PNG with the template fonts and background', async ({
  page,
  browser,
}) => {
  await openDemoWeekend(page);

  // The template's brush font really loaded (its own family name, not the app's fonts).
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(document.fonts).some(
          (f) => f.family.replace(/["']/g, '') === 'RP Permanent Marker' && f.status === 'loaded',
        ),
      ),
    )
    .toBe(true);

  const { png, brush } = await downloadGroup1Results(page);
  expect(pngSize(png)).toEqual({ width: SIZE, height: SIZE });

  // The heading region is drawn: white brush strokes on the dark artboard.
  expect(brush.w).toBeGreaterThan(40);
  expect(brush.h).toBeGreaterThan(15);
  const heading = await regionStats(page, png, brush);
  expect(heading.white + heading.gold).toBeGreaterThan(brush.w * brush.h * 0.03);

  // The background image is there: the empty strip left of the cards carries its pattern,
  // not the flat #090b09 fill the artboard falls back to without it.
  const margin = await regionStats(page, png, { x: 4, y: 300, w: 36, h: 600 });
  expect(margin.lumaSd).toBeGreaterThan(1.5);

  // And the heading is drawn in the brush font's own file, not a fallback: the same slide with
  // another font served under the brush font's URL draws the heading differently.
  const swapped = await downloadWithBrushFontSwapped(browser, OTHER_FONT);
  try {
    expect(pngSize(swapped.png)).toEqual({ width: SIZE, height: SIZE });
    const other = await regionStats(swapped.page, swapped.png, brush);
    expect(differingShare(heading.rgba, other.rgba)).toBeGreaterThan(0.05);
  } finally {
    await swapped.close();
  }
});

test('a font that cannot be fetched stops the export: a toast says why and nothing downloads', async ({
  page,
}) => {
  await openDemoWeekend(page);
  const downloads: string[] = [];
  page.on('download', (d) => downloads.push(d.suggestedFilename()));
  // The page has the font already; the export fetches it again to embed it in the image.
  await page.route(BRUSH_FONT, (route) => route.abort());

  const tile = page.getByTestId('rp-tile').filter({ hasText: 'Results · Group 1' });
  await tile.getByRole('button', { name: /^Download PNG/ }).click();
  await expect(
    page.getByRole('status').filter({ hasText: /Could not make the images: / }),
  ).toBeVisible();
  // The export failed before saving anything: no fallback-font image went out.
  expect(downloads).toEqual([]);
  await expect(tile.getByRole('button', { name: /^Download PNG/ })).toBeEnabled();
});
