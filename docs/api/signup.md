# API — Club self-registration (public)

Clubs join the platform by registering **themselves**: an admin generates one tenant-wide
signup link and shares it; a club rep opens it and enters their own contact details and the
club's name + district. That files a **pending signup**. Nothing is visible to the rep yet:

1. The platform provisions the rep's login (a Cognito user with **no** membership and **no**
   `email_verified` stamp). Signing in with it reaches the "No access" screen.
2. The rep signs in once with the emailed one-time code. That sign-in proves the address is
   theirs, and the signup shows **Email confirmed** in the admin queue.
3. A tenant admin approves the signup (Admin, _Club signups_). Approve writes the club and
   gives the rep a `rep` membership for it; the rep sees the club from their next sign-in.
   Reject writes no club. It deletes the login only when the signup created it and nobody
   has proved the address (see "Which logins a signup may delete").
4. A signup whose email is not proven within **72 hours** expires and is removed.

Like the player-registration link, the signup token is global and **self-describes its
tenant**, distinguished by `kind: "club-signup"` on the `TOKEN#` item (and no `clubId`).
One token is active per tenant at a time; its pointer lives in
`TenantConfig.clubSignupLink` so admins can retrieve and revoke it.

## Why the approval and the email proof (security plan Task 1.2)

Before this change one public POST created a club and a working rep login for any email
address, and stamped `email_verified: true` without proof. Anyone holding a forwarded link
could create clubs, and anyone could create an account in someone else's name.

- **Approval.** A person in the union office looks at every signup before it becomes a club.
  The club record is not written until then, so no club listing, report or export has to
  filter pending clubs out.
- **Email proof.** The login's only first factor is the emailed code (`EMAIL_OTP`), so the
  first token mint for the login proves the person controls the mailbox. The PreTokenGen
  trigger stamps `emailProvenAt` on that login's undecided signups
  (`signup-email-proof.ts`; bounded to 1 s and fail-open, so it never blocks a sign-in), and
  Approve refuses (`409 email_unconfirmed`) until the stamp exists. Cognito marks the address
  verified itself when the code is entered, so the API no longer claims it. Admin invites
  still stamp `email_verified: true`, because an admin chose the address.
- **Limit.** If someone files a signup with another person's email, and that person then
  signs in (with an account they already have under that address), the sign-in confirms the
  email. The admin's approval is still the gate: the queue shows the club name, the rep name
  and the email.

## Admin link management (admin-only)

### `GET /admin/club-signup-link` — is a link active?

```
200 → { clubSignupLink: { createdAt, expiresAt } | null }
```

Presence, creation time and expiry only, **never the token** (`Cache-Control: no-store`). The
SPA reads this on every admin load, so it is not audited. `expiresAt` is always present in the
answer: a link minted before expiry existed shows `createdAt + 30 days`. An expired link is
still reported here (so the Settings card can say it has expired) but cannot be copied.

### `POST /admin/club-signup-link/copy` — copy the link

```
200 → { clubSignupLink: { token, createdAt, expiresAt } }
404 → no active link: none, or one the public signup page would refuse as expired (past its
      expiresAt; a legacy link past the stored cutoff, or past createdAt + 30 days without one)
```

The only read that returns the live token. The SPA calls it when the admin clicks Copy link,
Email or WhatsApp, and builds the shareable URL client-side:
`https://<tenant-host>/signup?t=<token>`. Each call is audited once as `link.copy` (target
`signup-link` / `club`); the token is never written to the audit entry or the request log.
Admin-only like the rest of `/admin/*`; `Cache-Control: no-store`.

### `POST /admin/club-signup-link` — generate / rotate

Mints a fresh `crypto.randomUUID()` token and revokes the previous one (the old link stops
working immediately). `200 → { clubSignupLink: { token, createdAt, expiresAt } }`.

### `DELETE /admin/club-signup-link` — revoke

Deletes the token and clears the config pointer. `200 → { ok: true }`.

> The pointer is written with a targeted update (never the whole-config merge), and
> `PUT /tenant/config` strips `clubSignupLink` from patches — a concurrent Settings save
> can't resurrect a revoked link. The pointer is also the source of validity: the public
> routes require the token to match the tenant's current `clubSignupLink`, so a TOKEN#
> item orphaned by a partial rotation/revoke failure is inert.

## Link expiry

Club and official signup links (`/admin/official-signup-link/:role`, docs/api/officials.md)
work for **30 days** (`SIGNUP_LINK_TTL_DAYS`, `signup-links.ts`).

