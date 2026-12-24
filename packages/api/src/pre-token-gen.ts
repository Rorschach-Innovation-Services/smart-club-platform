/**
 * Cognito PreTokenGeneration trigger.
 *
 * Stamps the user's `memberships` onto the ID token from their USER# record, so
 * authorization (tenant + role + clubIds) travels in the token instead of being a
 * fixed Cognito attribute. Because it reads the DB on every token mint/refresh,
 * role changes and rep handovers take effect by editing the USER# item — no
 * attribute migration. See docs/architecture/0003.
 *
 * Claims must be strings, so `memberships` is JSON-encoded; the API and SPA decode it.
 */
import './instrument.js'; // MUST be first — inits Sentry (no-op without a DSN)
import { Sentry } from './instrument.js';
import type { PreTokenGenerationTriggerHandler } from 'aws-lambda';
import { getUser, putAuditEntry, stampFirstLogin } from './repo.js';
import { noteSignupEmailProven } from './signup-email-proof.js';
import { buildEntry, newAuditScope, type AuditRowSet } from './audit.js';
import { PLATFORM_TENANT, type AuditActor, type Membership } from './types.js';

/**
 * Trigger sources that are a person signing in (ADR 0023, read audit). Token REFRESHES are not
 * sign-ins: they fire every hour of an open session and would drown the feed.
 */
const SIGN_IN_SOURCES: ReadonlySet<string> = new Set([
  'TokenGeneration_Authentication',
  'TokenGeneration_HostedAuth',
  'TokenGeneration_NewPasswordChallenge',
  'TokenGeneration_AuthenticateDevice',
]);

/** At most this many tenants get a sign-in entry (one per distinct membership tenant). */
const SIGN_IN_TENANT_CAP = 10;
/** The sign-in entries must never hold up token issuance for longer than this. */
const SIGN_IN_AUDIT_BUDGET_MS = 1500;
/**
 * Cognito drops a trigger that has not answered in 5 s (a failed sign-in). The audit wait is also
 * capped so the whole invocation ends by this point, leaving room to return the claims.
 */
const SIGN_IN_TOTAL_BUDGET_MS = 4000;

/**
 * How long the sign-in audit may wait, `elapsedMs` into the invocation: at most
 * {@link SIGN_IN_AUDIT_BUDGET_MS}, and never past {@link SIGN_IN_TOTAL_BUDGET_MS}. 0 ⇒ skip it
 * (reported like any audit failure). Pure (exported for tests).
 */
export const signInAuditWaitMs = (elapsedMs: number): number =>
  Math.max(0, Math.min(SIGN_IN_AUDIT_BUDGET_MS, SIGN_IN_TOTAL_BUDGET_MS - elapsedMs));

/**
 * The `user.sign-in` entries for one sign-in: one per distinct tenant the person belongs to (an
 * operator's in the platform partition, operator-only), so each union's admins see their own
 * members' sign-ins. Actor = the Cognito sub with an email/role snapshot, like every entry; no
 * target and no values. Pure (exported for tests).
 */
export function signInAuditSets(
  sub: string,
  email: string | undefined,
  memberships: readonly Membership[],
  triggerSource: string,
  at = new Date().toISOString(),
): AuditRowSet[] {
  if (!SIGN_IN_SOURCES.has(triggerSource)) return [];
  const operator = memberships.some((m) => m.tenantId === PLATFORM_TENANT && m.role === 'operator');
  const byTenant = new Map<string, Membership>();
  for (const m of memberships) if (!byTenant.has(m.tenantId)) byTenant.set(m.tenantId, m);
  const cleanEmail = email?.trim() || undefined;
  return [...byTenant.values()].slice(0, SIGN_IN_TENANT_CAP).map((m) => {
    const actor: AuditActor = {
      kind: 'user',
      key: sub,
      sub,
      ...(cleanEmail ? { email: cleanEmail } : {}),
      role: m.role,
      ...(operator ? { operator: true } : {}),
      via: 'sign-in',
    };
    const scope = newAuditScope({
      at,
      tenant: m.tenantId,
      actor,
      action: 'user.sign-in',
      visibility: m.tenantId === PLATFORM_TENANT ? 'operator' : 'tenant',
    });
    return buildEntry(scope, { status: 200, action: 'user.sign-in', kind: 'read' });
  });
}

/** Write the sign-in entries, bounded in time. Never throws (fail-open, like every entry). */
async function auditSignIn(sets: AuditRowSet[], waitMs: number): Promise<void> {
  if (!sets.length) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    if (waitMs <= 0)
      throw new Error('sign-in audit skipped: no time left before the Cognito deadline');
    await Promise.race([
      Promise.all(sets.map((set) => putAuditEntry(set))),
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error('sign-in audit timed out')), waitMs);
      }),
    ]);
  } catch (err) {
    try {
      Sentry.captureException(err);
      console.error(
        JSON.stringify({
          msg: 'audit-write-failed',
          action: 'user.sign-in',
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

// ⚠️ Sign-in hot path. Deliberately NOT wrapped with Sentry.wrapHandler — that would
// add flush latency to every token mint and could surface init errors on the auth
// path. We only instrument the one call that can currently reject the handler
// (getUser), capturing + flushing the error before re-throwing so the FAIL behaviour
// is byte-for-byte unchanged. The happy path makes zero Sentry calls.
export const handler: PreTokenGenerationTriggerHandler = async (event) => {
  const startedAt = Date.now();
  const sub = event.request.userAttributes.sub;
  let user;
  try {
    user = sub ? await getUser(sub) : null;
  } catch (err) {
    Sentry.captureException(err); // never throws
    await Sentry.flush(2000).catch(() => {}); // best-effort, error path only
    throw err; // preserve existing behaviour: a read failure rejects token issuance
  }
  const memberships = user?.memberships ?? [];

  // Best-effort: stamp first-ever sign-in so Team & Access can show pending→active.
  // This writes the USER# Dynamo item (NOT a Cognito attribute), so it can't re-fire
  // the trigger, and `stampFirstLogin` is conditional (once per lifetime). Wrapped in
  // its OWN try/catch that can never reject the handler — a failed status stamp must
  // not block token issuance (that would be a sign-in outage). stampFirstLogin already
  // swallows internally; this is belt-and-braces.
  if (sub) {
    try {
      await stampFirstLogin(sub);
    } catch {
      // never let a status-stamp failure break sign-in
    }
  }

  // A club self-signup waits for its rep to prove their email (security plan Task 1.2): a
  // token mint IS that proof, because the only way in is the emailed one-time code. Bounded
  // and fail-open like the stamp above. A pending rep has no membership, so the claims
  // below are `[]` for them until an admin approves.
  if (sub) await noteSignupEmailProven(sub);

  // Read audit (ADR 0023): who signed in, per tenant. Fail-open and time-bounded: an audit
  // failure must never block token issuance.
  if (sub) {
    try {
      await auditSignIn(
        signInAuditSets(sub, event.request.userAttributes.email, memberships, event.triggerSource),
        signInAuditWaitMs(Date.now() - startedAt),
      );
    } catch {
      // never let the sign-in audit break sign-in
    }
  }

  event.response = {
    claimsOverrideDetails: {
      claimsToAddOrOverride: {
        memberships: JSON.stringify(memberships),
      },
    },
  };

  return event;
};
