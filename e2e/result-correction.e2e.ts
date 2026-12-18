import { test, expect, type APIRequestContext } from '@playwright/test';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { verifySignature } from '../packages/api/src/medicoach-sync-contract';
import { medicoachVerifiedPathAndQuery } from '../packages/api/test/medicoach-mirror';
import { balancedTestDraft, testPrefill } from '../src/result-correction/test-prefill';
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
import { approveAndRelease, createSeries, fixture, getSeries, ground } from './fixtures-helpers';

/**
 * Correct a result from the Results tab (contract §9), end to end against the real local stack.
 *
 * Real medicoach isn't available locally, so the spec stands up the same signed stub the
 * captain's-report and match-week specs use (:4799, MEDICOACH_SYNC_URL/SECRET from
 * playwright.config.ts). It checks the HMAC on every request and implements:
 *   - §1 GET /changes — the result the puller stores ("Sync now");
 *   - §9 GET  …/summary-correction — a canned prefill (a card 9 runs out of balance);
 *   - §9 POST …/summary-correction — records the body, answers a deterministic correction, and
 *     queues the corrected result on /changes so the next sync brings it back. With
 *     `unfinishedBook` set it refuses 409 LIVE_BOOK_UNFINISHED unless the body consents
 *     (`replaceUnfinishedLiveBook: true`);
 *   - §9 POST …/summary-correction/reconcile — `{ applied: false }` (the local stack has no
 *     sync Lambda to sweep, so nothing calls it here).
 * The tenant gets `medicoachSync` on for the spec (restored in afterAll).
 */

const SYNC_SECRET = 'e2e-medicoach-sync-secret';
const LIVE_REV = 5;

let stub: Server;
let changes: unknown = null;
/** Set: medicoach reports its live book is still being scored, last saved at this instant. */
let liveScoringAt: string | null = null;
/** Set: the live book was never finished; a correction must consent to replacing it. */
let unfinishedBook = false;
/** Whether the prefill says so (an older medicoach, or a race, may not). */
let advertiseUnfinished = false;
/** The live-book revision the prefill hands out: one behind makes the POST a REV_CONFLICT. */
let prefillLiveRev = LIVE_REV;
/** Medicoach's current result line in the prefill (as if its card moved on since the sync). */
let prefillCurrentSummary = 'Phoenix CC won by 20 runs';
const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
let priorFeatures: Record<string, boolean> | undefined;
let priorIntegrations: unknown;

const admin = () => apiHeaders(adminAuthHeader());
const operator = () => apiHeaders(operatorAuth());
/** A calendar day in SAST (UTC+2), `offset` days from today. */
const sastDay = (offset: number) =>
  new Date(Date.now() + 2 * 3600 * 1000 + offset * 86_400_000).toISOString().slice(0, 10);

interface StubResult {
  ref: string;
  date: string;
  recordedAt: string;
  homeScore: string;
  awayScore: string;
  winner: 'home' | 'away';
  summary: string;
}

function changesPage(results: StubResult[]) {
  return {
    version: 1,
    tenant: TENANT,
    nextCursor: results.map((r) => r.recordedAt).sort()[results.length - 1],
    hasMore: false,
    fixtures: results.map((r) => ({
      ref: r.ref,
      syncStamp: r.recordedAt,
      schedule: {
        scheduledTime: `${r.date}T09:00:00+02:00`,
        timeTbc: false,
        dateTbc: false,
        venue: null,
        postponed: false,
        cancelled: false,
        changedAt: '2026-09-01T00:00:00.000Z',
      },
      teams: { homeRef: null, awayRef: null },
      result: {
        homeScore: r.homeScore,
        awayScore: r.awayScore,
        summary: r.summary,
        winner: r.winner,
        method: 'normal',
        noResult: false,
        source: 'manual',
        recordedAt: r.recordedAt,
        scoringSide: null,
        captainRef: null,
        medicoachMatchUrl: null,
      },
      resultClearedAt: null,
    })),
  };
}

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => resolve(raw));
  });

