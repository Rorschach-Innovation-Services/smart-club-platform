import { test, expect, type Page } from '@playwright/test';
import { testPrefill, balancedTestDraft } from '../../src/result-correction/test-prefill';
import {
  G1,
  captured,
  download,
  fixtureRef,
  getPosts,
  openPosts,
  resetAll,
  sast,
  setClock,
  stub,
  syncNow,
  tile,
  watchOf,
  zipButton,
  type Demo,
} from './harness';

/**
 * I. A result correction (contract §9, ADR 0027) after the weekend's posts were downloaded.
 * The admin downloads the demo weekend, then corrects the live-scored UKZN v African Warriors
 * through the Results tab's "Correct result" dialog. The stub medicoach answers the §9 POST
 * and puts the corrected result on its changes feed, as medicoach's own confirm does; "Sync
 * now" pulls it back, and the results-posts check after the pull marks the weekend changed
 * and sends the downloader the change alert.
 *
 * Chromium only: the dialog's own flows are covered in ../result-correction.e2e.ts, and the
 * alert loop on every browser in a-alert-loop.spec.ts. This spec checks that the two meet.
 */
let demo: Demo;
const MATCH = 'UKZN v African Warriors';
const LIVE_REV = 5;

test.beforeEach(async ({ request }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', 'one browser is enough for the hand-off');
  demo = await resetAll(request);
  await setClock(request, sast(demo.monday, '09:00'));
});

test.afterEach(async ({ request }) => {
  await setClock(request, null);
});

/** The Results tab's dialog for the match, opened from "Results to confirm". */
async function openCorrection(page: Page) {
  await page.goto('/admin/fixtures?tab=results');
  await page.getByPlaceholder('Search a team, ground or series').fill('UKZN');
  const toConfirm = page.getByRole('region', { name: 'Results to confirm' });
  await expect(toConfirm.getByText('UKZN won by 60 runs')).toBeVisible();
  await toConfirm.getByRole('button', { name: `More for ${MATCH}` }).click();
  await page.getByRole('menuitem', { name: 'Correct result' }).click();
  return page.getByRole('dialog', { name: new RegExp(`Correct result · ${MATCH}`) });
}

test('a correction after the download: the sync brings it back, the posts show it changed and the alert goes out', async ({
  page,
  request,
}) => {
  const ref = fixtureRef(G1, 'f11');
  const f11 = (
    demo.series.find((s) => s.id === G1)!.fixtures as Array<{ id: string; date: string }>
  ).find((f) => f.id === 'f11')!;
  await stub(request, 'PUT', '/__stub/correction', {
    ref,
    prefill: testPrefill({
      externalRef: ref,
      fixture: {
        date: f11.date,
        homeName: 'UKZN',
        awayName: 'African Warriors',
        competitionName: 'Premier League',
      },
      sides: { us: 'UKZN', them: 'African Warriors' },
      scoringSide: 'home',
      // Scored ball by ball: the correction supersedes the live book.
      origin: 'live',
      liveRev: LIVE_REV,
      draft: balancedTestDraft(9),
      currentResult: { summary: 'UKZN won by 60 runs', winner: 'home', method: 'normal' },
    }),
    result: {
      homeScore: '31/1 (2)',
      awayScore: '20/2 (2)',
      winner: 'home',
      method: 'normal',
      summary: 'UKZN won by 11 runs',
    },
  });

  // 1. Download the weekend: the watch starts.
  await openPosts(page, demo.from);
  await download(page, await zipButton(page, 6));
  await expect(page.getByText(/Watching for changes until/)).toBeVisible();
  expect((await getPosts(request, demo.from, demo.to)).sinceDownload?.changes ?? []).toEqual([]);

  // 2. Correct the result in the Results tab.
  const dialog = await openCorrection(page);
  await expect(
    dialog.getByText('Scored ball by ball — confirming replaces the live book.'),
  ).toBeVisible();
  await dialog
    .getByRole('navigation', { name: 'Scorecard steps' })
    .getByRole('button', { name: /^1st innings/ })
    .click();
  await dialog.getByTestId('rc-block-total-0').getByLabel('Runs').fill('31');
  await expect(dialog.getByTestId('rc-hero-result')).toHaveText('UKZN won by 11 runs');
  await dialog.getByRole('button', { name: 'Review correction' }).click();
  const review = dialog.getByTestId('rc-review');
  await expect(review).toContainText('Was: UKZN won by 60 runs');
  await review.getByLabel('Your name (shown in Medicoach’s records)').fill('E2E Office Admin');
  await review.getByRole('button', { name: 'Confirm correction' }).click();
  await expect(page.getByText('Result corrected — UKZN won by 11 runs')).toBeVisible();

  const posts = (await stub(request, 'GET', '/__stub/corrections')) as Array<{
    ref: string;
    body: { liveRev?: number; tenant?: string };
  }>;
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ ref, body: { liveRev: LIVE_REV } });
  // Nothing has been pulled yet: no alert before the corrected result is in smart club.
  expect(await captured()).toHaveLength(0);

  // 3. An hour later the sync pulls the corrected result; the check after the pull alerts.
  await setClock(request, sast(demo.monday, '10:00'));
  const summary = await syncNow(request);
  expect(summary.status).toBe('ok');
  expect(summary.counts.resultsStored).toBe(1);
  expect(summary.resultPosts).toMatchObject({ checked: 1, changed: 1, notified: 1, held: 0 });

  // The posts: the change listed, Group 1 tagged Changed.
  const after = await getPosts(request, demo.from, demo.to);
  expect(after.sinceDownload?.changes.map((c) => c.text).join('\n')).toMatch(/UKZN/);
  await page.goto(`/admin/result_posts?from=${demo.from}`);
  const alert = page.getByRole('region', { name: 'Changes since the last download' });
  await expect(alert).toBeVisible();
  await expect(tile(page, 'Results · Group 1').getByText('Changed', { exact: true })).toBeVisible();

  // The alert: one email to the admin who downloaded, logged on the watch.
  const mails = await captured();
  expect(mails).toHaveLength(1);
  expect(mails[0]).toMatchObject({ channel: 'email', to: 'admin@dolphins.local' });
  expect(mails[0].text).toContain(`/admin/result_posts?from=${demo.from}`);
  const log = (await watchOf(request, demo.from))!.notices ?? [];
  expect(log.filter((n) => n.channel === 'email')).toEqual([
    expect.objectContaining({ status: 'sent' }),
  ]);

  // Sync now again: nothing new from medicoach, nothing new sent.
  const again = await syncNow(request);
  expect(again.counts.resultsStored).toBe(0);
  expect(await captured()).toHaveLength(1);
});
