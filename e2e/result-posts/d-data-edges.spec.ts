import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { API_BASE, RUN } from '../helpers';
import {
  G1,
  addDays,
  admin,
  download,
  getPosts,
  openPosts,
  publishResult,
  resetAll,
  syncNow,
  tile,
  zipButton,
  zipNames,
  type Demo,
} from './harness';

/**
 * D. Data edge cases as the page draws them. The demo weekend already has a scorecard-less
 * result (TBC lines), innings named differently from the fixture's sides, and a knockout; a
 * second "edge" weekend, six weeks earlier, is built here through the real API (series) and the
 * real sync (results from the stub): a played EMCU match (no bonus, so no BP column), a no
 * result, an abandoned match, one still awaiting its result, and an unmapped series (the
 * "Other" section) with a very long team name.
 */
let demo: Demo;
const EMCU = `e2e-rp-emcu-${RUN}`;
const OTHER = `e2e-rp-other-${RUN}`;
const LONG_NAME = 'Hollywoodbets Chatsworth Sporting Club Veterans Second Eleven Invitational XI';

test.beforeAll(async ({ request }) => {
  demo = await resetAll(request);
});

async function createSeries(
  request: APIRequestContext,
  body: Record<string, unknown>,
): Promise<void> {
  const res = await request.post(`${API_BASE}/series`, { headers: admin(), data: body });
  expect(res.ok(), `POST /series → ${res.status()} ${await res.text()}`).toBeTruthy();
  let version = ((await res.json()) as { version: number }).version;
  for (const patch of [{ approved: true }, { released: true }]) {
    const p = await request.patch(`${API_BASE}/series/${body.id}`, {
      headers: admin(),
      data: { ...patch, version },
    });
    expect(p.ok(), `PATCH series → ${p.status()} ${await p.text()}`).toBeTruthy();
    version = ((await p.json()) as { version: number }).version;
  }
}

/** The edge weekend: built once per project run (reset by the next spec's resetAll). */
async function seedEdgeWeekend(request: APIRequestContext, sat: string) {
  const sun = addDays(sat, 1);
  const sides = [
    { teamId: 'ukzn', clubId: 'ukzn', name: 'UKZN' },
    { teamId: 'crusaders', clubId: 'crusaders', name: 'Crusaders' },
    { teamId: 'clares', clubId: 'clares', name: 'Clares' },
    { teamId: 'chatsworth', clubId: 'chatsworth', name: 'Chatsworth' },
  ];
  const fx = (id: string, date: string, home: string, away: string) => ({
    id,
    round: 1,
    date,
    time: '10:00',
    home,
    away,
    venueName: `Edge Oval ${id}`,
  });
  await createSeries(request, {
    id: EMCU,
    name: `EMCU edge ${RUN}`,
    startDate: sat,
    leagueKey: 'emcuD1',
    seriesType: 'T20 · 20 overs',
    maxOvers: 20,
    teams: sides.map((s) => s.teamId),
    participants: sides,
    fixtures: [
      fx('x1', sat, 'ukzn', 'crusaders'),
      fx('x2', sat, 'clares', 'chatsworth'),
      fx('x3', sun, 'ukzn', 'clares'),
      fx('x4', sun, 'crusaders', 'chatsworth'),
    ],
  });
  await createSeries(request, {
    id: OTHER,
    name: `Friendly edge ${RUN}`,
    startDate: sat,
    seriesType: 'T20 · 20 overs',
    maxOvers: 20,
    teams: ['ukzn', 'chatsworth'],
    participants: [
      { teamId: 'ukzn', clubId: 'ukzn', name: 'UKZN' },
      { teamId: 'chatsworth', clubId: 'chatsworth', name: LONG_NAME },
    ],
    fixtures: [fx('o1', sun, 'chatsworth', 'ukzn')],
  });
  // Results arrive through the sync: x4 has none yet ("awaiting").
  await publishResult(request, EMCU, 'x1', {
    homeScore: '150/6 (20)',
    awayScore: '120/9 (20)',
    winner: 'home',
    summary: 'UKZN won by 30 runs',
  });
  await publishResult(request, EMCU, 'x2', {
    homeScore: null,
    awayScore: null,
    winner: 'none',
    method: 'no-result',
    noResult: true,
    summary: 'No result',
  });
  await publishResult(request, EMCU, 'x3', {
    homeScore: '45/2 (6)',
    awayScore: null,
    winner: 'none',
    method: 'abandoned',
    noResult: true,
    summary: 'Match abandoned',
  });
  await publishResult(request, OTHER, 'o1', {
    homeScore: '201/3 (20)',
    awayScore: '150/8 (20)',
    winner: 'home',
    summary: `${LONG_NAME} won by 51 runs`,
  });
  const s = await syncNow(request);
  expect(s.counts.resultsStored).toBe(4);
}

