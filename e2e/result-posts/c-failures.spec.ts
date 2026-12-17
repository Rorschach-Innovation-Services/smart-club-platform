import { test, expect, type Page } from '@playwright/test';
import { API_BASE, apiHeaders, operatorAuth, repAuthHeader, TENANT } from '../helpers';
import {
  admin,
  download,
  failChanges,
  getPosts,
  navItem,
  openPosts,
  resetAll,
  sast,
  setClock,
  tile,
  watchOf,
  zipButton,
  type Demo,
} from './harness';

/**
 * C. Failure modes in the browser: the posts API failing or timing out on load, medicoach
 * answering "Sync now" with an error, a PNG that can't be drawn, a download that can't be
 * recorded, the feature switched off under an open page, a club rep at the admin address, no
 * template, and a bad cell number. Each starts from a fresh demo weekend.
 */
let demo: Demo;

test.beforeEach(async ({ request }) => {
  demo = await resetAll(request);
  await setClock(request, sast(demo.monday, '09:00'));
});

test.afterEach(async ({ request }) => {
  await failChanges(request, null);
  await setClock(request, null);
});

const POSTS_GET = /\/admin\/result-posts\?/;
const toast = (page: Page, text: string | RegExp) =>
  page.locator('.toast').filter({ hasText: text });

test('the posts API answers 500: an error with Try again, and Try again loads the weekend', async ({
  page,
}) => {
  await page.route(POSTS_GET, (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }),
  );
  await openPosts(page, demo.from);
  const error = page
    .getByRole('alert')
    .filter({ hasText: 'Could not load this weekend’s results' });
  await expect(error).toBeVisible();
  await page.unroute(POSTS_GET);
  await error.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('status').filter({ hasText: /^Ready/ })).toBeVisible();
  await zipButton(page, 6);
});

test('the posts API times out (gateway 504, then a dropped connection): Try again recovers', async ({
  page,
}) => {
  let mode: 'gateway' | 'drop' | 'ok' = 'gateway';
  let dropped = 0;
  await page.route(POSTS_GET, (route) => {
    if (mode === 'gateway')
      return route.fulfill({
        status: 504,
        contentType: 'application/json',
        body: '{"message":"Endpoint request timed out"}',
      });
    if (mode === 'drop') {
      dropped++;
      return route.abort('timedout');
    }
    return route.fallback();
  });
  await openPosts(page, demo.from);
  const error = page
    .getByRole('alert')
    .filter({ hasText: 'Could not load this weekend’s results' });
  await expect(error).toBeVisible();

  mode = 'drop';
  await error.getByRole('button', { name: 'Try again' }).click();
  // The refetch and its one retry both drop; the error stays.
  await expect.poll(() => dropped).toBe(2);
  await expect(error).toBeVisible();
  await expect(page.getByText('Union office / Results posts')).toBeVisible(); // no crash

  mode = 'ok';
  await error.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('status').filter({ hasText: /^Ready/ })).toBeVisible();
  await zipButton(page, 6);
});

for (const status of [502, 409]) {
  test(`medicoach answers Sync now with ${status}: a plain message, no crash, data unchanged`, async ({
    page,
    request,
  }) => {
    const before = await getPosts(request, demo.from, demo.to);
    await failChanges(request, status);
    await openPosts(page, demo.from);
    await zipButton(page, 6);
    await page.getByRole('button', { name: 'Refresh from Medicoach' }).first().click();
    const message =
      status === 502
        ? /Medicoach couldn’t be reached: medicoach had a server error \(HTTP 502\)/
        : /Medicoach couldn’t be reached: medicoach refused the request \(HTTP 409\)/;
    await expect(page.getByRole('alert').filter({ hasText: message })).toBeVisible();
    await expect(page.getByTestId('rp-tile')).toHaveCount(6);
    await expect(page.getByRole('status').filter({ hasText: /^Ready/ })).toBeVisible();
    const after = await getPosts(request, demo.from, demo.to);
    expect(after.slides).toEqual(before.slides);
    expect(after.warnings).toEqual(before.warnings);
  });
}

test('a slide image fails to load: the PNG is not made, a toast says why, nothing is recorded', async ({
  page,
  request,
}) => {
  await page.route('**/result-posts/dolphins-pipeline/castle@2x.png', (route) => route.abort());
  await openPosts(page, demo.from);
  const btn = await zipButton(page, 6);
  let downloaded = false;
  page.on('download', () => (downloaded = true));
  await btn.click();
  await expect(toast(page, /Could not make the images: Image failed to load/)).toBeVisible();
  expect(downloaded).toBe(false);
  expect(await watchOf(request, demo.from)).toBeNull();
  await expect(page.getByText(/Once you download, we’ll watch for changes until/)).toBeVisible();
});

test('the download record fails: the file still downloads and a quiet warning shows', async ({
  page,
  request,
}) => {
  await page.route('**/admin/result-posts/downloads', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }),
  );
  await openPosts(page, demo.from);
  // Only a full set (the ZIP) is recorded, so that is what has to fail to record.
  const d = await download(page, await zipButton(page, 6));
  expect(d.suggestedFilename()).toMatch(/\.zip$/);
  await expect(
    page.getByText(
      'Downloaded, but we couldn’t record it — change alerts may not work for this weekend.',
    ),
  ).toBeVisible();
  expect(await watchOf(request, demo.from)).toBeNull();
});