const CORRECTION = /^\/integrations\/smartclub\/fixtures\/([^/?]+)\/summary-correction/;

function startStub(): Promise<void> {
  stub = createServer(async (req, res) => {
    const raw = await readBody(req);
    // Verify like DEPLOYED medicoach: API Gateway hands the Lambda a decoded rawPath, so its
    // signedPathAndQuery(c.req.path, …) signs the percent-decoded path plus the raw query.
    const check = verifySignature({
      secret: SYNC_SECRET,
      method: req.method ?? 'GET',
      pathAndQuery: medicoachVerifiedPathAndQuery(req.url ?? ''),
      body: raw,
      timestampHeader: req.headers['x-sync-timestamp'] as string | undefined,
      signatureHeader: req.headers['x-sync-signature'] as string | undefined,
    });
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (!check.ok) return send(401, { error: 'bad signature' });
    if (/\/summary-correction\/reconcile$/.test(req.url ?? ''))
      return send(200, { data: { applied: false } });
    const m = CORRECTION.exec(req.url ?? '');
    if (!m) return send(200, changes);
    const ref = decodeURIComponent(m[1]);
    const date = sastDay(-1);
    if (req.method === 'GET')
      return send(200, {
        data: testPrefill({
          externalRef: ref,
          fixture: { date, homeName: 'Phoenix CC', awayName: 'Verulam CC', competitionName: null },
          window: {
            opensAt: `${sastDay(-2)}T22:00:00.000Z`,
            closesAt: `${sastDay(6)}T22:00:00.000Z`,
            open: true,
          },
          sides: { us: 'Phoenix CC', them: 'Verulam CC' },
          draft: balancedTestDraft(9),
          rev: 3,
          liveRev: prefillLiveRev,
          origin: 'live',
          liveInProgress: liveScoringAt !== null,
          lastBallAt: liveScoringAt,
          liveUnfinished: unfinishedBook && advertiseUnfinished,
          currentResult: { summary: prefillCurrentSummary, winner: 'home', method: 'normal' },
        }),
      });
    const body = JSON.parse(raw) as Record<string, unknown>;
    posts.push({ url: req.url ?? '', body });
    if (liveScoringAt)
      return send(409, {
        error: 'live book in progress',
        code: 'LIVE_BOOK_IN_PROGRESS',
        lastBallAt: liveScoringAt,
      });
    if (unfinishedBook && body.replaceUnfinishedLiveBook !== true)
      return send(409, {
        error: 'live book unfinished',
        code: 'LIVE_BOOK_UNFINISHED',
        lastBallAt: new Date(Date.now() - 5 * 3600_000).toISOString(),
      });
    // A real medicoach refuses a stale live book: echo-check the revision it handed out.
    if (body.liveRev !== LIVE_REV)
      return send(409, {
        error: 'balls since',
        code: 'CRICKET_SUMMARY_REV_CONFLICT',
        rev: 3,
        liveRev: LIVE_REV + 1,
      });
    const recordedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const result = {
      recordedAt,
      homeScore: '31/1 (2)',
      awayScore: '20/2 (2)',
      winner: 'home' as const,
      method: 'normal',
      summary: 'Phoenix CC won by 11 runs',
    };
    // The corrected result is what /changes reports from now on (§9: byte for byte).
    changes = changesPage([{ ref, date, ...result }]);
    return send(200, {
      data: {
        confirmed: body.draft,
        rev: 4,
        resultText: 'Phoenix CC won by 11 runs',
        previousResultText: 'Phoenix CC won by 20 runs',
        result,
        replay: false,
      },
    });
  });
  return new Promise((resolve) => stub.listen(STUB_PORT, '127.0.0.1', () => resolve()));
}