/** Every element of `selector` inside `scope` fits its box (no horizontal overflow). */
async function overflowing(scope: ReturnType<Page['getByTestId']>, selector: string) {
  return scope
    .locator(selector)
    .evaluateAll((els) =>
      els
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => `${el.className}: ${el.textContent}`),
    );
}

test('an empty weekend shows the EmptyState and no gallery', async ({ page }) => {
  const far = addDays(demo.from, 7 * 104);
  await openPosts(page, far);
  await expect(
    page.getByText(/^(No matches were scheduled this weekend|No results for this weekend yet)$/),
  ).toBeVisible();
  await expect(page.getByTestId('rp-tile')).toHaveCount(0);
  await expect(page.getByText('The posts appear here once results are in.')).toBeVisible();
});

test('the demo weekend: TBC without a scorecard, innings matched by score, a knockout without a log, BP column', async ({
  page,
}) => {
  await openPosts(page, demo.from);
  await zipButton(page, 6);
  const g1 = tile(page, 'Results · Group 1');

  // Chatsworth United v Delta has no scorecard yet: every BAT/BOWL line says TBC.
  const noCard = g1.getByTestId('rp-card').filter({ hasText: 'Chatsworth United' });
  await expect(noCard.getByText('TBC', { exact: true })).toHaveCount(4);
  // The scorer's device called them "HMCC 1st XI" / "Umzinto Cricket Club": matched by score.
  const named = g1.getByTestId('rp-card').filter({ hasText: 'Hillary/Malvern' });
  await expect(named.getByTestId('rp-side').filter({ hasText: 'Hillary/Malvern' })).toContainText(
    'Liam Carver 78',
  );
  await expect(named.getByTestId('rp-side').filter({ hasText: 'Umzinto' })).toContainText(
    /Dean Govender 42|Musa Cele 42/,
  );
  await expect(named.getByText('TBC', { exact: true })).toHaveCount(0);

  // The cup is a knockout: a results slide, never a log.
  await expect(tile(page, 'Results · T20 Cup')).toHaveCount(1);
  const logs = page.getByTestId('rp-tile').filter({ has: page.getByTestId('rp-log') });
  await expect(logs).toHaveCount(1);
  await expect(logs.getByTestId('rp-log')).toHaveCount(2); // Group 1 and Group 2 only
  await expect(logs).not.toContainText('T20 Cup');
  // Premier has the run-rate bonus: the BP column is there.
  await expect(logs.getByTestId('rp-log').first().locator('.hd')).toContainText('BP');
});

test('the edge weekend: awaiting, no result and abandoned cards, Other section, no BP, a long name that fits', async ({
  page,
  request,
}) => {
  const sat = addDays(demo.from, -42);
  await seedEdgeWeekend(request, sat);
  const posts = await getPosts(request, sat, addDays(sat, 1));
  expect(posts.warnings.some((w) => w.code === 'unmapped-league')).toBe(true);

  await openPosts(page, sat);
  const card = (text: string) => page.getByTestId('rp-card').filter({ hasText: text });
  const x2 = card('Clares').filter({ hasText: 'Chatsworth' }).filter({ hasText: 'No result' });
  await expect(x2).toHaveCount(1);
  await expect(x2.getByText(/BAT|BOWL/)).toHaveCount(0);
  const x3 = card('Abandoned');
  await expect(x3).toHaveCount(1);
  await expect(x3).toContainText('UKZN');
  await expect(x3.getByText(/BAT|BOWL/)).toHaveCount(0);
  await expect(card('Result to come')).toHaveCount(1);
  await expect(card('Result to come')).toContainText('Crusaders');

  // The unmapped series is posted under "Other".
  const other = page
    .getByTestId('rp-tile')
    .filter({ hasText: 'Other' })
    .filter({ has: page.getByTestId('rp-card') });
  await expect(other).toHaveCount(1);

  // EMCU has no bonus: its log has no BP column.
  const emcuLog = page
    .getByTestId('rp-tile')
    .filter({ has: page.getByTestId('rp-log') })
    .getByTestId('rp-log')
    .filter({ hasText: 'UKZN' })
    .first();
  await expect(emcuLog.locator('.hd')).not.toContainText('BP');
  await expect(emcuLog.locator('.hd')).toContainText('NRR');

  // A very long team name is cut with an ellipsis inside its row; nothing spills out.
  const long = other.getByTestId('rp-card').filter({ hasText: 'Hollywoodbets Chatsworth' });
  await expect(long).toHaveCount(1);
  expect(await overflowing(long, '.t')).toEqual([]);
  expect(await overflowing(other, '.res')).toEqual([]);
  const box = await long.boundingBox();
  const score = await long
    .locator('.t')
    .filter({ hasText: 'Hollywoodbets' })
    .locator('.sc')
    .boundingBox();
  expect(box && score).toBeTruthy();
  expect(score!.x + score!.width).toBeLessThanOrEqual(box!.x + box!.width + 1);
});

