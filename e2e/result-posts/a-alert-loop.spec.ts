import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  CUP,
  DEMO_TOURNAMENT,
  G1,
  addDays,
  captured,
  cronRun,
  demoMatchId,
  download,
  expectAllSigned,
  navItem,
  openPosts,
  publishResult,
  resetAll,
  sast,
  setClock,
  setStubScorecard,
  setTemplateStatus,
  stubDelay,
  syncNow,
  tile,
  watchOf,
  zipButton,
  zipNames,
  type Demo,
} from './harness';

/**
 * A. The full change-alert loop with the REAL sync: download the demo weekend, let the stub
 * medicoach correct a score and a top batter, "Sync now", and follow the alert everywhere it
 * goes — the nav dot, the banner and Changed tags, one captured email (and WhatsApp once the
 * template is registered and the admin has a cell), Mark as handled, Download changed slides,
 * quiet hours, the 12-hour throttle and the end of the 7-day watch.
 *
 * The API's results-posts clock is pinned (POST /__e2e/clock) so the 07:00–20:00 SAST window
 * and the throttle behave the same whatever the time the suite runs. Serial: each test picks up
 * the state the one before left.
 */
test.describe.configure({ mode: 'serial' });

let demo: Demo;
const day = (n: number) => addDays(demo.monday, n); // Monday + n

test.beforeAll(async ({ request }) => {
  demo = await resetAll(request);
  await setClock(request, sast(day(0), '09:00'));
  // The first tests run before Meta approves the template; the registry now says registered
  // (#39), so pin it pending here. The cell test below switches it to registered.
  await setTemplateStatus(request, 'pending');
});

test.afterAll(async ({ request }) => {
  await setClock(request, null);
  await setTemplateStatus(request, null);
});

/** f12 (Chatsworth United v Delta): Delta's chase, with `runs` for 1 in 5.2 overs. */
const f12Score = (request: APIRequestContext, runs: number) =>
  publishResult(request, G1, 'f12', {
    homeScore: '64/9 (20)',
    awayScore: `${runs}/1 (5.2)`,
    winner: 'away',
    summary: 'Delta won by 9 wickets',
  });

/** The changes region on the page (step 3). */
const changeAlert = (page: Page) =>
  page.getByRole('region', { name: 'Changes since the last download' });

async function reloadPosts(page: Page) {
  await page.reload();
  await expect(page.getByText('Union office / Results posts')).toBeVisible();
}

test('download all, then a corrected score and top batter alert once by email', async ({
  page,
  request,
}) => {
  await openPosts(page, demo.from);
  await expect(page.getByText(/Once you download, we’ll watch for changes until/)).toBeVisible();
  const zip = await download(page, await zipButton(page, 6));
  expect(await zipNames(zip)).toHaveLength(6);
  await expect(page.getByText(/Watching for changes until/)).toBeVisible();
  await expect(navItem(page).locator('.ni-dot.alert')).toHaveCount(0);

  // An hour later medicoach corrects Delta's score (67/1 → 68/1) and re-sends UKZN v African
  // Warriors with a scorecard whose top UKZN batter is now Pranav Singh (61, not Khumalo's 52*).
  await setClock(request, sast(day(0), '10:00'));
  await f12Score(request, 68);
  const f11 = demo.scorecards.find((c) => c.seriesId === G1 && c.fixtureId === 'f11')!;
  const [ukzn, aw] = f11.innings!;
  await setStubScorecard(request, demoMatchId(G1, 'f11'), [
    {
      ...ukzn,
      batters: ukzn.batters.map((b) =>
        b.name === 'Pranav Singh' ? { ...b, runs: 61, ballsFaced: 35 } : b,
      ),
    },
    aw,
  ]);
  await publishResult(request, G1, 'f11', {
    homeScore: '160/3 (20)',
    awayScore: '100/10 (17.1)',
    winner: 'home',
    summary: 'UKZN won by 60 runs',
    medicoachMatchId: demoMatchId(G1, 'f11'),
    medicoachTournamentId: DEMO_TOURNAMENT,
  });

  const summary = await syncNow(request);
  expect(summary.status).toBe('ok');
  expect(summary.counts.resultsStored).toBe(2);
  // The sweep after the pull stores no card: f11's corrected card came with its result (the
  // puller's inline fetch), and f12 has none on medicoach yet.
  expect(summary.scorecards?.stored).toBe(0);
  expect(summary.resultPosts).toMatchObject({ checked: 1, changed: 1, notified: 1, held: 0 });
  await expectAllSigned(request);

  // In the app: the nav dot, the banner with both plain-English lines, the right slides tagged.
  await reloadPosts(page);
  await expect(navItem(page).locator('.ni-dot.alert')).toHaveCount(1);
  const alert = changeAlert(page);
  await expect(alert).toBeVisible();
  await expect(alert.getByRole('listitem').filter({ hasText: /67\/1 → 68\/1/ })).toHaveCount(1);
  await expect(
    alert.getByRole('listitem').filter({ hasText: /top batter.*Pranav Singh 61/i }),
  ).toHaveCount(1);
  await expect(tile(page, 'Results · Group 1').getByText('Changed', { exact: true })).toBeVisible();
  await expect(tile(page, 'Results · Group 2').getByText('Changed', { exact: true })).toHaveCount(
    0,
  );
  await expect(tile(page, 'Results · T20 Cup').getByText('Changed', { exact: true })).toHaveCount(
    0,
  );

  // Exactly one email, to the admin who downloaded, with both lines and the page link.
  const mails = await captured();
  expect(mails).toHaveLength(1);
  expect(mails[0]).toMatchObject({ channel: 'email', to: 'admin@dolphins.local' });
  expect(mails[0].text).toMatch(/67\/1 → 68\/1/);
  expect(mails[0].text).toMatch(/Pranav Singh 61/);
  expect(mails[0].text).toContain(`/admin/result_posts?from=${demo.from}`);
  // WhatsApp: the template isn't approved by Meta yet, so it is skipped and logged as such.
  const log = (await watchOf(request, demo.from))!.notices ?? [];
  expect(log.filter((n) => n.channel === 'whatsapp')).toEqual([
    expect.objectContaining({ status: 'skipped', reason: 'template-pending' }),
  ]);

  // Sync now again: nothing new from medicoach, nothing new sent.
  const again = await syncNow(request);
  expect(again.counts.resultsStored).toBe(0);
  expect(await captured()).toHaveLength(1);

  // Mark as handled clears the banner and the dot.
  await alert.getByRole('button', { name: 'Mark as handled' }).click();
  await expect(changeAlert(page)).toHaveCount(0);
  await expect(navItem(page).locator('.ni-dot.alert')).toHaveCount(0);
  await reloadPosts(page);
  await expect(changeAlert(page)).toHaveCount(0);
  await expect(navItem(page).locator('.ni-dot.alert')).toHaveCount(0);
});

