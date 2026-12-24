import { test, expect, type Locator, type Page, type TestInfo } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { verifySignature } from '../packages/api/src/medicoach-sync-contract';
import {
  API_BASE,
  TENANT,
  RUN,
  adminAuthHeader,
  apiHeaders,
  operatorAuth,
  setReportNoticeWindow,
  signInAsAdmin,
  STUB_PORT,
} from './helpers';
import { approveAndRelease, createSeries, fixture, ground } from './fixtures-helpers';

/**
 * The fixtures hub "⋯" menu on the LAST row of a list. The lists (`ul.fh-results`,
 * `ul.fh-lines`, the All fixtures table) clip with overflow:hidden for their rounded corners,
 * so the menu used to be cut off there ("Remove" unreachable) and opening it scrolled the
 * clipped list. The menu is now portaled and fixed-positioned: every item must be on screen,
 * unobscured and clickable, and opening it must not move the card — on a desktop window and at phone width (390px).
 *
 * Results only arrive through the medicoach puller, so the spec serves two results from the
 * same signed stub the match-week spec uses and turns `medicoachSync` on (restored after).
 */

const SYNC_SECRET = 'e2e-medicoach-sync-secret';

let stub: Server;
let changes: unknown = null;
let priorFeatures: Record<string, boolean> | undefined;
let priorIntegrations: unknown;
let seriesName = '';

const admin = () => apiHeaders(adminAuthHeader());
const operator = () => apiHeaders(operatorAuth());
/** A calendar day in SAST (UTC+2), `offset` days from today. */
const sastDay = (offset: number) =>
  new Date(Date.now() + 2 * 3600 * 1000 + offset * 86_400_000).toISOString().slice(0, 10);
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function startStub(): Promise<void> {
  stub = createServer((req, res) => {
    const check = verifySignature({
      secret: SYNC_SECRET,
      method: req.method ?? 'GET',
      pathAndQuery: req.url ?? '',
      body: '',
      timestampHeader: req.headers['x-sync-timestamp'] as string | undefined,
      signatureHeader: req.headers['x-sync-signature'] as string | undefined,
    });
    if (!check.ok) {
      res.writeHead(401).end('{"error":"bad signature"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(changes));
  });
  return new Promise((resolve) => stub.listen(STUB_PORT, '127.0.0.1', () => resolve()));
}

function resultsPage(seriesId: string, fixtureIds: string[], date: string) {
  const recordedAt = new Date().toISOString();
  return {
    version: 1,
    tenant: TENANT,
    nextCursor: recordedAt,
    hasMore: false,
    fixtures: fixtureIds.map((id) => ({
      ref: `smartclub:${TENANT}:fixture:${seriesId}:${id}`,
      syncStamp: recordedAt,
      schedule: {
        scheduledTime: `${date}T09:00:00+02:00`,
        timeTbc: false,
        dateTbc: false,
        venue: null,
        postponed: false,
        cancelled: false,
        changedAt: '2026-09-01T00:00:00.000Z',
      },
      teams: { homeRef: null, awayRef: null },
      result: {
        homeScore: '180/4',
        awayScore: '150/8',
        summary: 'Home won by 30 runs',
        winner: 'home',
        method: 'normal',
        noResult: false,
        source: 'manual',
        recordedAt,
        scoringSide: null,
        captainRef: null,
        medicoachMatchUrl: null,
      },
      resultClearedAt: null,
    })),
  };
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ request }) => {
  // Pinned closed: the result pull must not fire the match-day captain's report pass here.
  await setReportNoticeWindow(request, 'closed');
  await startStub();
  const cfg = await request.get(`${API_BASE}/platform/tenants/${TENANT}`, { headers: operator() });
  expect(cfg.ok()).toBeTruthy();
  const body = (await cfg.json()) as { features?: Record<string, boolean>; integrations?: unknown };
  priorFeatures = body.features ?? {};
  priorIntegrations = body.integrations ?? {};
  const put = await request.put(`${API_BASE}/platform/tenants/${TENANT}`, {
    headers: operator(),
    data: {
      features: { ...priorFeatures, medicoachSync: true },
      integrations: { medicoach: { goLiveDate: sastDay(-30) } },
    },
  });
  expect(put.ok(), `enable sync → ${put.status()} ${await put.text()}`).toBeTruthy();

  // Two results to confirm (played yesterday) and a fixture in the week the hub opens on.
  const played = sastDay(-1);
  const today = sastDay(0);
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
  // WeekView: Mon/Tue show the weekend just played.
  const monday = addDays(today, -((dow + 6) % 7) - (dow === 1 || dow === 2 ? 7 : 0));
  seriesName = `E2E Menu clip ${RUN}`;
  const s = await createSeries(request, {
    name: seriesName,
    fixtures: [
      fixture({ id: 'f1', date: played, time: '10:00', home: 'phoenix', away: 'verulam' }),
      fixture({ id: 'f2', date: played, time: '14:00', home: 'harlequins', away: 'spartan' }),
      fixture({ id: 'f3', date: addDays(monday, 6), time: '16:00', home: 'ukzn', away: 'clares' }),
    ].map((f) => ({ ...f, venueOverride: ground('menuClip') })),
  });
  await approveAndRelease(request, s.id);
  changes = resultsPage(s.id, ['f1', 'f2'], played);
  const sync = await request.post(`${API_BASE}/integrations/medicoach/sync-now`, {
    headers: admin(),
  });
  expect(sync.ok(), `sync-now → ${sync.status()} ${await sync.text()}`).toBeTruthy();
  const summary = (await sync.json()) as { status: string; counts: { resultsStored: number } };
  test.skip(
    summary.status === 'dry-run',
    'the running stack has no MEDICOACH_SYNC_URL/SECRET (reused without the config env)',
  );
  expect(summary.counts.resultsStored).toBe(2);
});

