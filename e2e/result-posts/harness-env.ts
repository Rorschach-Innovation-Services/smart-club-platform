import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Shared by the config, the global setup and the specs (no Playwright imports here). */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** A port from `name` in the environment, else `fallback`. */
function port(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw new Error(`${name} must be a port number (1-65535), got "${raw}"`);
  return n;
}

/**
 * This suite runs its OWN stack on uncommon ports, so it can run while another checkout's
 * `npm run dev:local` holds the defaults (API 3333, vite 3201, dynalite 4567, stub 4799).
 * Each can be moved with an RP_E2E_* variable.
 */
export const API_PORT = port('RP_E2E_API_PORT', 3453);
export const WEB_PORT = port('RP_E2E_WEB_PORT', 3253);
export const DDB_PORT = port('RP_E2E_DDB_PORT', 4597);
/** The port playwright.config.ts (and this suite's) MEDICOACH_SYNC_URL points the API at. */
export const STUB_PORT = port('RP_E2E_STUB_PORT', 4859);

// The shared e2e helpers (../helpers.ts API_BASE, ../global-setup.ts) read the stack's ports
// from these. Set here, in the runner, before they load; the workers inherit the environment.
process.env.LOCAL_API_PORT = String(API_PORT);
process.env.VITE_PORT = String(WEB_PORT);
process.env.LOCAL_DDB_PORT = String(DDB_PORT);

export const SYNC_SECRET = 'e2e-medicoach-sync-secret';
export const STUB_URL = `http://127.0.0.1:${STUB_PORT}`;
/** Where the API writes the would-be emails / WhatsApps (outside the cleaned outputDir). */
export const NOTIFY_CAPTURE_FILE = path.join(ROOT, 'test-results/rp-harness/notify.jsonl');
/** Scratch files the specs write (workbooks, unzipped downloads). */
export const SCRATCH_DIR = path.join(ROOT, 'test-results/rp-harness/scratch');
export const REPO_ROOT = ROOT;
/** The SPA (vite) — also the notices' link origin for the dolphins tenant. */
export const WEB_ORIGIN = `http://localhost:${WEB_PORT}`;
