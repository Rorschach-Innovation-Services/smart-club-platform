# API — Club self-registration (public)

Clubs join the platform by registering **themselves**: an admin generates one tenant-wide
signup link and shares it; a club rep opens it, enters their own contact details and the
club's name + district, and the platform creates **both the club and the rep's account**
(Cognito user + a `rep` membership scoped to the new club). The rep then signs in with the
normal email OTP — PreTokenGen picks up the new membership with no further admin action.
There is no approval gate: the club is immediately visible in the admin console.

Like the player-registration link, the signup token is global and **self-describes its
tenant**, distinguished by `kind: "club-signup"` on the `TOKEN#` item (and no `clubId`).
One token is active per tenant at a time; its pointer lives in
`TenantConfig.clubSignupLink` so admins can retrieve and revoke it.

## Admin link management (admin-only)

### `GET /admin/club-signup-link` — is a link active?

```
200 → { clubSignupLink: { createdAt } | null }
```

Presence and creation time only, **never the token** (`Cache-Control: no-store`). The SPA reads
this on every admin load, so it is not audited.

### `POST /admin/club-signup-link/copy` — copy the link

```
200 → { clubSignupLink: { token, createdAt } }
404 → no active link
```

The only read that returns the live token. The SPA calls it when the admin clicks Copy link,
Email or WhatsApp, and builds the shareable URL client-side:
`https://<tenant-host>/signup?t=<token>`. Each call is audited once as `link.copy` (target
`signup-link` / `club`); the token is never written to the audit entry or the request log.
Admin-only like the rest of `/admin/*`; `Cache-Control: no-store`.

### `POST /admin/club-signup-link` — generate / rotate

Mints a fresh `crypto.randomUUID()` token and revokes the previous one (the old link stops
working immediately). `200 → { clubSignupLink }`.

### `DELETE /admin/club-signup-link` — revoke

Deletes the token and clears the config pointer. `200 → { ok: true }`.

> The pointer is written with a targeted update (never the whole-config merge), and
> `PUT /tenant/config` strips `clubSignupLink` from patches — a concurrent Settings save
> can't resurrect a revoked link. The pointer is also the source of validity: the public
> routes require the token to match the tenant's current `clubSignupLink`, so a TOKEN#
> item orphaned by a partial rotation/revoke failure is inert.

## `GET /club-signup?t=<token>` — validate the link (public)

```
200 → { tenant, orgName, districts: string[] }
400 → missing token
404 → invalid/revoked token, wrong token kind, pointer mismatch, or erased tenant
```

> `districts` is the tenant's resolved list (operator-managed; legacy rows fall back to
> the shared defaults). A freshly created client has `districts: []` — the signup page
> shows a "not open yet" notice and every POST district is rejected until the operator
> configures the list.

## `POST /club-signup?t=<token>` — register a club (public)

Body:

```jsonc
{
  "clubName": "Kingsmead CC", // required, ≤ 80 chars, must slug to a non-empty id
  "district": "…", // required, one of the TENANT's districts (GET returns the list)
  "repName": "…", // required, ≤ 80 chars — becomes the club's chair contact
  "repEmail": "…", // required — becomes the rep's login identity (normalized lowercase)
  "repCell": "…", // optional, ≤ 20 chars
}
```

Behaviour:

- **Club:** built like the old admin onboard (slug id, neutral affiliation state), with the
  rep landing on `exco.chair`, plus provenance: `onboardedVia: "self-signup"`,
  `signupConsentAt`, `changedBy: <repEmail>`. Consent is **implied by submitting** the form
  (which carries a storage notice, no checkbox); `signupConsentAt` is stamped server-side at
  submit time (see popia-compliance.md).
- **Account:** idempotent Cognito provisioning + membership write. A brand-new email gets a
  `rep` membership (`invitedBy: "self-signup"`); an existing rep in the tenant has the new
  club **appended** to their `clubIds` (never duplicated); an existing **admin** keeps their
  membership untouched (admins already see every club).
- **Replay:** re-submitting the same club name with the same email returns
  `200 { clubId, replayed: true }` instead of an error (covers double-clicks and retries) —
  the page routes the rep to sign-in. A replay re-ensures the account and membership, writes
  no club and no audit row.
- **Name collision:** the same name (or a name that slugs to the same id) submitted by a
  _different_ email is `409` with `code: "name_taken"` — the rep must choose another name;
  they are **not** sent to sign-in.
- **Abuse:** the unguessable, admin-revocable token is the gate, backed by a per-token
  hourly rate cap. No TTL — rotation is an admin action.
- **Link revoked mid-request:** after its writes the route checks the token again, on a first
  signup and on a replay alike. If it was revoked meanwhile (a tenant erasure revokes it
  first; an admin revoke or rotation does too), the request undoes what it wrote and answers
  `410`, with no audit row:
  - a first signup deletes the club it created; a replay leaves the club alone (an earlier
    request created it, and the erasure deletes it);
  - the membership change is undone by what it was. A new `USER#` record (no record existed,
    e.g. the erasure had just deleted the chair's) is deleted along with its Cognito account.
    A new membership on an existing record is dropped, and the user keeps their memberships
    in other unions. A club appended to an existing rep membership in this union is taken
    off it, and their other clubs are meant to stay. An admin's membership, or one that
    already held the club, was not changed and is left as is.
  - limit: `ensureSignupMembership` and the undo are unguarded read-modify-writes of the
    `USER#` record. During a tenant erasure, a signup that reads the record in the
    milliseconds before the erasure deletes or rewrites it can write it back, so a
    membership can be resurrected. Rerunning the erasure removes it; this is a limit, not a
    guarantee that other clubs or the erasure's removals always stand.
  - if an admin rotates the link while a chair's replay is in flight, the replay is undone
    and answers `410` like any other. When the replay was restoring the chair's missing
    membership, that write is undone: the club stays without a rep who can sign in, and the
    union must invite the chair (Team & Access). A chair whose membership already held the
    club keeps it.
- **Re-check read fails:** if the second token read itself fails (a DynamoDB error), the
  request answers `500` and keeps what it wrote. A first signup still records its audit row
  for the club (`club.signup`, outcome `failed`), because a retry takes the replay path,
  which writes no audit row. A replay keeps the membership it wrote and writes no audit row
  either (the club's trail is unchanged).

```
201 → { clubId, clubName, email }
200 → { clubId, replayed: true }
400 → missing/invalid fields, bad district, empty-slug name, consent not given
404 → invalid/revoked token or erased tenant
409 → { error, code: "name_taken" }
410 → "this sign-up link is no longer valid": revoked while the request ran; nothing kept
429 → too many signups this hour — retry later
```
