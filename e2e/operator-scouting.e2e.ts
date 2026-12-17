import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { hawksPair } from '../src/scouting/__fixtures__/pro-csv-fixtures';
import { API_BASE, RUN, operatorAuth, operatorIdentity, tenantAdminAuth } from './helpers';

/**
 * Operator Scouting & Talent ID (ADR 0025) end to end, on the real local stack:
 *
 * 1. With the client's `scouting` flag off the API refuses (403 scouting_disabled) and the
 *    client's settings carry no Scouting card. The operator turns the flag on in Features.
 * 2. Scouting opens with the client's name and the empty state (no invented data).
 * 3. On the data page: set the franchise word, drop three franchise scorecards and one
 *    ball-by-ball export (invented teams, from src/scouting/__fixtures__), check the preview,
 *    upload.
 * 4. Back on Scouting → Professional team: the franchise squad and its matches, and the
 *    provenance bar names the uploaded files.
 * 5. A tenant admin (no operator membership) gets 403 from the scouting API.
 *
 * The client is one this spec creates (beforeAll), not a seeded one: the seeded clients pick
 * up synced scorecards and demo results from other specs and the demo seed, so only a new
 * client's empty state is empty whatever ran first. There is no API to delete a client; the
 * stack's in-memory DB drops it on the next boot.
 *
 * afterAll deletes every scouting file this spec uploaded, resets the settings and restores
 * the client's features.
 */

const PAIR = hawksPair();
const SCORECARDS = [PAIR.scorecard, ...PAIR.more];
const ALL_FILES = [...SCORECARDS, PAIR.ballByBall];

/** A client of this run alone: no fixtures, results or scorecards until this spec adds them. */
const TENANT = `scout-${RUN}`;
const headers = (auth: string) => ({
  'content-type': 'application/json',
  'x-tenant': TENANT,
  'x-dev-auth': auth,
});
const operator = () => headers(operatorAuth([TENANT]));
const scouting = `${API_BASE}/platform/tenants/${TENANT}/scouting`;

let priorFeatures: Record<string, boolean> | undefined;

async function signInAsOperator(page: Page) {
  await page.addInitScript(
    (identity) => {
      localStorage.setItem('smartclub.devAuth', JSON.stringify(identity));
    },
    operatorIdentity([TENANT]),
  );
}

async function setFeatures(request: APIRequestContext, features: Record<string, boolean>) {
  const res = await request.put(`${API_BASE}/platform/tenants/${TENANT}`, {
    headers: operator(),
    data: { features },
  });
  expect(res.ok(), `PUT features → ${res.status()} ${await res.text()}`).toBeTruthy();
}

/** Delete this spec's uploads (by name) and reset the settings; needs the flag on. */
async function cleanUp(request: APIRequestContext) {
  const list = await request.get(`${scouting}/files`, { headers: operator() });
  if (!list.ok()) return;
  const names = new Set(ALL_FILES.map((f) => f.name));
  for (const f of ((await list.json()) as { files: { fileId: string; name: string }[] }).files)
    if (names.has(f.name))
      expect(
        (await request.delete(`${scouting}/files/${f.fileId}`, { headers: operator() })).ok(),
      ).toBeTruthy();
  await request.put(`${scouting}/settings`, {
    headers: operator(),
    data: { unions: [], tierKeywords: { highSchool: [], premier: [] }, schoolCompetitions: [] },
  });
}

const card = (page: Page, title: string) =>
  page.locator('.card', {
    has: page.locator('.card-title', { hasText: new RegExp(`^${title}$`) }),
  });

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ request }) => {
  const created = await request.post(`${API_BASE}/platform/tenants`, {
    headers: operator(),
    data: {
      slug: TENANT,
      branding: { name: `Scouting Union ${RUN}` },
      submissionDeadline: '2027-03-01',
    },
  });
  expect(created.status(), `POST tenant → ${await created.text()}`).toBe(201);
  const cfg = await request.get(`${API_BASE}/platform/tenants/${TENANT}`, { headers: operator() });
  expect(cfg.ok()).toBeTruthy();
  priorFeatures = ((await cfg.json()) as { features?: Record<string, boolean> }).features ?? {};
  // Start from a clean client: flag on just long enough to remove anything a failed run left.
  await setFeatures(request, { ...priorFeatures, scouting: true });
  await cleanUp(request);
  await setFeatures(request, { ...priorFeatures, scouting: false });
});

test.afterAll(async ({ request }) => {
  if (!priorFeatures) return;
  await setFeatures(request, { ...priorFeatures, scouting: true });
  await cleanUp(request);
  await setFeatures(request, priorFeatures);
});

