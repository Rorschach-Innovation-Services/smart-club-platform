import { readFile } from 'node:fs/promises';
import {
  expect,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Download,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { unzipSync } from 'fflate';
import type {
  FixtureChange,
  InningsScorecardWire,
  SyncResult,
} from '../../packages/api/src/medicoach-sync-contract';
import type { DemoResultPostsData } from '../../packages/api/src/seed-demo-result-posts';
import {
  API_BASE,
  TENANT,
  adminAuthHeader,
  apiHeaders,
  encodeDevAuth,
  signInAsAdmin,
  type DevIdentity,
} from '../helpers';
import type { StubScorecard } from '../support/medicoach-stub';
import { NOTIFY_CAPTURE_FILE, STUB_URL } from './harness-env';

/**
 * What the results-posts specs share: the stack's `/__e2e/` hooks (packages/api/src/local/
 * e2e-hooks.ts), the medicoach stub's control API (../support/medicoach-stub.ts), the captured
 * notifications and a few page helpers. Everything goes through the real API and the real sync.
 */

export const G1 = 'c-demo-rp-premier-g1';
export const G2 = 'c-demo-rp-premier-g2';
export const CUP = 'c-demo-rp-cup-ko';
export const NOTICE_LABEL = 'results-posts change notice';
export const admin = () => apiHeaders(adminAuthHeader());

/* ───────────────────────────── Dates and the clock ───────────────────────────── */

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** `date` at `hhmm` South African time, as an ISO instant. */
export const sast = (date: string, hhmm: string) =>
  new Date(`${date}T${hhmm}:00+02:00`).toISOString();

/** Pin the API's results-posts clock (null: the real clock). */
export async function setClock(request: APIRequestContext, iso: string | null): Promise<void> {
  const res = await request.post(`${API_BASE}/__e2e/clock`, { data: { now: iso } });
  expect(res.ok(), `clock → ${res.status()} ${await res.text()}`).toBeTruthy();
}

/**
 * How long a result confirmation waits for its inline change check (ms); 0 hands every check
 * to the next cron run. null: the real wait (3 s). resetAll puts it back too.
 */
export async function setConfirmWait(request: APIRequestContext, ms: number | null): Promise<void> {
  const res = await request.post(`${API_BASE}/__e2e/result-posts/confirm-wait`, { data: { ms } });
  expect(res.ok(), `confirm-wait → ${res.status()} ${await res.text()}`).toBeTruthy();
}

export async function setTemplateStatus(
  request: APIRequestContext,
  status: 'registered' | 'pending' | null,
): Promise<void> {
  const res = await request.post(`${API_BASE}/__e2e/template-status`, {
    data: { name: 'result_posts_changed_v1', status },
  });
  expect(res.ok(), `template-status → ${res.status()} ${await res.text()}`).toBeTruthy();
}

/* ───────────────────────────── Reset ───────────────────────────── */

export interface Demo extends DemoResultPostsData {
  /** Monday after the demo weekend. */
  monday: string;
}

/**
 * Every spec starts here: the stub forgets everything, the API re-seeds the demo weekend and
 * drops every download watch, the clock and template status go back to real, the capture is
 * emptied. Returns the demo weekend's data (the same rows the API just seeded).
 */
export async function resetAll(
  request: APIRequestContext,
  opts: { premierPending?: boolean } = {},
): Promise<Demo> {
  await stub(request, 'POST', '/__stub/reset');
  const res = await request.post(
    `${API_BASE}/__e2e/result-posts/reset${opts.premierPending ? '?premier=pending' : ''}`,
  );
  expect(res.ok(), `reset → ${res.status()} ${await res.text()}`).toBeTruthy();
  const data = (await res.json()) as DemoResultPostsData;
  return { ...data, monday: addDays(data.to, 1) };
}

/* ───────────────────────────── The medicoach stub ───────────────────────────── */

export async function stub(
  request: APIRequestContext,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  data?: unknown,
): Promise<unknown> {
  const res = await request.fetch(`${STUB_URL}${path}`, { method, data });
  expect(res.ok(), `stub ${method} ${path} → ${res.status()} ${await res.text()}`).toBeTruthy();
  return res.json();
}

export const fixtureRef = (seriesId: string, fixtureId: string) =>
  `smartclub:${TENANT}:fixture:${seriesId}:${fixtureId}`;

/** The medicoach ids the demo seed gives a live card (`demo-<series>-<fixture>`). */
export const demoMatchId = (seriesId: string, fixtureId: string) => `demo-${seriesId}-${fixtureId}`;
export const DEMO_TOURNAMENT = 'demo-premier';

let lastRecordedAt = 0;
/** A strictly increasing `recordedAt` (newer than anything already stored). */
function nextRecordedAt(): string {
  lastRecordedAt = Math.max(Date.now(), lastRecordedAt + 1);
  return new Date(lastRecordedAt).toISOString();
}

export type ResultInput = Partial<SyncResult> &
  Pick<SyncResult, 'homeScore' | 'awayScore' | 'winner' | 'summary'>;

/**
 * Publish a fixture's result on the stub's changes feed. The schedule part is all nulls, so the
 * puller sees no schedule difference; the result is newer than anything stored.
 */
export async function publishResult(
  request: APIRequestContext,
  seriesId: string,
  fixtureId: string,
  result: ResultInput | null,
  opts: { cleared?: boolean } = {},
): Promise<void> {
  const at = nextRecordedAt();
  const change: FixtureChange = {
    ref: fixtureRef(seriesId, fixtureId),
    syncStamp: at,
    schedule: {
      scheduledTime: null,
      timeTbc: false,
      dateTbc: false,
      venue: null,
      postponed: false,
      cancelled: false,
      changedAt: '2026-01-01T00:00:00.000Z',
    },
    teams: { homeRef: null, awayRef: null },
    result: result
      ? {
          method: result.winner === 'tie' ? 'tie' : 'normal',
          noResult: false,
          source: 'live',
          recordedAt: at,
          scoringSide: 'home',
          captainRef: null,
          medicoachMatchUrl: null,
          ...result,
        }
      : null,
    resultClearedAt: opts.cleared ? at : null,
  };
  await stub(request, 'PUT', '/__stub/fixture', change);
}

export async function setStubScorecard(
  request: APIRequestContext,
  matchId: string,
  innings: InningsScorecardWire[] | null,
): Promise<void> {
  const card: StubScorecard | null = innings
    ? { available: true, matchId, matchState: 'Complete', innings }
    : null;
  await stub(request, 'PUT', '/__stub/scorecard', { matchId, card });
}

export const failChanges = (request: APIRequestContext, status: number | null) =>
  stub(request, 'POST', '/__stub/fail', { status });
export const stubDelay = (
  request: APIRequestContext,
  d: { changesMs?: number; scorecardMs?: number },
) => stub(request, 'POST', '/__stub/delay', d);

/** Every request the stub answered was signed correctly (no 401s). */
export async function expectAllSigned(request: APIRequestContext): Promise<void> {
  const log = (await stub(request, 'GET', '/__stub/requests')) as Array<{ verified: boolean }>;
  expect(log.length).toBeGreaterThan(0);
  expect(log.filter((r) => !r.verified)).toEqual([]);
}

/* ───────────────────────────── API calls ───────────────────────────── */

export interface SyncSummary {
  status: string;
  counts: { resultsStored: number; resultsCleared: number };
  scorecards?: { stored?: number };
  resultPosts?: {
    checked: number;
    changed: number;
    notified: number;
    held: number;
    failed: number;
    deferred: number;
  };
}

export async function syncNow(request: APIRequestContext): Promise<SyncSummary> {
  const res = await request.post(`${API_BASE}/integrations/medicoach/sync-now`, {
    headers: admin(),
    timeout: 60_000,
  });
  expect(res.ok(), `sync-now → ${res.status()} ${await res.text()}`).toBeTruthy();
  return (await res.json()) as SyncSummary;
}

/** One run of the real 15-minute cron (every sync-enabled tenant). */
export async function cronRun(request: APIRequestContext): Promise<SyncSummary[]> {
  const res = await request.post(`${API_BASE}/__e2e/medicoach-cron`, { timeout: 60_000 });
  expect(res.ok(), `cron → ${res.status()} ${await res.text()}`).toBeTruthy();
  return (await res.json()) as SyncSummary[];
}

export interface WatchNotice {
  sub: string;
  channel: 'email' | 'whatsapp';
  status: 'sent' | 'skipped' | 'failed';
  reason?: string;
  at: string;
}

/** The weekend's download watch as stored (its notice log in `notices`). */
export async function watchOf(
  request: APIRequestContext,
  from: string,
): Promise<{
  notices?: WatchNotice[];
  pendingChanges?: { count: number } | null;
  checkDue?: string | null;
} | null> {
  const res = await request.get(`${API_BASE}/__e2e/result-posts/watch?from=${from}`);
  expect(res.ok()).toBeTruthy();
  return res.json();
}

export interface PostsResponse {
  slides: Array<{ id: string; title: string; subtitle: string; kind: string }>;
  edits?: {
    overrides: Record<string, { hidden?: boolean; title?: string; highlight?: string }>;
    updatedBy: { name?: string; email?: string };
    rev: number;
  } | null;
  warnings: Array<{ code: string; label: string; seriesId: string; fixtureId: string | null }>;
  counts: { fixtures: number; resultsIn: number; confirmed: number; withScorecards: number };
  sinceDownload: {
    changes: Array<{ text: string }>;
    affectedSlides: string[];
    final: boolean;
    handled: boolean;
  } | null;
}

export async function getPosts(
  request: APIRequestContext,
  from: string,
  to: string,
): Promise<PostsResponse> {
  const res = await request.get(`${API_BASE}/admin/result-posts?from=${from}&to=${to}`, {
    headers: admin(),
  });
  expect(res.ok(), `GET posts → ${res.status()} ${await res.text()}`).toBeTruthy();
  return res.json();
}

/* ───────────────────────────── People ───────────────────────────── */

/** A second admin of the union (a different person from the dev admin). */
export const ADMIN_B: DevIdentity = {
  sub: 'dev-admin-b',
  email: 'admin-b@dolphins.local',
  memberships: [{ tenantId: TENANT, role: 'admin', clubIds: [] }],
};

/** Set (or clear, with null) `auth`'s own display name: PUT /me/name. */
export async function setMyName(
  request: APIRequestContext,
  name: string | null,
  auth = adminAuthHeader(),
): Promise<void> {
  const res = await request.put(`${API_BASE}/me/name`, {
    headers: apiHeaders(auth),
    data: { name },
  });
  expect(res.ok(), `PUT /me/name → ${res.status()} ${await res.text()}`).toBeTruthy();
}

/** Set (or clear) `auth`'s own WhatsApp cell: PUT /me/cell. */
export async function setMyCell(
  request: APIRequestContext,
  cell: string | null,
  auth = adminAuthHeader(),
): Promise<void> {
  const res = await request.put(`${API_BASE}/me/cell`, {
    headers: apiHeaders(auth),
    data: { cell },
  });
  expect(res.ok(), `PUT /me/cell → ${res.status()} ${await res.text()}`).toBeTruthy();
}

/** `x-dev-auth` for ADMIN_B. */
export const adminBAuth = () => encodeDevAuth(ADMIN_B);

/**
 * A second browser context for this project (same device: viewport, touch, scale, agent),
 * already signed in as `identity` (the dev sign-in's localStorage entry). Close it yourself.
 */
export async function contextAs(
  browser: Browser,
  testInfo: TestInfo,
  identity: DevIdentity,
): Promise<BrowserContext> {
  const u = testInfo.project.use;
  const context = await browser.newContext({
    baseURL: u.baseURL,
    viewport: u.viewport,
    deviceScaleFactor: u.deviceScaleFactor,
    isMobile: u.isMobile,
    hasTouch: u.hasTouch,
    userAgent: u.userAgent,
    acceptDownloads: true,
  });
  await context.addInitScript((id) => {
    localStorage.setItem('smartclub.devAuth', JSON.stringify(id));
  }, identity);
  return context;
}

/** Open the results posts page in a context already signed in (contextAs). */
export async function openPostsSignedIn(page: Page, from: string): Promise<void> {
  await page.goto(`/admin/result_posts?from=${from}`);
  await expect(page.getByText('Union office / Results posts')).toBeVisible();
}

/* ───────────────────────────── Captured notifications ───────────────────────────── */

export interface Captured {
  at: string;
  channel: 'email' | 'whatsapp';
  to: string;
  label: string;
  subject?: string;
  text?: string;
  template?: string;
  params?: string[];
}

/** Every email / WhatsApp the API would have sent since the last reset. */
export async function captured(label = NOTICE_LABEL): Promise<Captured[]> {
  const raw = await readFile(NOTIFY_CAPTURE_FILE, 'utf8').catch(() => '');
  return raw
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Captured)
    .filter((c) => c.label.startsWith(label));
}