/** Pull whatever the stub's /changes serves; skips when the stack runs sync as a dry run. */
async function syncNow(request: APIRequestContext, expectStored: number) {
  const sync = await request.post(`${API_BASE}/integrations/medicoach/sync-now`, {
    headers: admin(),
  });
  expect(sync.ok(), `sync-now → ${sync.status()} ${await sync.text()}`).toBeTruthy();
  const summary = (await sync.json()) as { status: string; counts: { resultsStored: number } };
  test.skip(
    summary.status === 'dry-run',
    'the running stack has no MEDICOACH_SYNC_URL/SECRET (reused without the config env)',
  );
  expect(summary.counts.resultsStored).toBe(expectStored);
}

/** Delete every series whose name starts with `prefix` (re-run hygiene on a shared demo DB). */
async function deleteSeriesNamed(request: APIRequestContext, prefix: string) {
  const res = await request.get(`${API_BASE}/series`, { headers: admin() });
  for (const s of (await res.json()) as Array<{ id: string; name: string }>)
    if (s.name.startsWith(prefix))
      await request.delete(`${API_BASE}/series/${s.id}`, { headers: admin() });
}

/** A released series of one played fixture, with medicoach's first result pulled in. */
async function seedPlayed(request: APIRequestContext, name: string, date: string) {
  const s = await createSeries(request, {
    name,
    fixtures: [
      fixture({
        id: 'f1',
        date,
        time: '10:00',
        home: 'phoenix',
        away: 'verulam',
        venueOverride: ground('correction'),
      }),
    ],
  });
  await approveAndRelease(request, s.id);
  const ref = `smartclub:${TENANT}:fixture:${s.id}:f1`;
  changes = changesPage([
    {
      ref,
      date,
      recordedAt: new Date(Date.now() - 60_000).toISOString(),
      homeScore: '40/1 (2)',
      awayScore: '20/2 (2)',
      winner: 'home',
      summary: 'Phoenix CC won by 20 runs',
    },
  ]);
  await syncNow(request, 1);
  return s;
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ request }) => {
  // Pinned closed: an evening run must not fire the match-day captain's report pass here.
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
  await deleteSeriesNamed(request, 'E2E Correction ');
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

test('correct a result: fix the totals, review, confirm — medicoach gets the card, the card comes back', async ({
  page,
  request,
}) => {
  const name = `E2E Correction ${RUN}`;
  const s = await seedPlayed(request, name, sastDay(-1));

  await page.goto('/admin/fixtures?tab=results');
  await page.getByPlaceholder('Search a team, ground or series').fill(name);
  const toConfirm = page.getByRole('region', { name: 'Results to confirm' });
  await expect(toConfirm.getByText('Phoenix CC won by 20 runs')).toBeVisible();
  await toConfirm.getByRole('button', { name: 'More for Phoenix CC v Verulam CC' }).click();
  await page.getByRole('menuitem', { name: 'Correct result' }).click();

  const dialog = page.getByRole('dialog', { name: /Correct result · Phoenix CC v Verulam CC/ });
  await expect(
    dialog.getByText('Scored ball by ball — confirming replaces the live book.'),
  ).toBeVisible();
  const summary = dialog.getByTestId('rc-blocker-summary');
  await expect(summary).toContainText('1 thing to fix before confirming');
  const review = dialog.getByRole('button', { name: 'Review correction' });
  await expect(review).toBeDisabled();
  // The header claims no result while the card doesn't add up.
  await expect(dialog.getByTestId('rc-hero-result')).toHaveText('Provisional — 1 thing to fix');

  // Every select edits the card without taking the page down (a crash once lost all input).
  const steps = dialog.getByRole('navigation', { name: 'Scorecard steps' });
  await steps.getByRole('button', { name: /^Result/ }).click();
  const method = dialog.getByLabel('How it was decided');
  for (const v of ['dls', 'run-rate', 'tie', 'no-result', 'abandoned', 'normal']) {
    await method.selectOption(v);
    await expect(method).toHaveValue(v);
  }

  // The 1st innings total is 9 runs more than the card: bring it back to 31.
  await dialog
    .getByRole('navigation', { name: 'Scorecard steps' })
    .getByRole('button', { name: /^1st innings/ })
    .click();
  const runs = dialog.getByTestId('rc-block-total-0').getByLabel('Runs');
  await runs.fill('31');
  const total = dialog.getByTestId('rc-block-total-0');
  await total.getByLabel('How it ended').selectOption('all-out');
  await total.getByLabel('How it ended').selectOption('overs-complete');
  await expect(total.getByLabel('How it ended')).toHaveValue('overs-complete');
  await total.getByLabel(/Wicketkeeper/).selectOption({ label: 'Ben Zulu' });
  await expect(total.getByLabel(/Wicketkeeper/)).toHaveValue('opponent-t2');
  await expect(summary).toHaveText('Balanced — ready to review');
  await expect(dialog.getByTestId('rc-hero-result')).toHaveText('Phoenix CC won by 11 runs');

  await review.click();
  const reviewBar = dialog.getByTestId('rc-review');
  await expect(reviewBar.getByRole('heading', { name: 'Review your correction' })).toBeFocused();
  await expect(reviewBar).toContainText('Was: Phoenix CC won by 20 runs');
  await expect(reviewBar).toContainText('Now: Phoenix CC won by 11 runs');
  // The admin's name is required: medicoach records it as who corrected the result.
  const yourName = reviewBar.getByLabel('Your name (shown in Medicoach’s records)');
  const confirmBtn = reviewBar.getByRole('button', { name: 'Confirm correction' });
  await yourName.fill('');
  await expect(confirmBtn).toBeDisabled();
  await yourName.fill(`  E2E   Office Admin ${RUN} `);
  await expect(confirmBtn).toBeEnabled();
  await confirmBtn.click();

  await expect(page.getByText('Result corrected — Phoenix CC won by 11 runs')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  // At once, before any sync (the local stack has none queued): the card has left "to
  // confirm" and shows the corrected result as the admin's correction.
  await expect(toConfirm.getByText('Phoenix CC won by 20 runs')).toHaveCount(0, {
    timeout: 2_000,
  });
  const confirmed = page.getByRole('region', { name: 'Confirmed results' });
  await confirmed.getByRole('button', { name: 'Show' }).click();
  await expect(confirmed.getByText('Phoenix CC won by 11 runs')).toBeVisible({ timeout: 2_000 });
  await expect(confirmed.getByText(/✓ Corrected by /)).toBeVisible({ timeout: 2_000 });

  // What reached medicoach: the corrected card, the prefill's revisions, one key, the admin.
  expect(posts).toHaveLength(1);
  const ref = `smartclub:${TENANT}:fixture:${s.id}:f1`;
  // The ref travels as a literal path segment: ':' is sent and signed as ':'.
  expect(posts[0].url).toBe(`/integrations/smartclub/fixtures/${ref}/summary-correction`);
  const body = posts[0].body as {
    tenant: string;
    rev: number;
    liveRev: number;
    idempotencyKey: string;
    draft: { innings: Array<{ total: { runs: number } }> };
    actor: { name: string; email: string };
    overwriteScorerDraft?: boolean;
  };
  expect(body).toMatchObject({ tenant: TENANT, rev: 3, liveRev: LIVE_REV });
  expect(body.idempotencyKey).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(body.draft.innings[0].total.runs).toBe(31);
  expect(body.draft.innings[1].total.runs).toBe(20);
  expect(body.actor.email).toMatch(/@/);
  expect(body.actor.name).toBe(`E2E Office Admin ${RUN}`);
  expect(body.overwriteScorerDraft).toBeUndefined();

  // The corrected result comes back through the sync (the local stack has no sync Lambda to
  // queue, so pull it here); the open Results tab polls and shows it without a reload.
  await syncNow(request, 1);
  // Confirmed in the admin's name (their own correction): still out of "to confirm", now as
  // the API holds it, and still marked as a correction.
  await expect(toConfirm.getByText('Phoenix CC won by 20 runs')).toHaveCount(0, {
    timeout: 20_000,
  });
  await expect(confirmed.getByText('Phoenix CC won by 11 runs')).toBeVisible();
  await expect(confirmed.getByText(/✓ Corrected by /)).toBeVisible();
  const fx = (await getSeries(request, s.id)).fixtures[0] as unknown as {
    result?: {
      summary?: string;
      confirmation?: {
        confirmedBy?: string;
        confirmedByLabel?: string;
        corrected?: { at: string };
      } | null;
    };
  };
  expect(fx.result?.summary).toBe('Phoenix CC won by 11 runs');
  // The admin's own correction counts as confirmed by them. This checks only what GET /series
  // returns: `confirmedBy` is an id, not an email, and a display label comes with it. How the
  // row is stored, and what the label resolves to, are covered by the API's tests.
  expect(fx.result?.confirmation?.confirmedBy).toBeTruthy();
  expect(fx.result?.confirmation?.confirmedBy).not.toMatch(/@/);
  expect(fx.result?.confirmation?.confirmedByLabel).toBeTruthy();
  expect(fx.result?.confirmation?.corrected?.at).toBeTruthy();

  // The name is remembered: the next correction prefills it (saved on the profile, read by /me).
  await confirmed.getByRole('button', { name: 'More for Phoenix CC v Verulam CC' }).click();
  await page.getByRole('menuitem', { name: 'Correct result' }).click();
  await expect(dialog.getByTestId('rc-blocker-summary')).toContainText('1 thing to fix');
  await dialog
    .getByRole('navigation', { name: 'Scorecard steps' })
    .getByRole('button', { name: /^1st innings/ })
    .click();
  await dialog.getByTestId('rc-block-total-0').getByLabel('Runs').fill('31');
  await dialog.getByRole('button', { name: 'Review correction' }).click();
  await expect(
    dialog.getByTestId('rc-review').getByLabel('Your name (shown in Medicoach’s records)'),
  ).toHaveValue(`E2E Office Admin ${RUN}`);
  // Leaving with edits asks first, from Cancel as from Escape.
  await dialog.getByRole('button', { name: 'Back to the scorecard' }).click();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog.getByText('Discard your changes?')).toBeVisible();
  await dialog.getByRole('button', { name: 'Discard' }).click();
  await expect(dialog).toHaveCount(0);
});

test('a live book still being scored holds the correction until scoring stops', async ({
  page,
  request,
}) => {
  const name = `E2E Correction live ${RUN}`;
  await seedPlayed(request, name, sastDay(-1));
  liveScoringAt = new Date(Date.now() - 10 * 60_000).toISOString();
  try {
    await page.goto('/admin/fixtures?tab=results');
    await page.getByPlaceholder('Search a team, ground or series').fill(name);
    const toConfirm = page.getByRole('region', { name: 'Results to confirm' });
    await toConfirm.getByRole('button', { name: 'More for Phoenix CC v Verulam CC' }).click();
    await page.getByRole('menuitem', { name: 'Correct result' }).click();
    const dialog = page.getByRole('dialog', { name: /Correct result · Phoenix CC v Verulam CC/ });
    const banner = dialog.getByTestId('rc-live-in-progress');
    await expect(banner).toContainText('Being scored live in Medicoach — last update');
    await expect(banner).toContainText('once scoring has been idle for 2 hours, from');
    await dialog
      .getByRole('navigation', { name: 'Scorecard steps' })
      .getByRole('button', { name: /^1st innings/ })
      .click();
    await dialog.getByTestId('rc-block-total-0').getByLabel('Runs').fill('31');
    await expect(dialog.getByRole('button', { name: 'Review correction' })).toBeDisabled();

    // Scoring stops: "Check again" lifts the hold and keeps the edit.
    liveScoringAt = null;
    await banner.getByRole('button', { name: 'Check again' }).click();
    await expect(dialog.getByTestId('rc-live-in-progress')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Review correction' })).toBeEnabled();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.getByRole('button', { name: 'Discard' }).click();
    await expect(dialog).toHaveCount(0);
  } finally {
    liveScoringAt = null;
  }
});

test('an unfinished live book: the 409 brings up the banner and its checkbox; ticked, the resend carries the consent', async ({
  page,
  request,
}) => {
  const name = `E2E Correction unfinished ${RUN}`;
  await seedPlayed(request, name, sastDay(-1));
  // The prefill does not say so (as if the book went unfinished after it was read): the stub's
  // 409 on the submit is what brings the consent up. The stub only checks that the resend
  // carries `replaceUnfinishedLiveBook: true`; replacing the live book is medicoach's part.
  unfinishedBook = true;
  advertiseUnfinished = false;
  const before = posts.length;
  try {
    await page.goto('/admin/fixtures?tab=results');
    await page.getByPlaceholder('Search a team, ground or series').fill(name);
    const toConfirm = page.getByRole('region', { name: 'Results to confirm' });
    await toConfirm.getByRole('button', { name: 'More for Phoenix CC v Verulam CC' }).click();
    await page.getByRole('menuitem', { name: 'Correct result' }).click();
    const dialog = page.getByRole('dialog', { name: /Correct result · Phoenix CC v Verulam CC/ });
    await expect(dialog.getByTestId('rc-live-unfinished')).toHaveCount(0);
    await dialog
      .getByRole('navigation', { name: 'Scorecard steps' })
      .getByRole('button', { name: /^1st innings/ })
      .click();
    await dialog.getByTestId('rc-block-total-0').getByLabel('Runs').fill('31');
    await dialog.getByRole('button', { name: 'Review correction' }).click();
    await dialog.getByLabel('Your name (shown in Medicoach’s records)').fill('E2E Office Admin');
    await dialog.getByRole('button', { name: 'Confirm correction' }).click();

    // Refused: the banner, the box to tick, and Review held until it is ticked.
    advertiseUnfinished = true;
    const banner = dialog.getByTestId('rc-live-unfinished');
    await expect(banner).toContainText(
      'This match was being scored ball by ball and the scorer never finished it. They may still have unsynced balls on their phone. If they sync later, Medicoach keeps their balls for review, but this correction stays the result.',
    );
    await expect(dialog.getByTestId('rc-error')).toHaveCount(0);
    const review = dialog.getByRole('button', { name: 'Review correction' });
    await expect(review).toBeDisabled();
    await expect(dialog.getByTestId('rc-blocker-summary')).toHaveText(
      'Tick “Replace the unfinished live book” above to continue.',
    );
    // The admin's figures survived the refetch.
    await expect(dialog.getByTestId('rc-hero-result')).toHaveText('Phoenix CC won by 11 runs');
    await banner.getByRole('checkbox', { name: 'Replace the unfinished live book' }).check();
    await expect(review).toBeEnabled();
    await review.click();
    await dialog.getByRole('button', { name: 'Confirm correction' }).click();
    await expect(page.getByText('Result corrected — Phoenix CC won by 11 runs')).toBeVisible();
    await expect(dialog).toHaveCount(0);

    const sent = posts.slice(before).map((p) => p.body.replaceUnfinishedLiveBook);
    expect(sent).toEqual([undefined, true]);
  } finally {
    unfinishedBook = false;
    advertiseUnfinished = false;
  }
});

test('a correction that has not synced back when the Results tab stops polling says so, and Sync now brings it', async ({
  page,
  request,
}) => {
  test.setTimeout(150_000);
  const name = `E2E Correction slow ${RUN}`;
  await seedPlayed(request, name, sastDay(-1));

  await page.goto('/admin/fixtures?tab=results');
  await page.getByPlaceholder('Search a team, ground or series').fill(name);
  const toConfirm = page.getByRole('region', { name: 'Results to confirm' });
  await expect(toConfirm.getByText('Phoenix CC won by 20 runs')).toBeVisible();
  await toConfirm.getByRole('button', { name: 'More for Phoenix CC v Verulam CC' }).click();
  await page.getByRole('menuitem', { name: 'Correct result' }).click();
  const dialog = page.getByRole('dialog', { name: /Correct result · Phoenix CC v Verulam CC/ });
  await dialog
    .getByRole('navigation', { name: 'Scorecard steps' })
    .getByRole('button', { name: /^1st innings/ })
    .click();
  await dialog.getByTestId('rc-block-total-0').getByLabel('Runs').fill('31');
  await dialog.getByRole('button', { name: 'Review correction' }).click();
  await dialog.getByLabel('Your name (shown in Medicoach’s records)').fill('E2E Office Admin');
  await dialog.getByRole('button', { name: 'Confirm correction' }).click();
  await expect(dialog).toHaveCount(0);

  // Nothing pulls the corrected result (the local stack has no sync Lambda): after the 45 s
  // poll the card says it is saved in medicoach, with Sync now.
  const notice = toConfirm.getByTestId('rc-awaiting-sync');
  await expect(notice).toContainText(
    'Saved in Medicoach — Smart Club will show it within a few minutes.',
    { timeout: 70_000 },
  );
  await notice.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByTestId('rc-awaiting-sync')).toHaveCount(0, { timeout: 20_000 });
  const confirmed = page.getByRole('region', { name: 'Confirmed results' });
  await confirmed.getByRole('button', { name: 'Show' }).click();
  await expect(confirmed.getByText('Phoenix CC won by 11 runs')).toBeVisible();
});

test('an 8-day-old fixture offers no correction, and the API refuses one', async ({
  page,
  request,
}) => {
  const name = `E2E Correction old ${RUN}`;
  const s = await seedPlayed(request, name, sastDay(-8));

  await page.goto('/admin/fixtures?tab=results');
  await page.getByPlaceholder('Search a team, ground or series').fill(name);
  const toConfirm = page.getByRole('region', { name: 'Results to confirm' });
  await expect(toConfirm.getByText('Phoenix CC won by 20 runs')).toBeVisible();
  await toConfirm.getByRole('button', { name: 'More for Phoenix CC v Verulam CC' }).click();
  await expect(page.getByRole('menuitem', { name: `Open ${name}` })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Correct result' })).toHaveCount(0);

  const before = posts.length;
  const res = await request.post(`${API_BASE}/series/${s.id}/fixtures/f1/result/correction`, {
    headers: admin(),
    data: {
      draft: balancedTestDraft(0),
      rev: 3,
      liveRev: LIVE_REV,
      idempotencyKey: crypto.randomUUID(),
    },
  });
  expect(res.status()).toBe(409);
  expect(((await res.json()) as { code: string }).code).toBe('correction_window_closed');
  expect(posts.length).toBe(before);
});

test('"Was" is the result smart club holds; a REV_CONFLICT holds Confirm until the latest card is loaded', async ({
  page,
  request,
}) => {
  const name = `E2E Correction conflict ${RUN}`;
  await seedPlayed(request, name, sastDay(-1));
  // Medicoach's card moved on (its line now differs from smart club's), and balls were scored
  // since this prefill: the POST is refused.
  prefillCurrentSummary = 'Match tied';
  prefillLiveRev = LIVE_REV - 1;
  const before = posts.length;
  try {
    await page.goto('/admin/fixtures?tab=results');
    await page.getByPlaceholder('Search a team, ground or series').fill(name);
    const toConfirm = page.getByRole('region', { name: 'Results to confirm' });
    await toConfirm.getByRole('button', { name: 'More for Phoenix CC v Verulam CC' }).click();
    await page.getByRole('menuitem', { name: 'Correct result' }).click();
    const dialog = page.getByRole('dialog', { name: /Correct result · Phoenix CC v Verulam CC/ });
    const steps = dialog.getByRole('navigation', { name: 'Scorecard steps' });
    await steps.getByRole('button', { name: /^1st innings/ }).click();
    await dialog.getByTestId('rc-block-total-0').getByLabel('Runs').fill('31');
    await dialog.getByRole('button', { name: 'Review correction' }).click();
    // "Was": smart club's result, not medicoach's newer line.
    await expect(dialog.getByTestId('rc-was')).toHaveText('Was: Phoenix CC won by 20 runs');
    await dialog.getByLabel('Your name (shown in Medicoach’s records)').fill('E2E Office Admin');
    const confirmBtn = dialog.getByRole('button', { name: 'Confirm correction' });
    await confirmBtn.click();

    await expect(dialog.getByTestId('rc-error')).toContainText(
      'Balls were scored in Medicoach since you opened this.',
    );
    // Sending again can only fail: Confirm is held, and "Keep my changes" keeps it held.
    await expect(confirmBtn).toBeDisabled();
    await dialog.getByRole('button', { name: 'Reload latest' }).click();
    await dialog.getByRole('button', { name: 'Keep my changes' }).click();
    await expect(confirmBtn).toBeDisabled();

    // Reload the latest card: the hold lifts; "Was" is still smart club's result.
    prefillLiveRev = LIVE_REV;
    await dialog.getByRole('button', { name: 'Reload latest' }).click();
    await dialog.getByRole('button', { name: 'Discard and reload' }).click();
    await expect(dialog.getByTestId('rc-error')).toHaveCount(0);
    await steps.getByRole('button', { name: /^1st innings/ }).click();
    await dialog.getByTestId('rc-block-total-0').getByLabel('Runs').fill('31');
    await dialog.getByRole('button', { name: 'Review correction' }).click();
    await expect(dialog.getByTestId('rc-was')).toHaveText('Was: Phoenix CC won by 20 runs');
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();
    await expect(page.getByText('Result corrected — Phoenix CC won by 11 runs')).toBeVisible();
    expect(posts.slice(before).map((p) => p.body.liveRev)).toEqual([LIVE_REV - 1, LIVE_REV]);
  } finally {
    prefillCurrentSummary = 'Phoenix CC won by 20 runs';
    prefillLiveRev = LIVE_REV;
  }
});

test('"Correct result" is in the ⋯ menu on This week and All fixtures too', async ({
  page,
  request,
}) => {
  const name = `E2E Correction tabs ${RUN}`;
  const s = await seedPlayed(request, name, sastDay(-1));

  // This week, landed on the fixture's own week by its deep link.
  await page.goto(`/admin/fixtures?fixture=${encodeURIComponent(`${s.id}:f1`)}`);
  const line = page.locator(`[data-fixture-key="${s.id}:f1"]`);
  await line.getByRole('button', { name: 'More for Phoenix CC v Verulam CC' }).click();
  await page.getByRole('menuitem', { name: 'Correct result' }).click();
  const dialog = page.getByRole('dialog', { name: /Correct result · Phoenix CC v Verulam CC/ });
  await expect(dialog.getByTestId('rc-blocker-summary')).toContainText('1 thing to fix');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);

  // All fixtures.
  await page.goto('/admin/fixtures?tab=fixtures');
  await page.getByPlaceholder(/Search a team, ground, series, umpire/).fill(name);
  await page.getByRole('button', { name: 'More for Phoenix CC v Verulam CC' }).click();
  await page.getByRole('menuitem', { name: 'Correct result' }).click();
  await expect(dialog.getByTestId('rc-blocker-summary')).toContainText('1 thing to fix');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
});