test('an operator turns scouting on, uploads franchise scorecards and sees the professional team', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  // One name for the client everywhere: the crumb and the dashboards both use the branding name.
  const cfg = (await (
    await request.get(`${API_BASE}/platform/tenants/${TENANT}`, { headers: operator() })
  ).json()) as { branding?: { name?: string; title?: string } };
  const crumbName = cfg.branding?.name || TENANT;
  const clientName = crumbName;

  // 1. Flag off: the API refuses and there is no Scouting card.
  const off = await request.get(`${scouting}/settings`, { headers: operator() });
  expect(off.status()).toBe(403);
  expect(((await off.json()) as { code?: string }).code).toBe('scouting_disabled');

  await signInAsOperator(page);
  await page.goto(`/platform/tenants/${TENANT}?tenant=${TENANT}`);
  const flag = page.getByRole('radiogroup', { name: 'Scouting & Talent ID' });
  await expect(flag).toBeVisible();
  await expect(card(page, 'Scouting')).toHaveCount(0);
  await flag.getByRole('radio', { name: 'On', exact: true }).check();
  await page.getByRole('button', { name: 'Save features' }).click();
  await expect(page.locator('.toast')).toContainText('Features saved');

  // 2. The Scouting card opens the client's (empty) scouting.
  await card(page, 'Scouting').getByRole('button', { name: 'Open scouting' }).click();
  await expect(page).toHaveURL(new RegExp(`/platform/tenants/${TENANT}/scouting$`));
  await expect(page.getByText(`Platform / Clients / ${crumbName} / Scouting`)).toBeVisible();
  await expect(
    page.getByRole('heading', { name: `No scorecards or uploads for ${clientName} yet` }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('region', { name: 'Data sources' })).toContainText(clientName);
  await expect(page.locator('body')).not.toContainText(/Hawks|Kestrels/);

  // 3. The data page: the franchise first (settings come first), then the files.
  await page.getByRole('button', { name: 'Data & settings' }).click();
  await expect(page).toHaveURL(new RegExp(`/platform/tenants/${TENANT}/scouting/data$`));
  await page.getByLabel('Franchise', { exact: true }).fill('hawks');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Scouting settings saved' }),
  ).toBeVisible();

  await page
    .getByLabel('Choose CSV files')
    .setInputFiles(
      ALL_FILES.map((f) => ({ name: f.name, mimeType: 'text/csv', buffer: Buffer.from(f.text) })),
    );
  const plan = page.getByRole('table', { name: 'Files to upload' });
  const row = (name: string) => plan.getByRole('row').filter({ hasText: name });
  for (const f of SCORECARDS) await expect(row(f.name)).toContainText('New match');
  await expect(row(PAIR.ballByBall.name)).toContainText('Professional · Ball by ball');
  await expect(row(PAIR.ballByBall.name)).toContainText('Adds ball by ball');
  await expect(page.getByLabel('Upload summary')).toContainText(
    'Professional: 4 files · 4 matches · 12 Oct 2025 – 26 Oct 2025 · 1 with ball by ball',
  );
  await page.getByRole('button', { name: 'Upload 4 files' }).click();
  for (const f of ALL_FILES) await expect(row(f.name)).toContainText('Uploaded');
  await expect(page.getByText('Uploaded 4 files — the dashboards now include them.')).toBeVisible();
  // A review aid: with SCOUTING_SHOTS set, where the upload's confirmation sits.
  if (process.env.SCOUTING_SHOTS)
    await page.screenshot({ path: `${process.env.SCOUTING_SHOTS}/09-upload-status-inline.png` });
  const stored = page.getByRole('table', { name: 'Uploaded files' });
  for (const f of ALL_FILES) await expect(stored).toContainText(f.name);

  // Uploading the same file again is refused as a duplicate.
  await page.getByLabel('Choose CSV files').setInputFiles({
    name: 'Same card again.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(PAIR.scorecard.text),
  });
  await expect(row('Same card again.csv')).toContainText('Already uploaded');
  await page.getByRole('button', { name: 'Upload 1 file' }).click();
  await expect(row('Same card again.csv')).toContainText(
    `Already uploaded as “${PAIR.scorecard.name}”.`,
  );

  // 4. Professional team: the franchise squad, its matches, and the files named.
  await page.getByRole('button', { name: 'Open scouting' }).click();
  await page.getByRole('tab', { name: 'Professional team' }).click();
  const bar = page.getByRole('region', { name: 'Data sources' });
  await expect(bar).toContainText('4 uploaded files (1 with ball-by-ball)', { timeout: 30_000 });
  await bar.getByRole('button', { name: `Show files (${ALL_FILES.length})` }).click();
  for (const f of ALL_FILES) await expect(bar).toContainText(f.name);
  await expect(page.getByRole('tab', { name: /Hawks/ })).toBeVisible();
  await expect(page.locator('.pro-note')).toContainText(
    'Uploaded scorecards · 3 matches, 1 ball by ball',
  );
});

test('a tenant admin cannot reach the scouting API', async ({ request }) => {
  const admin = headers(tenantAdminAuth(TENANT));
  for (const path of ['settings', 'files', 'source?part=client']) {
    const res = await request.get(`${scouting}/${path}`, { headers: admin });
    expect(res.status(), `GET ${path} as tenant admin`).toBe(403);
  }
  const presign = await request.post(`${scouting}/files/presign`, {
    headers: admin,
    data: { kind: 'pro', name: 'x.csv', bytes: 10 },
  });
  expect(presign.status()).toBe(403);
});