- A link minted now stores `expiresAt` on its `TOKEN#` item in epoch seconds. That is also
  the table's TTL attribute, so DynamoDB deletes the item some time (up to days) after it
  expires. The routes check the time themselves and answer `410 { code: "link_expired" }`.
- A link minted **before** this change has no `expiresAt`. It expires 30 days after its
  stored `createdAt`; every signup link has always stored one. **A link older than 30 days
  stops working the moment this ships**: the admin generates a new one.
- A token with neither field stays valid and counts the `SignupLinkWithoutExpiry` metric
  (namespace `SmartClub`, dimension `LinkKind`). The app never wrote such a token; the
  metric shows whether one is still in use. `SignupLinkExpired` counts refused expired links.

## The token in the request

The signup pages read `?t=` once, keep the token in memory, remove it from the address bar
(a history replace through the router, `src/linkToken.ts`) and send it in the POST body as
`token`. The browser history, a screenshot or a pasted address no longer carries the
credential. The GET still sends `?t=` on the API request (a GET has no body); that URL is
never shown in the address bar.

The POST routes still read `?t=` when the body has none, so a page loaded from an older
bundle keeps working. A full reload after the token was removed finds no token and shows
"Link not valid"; the visitor opens the link again. Player registration links
(`/register/:clubId?t=`) are unchanged.

## Turnstile (bot check)

The club signup, official signup and public player registration forms carry a Cloudflare
Turnstile widget (`src/TurnstileWidget.tsx`). The form sends its answer as `turnstileToken`;
the API checks it with `https://challenges.cloudflare.com/turnstile/v0/siteverify`
(`turnstile.ts`) after the cheap field validation and **before** the rate counter or any
write, and requires the answer's `action` to be the form's (`club-signup`,
`official-signup`, `player-registration`).

| Outcome                                                        | Answer                                                        | Metric                  |
| -------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------- |
| Passed                                                         | the route continues                                           | none                    |
| Missing, malformed, failed, or another form's                  | `403 { code: "bot_check_failed" }`                            | `TurnstileFailed`       |
| Cloudflare unreachable: network error, 5 s timeout or HTTP 5xx | **passes** (fail open), logs `turnstile-failed-open`, alarmed | `TurnstileFailedOpen`   |
| Cloudflare reachable but answering without a verdict (garbled) | `503 { code: "bot_check_unavailable" }`                       | `TurnstileUnavailable`  |
| **No secret configured**                                       | **passes**, logs `turnstile-unconfigured`                     | `TurnstileUnconfigured` |

> **Cloudflare unreachable fails OPEN (owner decision, Dec 2026).** When Siteverify cannot be
> reached (a network error, the 5 s timeout, or an HTTP 5xx), the form proceeds without a bot
> check rather than locking every public form for the length of a Cloudflare outage. It is loud:
> each one counts `TurnstileFailedOpen`, which pages through the `TurnstileFailedOpen` alarm (1 in
> 5 minutes, `SecurityAlarms` topic), and logs `turnstile-failed-open`. Only a missing verdict is
> admitted: a token Cloudflare FAILED is always refused with `403 bot_check_failed`, and the
> routes' rate limits and the signup approval queue still apply.

> **Not configured means not checked.** With the `TurnstileSecretKey` secret empty (the
> default on every stage) the check passes every request, writes a `turnstile-unconfigured`
> warning to the API log and counts `TurnstileUnconfigured`. This keeps local development,
> tests and a stage nobody has set up working. Once the secret is set, the check fails
> **closed**: a Cloudflare outage refuses the public forms with `503`.

Setup, per stage (Cloudflare dashboard → Turnstile → Add widget; add every web host of the
stage, vanity hosts included, as a hostname; widget mode Managed):

```sh
npx sst secret set TurnstileSiteKey <site key> --stage <stage>     # public, baked into the SPA build
npx sst secret set TurnstileSecretKey <secret key> --stage <stage> # API only
```

Then deploy: the site key is read at build time (`VITE_TURNSTILE_SITE_KEY`), the secret at
deploy time (`TURNSTILE_SECRET_KEY`). Set both together: a site key without the secret shows
a widget nobody checks, and a secret without the site key refuses every submit (`403`).

Alarms (sst.config.ts, `SignupAlarms` topic): `TurnstileFailedSpike` (25 failures in 5
minutes), `TurnstileUnavailable` (3 in 5 minutes), `ClubSignupBurst` (10 signups filed in
an hour) and `ClubSignupQueueNearCap` (a queue at 40 proven signups), see below.

## `GET /club-signup?t=<token>` — validate the link (public)

