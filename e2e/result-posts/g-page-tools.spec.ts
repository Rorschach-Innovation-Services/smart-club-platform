import { readFile } from 'node:fs/promises';
import {
  test,
  expect,
  devices,
  webkit,
  type APIRequestContext,
  type Page,
  type Route,
} from '@playwright/test';
import { unzipSync } from 'fflate';
import { API_BASE, apiHeaders, adminAuthHeader } from '../helpers';
import {
  G1,
  download,
  getPosts,
  navItem,
  openPosts,
  openPostsSignedIn,
  publishResult,
  resetAll,
  sast,
  setClock,
  stubDelay,
  syncNow,
  tile,
  watchOf,
  zipButton,
  type Demo,
} from './harness';

/**
 * G. The page's own tools on the demo weekend: the grouped checklist, the hidden-but-changed
 * note and the alert dot, the caption (copy, length, no union name twice), the feed preview, a
 * request that times out, "Refresh from Medicoach", and a full ZIP on a phone. Each test starts
 * from a fresh demo weekend with the clock at Monday 09:00 SAST.
 */
let demo: Demo;

test.beforeEach(async ({ request }) => {
  demo = await resetAll(request);
  await setClock(request, sast(demo.monday, '09:00'));
});

test.afterEach(async ({ request }) => {
  await setClock(request, null);
  await stubDelay(request, {});
});

const POSTS_GET = /\/admin\/result-posts\?/;
const toast = (page: Page, text: string | RegExp) =>
  page.locator('.toast').filter({ hasText: text });

/** The union's name as the app shows it (branding.name). */
async function unionName(request: APIRequestContext): Promise<string> {
  const res = await request.get(`${API_BASE}/tenant`, { headers: apiHeaders(adminAuthHeader()) });
  expect(res.ok()).toBeTruthy();
  const name = ((await res.json()) as { branding?: { name?: string } }).branding?.name ?? '';
  expect(name).not.toBe('');
  return name;
}

test('the checklist: one entry per match with every issue listed, and one action each', async ({
  page,
  request,
}) => {
  const { warnings } = await getPosts(request, demo.from, demo.to);
  const byMatch = new Map<string, number>();
  for (const w of warnings) {
    const k = w.fixtureId ? `${w.seriesId}:${w.fixtureId}` : w.seriesId;
    byMatch.set(k, (byMatch.get(k) ?? 0) + 1);
  }
  expect(byMatch.size).toBeLessThan(warnings.length); // at least one match has two issues

  await openPosts(page, demo.from);
  await page.getByRole('button', { name: `Show what to check (${warnings.length})` }).click();
  const groups = page.locator('#rp-checklist').getByTestId('rp-warn-group');
  await expect(groups).toHaveCount(byMatch.size);
  for (let i = 0; i < byMatch.size; i++) {
    // Exactly one thing to do per entry: a link, a button or a hint.
    await expect(groups.nth(i).locator('.rp-warn-act > *')).toHaveCount(1);
  }

  // Harlequins v African Warriors: not confirmed AND no scorecard, one entry, review wins.
  const qf2 = groups.filter({ hasText: 'Harlequins v African Warriors' });
  await expect(qf2).toHaveCount(1);
  await expect(qf2.locator('.rp-warn-issues > li')).toHaveCount(2);
  await expect(qf2.getByRole('link', { name: 'Review result' })).toHaveCount(1);
  await expect(qf2.getByRole('button', { name: 'Refresh from Medicoach' })).toHaveCount(0);
  // A match whose only issue is a missing scorecard offers the refresh.
  const f12 = groups.filter({ hasText: 'Chatsworth United v Delta' });
  await expect(f12.locator('.rp-warn-issues > li')).toHaveCount(1);
  await expect(f12.getByRole('button', { name: 'Refresh from Medicoach' })).toHaveCount(1);
});

