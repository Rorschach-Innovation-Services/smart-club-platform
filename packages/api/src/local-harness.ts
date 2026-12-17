/**
 * TEST-ONLY state for the offline stack's end-to-end suite (e2e/result-posts/README.md) and the
 * integration tests: a notification capture, a results-posts clock, WhatsApp template-status
 * overrides, the results-posts confirmation wait and the results-posts notice sender.
 *
 * Production never turns any of it on. Every setter refuses (throws) unless the process is the
 * local stack — `STAGE=local` and `LOCAL_AUTH=1`, both set by local/server.ts before anything
 * else loads, and not inside a Lambda (`AWS_LAMBDA_FUNCTION_NAME`) — or the caller passes such
 * an environment (the integration tests do). The only callers of the setters in src/ are
 * local/server.ts and its `/__e2e/` routes (local/e2e-hooks.ts, outside the Hono app, so the
 * deployed API has no route that reaches them); test/local-harness.test.ts proves both. The
 * readers are cheap no-ops while nothing is set, which is always the case in a deployed stage.
 */
import { appendFileSync } from 'node:fs';
import type { ResultPostsNotice, ResultPostsNoticeResult } from './result-posts-watch.js';

/** Why the harness refuses to switch on here, or null when this is the local stack. */
export function localHarnessRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.AWS_LAMBDA_FUNCTION_NAME) return 'running in a Lambda';
  if (env.STAGE !== 'local')
    return `STAGE is ${env.STAGE ? `"${env.STAGE}"` : 'unset'}, not "local"`;
  if (env.LOCAL_AUTH !== '1') return 'LOCAL_AUTH is not 1';
  return null;
}

function assertLocalStack(what: string, env: NodeJS.ProcessEnv): void {
  const why = localHarnessRefusal(env);
  if (why) throw new Error(`${what} is only available on the local stack (${why})`);
}

/* ───────────────────────── Notification capture ───────────────────────── */

let captureFile: string | null = null;

/**
 * Send every email (sendSesEmail) and WhatsApp template (sendTemplate) to `file` as one JSON
 * line instead of SES / Meta. Local stack only (throws elsewhere). `null` switches it off.
 */
export function setNotifyCapture(file: string | null, env: NodeJS.ProcessEnv = process.env): void {
  if (file !== null) assertLocalStack('Notification capture', env);
  captureFile = file;
}

/** The capture file, or null when sends go out normally. */
export function notifyCaptureFile(): string | null {
  return captureFile;
}

export type CapturedNotice =
  | { channel: 'email'; to: string; label: string; subject: string; text: string }
  | { channel: 'whatsapp'; to: string; label: string; template: string; params: string[] };

/**
 * Append one would-be send to the capture file. True when captured (the caller must NOT send);
 * false when the capture is off.
 */
export function captureNotice(n: CapturedNotice): boolean {
  if (!captureFile) return false;
  appendFileSync(captureFile, `${JSON.stringify({ at: new Date().toISOString(), ...n })}\n`);
  return true;
}

/* ───────────────────────── Results-posts clock ───────────────────────── */

let clockMs: number | null = null;

/**
 * Pin the results-posts clock (downloads, watch windows, the 07:00–20:00 SAST notice window and
 * the 12-hour throttle) to `iso`; `null` restores the real clock. Local stack only.
 */
export function setResultPostsClock(
  iso: string | null,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (iso === null) {
    clockMs = null;
    return;
  }
  assertLocalStack('The results-posts clock override', env);
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`not an ISO instant: "${iso}"`);
  clockMs = ms;
}

/** Now, for results posts: the pinned clock on the local stack, else the real one. */
export function resultPostsNow(): Date {
  return clockMs === null ? new Date() : new Date(clockMs);
}

/* ───────────────────────── WhatsApp template status ───────────────────────── */

type TemplateStatus = 'registered' | 'unverified' | 'pending';
const templateStatus = new Map<string, TemplateStatus>();

/**
 * Treat the template named `name` (e.g. `result_posts_changed_v1`) as `status` instead of its
 * registry entry; `null` restores the registry. Local stack only.
 */
export function setTemplateStatusOverride(
  name: string,
  status: TemplateStatus | null,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (status === null) {
    templateStatus.delete(name);
    return;
  }
  assertLocalStack('The WhatsApp template-status override', env);
  templateStatus.set(name, status);
}

/** The overridden status of template `name`, if the local stack set one. */
export function templateStatusOverride(name: string): TemplateStatus | undefined {
  return templateStatus.get(name);
}

/* ───────────────────────── Results-posts confirmation wait ───────────────────────── */

let confirmWaitMs: number | null = null;

/**
 * How long a confirmation route waits for its inline results-posts check (0: no time at all, so
 * the `checkDue` hand-over to the cron can be proven). `null` restores the default
 * (RESULT_POSTS_CONFIRM_WAIT_MS). Local stack only.
 */
export function setResultPostsConfirmWaitMs(
  ms: number | null,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (ms === null) {
    confirmWaitMs = null;
    return;
  }
  assertLocalStack('The results-posts confirmation wait override', env);
  if (!Number.isInteger(ms) || ms < 0) throw new Error(`not a wait in milliseconds: ${ms}`);
  confirmWaitMs = ms;
}

/** The overridden confirmation wait, or null (the default applies). */
export function resultPostsConfirmWaitOverride(): number | null {
  return confirmWaitMs;
}

/* ───────────────────────── Results-posts notice sender ───────────────────────── */

type NoticeSender = (n: ResultPostsNotice) => Promise<ResultPostsNoticeResult[]>;
let noticeSender: NoticeSender | null = null;

/**
 * Send results-posts change notices through `fn` instead of SES / Meta (tests capture them).
 * `null` restores the real sender. Local stack only.
 */
export function setResultPostsNoticeSender(
  fn: NoticeSender | null,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (fn === null) {
    noticeSender = null;
    return;
  }
  assertLocalStack('The results-posts notice sender override', env);
  noticeSender = fn;
}

/** The overriding notice sender, or null (the real one sends). */
export function resultPostsNoticeSenderOverride(): NoticeSender | null {
  return noticeSender;
}
