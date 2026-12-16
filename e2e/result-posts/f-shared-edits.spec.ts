import { test, expect, type Page } from '@playwright/test';
import {
  ADMIN_B,
  G1,
  captured,
  contextAs,
  cronRun,
  download,
  getPosts,
  openPosts,
  openPostsSignedIn,
  publishResult,
  resetAll,
  sast,
  setClock,
  setConfirmWait,
  setMyCell,
  setMyName,
  setTemplateStatus,
  syncNow,
  tile,
  watchOf,
  zipButton,
  type Demo,
} from './harness';

/**
 * F. Several people on one weekend: slide edits shared between two admins (and a 409 when both
 * edit the same slide), the display name in the banners and the alerts' greeting, a platform
 * operator who downloaded being alerted, and a confirmation whose inline check runs out of time
 * handing its alert to the cron. Each test starts from a fresh demo weekend with the clock at
 * Monday 09:00 SAST (inside the notice window).
 */
let demo: Demo;

test.beforeEach(async ({ request }) => {
  demo = await resetAll(request);
  await setClock(request, sast(demo.monday, '09:00'));
});

test.afterEach(async ({ request }) => {
  await setClock(request, null);
  await setTemplateStatus(request, null);
  await setConfirmWait(request, null);
});

/** f12 (Chatsworth United v Delta) re-scored: Delta 68/1, not 67/1. */
const correctDelta = (request: Parameters<typeof publishResult>[0]) =>
  publishResult(request, G1, 'f12', {
    homeScore: '64/9 (20)',
    awayScore: '68/1 (5.2)',
    winner: 'away',
    summary: 'Delta won by 9 wickets',
  });

const editPanel = (page: Page) => page.getByRole('group', { name: /^Edit text — / });

test('admin A hides a slide and edits a headline; admin B reloads and sees both, and who did it', async ({
  page,
  browser,
  request,
}, testInfo) => {
  await setMyName(request, 'Alex Example');
  const contextB = await contextAs(browser, testInfo, ADMIN_B);
  try {
    const pageB = await contextB.newPage();
    await openPostsSignedIn(pageB, demo.from);
    await zipButton(pageB, 6);
    await expect(pageB.getByTestId('rp-last-edited')).toHaveCount(0);

    // Admin A: hide Top performances, retitle Group 1's results.
    await openPosts(page, demo.from);
    await zipButton(page, 6);
    await page.getByRole('button', { name: 'Hide Top performances' }).click();
    await expect(page.getByText('1 hidden')).toBeVisible();
    await tile(page, 'Results · Group 1').getByRole('button', { name: 'Edit text' }).click();
    await editPanel(page).getByLabel('Headline').fill('Saturday at Kingsmead');
    await editPanel(page).getByRole('button', { name: 'Done' }).click();
    // Both saved on the server, by A.
    await expect
      .poll(async () => (await getPosts(request, demo.from, demo.to)).edits?.overrides)
      .toEqual({
        'performances:all:all:1': { hidden: true },
        'results:premier:group-1:1': { title: 'Saturday at Kingsmead' },
      });
    await expect(page.getByTestId('rp-last-edited')).toHaveText(
      /^Last edited by Alex Example (at \d\d:\d\d|on \w{3} \d+ \w{3}, \d\d:\d\d)$/,
    );

    // Admin B reloads: the same slides, and A's name.
    await pageB.reload();
    await expect(pageB.getByText('Union office / Results posts')).toBeVisible();
    await zipButton(pageB, 5);
    await expect(pageB.getByText('1 hidden')).toBeVisible();
    await expect(
      tile(pageB, 'Top performances').getByRole('button', { name: 'Show' }),
    ).toBeVisible();
    const g1 = tile(pageB, 'Results · Group 1');
    await expect(g1.locator('figcaption strong')).toHaveText('02 · Saturday at Kingsmead');
    await expect(g1.locator('[data-rp-slide]')).toContainText('Saturday at Kingsmead');
    await expect(pageB.getByTestId('rp-last-edited')).toHaveText(
      /^Last edited by Alex Example (at \d\d:\d\d|on \w{3} \d+ \w{3}, \d\d:\d\d)$/,
    );
  } finally {
    await contextB.close();
  }
});