test('a changed slide that is hidden: the note, its Show button, and the gold alert dot', async ({
  page,
  request,
}) => {
  await openPosts(page, demo.from);
  await download(page, await zipButton(page, 6));
  await expect(page.getByText(/Watching for changes until/)).toBeVisible();
  // After the download the admin hides Group 1's results, which is about to change.
  await tile(page, 'Results · Group 1')
    .getByRole('button', { name: /^Hide / })
    .click();
  await expect(page.getByText('1 hidden')).toBeVisible();

  await setClock(request, sast(demo.monday, '10:00'));
  await publishResult(request, G1, 'f12', {
    homeScore: '64/9 (20)',
    awayScore: '68/1 (5.2)',
    winner: 'away',
    summary: 'Delta won by 9 wickets',
  });
  expect((await syncNow(request)).resultPosts).toMatchObject({ changed: 1 });
  await page.reload();
  await expect(page.getByText('Union office / Results posts')).toBeVisible();

  // The alert dot: the real gold (#F5C451), named for screen readers.
  const dot = navItem(page).getByRole('img', { name: 'Results posts changed' });
  await expect(dot).toHaveCount(1);
  await expect(dot).toHaveClass(/\bni-dot\b.*\balert\b/);
  await expect(dot).toHaveCSS('background-color', 'rgb(245, 196, 81)');

  const banner = page.getByRole('region', { name: 'Changes since the last download' });
  const note = banner.locator('.rp-change-hidden');
  await expect(note).toContainText('1 changed slide is hidden — show it to include it');
  const g1 = tile(page, 'Results · Group 1');
  await expect(g1.getByText('Hidden', { exact: true })).toBeVisible();
  await expect(g1.getByText('Changed', { exact: true })).toBeVisible();
  await note.getByRole('button', { name: 'Show' }).click();
  await expect(note).toHaveCount(0);
  await expect(g1.locator('[data-rp-slide]')).toBeVisible();
  await expect(page.getByText('1 hidden')).toHaveCount(0);
  await expect
    .poll(async () => (await getPosts(request, demo.from, demo.to)).edits?.overrides ?? {})
    .toEqual({});
});

test('the caption: copied whole, within 2,200 characters, and no union name twice', async ({
  page,
  context,
  request,
  browserName,
}) => {
  if (browserName === 'chromium')
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const org = await unionName(request);
  await openPosts(page, demo.from);
  await zipButton(page, 6);
  const panel = page.getByRole('region', { name: 'Caption' });
  const box = panel.getByRole('textbox', { name: 'Caption' });
  await expect(box).toHaveAttribute('readonly', '');
  const text = await box.inputValue();
  const n = [...text].length;
  expect(n).toBeGreaterThan(0);
  expect(n).toBeLessThanOrEqual(2200);
  await expect(panel.getByText(`${n.toLocaleString('en-US')} / 2,200 characters`)).toBeVisible();

  // The account name sits above the caption in a feed: the caption must not repeat it.
  expect(text.split('\n')[0]).toMatch(/^Weekend round-up, Sat \d+ – Sun \d+ \w{3} 🏏$/);
  expect(text).not.toContain(org);
  expect(text).toContain('#');

  await panel.getByRole('button', { name: 'Copy caption' }).click();
  await expect(toast(page, 'Caption copied')).toBeVisible();
  if (browserName === 'chromium')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);

  // In the feed preview the name shows once, then the caption.
  await page.getByRole('button', { name: 'Preview as a post' }).click();
  const feed = page.getByRole('dialog').getByTestId('rp-feed-caption');
  await expect(feed).toHaveText(new RegExp(`^${org} Weekend round-up, `));
});

test('the phone preview: only visible slides; arrows, keys and a swipe move it; Esc closes it', async ({
  page,
}) => {
  await openPosts(page, demo.from);
  await zipButton(page, 6);
  await page.getByRole('button', { name: 'Hide Top performances' }).click();
  await expect(page.getByText('1 hidden')).toBeVisible();
  // Opened from the keyboard: focus going back to the opener is for keyboard users, and Safari
  // never focuses a button on a mouse click (so a click leaves nothing to go back to).
  const open = page.getByRole('button', { name: 'Preview as a post' });
  await open.focus();
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('dialog');
  const carousel = dialog.locator('[aria-roledescription="carousel"]');
  const count = dialog.locator('.rp-feed-count');
  await expect(count).toHaveText('1/5');
  await expect(dialog.locator('[aria-roledescription="slide"]')).toHaveCount(5);
  await expect(dialog.locator('.rp-feed-dots > span')).toHaveCount(5);
  await expect(dialog.locator('.rp-feed-dots > span.on')).toHaveCount(1);
  // Slide 2 is Group 1's results (Top performances is hidden).
  await expect(dialog.getByRole('button', { name: 'Previous slide' })).toHaveCount(0);

  await dialog.getByRole('button', { name: 'Next slide' }).click();
  await expect(count).toHaveText('2/5');
  await expect(dialog.getByRole('group', { name: '2 of 5' })).toContainText('Group 1');

  await carousel.focus();
  await page.keyboard.press('ArrowRight');
  await expect(count).toHaveText('3/5');
  await page.keyboard.press('ArrowLeft');
  await expect(count).toHaveText('2/5');

  // A pointer swipe to the left moves on one slide.
  const box = (await dialog.locator('.rp-feed-viewport').boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.75, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.25, y, { steps: 6 });
  await page.mouse.up();
  await expect(count).toHaveText('3/5');

  // To the end: no Next arrow on the last slide.
  await carousel.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(count).toHaveText('5/5');
  await expect(dialog.getByRole('button', { name: 'Next slide' })).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(open).toBeFocused();
});

