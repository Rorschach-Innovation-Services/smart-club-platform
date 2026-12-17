import path from 'node:path';
import stackGuard from '../global-setup';
import { API_BASE } from '../helpers';
import { startMedicoachStub, type MedicoachStub } from '../support/medicoach-stub';
import { NOTIFY_CAPTURE_FILE, STUB_PORT, SYNC_SECRET, WEB_ORIGIN } from './harness-env';

declare global {
  // Shared with global-teardown.ts (same runner process). A global needs `var`.
  // eslint-disable-next-line no-var
  var __resultPostsStub: MedicoachStub | undefined;
}

/**
 * 1. The stack guard every e2e run uses (../global-setup.ts): the API is up, it is THIS
 *    checkout's, it carries the demo seed, and the SPA is warm.
 * 2. The stack has the results-posts harness on: its notification capture writes to this
 *    suite's file and its medicoach sync is configured. A stack started without them (plain
 *    `npm run dev:local:demo`) fails here with what to do, not halfway through a spec.
 * 3. The medicoach stub listens on STUB_PORT (:4859 unless moved) for the whole run;
 *    global-teardown.ts stops it.
 */
export default async function globalSetup(): Promise<void> {
  await stackGuard();
  const res = await fetch(`${API_BASE}/__e2e/harness`);
  const harness = res.ok
    ? ((await res.json()) as {
        notifyCapture: string | null;
        medicoachSync: boolean;
        linkOrigin: string | null;
      })
    : null;
  if (
    !harness ||
    !harness.medicoachSync ||
    harness.linkOrigin !== WEB_ORIGIN ||
    path.resolve(harness.notifyCapture ?? '') !== path.resolve(NOTIFY_CAPTURE_FILE)
  )
    throw new Error(
      `The running stack does not have the results-posts harness on (${
        harness ? JSON.stringify(harness) : `GET /__e2e/harness → ${res.status}`
      }). Stop it and run \`npm run test:e2e:result-posts\`, which boots one with ` +
        'MEDICOACH_SYNC_URL/SECRET, NOTIFY_CAPTURE_FILE and WEB_ORIGIN_MAP set.',
    );
  try {
    globalThis.__resultPostsStub = await startMedicoachStub({
      port: STUB_PORT,
      secret: SYNC_SECRET,
    });
  } catch (err) {
    throw new Error(
      `Could not start the medicoach stub on :${STUB_PORT} (${String(err)}). Another e2e run ` +
        'probably holds it — wait for it to finish.',
    );
  }
}
