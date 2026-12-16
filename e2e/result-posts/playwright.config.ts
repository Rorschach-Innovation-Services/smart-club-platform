import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import {
  API_PORT,
  DDB_PORT,
  NOTIFY_CAPTURE_FILE,
  STUB_PORT,
  SYNC_SECRET,
  WEB_ORIGIN,
  WEB_PORT,
} from './harness-env';

/**
 * The results-posts end-to-end suite (README.md here): `npm run test:e2e:result-posts`.
 *
 * Boots (or reuses) its own demo stack on uncommon ports (harness-env.ts: API :3453, vite :3253,
 * dynalite :4597, so another checkout's `dev:local` can keep the defaults) with the test harness
 * switched on — medicoach sync pointed at the stub on :4859, and every email / WhatsApp send
 * captured to a file instead of sent — then
 * runs every spec on Chromium, WebKit and a 390 px phone (WebKit and the phone skip the `@api`
 * tests, which never open a page, so they run once). One worker: the specs share the stack's one in-memory database and
 * the stub, and each spec resets both before it starts.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  globalTeardown: './global-teardown.ts',
  outputDir: path.join(ROOT, 'test-results/result-posts'),
  workers: 1,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['json', { outputFile: path.join(ROOT, 'test-results/result-posts.json') }]],
  use: {
    baseURL: WEB_ORIGIN,
    navigationTimeout: 30_000,
    acceptDownloads: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    // The `@api` tests never open a page: they run once, on chromium.
    { name: 'webkit', grepInvert: /@api/, use: { ...devices['Desktop Safari'] } },
    {
      name: 'mobile-390',
      grepInvert: /@api/,
      use: {
        browserName: 'chromium',
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  webServer: {
    command: 'npm run dev:local:demo',
    cwd: ROOT,
    url: WEB_ORIGIN,
    // A stack already running on these ports must be this checkout's and have this env
    // (global-setup.ts checks both).
    reuseExistingServer: true,
    timeout: 180_000,
    env: {
      ...(process.env as Record<string, string>),
      LOCAL_API_PORT: String(API_PORT),
      LOCAL_DDB_PORT: String(DDB_PORT),
      VITE_PORT: String(WEB_PORT),
      VITE_API_URL: `http://localhost:${API_PORT}`,
      MEDICOACH_SYNC_URL: `http://127.0.0.1:${STUB_PORT}`,
      MEDICOACH_SYNC_SECRET: SYNC_SECRET,
      NOTIFY_CAPTURE_FILE,
      // The notices' admin-page link (tenantWebOrigin); unset, a local notice has no link.
      WEB_ORIGIN_MAP: JSON.stringify({ dolphins: WEB_ORIGIN }),
    },
  },
});