test('the posts request times out: the plain message after one try (20 s), Try again recovers', async ({
  page,
}) => {
  let mode: 'hang' | 'ok' = 'hang';
  const held: Route[] = [];
  let tries = 0;
  await page.route(POSTS_GET, (route) => {
    if (mode === 'ok') return route.fallback();
    // Never answered: the page's own 20-second timeout gives up on it.
    tries++;
    held.push(route);
  });
  // The page's timers on a fake clock, so the 20 s pass without waiting for them.
  await page.clock.install();
  await openPosts(page, demo.from);
  await expect.poll(() => tries).toBe(1);
  // Paused just ahead of the page's now (pausing at a moment already gone is refused).
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 500);
  const error = page.getByRole('alert').filter({
    hasText: 'Smart Club took too long to answer. Check your connection and try again.',
  });

  // Still waiting a little before 20 s ...
  await page.clock.runFor(17_000);
  await expect(error).toHaveCount(0);
  // ... and the message just after.
  await page.clock.runFor(4_000);
  await expect(error).toBeVisible();
  // One attempt: another 25 s brings no second request (a retry would time out at 40 s).
  await page.clock.runFor(25_000);
  expect(tries).toBe(1);
  await expect(error).toBeVisible();
  await expect(page.getByText('Could not load this weekend’s results')).toHaveCount(0);

  await page.clock.resume();
  mode = 'ok';
  await error.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('status').filter({ hasText: /^Ready/ })).toBeVisible();
  await zipButton(page, 6);
  expect(tries).toBe(1);
  for (const r of held) await r.abort().catch(() => {});
});

test('a single PNG is not recorded; with changes waiting it says to download all changed slides', async ({
  page,
  request,
}) => {
  const png = (p: Page) =>
    tile(p, 'Results · Group 1').getByRole('button', { name: /^Download PNG/ });

  // One slide on a weekend never downloaded: the file, but no watch.
  await openPosts(page, demo.from);
  await zipButton(page, 6);
  const one = await download(page, png(page));
  expect(one.suggestedFilename()).toMatch(/_premier-results-group-1\.png$/);
  await expect(page.getByText(/Once you download, we’ll watch for changes until/)).toBeVisible();
  expect(await watchOf(request, demo.from)).toBeNull();

  // The full set is recorded; then medicoach corrects Delta's score (67/1 → 68/1).
  await download(page, await zipButton(page, 6));
  await expect(page.getByText(/Watching for changes until/)).toBeVisible();
  await setClock(request, sast(demo.monday, '10:00'));
  await publishResult(request, G1, 'f12', {
    homeScore: '64/9 (20)',
    awayScore: '68/1 (5.2)',
    winner: 'away',
    summary: 'Delta won by 9 wickets',
  });
  expect((await syncNow(request)).counts.resultsStored).toBe(1);
  await page.reload();
  const alert = page.getByRole('region', { name: 'Changes since the last download' });
  await expect(alert).toBeVisible();
  const pending = (await watchOf(request, demo.from))?.pendingChanges;

  // One changed slide downloaded on its own: the alert stays, with the note saying why.
  await zipButton(page, 6);
  await download(page, png(page));
  await expect(
    page.getByRole('status').filter({
      hasText: 'Downloaded one slide. Download all changed slides to clear this alert.',
    }),
  ).toBeVisible();
  await expect(alert).toBeVisible();
  expect((await watchOf(request, demo.from))?.pendingChanges).toEqual(pending);
});