test.afterAll(async ({ request }) => {
  await setReportNoticeWindow(request, 'real');
  await new Promise<void>((r) => stub.close(() => r()));
  if (!priorFeatures) return;
  await request.put(`${API_BASE}/platform/tenants/${TENANT}`, {
    headers: operator(),
    data: { features: priorFeatures, integrations: priorIntegrations },
  });
});

test.beforeEach(async ({ page }) => {
  await signInAsAdmin(page);
});

/**
 * Put `card` at the bottom of the window, open its "⋯", and check the menu's LAST item is
 * fully on screen, is what the pointer actually hits, and clicks through (Remove → Keep it).
 */
async function lastItemReachable(page: Page, card: Locator, shot: string, testInfo: TestInfo) {
  const more = card.getByRole('button', { name: /^More for / });
  // Let the page settle before measuring. Late-loading data still grows the list after the
  // first scroll (the All fixtures table was seen growing ~190px), which pushed a tall last
  // row back past the bottom edge. That bites on Tuesdays: the spec's "this week" fixture
  // then falls on the Sunday BEFORE the results' Monday, so a (taller) result row sorts last
  // in the All fixtures table. So scroll on EVERY poll, not once, and measure only once a
  // scroll moves nothing.
  let prev = '';
  await expect
    .poll(
      async () => {
        await card.evaluate((el) => el.scrollIntoView({ block: 'end' }));
        // Sub-pixel rounding can leave "⋯" a fraction past the edge; Playwright's click would
        // then scroll it in, which is not the menu's doing.
        await more.scrollIntoViewIfNeeded();
        const now = JSON.stringify([await card.boundingBox(), await scrollOffsets(card)]);
        const same = now === prev;
        prev = now;
        return same;
      },
      { intervals: [300] },
    )
    .toBe(true);
  const before = await scrollOffsets(card);
  await more.click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath(`${shot}.png`) });

  // Opening it scrolled nothing — not the clipping list, not the page — so the card's teams
  // and score line stay put.
  expect(await scrollOffsets(card)).toEqual(before);
  // Its teams (and score, on a result card) are still on screen.
  await expect(card.locator('.fh-teams')).toBeInViewport({ ratio: 1 });

  const last = menu.getByRole('menuitem').last();
  await expect(last).toHaveText(/^Remove /);
  await expect(last).toBeInViewport({ ratio: 1 });
  const hit = await last.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!top && el.contains(top);
  });
  expect(hit, 'nothing covers the last menu item').toBe(true);

  await last.click();
  const dialog = page.getByRole('dialog', { name: /remove this fixture/i });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Keep it' }).click();
  await expect(dialog).toHaveCount(0);
}

/** scrollTop/scrollLeft of the card and every ancestor, and the window's scroll. */
const scrollOffsets = (card: Locator) =>
  card.evaluate((el) => {
    const out: number[] = [window.scrollX, window.scrollY];
    for (let n: Element | null = el; n; n = n.parentElement) out.push(n.scrollTop, n.scrollLeft);
    return out;
  });

async function lastResultCard(page: Page) {
  await page.goto('/admin/fixtures?tab=results');
  await page.getByPlaceholder('Search a team, ground or series').fill(seriesName);
  const cards = page
    .getByRole('region', { name: 'Results to confirm' })
    .locator('ul.fh-results > li');
  await expect(cards).toHaveCount(2);
  return cards.last();
}

async function lastWeekLine(page: Page) {
  await page.goto('/admin/fixtures');
  await expect(page.getByRole('tab', { name: /This week/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.locator('li.fh-line', { hasText: 'UKZN' }).first()).toBeVisible();
  // The last line of the last day group, whatever else the shared demo DB put in the week.
  return page.locator('section.fh-day').last().locator('ul.fh-lines > li').last();
}

async function lastTableRow(page: Page) {
  await page.goto('/admin/fixtures?tab=fixtures');
  await page.getByRole('searchbox', { name: 'Search fixtures' }).fill(seriesName);
  const rows = page.getByRole('table', { name: 'Fixtures' }).locator('tbody > tr');
  await expect(rows).toHaveCount(3);
  return rows.last();
}

test.describe('desktop', () => {
  test('Results: the last card’s ⋯ menu is whole and clickable', async ({ page }, testInfo) => {
    await lastItemReachable(page, await lastResultCard(page), 'results-desktop', testInfo);
  });

  test('This week: the last line’s ⋯ menu is whole and clickable', async ({ page }, testInfo) => {
    await lastItemReachable(page, await lastWeekLine(page), 'week-desktop', testInfo);
  });

  test('All fixtures: the last row’s ⋯ menu is whole and clickable', async ({ page }, testInfo) => {
    await lastItemReachable(page, await lastTableRow(page), 'all-desktop', testInfo);
  });
});

test.describe('phone width (390px)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('Results: the last card’s ⋯ menu is whole and clickable', async ({ page }, testInfo) => {
    await lastItemReachable(page, await lastResultCard(page), 'results-mobile', testInfo);
  });

  test('This week: the last line’s ⋯ menu is whole and clickable', async ({ page }, testInfo) => {
    await lastItemReachable(page, await lastWeekLine(page), 'week-mobile', testInfo);
  });

  test('All fixtures: the last row’s ⋯ menu is whole and clickable', async ({ page }, testInfo) => {
    await lastItemReachable(page, await lastTableRow(page), 'all-mobile', testInfo);
  });
});