test('hiding a slide renumbers the footers and the downloaded files', async ({ page }) => {
  await openPosts(page, demo.from);
  await zipButton(page, 6);
  const footer = (caption: string) => tile(page, caption).locator('.ft .pg');
  await expect(footer('Results · Group 1')).toHaveText('03 / 06');

  await page.getByRole('button', { name: 'Hide Top performances' }).click();
  await expect(footer('Results · Group 1')).toHaveText('02 / 05');
  await expect(page.getByText('1 hidden')).toBeVisible();
  const names = await zipNames(await download(page, await zipButton(page, 5)));
  expect(names).toHaveLength(5);
  expect(names.map((n) => n.split('_')[1])).toEqual(['01', '02', '03', '04', '05']);
  expect(names.some((n) => n.includes('top-performances'))).toBe(false);
  expect(names.find((n) => n.includes('premier-results-group-1'))).toMatch(/_02_/);

  // Hidden slides are shared (kept on the server): Show puts it back for the next test too.
  await tile(page, 'Top performances').getByRole('button', { name: 'Show' }).click();
  await expect(footer('Results · Group 1')).toHaveText('03 / 06');
  await expect
    .poll(async () => (await getPosts(page.request, demo.from, demo.to)).edits?.overrides ?? {})
    .toEqual({});
});

test('an edited headline survives a sync that changes the data', async ({ page, request }) => {
  await openPosts(page, demo.from);
  await zipButton(page, 6);
  const g1 = tile(page, 'Results · Group 1');
  await g1.getByRole('button', { name: 'Edit text' }).click();
  const panel = page.getByRole('group', { name: /^Edit text — / });
  await panel.getByLabel('Headline').fill('Saturday at Kingsmead');
  await panel.getByRole('button', { name: 'Done' }).click();
  await expect(g1.locator('[data-rp-slide]')).toContainText('Saturday at Kingsmead');

  // Medicoach corrects Delta's score; the admin refreshes from the page.
  await publishResult(request, G1, 'f12', {
    homeScore: '64/9 (20)',
    awayScore: '68/1 (5.2)',
    winner: 'away',
    summary: 'Delta won by 9 wickets',
  });
  await page.getByRole('button', { name: 'Refresh from Medicoach' }).first().click();
  await expect(
    page.getByRole('status').filter({
      hasText:
        'This weekend’s scorecards were fetched first. Any still missing can take a few more minutes.',
    }),
  ).toBeVisible();
  await expect(
    page.getByText(/Results changed since you opened this — preview updated \(1 match\)/),
  ).toBeVisible();
  const card = g1.getByTestId('rp-card').filter({ hasText: 'Delta' });
  await expect(card).toContainText('68/1');
  await expect(g1.locator('[data-rp-slide]')).toContainText('Saturday at Kingsmead');
  await expect(g1.getByRole('figure').or(g1).locator('figcaption')).toContainText(
    'Saturday at Kingsmead',
  );

  // And after a reload (a shared edit on the server, keyed by the stable slide id).
  await page.reload();
  await expect(tile(page, 'Results · Group 1').locator('[data-rp-slide]')).toContainText(
    'Saturday at Kingsmead',
  );
});