/* ───────────────────────────── Page helpers ───────────────────────────── */

export async function openPosts(page: Page, from: string): Promise<void> {
  await signInAsAdmin(page);
  await page.goto(`/admin/result_posts?from=${from}`);
  await expect(page.getByText('Union office / Results posts')).toBeVisible();
}

/** The gallery tile whose caption reads `caption` (e.g. "Results · Group 1"). */
export const tile = (page: Page, caption: string | RegExp): Locator =>
  page.getByTestId('rp-tile').filter({ hasText: caption });

/** Wait for the ZIP button (fonts and images ready) and return it. */
export async function zipButton(page: Page, count: number): Promise<Locator> {
  const btn = page.getByRole('button', {
    name: `Download ${count} post${count === 1 ? '' : 's'} (ZIP)`,
  });
  await expect(btn).toBeEnabled({ timeout: 30_000 });
  return btn;
}

/** Click `trigger` and return the download it starts. */
export async function download(page: Page, trigger: Locator): Promise<Download> {
  const [d] = await Promise.all([
    page.waitForEvent('download', { timeout: 60_000 }),
    trigger.click(),
  ]);
  return d;
}

/** The file names inside a downloaded ZIP. */
export async function zipNames(d: Download): Promise<string[]> {
  const path = await d.path();
  if (!path) throw new Error('the download has no file');
  return Object.keys(unzipSync(new Uint8Array(await readFile(path)))).sort();
}

/** The admin nav item for Results posts (open the phone menu first where there is one). */
export function navItem(page: Page): Locator {
  return page.locator('aside.nav .nav-item', { hasText: 'Results posts' });
}