test('a new change after handled alerts again; WhatsApp waits for a cell, then reaches it', async ({
  page,
  request,
}) => {
  // Next day (past the 12-hour throttle), with the template registered for this test.
  await setTemplateStatus(request, 'registered');
  await setClock(request, sast(day(1), '10:30'));
  await f12Score(request, 69);
  expect((await syncNow(request)).resultPosts).toMatchObject({ notified: 1 });
  expect(await captured()).toHaveLength(2);
  let log = (await watchOf(request, demo.from))!.notices ?? [];
  expect(log.filter((n) => n.channel === 'whatsapp').at(-1)).toMatchObject({
    status: 'skipped',
    reason: 'no-cell',
  });

  // On the page: Download changed slides gives exactly the tagged slides, and is a new baseline.
  await openPosts(page, demo.from);
  await expect(navItem(page).locator('.ni-dot.alert')).toHaveCount(1);
  const alert = changeAlert(page);
  await expect(alert.getByRole('listitem').filter({ hasText: /67\/1 → 69\/1/ })).toHaveCount(1);
  const tagged = await page
    .getByTestId('rp-tile')
    .filter({ has: page.getByText('Changed', { exact: true }) })
    .count();
  expect(tagged).toBeGreaterThan(0);
  const btn = alert.getByRole('button', { name: `Download changed slides (${tagged})` });
  await expect(btn).toBeEnabled({ timeout: 30_000 });
  const d = await download(page, btn);
  if (tagged > 1) expect(await zipNames(d)).toHaveLength(tagged);
  else expect(d.suggestedFilename()).toMatch(/\.png$/);
  await expect(changeAlert(page)).toHaveCount(0);
  await expect(navItem(page).locator('.ni-dot.alert')).toHaveCount(0);

  // The admin adds a cell number on the page.
  const cell = page.getByRole('group', { name: 'WhatsApp alerts' });
  await expect(cell.getByText(/add your cell number/)).toBeVisible();
  await cell.getByLabel('Cell number').fill('082 123 4567');
  await cell.getByRole('button', { name: 'Save' }).click();
  await expect(cell.getByText(/WhatsApp alerts go to/)).toBeVisible();

  // The next change reaches the cell by WhatsApp, as well as by email.
  await setClock(request, sast(day(2), '10:30'));
  await f12Score(request, 70);
  expect((await syncNow(request)).resultPosts).toMatchObject({ notified: 1 });
  const all = await captured();
  expect(all.filter((c) => c.channel === 'email')).toHaveLength(3);
  const wa = all.filter((c) => c.channel === 'whatsapp');
  expect(wa).toHaveLength(1);
  // Meta's "to" is the E.164 digits without the plus (notify/e164.ts).
  expect(wa[0]).toMatchObject({ to: '27821234567', template: 'result_posts_changed_v1' });
  expect(wa[0].params?.at(-1)).toContain(`/admin/result_posts?from=${demo.from}`);
  log = (await watchOf(request, demo.from))!.notices ?? [];
  expect(log.filter((n) => n.channel === 'whatsapp').at(-1)).toMatchObject({ status: 'sent' });
});

