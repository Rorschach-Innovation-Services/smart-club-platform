# Design note — MFA for admins and operators, step-up, revocation

**Status:** Proposal for owner decision (security plan Task 6.2 item 4, December 2026). Nothing
here is built. MFA is deliberately **not** enforced in the `feat/security-phase6-headers` PR: it
needs a break-glass path and the decisions below first.

## Where we are

- Sign-in is Cognito passwordless email OTP (`USER_AUTH`, first factor `EMAIL_OTP`, Essentials
  tier). Whoever controls a mailbox controls the account. An admin (`admin` membership) sees a
  whole union's players, contacts and ID documents; an operator (`{tenantId:'*', role:'operator'}`)
  runs the cross-tenant platform portal.
- The ID token carries `memberships`, stamped by the PreTokenGeneration trigger from the `USER#`
  record. The API trusts that claim for the token's life. Cognito defaults: ID token 60 minutes,
  refresh token 30 days. A removed admin keeps working until the ID token expires, and the SPA
  silently refreshes it for up to 30 days unless the refresh token is revoked.

## Options for the second factor

| Option                                      | For                                                             | Against                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cognito TOTP** (authenticator app)        | Native to the pool; per-user; no extra cost; works on any phone | Cognito MFA settings are pool-wide (`OPTIONAL` vs `ON`), not per role, so "admins only" means `OPTIONAL` plus our own check that admins have enrolled. TOTP is phishable by a live proxy.                                                                                                                        |
| **Passkeys** (Cognito WebAuthn, Essentials) | Phishing-resistant; fast; synced across a person's devices      | A passkey is a _first_ factor in Cognito's choice-based sign-in, not a second one, so "email OTP + passkey" is not a Cognito MFA mode. We would make admins sign in with a passkey and refuse email OTP for that role. Needs `pulumi-aws` 7 (SST 3.x ships 6) or the post-deploy script, as for EMAIL_OTP today. |
| **SMS OTP**                                 | Familiar                                                        | SIM-swap; per-message cost; SNS in af-south-1. Not recommended.                                                                                                                                                                                                                                                  |

**Recommendation:** passkeys as the admin/operator sign-in, with TOTP as the fallback for an
admin who cannot use a passkey. Email OTP stays for club reps (`rep`).

## Enrolment flow

1. Pool goes to MFA `OPTIONAL` with TOTP enabled, and WebAuthn enabled (relying party = each
   tenant's web host; the wildcard platform needs `club.medicoach.co.za` as the RP ID).
2. A new "Security" panel in the portal: "Add a passkey" (`StartWebAuthnRegistration` /
   `CompleteWebAuthnRegistration`) and "Set up an authenticator app" (`AssociateSoftwareToken` /
   `VerifySoftwareToken`, then `SetUserMFAPreference`).
3. A grace period: admins and operators see a banner until enrolled; the PreTokenGeneration
   trigger stamps `amr`-style evidence (`mfa: true` when the session used a passkey or TOTP).
4. After the grace date, the API's `requireAdmin` / operator guard refuses a token without that
   evidence with `403 mfa_required`, and the SPA routes to enrolment. Reps are unaffected.

## Step-up for export and erasure

Exports (cohort and Medicoach bundles, register downloads) and erasure (player/tenant erase,
ID-document delete) need a fresh proof, not just a valid session: the API requires the token's
`auth_time` to be within 5 minutes for those routes and answers `401 step_up_required` otherwise;
the SPA re-runs the passkey/TOTP prompt and retries. Cognito sets `auth_time` on the ID token at
sign-in (a refresh keeps the original), so no extra state is needed.

## Break-glass (must exist before enforcement)

- Two named recovery operators, each with a hardware key (two keys each, one in a safe), outside
  the day-to-day admin set.
- A runbook: an operator who lost every factor is reset by a second operator via
  `AdminSetUserMFAPreference` / deleting the WebAuthn credential, after an out-of-band identity
  check, and the event is written to the audit trail (ADR 0023).
- An emergency switch to turn enforcement off for one tenant (a tenant-config flag, read like the
  other features) rather than redeploying.

## Revocation: short ID tokens and a membership version

Removing an admin today takes up to 60 minutes to bite, and up to 30 days if the refresh token is
not revoked. Two levers:

1. **Shorter ID tokens** (`idTokenValidity`, e.g. 15 minutes) on the web client, and
   `AdminUserGlobalSignOut` (revokes refresh tokens) whenever a membership is removed or a role
   lowered. Cheap; slightly more refresh traffic.
2. **A membership version checked per request.** Store `membershipVersion` on `USER#`, bump it on
   every membership change, stamp it into the token, and have `requireTenantMembership` compare.
   **Not built in this PR:** it needs a `USER#` read on every authenticated request (cost and
   latency on the heaviest pages, which fan out ~50 requests), so it wants a short in-process cache
   (say 60 s) and a decision on how stale is acceptable. With a 60-second cache, a removed admin is
   locked out within a minute instead of an hour.

## Owner decisions

1. Passkeys + TOTP fallback for admins and operators (recommended), or TOTP only.
2. Grace period length and the enforcement date.
3. The two recovery operators and where their spare keys live.
4. ID-token lifetime (15 minutes proposed) and whether to add the membership-version check.
5. The step-up window (5 minutes proposed) and the exact route list.
