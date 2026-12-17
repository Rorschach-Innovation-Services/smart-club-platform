import { test, expect } from '@playwright/test';
import {
  G1,
  captured,
  download,
  getPosts,
  openPosts,
  resetAll,
  sast,
  setClock,
  zipButton,
  type Demo,
} from './harness';

/**
 * B. The confirmation path: the readiness checklist's "Review result" lands on the fixture's
 * row in Fixtures & Venues with its Confirm button focused; confirming there and coming back
 * clears the "not confirmed" warning, and — because the weekend was downloaded — the
 * confirmation runs the change check, which alerts the downloader.
 */
let demo: Demo;

test.beforeEach(async ({ request }) => {
  demo = await resetAll(request);
  await setClock(request, sast(demo.monday, '09:00'));
});

test.afterEach(async ({ request }) => {
  await setClock(request, null);
});

const UNCONFIRMED = 'UKZN v African Warriors';

test('Review result → Confirm (focused) → back: the warning is gone and the downloader is told', async ({
  page,
  request,
}) => {
  const notConfirmed = async () =>
    (await getPosts(request, demo.from, demo.to)).warnings.filter(
      (w) => w.code === 'not-confirmed' && w.seriesId === G1 && w.fixtureId === 'f11',
    );
  expect(await notConfirmed()).toHaveLength(1);
  await openPosts(page, demo.from);
  await download(page, await zipButton(page, 6));
  await expect(page.getByText(/Watching for changes until/)).toBeVisible();

  // The checklist names the unconfirmed result and links to it.
  await page.getByRole('button', { name: /Show what to check/ }).click();
  const checklist = page.locator('#rp-checklist');
  const row = checklist.getByRole('listitem').filter({ hasText: UNCONFIRMED }).filter({
    hasText: 'The office hasn’t confirmed this result.',
  });
  await expect(row).toHaveCount(1);
  await row.getByRole('link', { name: 'Review result' }).click();

  // Fixtures & Venues, on the week holding it, its Confirm button focused.
  await expect(page).toHaveURL(/\/admin\/fixtures/);
  const confirm = page.getByRole('button', { name: `Confirm the result of ${UNCONFIRMED}` });
  await expect(confirm).toBeFocused();
  await confirm.click();
  await expect(page.getByText(/✓ Confirmed by/).first()).toBeVisible();

  // The confirmation re-checked the downloaded weekend and alerted its downloader.
  await expect.poll(async () => (await captured()).length).toBe(1);
  const [mail] = await captured();
  expect(mail).toMatchObject({ channel: 'email', to: 'admin@dolphins.local' });
  expect(mail.text).toMatch(/UKZN v African Warriors: result now confirmed by the office/);

  // Back on the posts: no "not confirmed" warning for it any more; the change is listed.
  await page.goBack();
  await expect(page.getByText('Union office / Results posts')).toBeVisible();
  const toggle = page.getByRole('button', { name: /Show what to check/ });
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(
    page
      .locator('#rp-checklist')
      .getByRole('listitem')
      .filter({ hasText: UNCONFIRMED })
      .filter({ hasText: 'The office hasn’t confirmed this result.' }),
  ).toHaveCount(0);
  await expect(
    page
      .getByRole('region', { name: 'Changes since the last download' })
      .getByText(/UKZN v African Warriors: result now confirmed by the office/),
  ).toBeVisible();
  expect(await notConfirmed()).toEqual([]);
});

test('confirming a weekend nobody downloaded sends nothing', async ({ page }) => {
  await openPosts(page, demo.from);
  await page.getByRole('button', { name: /Show what to check/ }).click();
  await page
    .locator('#rp-checklist')
    .getByRole('listitem')
    .filter({ hasText: UNCONFIRMED })
    .getByRole('link', { name: 'Review result' })
    .first()
    .click();
  const confirm = page.getByRole('button', { name: `Confirm the result of ${UNCONFIRMED}` });
  await expect(confirm).toBeFocused();
  await confirm.click();
  await expect(page.getByText(/✓ Confirmed by/).first()).toBeVisible();
  expect(await captured()).toEqual([]);
});