test('quiet hours: a change at 21:00 is held and sent by the 07:05 run with no new data @api', async ({
  request,
}) => {
  const before = (await captured()).length;
  await setClock(request, sast(day(2), '21:00'));
  await f12Score(request, 71);
  const held = await syncNow(request);
  expect(held.resultPosts).toMatchObject({ changed: 1, notified: 0, held: 1 });
  expect(await captured()).toHaveLength(before);

  await setClock(request, sast(day(3), '07:05'));
  const [run] = await cronRun(request);
  expect(run.counts.resultsStored).toBe(0); // nothing new from medicoach
  expect(run.resultPosts).toMatchObject({ notified: 1 });
  // Email and WhatsApp (to the cell saved above), carrying the held change.
  const sent = (await captured()).slice(before);
  expect(sent.map((c) => c.channel).sort()).toEqual(['email', 'whatsapp']);
  expect(sent.find((c) => c.channel === 'email')!.text).toMatch(/69\/1 → 71\/1/);
});

test('throttle: two changes within 12 hours give one notice, sent when the 12 hours are up @api', async ({
  request,
}) => {
  const before = (await captured()).length;
  // 07:05 sent a notice; 08:00 and 09:00 bring two more changes.
  await setClock(request, sast(day(3), '08:00'));
  await f12Score(request, 72);
  expect((await syncNow(request)).resultPosts).toMatchObject({ notified: 0, held: 1 });
  await setClock(request, sast(day(3), '09:00'));
  await f12Score(request, 73);
  expect((await syncNow(request)).resultPosts).toMatchObject({ notified: 0, held: 1 });
  expect(await captured()).toHaveLength(before);

  // 19:10, twelve hours after 07:05: the cron sends ONE notice with the latest changes.
  await setClock(request, sast(day(3), '19:10'));
  const [run] = await cronRun(request);
  expect(run.resultPosts).toMatchObject({ notified: 1 });
  const sent = (await captured()).slice(before);
  expect(sent.map((c) => c.channel).sort()).toEqual(['email', 'whatsapp']);
  expect(sent.find((c) => c.channel === 'email')!.text).toMatch(/69\/1 → 73\/1/);
});

test('a slow medicoach: Sync now runs out of time, the next cron run checks and alerts @api', async ({
  request,
}) => {
  test.setTimeout(120_000);
  const before = (await captured()).length;
  await setClock(request, sast(day(4), '10:00'));
  // Three re-sent results whose scorecards each take 7.5 s: the inline fetches outlast Sync
  // now's 20-second budget, so the change check is left for the next run (checkDue).
  await stubDelay(request, { scorecardMs: 7_500 });
  for (const [seriesId, fixtureId, home, away, winner, summary] of [
    [G1, 'f10', '194/4 (20)', '131/10 (16.1)', 'home', 'Hillary/Malvern won by 63 runs'],
    [G1, 'f11', '160/3 (20)', '100/10 (17.1)', 'home', 'UKZN won by 60 runs'],
    [CUP, 'qf1', '171/6 (20)', '120/10 (18)', 'home', 'Crusaders won by 51 runs'],
  ] as const) {
    const card = demo.scorecards.find((c) => c.seriesId === seriesId && c.fixtureId === fixtureId)!;
    await setStubScorecard(request, demoMatchId(seriesId, fixtureId), card.innings!);
    await publishResult(request, seriesId, fixtureId, {
      homeScore: home,
      awayScore: away,
      winner,
      summary,
      medicoachMatchId: demoMatchId(seriesId, fixtureId),
      medicoachTournamentId: DEMO_TOURNAMENT,
    });
  }
  const slow = await syncNow(request);
  expect(slow.counts.resultsStored).toBe(3);
  expect(slow.resultPosts).toMatchObject({ checked: 0, deferred: 1, notified: 0 });
  expect((await watchOf(request, demo.from))!.checkDue).toBeTruthy(); // flagged (when)
  expect(await captured()).toHaveLength(before);

  // The cron run has nothing new to pull, but checks the flagged weekend and alerts.
  await stubDelay(request, {});
  const [run] = await cronRun(request);
  expect(run.counts.resultsStored).toBe(0);
  expect(run.resultPosts).toMatchObject({ checked: 1, notified: 1 });
  const sent = (await captured()).slice(before);
  expect(sent.find((c) => c.channel === 'email')!.text).toMatch(
    /Crusaders v UKZN: score 170\/6 → 171\/6/,
  );
  expect((await watchOf(request, demo.from))!.checkDue).toBeFalsy();
});

test('after the 7-day watch the page says Final and nothing is sent', async ({ page, request }) => {
  const before = (await captured()).length;
  await setClock(request, sast(addDays(demo.to, 8), '10:00'));
  await openPosts(page, demo.from);
  await expect(
    page.getByText('Final — no longer watched (7 days after the weekend)'),
  ).toBeVisible();
  await expect(changeAlert(page)).toHaveCount(0);
  await expect(navItem(page).locator('.ni-dot.alert')).toHaveCount(0);

  await f12Score(request, 74);
  const run = await syncNow(request);
  expect(run.counts.resultsStored).toBe(1);
  expect(run.resultPosts).toBeUndefined();
  expect(await captured()).toHaveLength(before);
  await page.reload();
  await expect(page.getByText(/This weekend is final and no longer watched/)).toBeVisible();
});
