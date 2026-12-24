/**
 * Email proof for club self-signups (security plan Task 1.2), run by the PreTokenGen trigger.
 *
 * A self-signup provisions the rep's login WITHOUT `email_verified` and with no membership.
 * The only way to get a token for that login is the emailed one-time code, so the first token
 * mint after the signup proves the person controls the address. This stamps `emailProvenAt`
 * on the login's undecided signups (repo.markSignupEmailProven: one Query by sub, empty for
 * nearly every sign-in), and Approve refuses a signup without it.
 *
 * Sign-in hot path: bounded in time and fail-open. A failure here never blocks a token; the
 * signup just stays unconfirmed until the next sign-in or refresh stamps it.
 */
import { Sentry } from './instrument.js';
import { markSignupEmailProven } from './repo.js';

/** The stamp must never hold up token issuance for longer than this. */
const BUDGET_MS = 1000;

export async function noteSignupEmailProven(sub: string, at = new Date().toISOString()) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      markSignupEmailProven(sub, at),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('signup email proof timed out')), BUDGET_MS);
      }),
    ]);
  } catch (err) {
    try {
      Sentry.captureException(err);
      console.error(
        JSON.stringify({
          msg: 'signup-email-proof-failed',
          error: err instanceof Error ? err.name : 'Error',
        }),
      );
    } catch {
      /* never let reporting break sign-in */
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}