test('two admins edit the same slide: the second gets 409 and sees the first one’s version', async ({
  page,
  browser,
  request,
}, testInfo) => {
  await setMyName(request, 'Alex Example');
  const contextB = await contextAs(browser, testInfo, ADMIN_B);
  try {
    // Both open the weekend before either edits (both hold rev 0).
    await openPosts(page, demo.from);
    await zipButton(page, 6);
    const pageB = await contextB.newPage();
    await openPostsSignedIn(pageB, demo.from);
    await zipButton(pageB, 6);

    // A retitles Group 1 and it is saved.
    await tile(page, 'Results · Group 1').getByRole('button', { name: 'Edit text' }).click();
    await editPanel(page).getByLabel('Headline').fill('Saturday at Kingsmead');
    await editPanel(page).getByRole('button', { name: 'Done' }).click();
    await expect.poll(async () => (await getPosts(request, demo.from, demo.to)).edits?.rev).toBe(1);

    // B, still on rev 0, retitles the same slide: refused, and A's version is shown.
    const conflict = pageB.waitForResponse(
      (r) => r.url().includes('/admin/result-posts/edits') && r.request().method() === 'PUT',
    );
    await tile(pageB, 'Results · Group 1').getByRole('button', { name: 'Edit text' }).click();
    await editPanel(pageB).getByLabel('Headline').fill('Sunday at Chatsworth');
    await editPanel(pageB).getByRole('button', { name: 'Done' }).click();
    const res = await conflict;
    expect(res.status()).toBe(409);
    expect(((await res.json()) as { code?: string }).code).toBe('rp-edit-conflict');
    await expect(
      pageB
        .getByRole('alert')
        .filter({ hasText: 'Someone else changed this slide just now — showing their version.' }),
    ).toBeVisible();
    const g1 = tile(pageB, 'Results · Group 1');
    await expect(g1.locator('figcaption strong')).toHaveText('03 · Saturday at Kingsmead');
    await expect(g1.locator('[data-rp-slide]')).toContainText('Saturday at Kingsmead');
    await expect(g1.locator('[data-rp-slide]')).not.toContainText('Sunday at Chatsworth');
    await expect(editPanel(pageB)).toHaveCount(0);
    await expect(pageB.getByTestId('rp-last-edited')).toHaveText(/^Last edited by Alex Example/);

    // The server kept A's edit only.
    const edits = (await getPosts(request, demo.from, demo.to)).edits!;
    expect(edits.overrides).toEqual({
      'results:premier:group-1:1': { title: 'Saturday at Kingsmead' },
    });
    expect(edits.rev).toBe(1);
  } finally {
    await contextB.close();
  }
});

test('a display name: set on the page, named in the change banner, and the alerts say "Hi Alex"', async ({
  page,
  request,
}) => {
  await setTemplateStatus(request, 'registered');
  await setMyCell(request, '082 123 4567');
  await openPosts(page, demo.from);

  const name = page.getByRole('group', { name: 'Your name' });
  await name.getByLabel('Your name (shown to other admins and in alerts)').fill('Alex Example');
  await name.getByRole('button', { name: 'Save' }).click();
  await expect(name.getByText('Other admins see you as')).toBeVisible();
  await expect(name.locator('.rp-cell-num')).toHaveText('Alex Example');

  await download(page, await zipButton(page, 6));
  await expect(page.getByText(/Watching for changes until/)).toBeVisible();

  await setClock(request, sast(demo.monday, '10:00'));
  await correctDelta(request);
  expect((await syncNow(request)).resultPosts).toMatchObject({ changed: 1, notified: 1 });

  await page.reload();
  const banner = page.getByRole('region', { name: 'Changes since the last download' });
  await expect(banner.locator('.rp-change-head')).toHaveText(
    /^Changed since Alex Example downloaded these on Mon \d+ \w+, 09:00 — \d+ changes?$/,
  );

  const sent = await captured();
  const mail = sent.find((c) => c.channel === 'email');
  const wa = sent.find((c) => c.channel === 'whatsapp');
  expect(mail?.text).toMatch(/^Hi Alex,/);
  expect(wa).toMatchObject({ template: 'result_posts_changed_v1', to: '27821234567' });
  expect(wa!.params![0]).toBe('Alex');

  // Remove brings the field back.
  await page
    .getByRole('group', { name: 'Your name' })
    .getByRole('button', { name: 'Remove' })
    .click();
  await expect(
    page
      .getByRole('group', { name: 'Your name' })
      .getByLabel('Your name (shown to other admins and in alerts)'),
  ).toBeVisible();
});