test('Refresh from Medicoach sends the weekend and says what it did', async ({ page, request }) => {
  await openPosts(page, demo.from);
  await zipButton(page, 6);
  // A slower medicoach, so the "pulling" line can be seen.
  await stubDelay(request, { changesMs: 1_500 });
  const sent = page.waitForRequest(
    (r) => r.url().includes('/integrations/medicoach/sync-now') && r.method() === 'POST',
  );
  await page.getByRole('button', { name: 'Refresh from Medicoach' }).first().click();
  expect((await sent).postDataJSON()).toEqual({ from: demo.from, to: demo.to });
  await expect(
    page.getByRole('status').filter({
      hasText:
        'Pulling the latest results from Medicoach (this also sends any pending updates)… up to 30 seconds',
    }),
  ).toBeVisible();
  await expect(
    page.getByRole('status').filter({
      hasText:
        'This weekend’s scorecards were fetched first. Any still missing can take a few more minutes.',
    }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(toast(page, 'Refreshed from Medicoach')).toBeVisible();
});

/** Width and height from a PNG's IHDR chunk. */
function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  expect([...bytes.slice(0, 8)]).toEqual(sig);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}

/**
 * The artboard's opaque background is drawn: the left margin (no cards there) has no
 * transparent pixel. WebKit's first paint of a slide's SVG comes out transparent (white in a
 * viewer), which a size check alone doesn't catch. Decoded in the page, so no image library.
 */
async function backgroundDrawn(page: Page, png: Uint8Array): Promise<boolean> {
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(4, 300, 36, 600).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return false;
    return true;
  }, Buffer.from(png).toString('base64'));
}

/** Download every visible slide as one ZIP on `page`; check each PNG; no SecurityError. */
async function fullZipOnPhone(page: Page, from: string): Promise<void> {
  const securityErrors: string[] = [];
  page.on('console', (m) => {
    if (/SecurityError/.test(m.text())) securityErrors.push(m.text());
  });
  page.on('pageerror', (e) => {
    if (/SecurityError/.test(String(e))) securityErrors.push(String(e));
  });
  await openPostsSignedIn(page, from);
  const d = await download(page, await zipButton(page, 6));
  expect(d.suggestedFilename()).toMatch(/_results-posts\.zip$/);
  const files = unzipSync(new Uint8Array(await readFile((await d.path())!)));
  const names = Object.keys(files).sort();
  expect(names).toHaveLength(6);
  expect(names.map((x) => x.split('_')[1])).toEqual(['01', '02', '03', '04', '05', '06']);
  for (const name of names) {
    expect(name).toMatch(/\.png$/);
    expect(pngSize(files[name]!), name).toEqual({ width: 1080, height: 1080 });
    expect(await backgroundDrawn(page, files[name]!), `${name}: background drawn`).toBe(true);
  }
  await expect(page.getByText(/Watching for changes until/)).toBeVisible();
  expect(securityErrors).toEqual([]);
}

test('a full ZIP on a phone (Chromium at 390 px, then WebKit as an iPhone): 1080 × 1080 PNGs', async ({
  browser,
  request,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-390', 'the phone project runs this one');
  test.setTimeout(180_000);
  const identity = JSON.parse(Buffer.from(adminAuthHeader(), 'base64').toString('utf8')) as object;
  const base = testInfo.project.use.baseURL;

  // This project's own device: Chromium, 390 px, touch, 3× scale.
  const u = testInfo.project.use;
  const phone = await browser.newContext({
    baseURL: base,
    viewport: u.viewport,
    deviceScaleFactor: u.deviceScaleFactor,
    isMobile: u.isMobile,
    hasTouch: u.hasTouch,
    acceptDownloads: true,
  });
  await phone.addInitScript(
    (id) => localStorage.setItem('smartclub.devAuth', JSON.stringify(id)),
    identity,
  );
  try {
    await fullZipOnPhone(await phone.newPage(), demo.from);
  } finally {
    await phone.close();
  }

  // WebKit with iPhone 13 emulation (390 px wide), from a fresh weekend.
  demo = await resetAll(request);
  await setClock(request, sast(demo.monday, '09:00'));
  const safari = await webkit.launch();
  try {
    const iphone = await safari.newContext({
      ...devices['iPhone 13'],
      baseURL: base,
      acceptDownloads: true,
    });
    expect(devices['iPhone 13'].viewport.width).toBe(390);
    await iphone.addInitScript(
      (id) => localStorage.setItem('smartclub.devAuth', JSON.stringify(id)),
      identity,
    );
    await fullZipOnPhone(await iphone.newPage(), demo.from);
  } finally {
    await safari.close();
  }
});
