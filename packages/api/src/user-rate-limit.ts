/**
 * Per-user request limiter (security plan Task 2.2, OWASP API4).
 *
 * Every authenticated request counts against its Cognito `sub` in a fixed one-minute window: ONE
 * conditional UpdateItem `ADD` per request, no read, and a TTL on the counter item (see
 * repo.bumpUserCounter). Over the limit the request is refused with 429 `rate-limited`. The API
 * Gateway default-route throttle in `sst.config.ts` is the coarse, platform-wide cap in front of
 * this one; this one stops a single signed-in account (the d6 playbook) from using the whole of
 * that budget.
 *
 * Fails OPEN: a DynamoDB error lets the request through and emits `UserRateLimitError`, which
 * `SecurityAlarms` watches, so a broken limiter is loud rather than silently off.
 *
 * The same counter primitive backs the per-person daily caps on single routes
 * ({@link takeDailyAllowance}): clearance requests and the admin player export.
 */
import type { Context } from 'hono';
import { HttpError, type HonoEnv } from './auth.js';
// repo is loaded on first use, not at import: `auth.ts` imports this module, and many pure modules
// (and their unit tests, which set no TABLE_NAME) import `auth.ts` for HttpError alone.
import type * as RepoModule from './repo.js';
import { Sentry } from './instrument.js';
import { METRICS, emitMetric } from './metrics.js';

/**
 * Requests one person may make per minute. The heaviest real page, the admin register, fans out
 * one roster read per club (12-50 clubs), plus a handful of other queries, so a busy admin makes
 * well under 150 in a minute. 300 leaves room for a second tab; a script walking IDs does not get
 * far at five requests a second.
 */
export const USER_REQUESTS_PER_MINUTE = 300;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

let clock: () => number = () => Date.now();
let requestsPerMinute = USER_REQUESTS_PER_MINUTE;
type BumpUserCounter = typeof RepoModule.bumpUserCounter;
const repoBump: BumpUserCounter = async (...args) =>
  (await import('./repo.js')).bumpUserCounter(...args);
let bumpCounter: BumpUserCounter = repoBump;
/**
 * The offline stack (LOCAL_AUTH=1, never set in AWS) skips the per-minute limiter, so the
 * integration suites, which make thousands of requests as one dev identity, are not throttled.
 * The limiter's own suite turns it on with {@link setUserRateLimitForTests}.
 */
let applyToLocalAuth = false;

/** Tests only: pin the limiter's clock (null restores Date.now). */
export function setRateLimitClockForTests(now: (() => number) | null): void {
  clock = now ?? (() => Date.now());
}

/**
 * Tests only: lower the per-minute limit and/or replace the counter write (to inject a storage
 * failure). Call with no argument to restore the defaults.
 */
export function setUserRateLimitForTests(
  opts: { limit?: number; bump?: BumpUserCounter; localAuth?: boolean } = {},
): void {
  requestsPerMinute = opts.limit ?? USER_REQUESTS_PER_MINUTE;
  applyToLocalAuth = opts.localAuth ?? false;
  bumpCounter = opts.bump ?? repoBump;
}

function failOpen(err: unknown, what: string): void {
  emitMetric(METRICS.userRateLimitError, { limiter: what });
  try {
    Sentry.captureException(err);
    console.error(
      JSON.stringify({
        msg: 'user-rate-limit-failed',
        limiter: what,
        error: err instanceof Error ? err.name : 'Error',
      }),
    );
  } catch {
    /* never let reporting break a request */
  }
}

/**
 * Count this request against the caller's per-minute budget; throw 429 past it. Called from
 * `authenticate` once the caller is known, so it covers every signed-in route. Counted once per
 * request even if two middleware chains both authenticate it.
 */
export async function enforceUserRateLimit(
  c: Context<HonoEnv>,
  sub: string,
  opts: { localAuth?: boolean } = {},
): Promise<void> {
  if (c.get('rateCounted') || !sub) return;
  if (opts.localAuth && !applyToLocalAuth) return;
  c.set('rateCounted', true);
  const minute = Math.floor(clock() / MINUTE_MS);
  let allowed = true;
  try {
    // Expire an hour after the window: TTL is lazy, and nothing ever reads an old window.
    allowed = await bumpCounter(
      sub,
      `W#${minute}`,
      requestsPerMinute,
      Math.floor(((minute + 60) * MINUTE_MS) / 1000),
    );
  } catch (err) {
    failOpen(err, 'requests');
    return;
  }
  if (!allowed) {
    emitMetric(METRICS.userRateLimited, { limiter: 'requests' });
    throw new HttpError(429, 'Too many requests. Wait a minute and try again.', {
      code: 'rate-limited',
    });
  }
}

/**
 * Take `amount` units (default one) of a per-person DAILY allowance for a single action (UTC day).
 * Returns false when they do not fit in what is left of the day's allowance (nothing is taken); true otherwise, including when the counter could not be written
 * (fail open, with the error metric).
 */
export async function takeDailyAllowance(
  sub: string,
  action: string,
  limit: number,
  amount = 1,
): Promise<boolean> {
  const day = Math.floor(clock() / DAY_MS);
  try {
    const ok = await bumpCounter(
      sub,
      `${action}#${day}`,
      limit,
      Math.floor(((day + 2) * DAY_MS) / 1000),
      amount,
    );
    if (!ok) emitMetric(METRICS.userRateLimited, { limiter: action.toLowerCase() });
    return ok;
  } catch (err) {
    failOpen(err, action.toLowerCase());
    return true;
  }
}
