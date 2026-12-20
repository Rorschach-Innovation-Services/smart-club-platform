/**
 * Cloudflare Turnstile bot check for the public signup and registration forms (security plan
 * Task 1.2): the club signup, the official signup and the public player registration.
 *
 * The SPA renders the widget with the site key (`VITE_TURNSTILE_SITE_KEY`) and sends the token
 * it gets as `turnstileToken` in the POST body. The API sends that token to Cloudflare's
 * Siteverify endpoint with the secret key (`TURNSTILE_SECRET_KEY`, the `TurnstileSecretKey`
 * SST secret) and refuses the form unless Cloudflare says it passed, for the same form
 * (`action`). A token is single-use and lives 300 seconds.
 *
 * NOT CONFIGURED = OPEN. While the secret is empty (every stage until the owner creates the
 * Turnstile widget, and always in dev:local and the tests), the check passes: it logs a
 * warning and counts `TurnstileUnconfigured`. That keeps every form working before the keys
 * exist. Once the secret is set the check is enforced:
 *   - no token, or Cloudflare says it failed → 403 `{ code: 'bot_check_failed' }`;
 *   - Cloudflare unreachable, slow (5 s) or answering garbage → 503 `{ code: 'bot_check_unavailable' }`
 *     (fail closed: a public form that admits everyone whenever Cloudflare blips is no check).
 * Every outcome but a pass is counted (`TurnstileFailed`, `TurnstileUnavailable`).
 */
import { HttpError } from './auth.js';
import { emitMetric } from './metrics.js';

export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/** The forms that carry a Turnstile widget; each is also the widget's `action`. */
export type TurnstileAction = 'club-signup' | 'official-signup' | 'player-registration';

/** Metric names this module emits (EMF namespace SmartClub, see metrics.ts). */
export const TURNSTILE_METRICS = {
  unconfigured: 'TurnstileUnconfigured',
  failed: 'TurnstileFailed',
  unavailable: 'TurnstileUnavailable',
} as const;

const TIMEOUT_MS = 5000;
/** Cloudflare's documented maximum token length. */
const MAX_TOKEN_LENGTH = 2048;

type Fetch = typeof fetch;
let fetchImpl: Fetch | null = null;

/** Replace the HTTP client (tests only: Cloudflare is an external service). Null restores fetch. */
export function setTurnstileFetchForTests(f: Fetch | null): void {
  fetchImpl = f;
}

/** The secret, read per call so a test can set or clear it. Empty = not configured. */
const secretKey = (): string => (process.env.TURNSTILE_SECRET_KEY ?? '').trim();

interface SiteverifyResult {
  success?: boolean;
  action?: string;
  'error-codes'?: string[];
}

/**
 * Check a form's Turnstile token. Resolves when the form may proceed; throws HttpError 403
 * (failed) or 503 (Cloudflare unavailable) otherwise. See the module comment for the
 * not-configured case.
 */
export async function verifyTurnstile(
  token: unknown,
  action: TurnstileAction,
  remoteIp?: string,
): Promise<void> {
  const secret = secretKey();
  if (!secret) {
    console.warn(
      JSON.stringify({ msg: 'turnstile-unconfigured', action, note: 'bot check skipped' }),
    );
    emitMetric(TURNSTILE_METRICS.unconfigured, { Form: action });
    return;
  }
  const refuse = (reason: string): never => {
    emitMetric(TURNSTILE_METRICS.failed, { Form: action });
    console.warn(JSON.stringify({ msg: 'turnstile-failed', action, reason }));
    throw new HttpError(403, 'the security check failed: refresh the page and try again', {
      code: 'bot_check_failed',
    });
  };
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH)
    return refuse('missing-or-malformed-token');

  const form = new URLSearchParams({ secret, response: token });
  if (remoteIp) form.set('remoteip', remoteIp);
  let result: SiteverifyResult;
  try {
    const res = await (fetchImpl ?? fetch)(SITEVERIFY_URL, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    result = (await res.json()) as SiteverifyResult;
    if (!result || typeof result.success !== 'boolean') throw new Error('unexpected response');
  } catch (err) {
    emitMetric(TURNSTILE_METRICS.unavailable, { Form: action });
    console.error(
      JSON.stringify({
        msg: 'turnstile-unavailable',
        action,
        error: err instanceof Error ? err.name : 'Error',
      }),
    );
    throw new HttpError(503, 'the security check is unavailable: try again in a minute', {
      code: 'bot_check_unavailable',
    });
  }
  if (!result.success) return refuse((result['error-codes'] ?? []).join(',') || 'failed');
  // A token solved on another form must not open this one.
  if (result.action !== action) return refuse('action-mismatch');
}

/** The caller's IP as API Gateway saw it (Lambda only; undefined elsewhere). */
export function sourceIpOf(env: unknown): string | undefined {
  const ip = (env as { event?: { requestContext?: { http?: { sourceIp?: unknown } } } } | undefined)
    ?.event?.requestContext?.http?.sourceIp;
  return typeof ip === 'string' && ip ? ip : undefined;
}
