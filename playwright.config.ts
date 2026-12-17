import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import { loadEnv } from 'vite';

/**
 * The specs drive the dev "sign in as" flow, so the web server must boot in local-auth mode
 * against the local API. Those settings normally come from the gitignored
 * .env.development.local, which a fresh checkout or worktree does not have — without it vite
 * boots the real Cognito sign-in and every spec fails at login. Fill them in as DEFAULTS only:
 * a value already set in the shell or in a .env* file (vite's own loadEnv view of both) wins.
 * Each config passes its own API URL.
 */
export function localAuthEnv(apiUrl: string): Record<string, string> {
  const set = loadEnv('development', path.dirname(fileURLToPath(import.meta.url)), 'VITE_');
  const defaults: Record<string, string> = {
    VITE_LOCAL_AUTH: '1',
    VITE_API_URL: apiUrl,
    VITE_DEFAULT_TENANT: 'dolphins',
  };
  return Object.fromEntries(Object.entries(defaults).filter(([k]) => set[k] === undefined));
}

/**
 * Browser-driven E2E for the admin console. The specs seed their own data through the
 * REAL local API (dynalite in-memory DB) and drive the REAL vite app — no mocks.
 *
 * The suite shares ONE in-memory DB, so it must run serially: workers:1 + fullyParallel:
 * false. `webServer` boots `dev:local:demo` (API :3333 + vite :3201, SEED_DEMO=1) and, when
 * a stack is already listening on :3201, reuses it rather than starting a second.
 *
 * Kept OUT of the root vitest glob (vite.config.ts collects only `src/**`) via testDir:'e2e'
 * and the `*.e2e.ts` suffix, and out of the type-check gate (tsconfig.app.json includes only
 * `src`), so `npm test` and `tsc -p tsconfig.app.json` are unaffected.
 */
/** The SPA's port (VITE_PORT, else 3201): vite.config.ts reads the same variable. */
const WEB = `http://localhost:${process.env.VITE_PORT || 3201}`;

export default defineConfig({
  testDir: 'e2e',
  testMatch: '**/*.e2e.ts',
  // Fail fast when `reuseExistingServer` would reuse a stack NOT booted as the demo one.
  globalSetup: './e2e/global-setup.ts',
  workers: 1,
  fullyParallel: false,
  // A generous per-test budget: each test boots nothing itself but does several real API
  // round-trips plus page loads. CI machines are slower than a dev laptop.
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: WEB,
    // A hung navigation fails fast instead of eating the whole test budget (the cold-vite
    // first load is absorbed by the global-setup warm-up).
    navigationTimeout: 30_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'npm run dev:local:demo',
    url: WEB,
    reuseExistingServer: true,
    timeout: 120_000,
    // The captain's-report spec stands up a stub medicoach on this port; the API's puller
    // ("Sync now") calls it. Inert for every other spec (no tenant has the sync feature on
    // unless a spec turns it on). A reused stack started without these skips that spec.
    env: {
      ...localAuthEnv('http://localhost:3333'),
      ...(process.env as Record<string, string>),
      // The stub's port: e2e/helpers.ts STUB_PORT (E2E_STUB_PORT, else 4799).
      MEDICOACH_SYNC_URL: `http://127.0.0.1:${process.env.E2E_STUB_PORT || 4799}`,
      MEDICOACH_SYNC_SECRET: 'e2e-medicoach-sync-secret',
    },
  },
});