test('the operator switches the feature off mid-session: a plain message, then no nav item', async ({
  page,
  request,
}) => {
  await openPosts(page, demo.from);
  await zipButton(page, 6);
  await expect(navItem(page)).toHaveCount(1);

  const cfg = await request.get(`${API_BASE}/platform/tenants/${TENANT}`, {
    headers: apiHeaders(operatorAuth()),
  });
  const features = ((await cfg.json()) as { features?: Record<string, boolean> }).features ?? {};
  const off = await request.put(`${API_BASE}/platform/tenants/${TENANT}`, {
    headers: apiHeaders(operatorAuth()),
    data: { features: { ...features, resultPosts: false } },
  });
  expect(off.ok(), `feature off → ${off.status()} ${await off.text()}`).toBeTruthy();

  // The open page refetches (Refresh from Medicoach) and meets 404 feature_off.
  await page.getByRole('button', { name: 'Refresh from Medicoach' }).first().click();
  await expect(
    page.getByRole('alert').filter({
      hasText: 'Results posts aren’t switched on for your union. Ask your Smart Club contact.',
    }),
  ).toBeVisible();
  await expect(page.getByText('Union office / Results posts')).toBeVisible();

  await page.reload();
  await expect(page.locator('aside.nav .nav-item').first()).toBeAttached();
  await expect(navItem(page)).toHaveCount(0);
  await expect(page.getByText('Union office / Results posts')).toHaveCount(0);
});

test('a club rep: the admin address does not show the page, and the API answers 403', async ({
  page,
  request,
}) => {
  const res = await request.get(`${API_BASE}/admin/result-posts?from=${demo.from}&to=${demo.to}`, {
    headers: apiHeaders(repAuthHeader('ukzn')),
  });
  expect(res.status()).toBe(403);

  await page.goto('/');
  const role = page.locator('select.field-select').first();
  await role.selectOption('rep');
  await page.getByPlaceholder('ukzn, clares').fill('ukzn');
  await page.getByRole('button', { name: 'Enter as rep' }).click();
  await expect(page.locator('aside.nav .nav-item').first()).toBeAttached();
  await page.goto(`/admin/result_posts?from=${demo.from}`);
  await expect(page.locator('aside.nav .nav-item').first()).toBeAttached();
  await expect(page.getByText('Union office / Results posts')).toHaveCount(0);
  await expect(navItem(page)).toHaveCount(0);
});

test('no template configured: the EmptyState, no gallery', async ({ page, request }) => {
  const put = await request.put(`${API_BASE}/platform/tenants/${TENANT}`, {
    headers: apiHeaders(operatorAuth()),
    data: { resultPosts: null },
  });
  expect(put.ok(), `template off → ${put.status()} ${await put.text()}`).toBeTruthy();
  await openPosts(page, demo.from);
  await expect(
    page.getByText('No template configured — ask your Smart Club contact'),
  ).toBeVisible();
  await expect(page.getByTestId('rp-tile')).toHaveCount(0);
});

test('a bad cell number is refused; removing a saved one brings the prompt back', async ({
  page,
}) => {
  await openPosts(page, demo.from);
  const cell = page.getByRole('group', { name: 'WhatsApp alerts' });
  await expect(cell.getByText(/add your cell number/)).toBeVisible();
  await cell.getByLabel('Cell number').fill('12345');
  await cell.getByRole('button', { name: 'Save' }).click();
  await expect(cell.getByRole('alert')).toHaveText(/Enter a South African cell number/);
  await expect(cell.getByLabel('Cell number')).toHaveAttribute('aria-invalid', 'true');

  await cell.getByLabel('Cell number').fill('+27 82 123 4567');
  await cell.getByRole('button', { name: 'Save' }).click();
  await expect(cell.getByText(/WhatsApp alerts go to/)).toBeVisible();
  await cell.getByRole('button', { name: 'Remove' }).click();
  await expect(cell.getByText(/add your cell number/)).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole('group', { name: 'WhatsApp alerts' }).getByText(/add your cell number/),
  ).toBeVisible();
});

test('the admin-only routes refuse a club rep @api', async ({ request }) => {
  const rep = apiHeaders(repAuthHeader('ukzn'));
  for (const [method, path, data] of [
    ['GET', `/admin/result-posts/alerts`, undefined],
    ['POST', `/admin/result-posts/handled`, { from: demo.from }],
    ['POST', `/admin/result-posts/downloads`, { from: demo.from, to: demo.to, fingerprint: {} }],
  ] as const) {
    const res = await request.fetch(`${API_BASE}${path}`, { method, headers: rep, data });
    expect(res.status(), `${method} ${path}`).toBe(403);
  }
  // And an admin's alerts call is fine.
  const ok = await request.get(`${API_BASE}/admin/result-posts/alerts`, { headers: admin() });
  expect(ok.status()).toBe(200);
});