test('a platform operator who downloaded is alerted when the data changes', async ({
  page,
  request,
}) => {
  // The dev sign-in's operator: the platform membership (and admin of the union for the console).
  await page.goto('/');
  const role = page.locator('select.field-select').first();
  await expect(role).toBeVisible();
  await role.selectOption('operator');
  await page.getByRole('button', { name: 'Enter as operator' }).click();
  await expect(page).toHaveURL(/\/platform/);
  await page.goto(`/admin/result_posts?from=${demo.from}`);
  await expect(page.getByText('Union office / Results posts')).toBeVisible();
  await download(page, await zipButton(page, 6));
  await expect(page.getByText(/Watching for changes until/)).toBeVisible();

  await setClock(request, sast(demo.monday, '10:00'));
  await correctDelta(request);
  expect((await syncNow(request)).resultPosts).toMatchObject({ changed: 1, notified: 1 });

  const mails = (await captured()).filter((c) => c.channel === 'email');
  expect(mails).toHaveLength(1);
  expect(mails[0].to).toBe('operator@platform.local');
  expect(mails[0].text).toMatch(/67\/1 → 68\/1/);
  const log = (await watchOf(request, demo.from))!.notices ?? [];
  expect(log).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ sub: 'dev-operator', channel: 'email', status: 'sent' }),
    ]),
  );
  expect(log.filter((n) => n.reason === 'not-admin')).toEqual([]);
});

test('a confirmation whose inline check runs out of time: no alert from it, the cron sends one', async ({
  page,
  request,
}) => {
  await openPosts(page, demo.from);
  await download(page, await zipButton(page, 6));
  await expect(page.getByText(/Watching for changes until/)).toBeVisible();
  await setConfirmWait(request, 0);

  await page.getByRole('button', { name: /Show what to check/ }).click();
  await page
    .locator('#rp-checklist')
    .getByTestId('rp-warn-group')
    .filter({ hasText: 'UKZN v African Warriors' })
    .getByRole('link', { name: 'Review result' })
    .click();
  const confirm = page.getByRole('button', {
    name: 'Confirm the result of UKZN v African Warriors',
  });
  await expect(confirm).toBeFocused();
  const confirmed = page.waitForResponse(
    (r) => /\/fixtures\/f11\/result\/confirm$/.test(r.url()) && r.request().method() === 'POST',
  );
  await confirm.click();
  expect((await confirmed).ok()).toBe(true);
  await expect(page.getByText(/✓ Confirmed by/).first()).toBeVisible();

  // Nothing was sent inline: the weekend is flagged for the cron, its notice log is empty.
  const watch = await watchOf(request, demo.from);
  expect(watch!.checkDue).toBeTruthy();
  expect(watch!.notices ?? []).toEqual([]);
  expect(await captured()).toEqual([]);

  // The cron run checks the flagged weekend and sends the alert.
  const [run] = await cronRun(request);
  expect(run.resultPosts).toMatchObject({ checked: 1, changed: 1, notified: 1 });
  const mails = await captured();
  expect(mails).toHaveLength(1);
  expect(mails[0]).toMatchObject({ channel: 'email', to: 'admin@dolphins.local' });
  expect(mails[0].text).toMatch(/UKZN v African Warriors: result now confirmed by the office/);
  expect((await watchOf(request, demo.from))!.checkDue).toBeFalsy();
});
