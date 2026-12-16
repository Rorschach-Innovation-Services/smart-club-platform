import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { API_BASE, TENANT, apiHeaders, operatorAuth } from '../helpers';
import { navItem, resetAll, zipButton, type Demo } from './harness';

/**
 * H. The operator screen (platform console → client → Results posts card): switch the feature
 * on with a template, give one league its own points (with a bonus typed the comma-decimal way)
 * and a category, check what the save sends, then open the admin page it switched on.
 */
interface League {
  key: string;
  label: string;
  points?: Record<string, unknown> | null;
  category?: string | null;
}
interface TenantConfig {
  features?: Record<string, boolean>;
  resultPosts?: { template: string } | null;
  leagues?: League[];
}

const LEAGUE = 'kcSat'; // a league on the default points, no category
let demo: Demo;
let original: TenantConfig;

const operator = () => apiHeaders(operatorAuth());

async function getTenant(request: APIRequestContext): Promise<TenantConfig> {
  const res = await request.get(`${API_BASE}/platform/tenants/${TENANT}`, { headers: operator() });
  expect(res.ok(), `GET tenant → ${res.status()}`).toBeTruthy();
  return res.json();
}

async function putTenant(request: APIRequestContext, data: Partial<TenantConfig>): Promise<void> {
  const res = await request.put(`${API_BASE}/platform/tenants/${TENANT}`, {
    headers: operator(),
    data,
  });
  expect(res.ok(), `PUT tenant → ${res.status()} ${await res.text()}`).toBeTruthy();
}

test.beforeEach(async ({ request }) => {
  demo = await resetAll(request);
  original = await getTenant(request);
  const league = original.leagues!.find((l) => l.key === LEAGUE)!;
  expect(league.points ?? null).toBeNull();
  expect(league.category ?? null).toBeNull();
  // Start from a client that has never had the feature: off, no template.
  await putTenant(request, {
    features: { ...(original.features ?? {}), resultPosts: false },
    resultPosts: null,
  });
});

test.afterEach(async ({ request }) => {
  // The leagues are not part of the results-posts reset: put them back as they were. A league
  // sent without `points` keeps its stored ones, so "none" is sent as null.
  await putTenant(request, {
    leagues: original.leagues!.map((l) => ({
      ...l,
      points: l.points ?? null,
      category: l.category ?? null,
    })),
  });
  const back = (await getTenant(request)).leagues!.find((l) => l.key === LEAGUE)!;
  expect(back.points ?? null).toBeNull();
  expect(back.category ?? null).toBeNull();
});

async function signInAsOperator(page: Page): Promise<void> {
  await page.goto('/');
  const role = page.locator('select.field-select').first();
  await expect(role).toBeVisible();
  await role.selectOption('operator');
  await page.getByRole('button', { name: 'Enter as operator' }).click();
  await expect(page).toHaveURL(/\/platform$/);
}

test('switch on with a template, set a league’s points and category: the save body, then the page', async ({
  page,
  request,
}) => {
  const before = await getTenant(request);
  await signInAsOperator(page);
  await page.goto(`/platform/tenants/${TENANT}`);
  const card = page
    .locator('.card')
    .filter({ has: page.locator('.card-title', { hasText: /^Results posts$/ }) });
  await expect(card).toBeVisible();
  const checklist = card.getByLabel('Results posts checklist');
  await expect(checklist.locator('.op-rp-check').first()).toContainText('To do');
  await expect(checklist).toContainText('Template: None');

  await card.getByRole('checkbox', { name: 'Results posts', exact: true }).check();
  await card.locator('#op-rp-template').selectOption('dolphins-pipeline');

  const name = before.leagues!.find((l) => l.key === LEAGUE)!.label;
  await card.getByRole('checkbox', { name: `${name}: use default (4/2/2/0)` }).uncheck();
  await card.getByLabel(`${name} win`, { exact: true }).fill('5');
  await card.getByRole('checkbox', { name: `${name} bonus point` }).check();
  const ratio = card.getByLabel(`${name} bonus run-rate ratio`);
  await ratio.fill('1,3'); // a comma-decimal locale
  await expect(ratio).toHaveValue('1.3');
  await card.getByLabel(`${name} category`).selectOption('women');
  await expect(card.getByRole('alert')).toHaveCount(0);

  await card.getByRole('button', { name: 'Review and save' }).click();
  const modal = page.getByRole('dialog', { name: 'Save Results posts settings?' });
  await expect(modal.getByRole('listitem')).toHaveText([
    'Results posts: off → on',
    'Template: None → Dolphins Pipeline (KZN Coastal)',
    `${name} points: default (4/2/2/0) → 5/2/2/0, +1 bonus at 1.3×`,
    `${name} category: Not set → Women`,
  ]);

  const put = page.waitForRequest(
    (r) => r.method() === 'PUT' && r.url().endsWith(`/platform/tenants/${TENANT}`),
  );
  await modal.getByRole('button', { name: 'Save changes' }).click();
  const body = (await put).postDataJSON() as TenantConfig;
  expect(body.features).toEqual({ ...(before.features ?? {}), resultPosts: true });
  expect(body.resultPosts).toEqual({ template: 'dolphins-pipeline' });
  expect(body.leagues).toEqual(
    before.leagues!.map((l) =>
      l.key === LEAGUE
        ? {
            ...l,
            points: {
              win: 5,
              tie: 2,
              noResult: 2,
              loss: 0,
              bonus: { minRunRateRatio: 1.3, points: 1 },
            },
            category: 'women',
          }
        : l,
    ),
  );
  await expect(
    page.locator('.toast').filter({ hasText: 'Results posts settings saved' }),
  ).toBeVisible();

  const after = await getTenant(request);
  expect(after.features?.resultPosts).toBe(true);
  expect(after.resultPosts).toEqual({ template: 'dolphins-pipeline' });
  expect(after.leagues!.find((l) => l.key === LEAGUE)).toMatchObject({
    points: { win: 5, bonus: { minRunRateRatio: 1.3, points: 1 } },
    category: 'women',
  });

  // The union's admin page is there now (the dev operator is also an admin of the union).
  await page.goto(`/admin/result_posts?from=${demo.from}`);
  await expect(page.getByText('Union office / Results posts')).toBeVisible();
  await expect(navItem(page)).toHaveCount(1);
  await zipButton(page, 6);
});

test('a ratio that is not a number is refused before anything is sent', async ({ page }) => {
  let puts = 0;
  page.on('request', (r) => {
    if (r.method() === 'PUT' && r.url().endsWith(`/platform/tenants/${TENANT}`)) puts++;
  });
  await signInAsOperator(page);
  await page.goto(`/platform/tenants/${TENANT}`);
  const card = page
    .locator('.card')
    .filter({ has: page.locator('.card-title', { hasText: /^Results posts$/ }) });
  const name = original.leagues!.find((l) => l.key === LEAGUE)!.label;
  await card.getByRole('checkbox', { name: `${name}: use default (4/2/2/0)` }).uncheck();
  await card.getByRole('checkbox', { name: `${name} bonus point` }).check();
  await card.getByLabel(`${name} bonus run-rate ratio`).fill('1,2,5');
  await expect(card.getByRole('alert').filter({ hasText: name })).toContainText(
    'The bonus run-rate ratio must be a number from 1 to 5.',
  );
  await expect(card.getByRole('button', { name: 'Review and save' })).toBeDisabled();
  expect(puts).toBe(0);
});