```
200 → { tenant, orgName, districts: string[] }
400 → missing token
404 → invalid/revoked token, wrong token kind, pointer mismatch, or erased tenant
410 → { code: "link_expired" }
```

> `districts` is the tenant's resolved list (operator-managed; legacy rows fall back to
> the shared defaults). A freshly created client has `districts: []` — the signup page
> shows a "not open yet" notice and every POST district is rejected until the operator
> configures the list.

## `POST /club-signup` — file a club signup (public)

Body:

```jsonc
{
  "token": "…", // the link's token (falls back to ?t= when absent)
  "clubName": "Kingsmead CC", // required, ≤ 80 chars, must slug to a non-empty id
  "district": "…", // required, one of the TENANT's districts (GET returns the list)
  "repName": "…", // required, ≤ 80 chars — becomes the club's chair contact
  "repEmail": "…", // required — becomes the rep's login identity (normalized lowercase)
  "repCell": "…", // optional, ≤ 20 chars, a South African cell
  "turnstileToken": "…", // the Turnstile answer (see above)
}
```

Order: token → field validation → Turnstile → hourly cap → daily cap → expired-signup sweep →
collision check → queue cap → login → pending row → token re-check.

- **Pending row.** `TENANT#<t>#SIGNUP` / `CLUB#<clubId>` holds the form data, the rep's
  `sub`, `status: "pending"` and `submittedAt`. `submittedAt` is also the club's implied
  POPIA consent time (the form carries a storage notice; see popia-compliance.md). A global
  pointer `SIGNUPSUB#<sub>` / `<tenant>#<clubId>` lets PreTokenGen find the login's signups
  with one Query.
- **Login.** Idempotent Cognito provisioning, **without** `email_verified` and without any
  `USER#` record or membership. A person who already has an account keeps it unchanged. The
  row records `createdBySignup`: `true` when this signup created the login, `false` when the
  address already had one.
- **Expiry.** An unproven row and its pointer carry a DynamoDB TTL (`expiresAt`) of
  `submittedAt` + 72 hours + 7 days; proving the email removes it from both. At 72 hours an
  unproven signup is **expired**: it no longer counts, collides or shows in the queue, and a
  later sign-in no longer proves it. The next signup or queue read in that tenant removes it
  (a conditional delete of the row and pointer, off the tenant Query those already run; no
  scan, no schedule), and deletes its login under the rule below. The TTL is only the backstop
  for a tenant nobody visits; it is a week later so the sweep, which knows about Cognito,
  normally reaches the row first. Metrics: `ClubSignupExpired`, and `ClubSignupSweepFailed`
  when a removal fails (logged; the row is left out of the answer either way).
- **Replay.** The same club name (or id) with the same email answers
  `200 { clubId, replayed: true, status }` and writes nothing: `status: "pending"` while the
  signup waits, `"active"` when the club exists and its chair email matches. A replay never
  grants anything; a removed membership is restored by an admin (Team & Access), not by
  resubmitting.
- **Name collision.** The same name, or a name that slugs to the same id, from a _different_
  email is `409 { code: "name_taken" }`, checked against existing clubs **and** undecided
  signups. A rejected signup's name is free again.
- **Caps.** The per-token hourly cap (30) as before; a per-token daily cap of **20**
  (`SIGNUPS_PER_DAY`, `429`, metric `ClubSignupDailyCapped`; the API has no per-IP limiter to
  use instead); and at most **50** undecided **email-proven** signups per tenant (`429`).
  Only proven signups count toward the 50, so junk filed under addresses nobody proves
  cannot lock the queue: it expires after 72 hours. The daily cap bounds how much junk one
  leaked link can file, at the cost that a flood through the link refuses real signups
  until the next day (rotate the link).
- **Queue depth.** Each signup and each queue read reports the tenant's proven count as
  `ClubSignupQueueDepth`; the `ClubSignupQueueNearCap` alarm fires when it reaches 40 (80% of
  the cap).
- **Link revoked mid-request.** After its writes the route reads the token again. If it was
  revoked meanwhile (a tenant erasure revokes it first; an admin revoke or rotation does
  too), it deletes the pending row and pointer, deletes the login under the rule below, and
  answers `410` with no audit row. If that second read itself fails, the route
  answers `500`, keeps the row and records the `club.signup` entry (outcome `failed`).
- **Metric.** Each filed signup counts `ClubSignupFiled`; the `ClubSignupBurst` alarm fires at
  10 in an hour (a farmed or leaked link).

```
202 → { clubId, clubName, email, status: "pending" }
200 → { clubId, replayed: true, status: "pending" | "active" }
400 → missing/invalid fields, bad district, empty-slug name
403 → { code: "bot_check_failed" }
404 → invalid/revoked token or erased tenant
409 → { error, code: "name_taken" }
410 → { code: "link_expired" }, or "this sign-up link is no longer valid" (revoked mid-request)
429 → too many signups this hour or today through this link, or too many signups waiting
503 → { code: "bot_check_unavailable" } (Cloudflare answered without a verdict; unreachable fails open)
```

## The approval queue (admin-only)

All three routes sit under `/admin/*`: a token with an `admin` membership **in the
request's tenant** (`x-tenant` / host). An admin of another tenant gets `403` there and `404`
in their own tenant (rows are keyed by tenant). A rep gets `403`; no token gets `401`.

### `GET /admin/club-signups`

Live undecided signups, oldest first (`Cache-Control: no-store`: they carry contact
details). Expired ones are removed first, as above.

```
200 → [{ clubId, clubName, district, repName, repEmail, repCell, submittedAt,
         emailConfirmed, status: "pending" | "approved" }]
```

`status: "approved"` appears only for an approval cut short half-way (the next Approve
finishes it).

### `POST /admin/club-signups/:clubId/approve`

1. Refused while the rep has not signed in once: `409 { code: "email_unconfirmed" }`.
2. Refused when another club now has the name or id: `409 { code: "name_taken" }`.
3. A conditional claim (`status = pending` → `approved`, with `decidedAt` / `decidedBy`).
4. Writes the club as the old self-signup did (slug id, neutral affiliation, rep on
   `exco.chair`, the tenant's document catalogue, `onboardedVia: "self-signup"`,
   `signupConsentAt = submittedAt`) plus `signupApprovedAt` / `signupApprovedBy`.
5. Ensures the rep's membership (`ensureSignupMembership`): a new `rep` membership
   (`invitedBy: "self-signup"`), the club appended to an existing rep membership, or an
   existing admin membership left alone.
6. Closes the row: removes the contact fields and the `sub`, deletes the pointer, and sets a
   30-day `expiresAt` (TTL), leaving a small tombstone.

Idempotent. A second click, or two clicks at once, writes the club once: the other request
answers `200 { replayed: true }` and records no audit entry. An approval cut short after the
claim is finished by the next Approve, which recognises the club it wrote (`onboardedVia` +
`signupConsentAt`).

```
200 → { clubId, status: "approved" } | { clubId, status: "approved", replayed: true }
404 → no such signup
409 → email_unconfirmed | name_taken | signup_rejected
```

### `POST /admin/club-signups/:clubId/reject`

A conditional claim (`pending` → `rejected`), then the row closes as above, and the login is
deleted under the rule below. No club is written. A repeat answers
`200 { replayed: true }` with no audit entry. An approved signup cannot be rejected
(`409 { code: "signup_approved" }`): delete the club instead.

```
200 → { clubId, status: "rejected" } | { clubId, status: "rejected", replayed: true }
404 → no such signup
409 → signup_approved
```

## Which logins a signup may delete

Anyone holding the link can file a signup with somebody else's email, and that person may
already have a login (an invite whose `USER#` record was later removed, or another flow).
So when a signup goes (reject, expiry, a lost race, a link revoked mid-request, erasure) its
login is deleted only when **all** of these hold:

1. the signup created it (`createdBySignup: true`; a row without the field never deletes);
2. there is no `USER#` record;
3. no other undecided signup points at it;
4. Cognito does not show `email_verified=true` (AdminGetUser). Any error reading it keeps
   the login.

Otherwise the login is kept and counted as `SignupLoginKept` (dimensions `Reason`:
`not-created` | `user-record` | `other-signup` | `email-verified`, and `Why`). A deletion
counts `SignupLoginDeleted`.

## Existing data at deploy

- Clubs created by self-signup before this change stay as they are, with their reps.
- There are no pending rows before the deploy. A signup filed from a page still open on the
  old bundle (no `turnstileToken`, token in `?t=`) works while the Turnstile secret is unset,
  and gets `403 bot_check_failed` once it is set; the visitor reloads the page.
- Logins minted by the old self-signup keep their `email_verified: true` stamp.

## Erasure

Tenant erasure deletes the tenant's pending rows and their pointers, and plans the reps of
undecided signups as members to remove under the same rule (a signup in another tenant
counts as "another pointer"). The CLI (`erase-tenant.ts`) reads `email_verified` from Cognito
for both `--dry-run` and `--confirm`; called without that check, `runTenantErasure` deletes
no rep login.
