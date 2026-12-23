# API — Clubs

A club is the central entity: affiliation state, compliance docs, CQI, exco, coaches,
ground, and leagues. `players` is **derived** from registration count at read time (the
stored value is ignored). Writes use optimistic concurrency (`version`; `409` on conflict).

Clubs are created by their own reps via the public signup link — see
[signup.md](signup.md). There is no admin create route.

## `GET /clubs` — list (admin)

Returns all clubs in the tenant, each with a derived `players` count. `playerRegLink` is
presence only (see the reg-link routes below).

```
200 → Club[]
403 → not an admin of this tenant
```

## `GET /clubs/:id/players` — list registrations (rep: own only)

Returns the club's roster as **list rows** (`PlayerListRow`, `player-projection.ts`), for admins
and reps alike. `200 → PlayerListRow[]` · `403` for a rep's other club.

A list row carries the name, team and status plus the non-identifying fields the roster table
and its filters use: `naturalKey`, `clubId`, `firstName`, `lastName`, `team`, `status`,
`gender`, `district`, `nationality`, `isMinor`, the cricket profile (`battingHand`,
`bowlingHand`, `battingType`, `bowlerType`, `isAllRounder`, `isWk`), `position`,
`veteransClub`, `veteransClubId`, `registeredVia`, `createdAt`, `placeholder`, `version`, and
two derived booleans:

- `hasIdDoc` — an ID document is on file (`idDocMeta` or the carried `previousIdDocMeta`);
- `hasContact` — the player has an email or a cell on file.

It **never** carries the ID number, date of birth, cell, email, postal address, guardian,
race, ID-document storage keys or the previous club (security plan Task 2.2, OWASP API3).
Those are on the detail route below. Searching the list by ID number works for a full 13-digit
SA ID only: the client hashes it to the natural key and matches `naturalKey`.

The read is audited (`club.players.read`) and metered by the read-breadth meter
([security-read-breadth.md](../guides/security-read-breadth.md)).

## `GET /clubs/:id/players/:nk` — one player's full record (rep: own only)

The full `PlayerRegistration` for one player, for a tenant admin or a rep of the owning club.
One exception for a rep: while the row is `clearance-pending`, `lastClub` (the club the transfer
is coming from) is left out until the source club accepts.

```
200 → PlayerRegistration
401 → not signed in
403 → a rep of another club, or a caller from another tenant
404 → no such player at this club (a canary record also answers 404)
```

Audited as `player.read`, metered by the read-breadth meter.

## `GET /admin/clubs/:id/players/export` — full rows for a spreadsheet export (admin)

The club's full `PlayerRegistration` rows, for the admin register's Excel export. The SPA calls
it once per club in the export. Each call is audited (`club.players.export.read`, with the row
count) and takes one unit of a per-admin daily allowance of **300 club exports**.

```
200 → PlayerRegistration[]
403 → not an admin
404 → club not found
429 → { code: 'export-daily-limit' }   the day's allowance is used up (UTC day)
```

## `GET /clubs/:id` — read (rep: own only)

`200 → Club` (with derived `players`) · `403` if a rep requests another club · `404`.

## `PATCH /clubs/:id` — update (rep: own only)

Partial update of affiliation, `cqi` + `cqiAnswers`, `ground` (incl. `lat`/`lon`),
`leagues`, `coaches`. Notes:

- A rep **cannot** patch affiliation fields (`affiliation`, `exco`, `coaches`, `ground`,
  `leagues`) once `affiliation === "complete"` → `403 "affiliation is locked"`. Admins may.
- `cqi` must be a number in [0, 100]; `cqiAnswers` a flat object of scalar values
  (≤60 keys, strings ≤200 chars) → `400` otherwise.
- Send the current `version`; mismatch → `409 "club changed; refetch"`.

```
200 → Club   403 locked / wrong club   404   409 version conflict
```

## `POST /clubs/:id/exco` — save exec committee (rep: own only)

Body: the exco object (`chair`, `sec`, `tre`, `vc`, `additionalMembers`). Also sets
`docs.exco = true`, but ONLY when the tenant's catalogue defines `exco` with
`kind: "form"` — a tenant whose committee doc is a file upload must not have the form
save satisfy it (ADR 0009). `200 → Club`.

## Compliance documents — per-tenant catalogue

Valid `:key` values come from the tenant's own catalogue (`TenantConfig.requiredDocs`,
served on `GET /tenant`), not a fixed list; a tenant with no explicit catalogue resolves
to the shared defaults (`constitution`, `agm`, `financials`, `exco`, `codeOfConduct`,
`safeguarding`). Each entry declares its own behaviour — `kind` (`file`/`form`),
`multiFile` + `minFiles`/`maxFiles`, the `allowUnavailable` / `allowMeetingBooked` /
`allowCourseBooked` escape hatches, `accepts` (any of `pdf, doc, docx, xls, xlsx, ods`;
absent ⇒ PDF/Word), and `archived`. See ADR 0009.

New uploads require an **active, non-form** catalogue entry. Reads and deletes accept
the catalogue **∪ keys already stored on the club**, so a retired or archived key's file
stays viewable and removable — that is the cleanup path.

## `POST /clubs/:id/docs/:key/upload-url` — presigned upload

Body: `{ contentType?, size }`. `contentType` must be one of the doc's accepted types (absent ⇒
PDF). `size` is the file's byte length, required, 1 byte to 10 MB (never above the 15 MB
signed-in ceiling). It is signed as the PUT's Content-Length, so S3 refuses any other body.
Returns a 5-minute S3 presigned PUT. The client must PUT with exactly this Content-Type and that
many bytes.

```
200 → { uploadUrl, objectKey, contentType }   400 unknown key / type not accepted
400 { code: UPLOAD_SIZE_REQUIRED }   400 { code: UPLOAD_TOO_LARGE, maxBytes }
```

Client uploads the file directly to `uploadUrl`, then calls the next route.

## `PATCH /clubs/:id/docs/:key` — mark uploaded

Body: `{ objectKey, size, contentType? }` (max 10 MB). Sets `docs[key] = true` and
records `docMeta[key]`. Single-file docs store `{ objectKey, size, contentType,
uploadedAt }`, replacing (and best-effort deleting) any previous object. Multi-file docs
APPEND into `{ files: [...] }` and only flip `docs[key]` at the doc's `minFiles`
threshold, capped at `maxFiles`. `200 → Club`.

## `DELETE /clubs/:id/docs/:key/file` — remove one stored file

Body `{ objectKey }`, which must be the key ON RECORD for this doc (that check is the
security gate — it is what stops an arbitrary bucket key being deleted). Best-effort
deletes the S3 object after the record write lands.

Multi-file docs drop the named file and recompute `docs[key]` from what remains; an admin
override or a booked course keeps the doc satisfied. Single-file docs drop the whole
record (preserving an admin override if one was set) — this is the **only** way to clear
one, since upload replaces but never removes, and without it an archived single-file doc
could never be cleaned up (ADR 0009). `200 → Club   404 no such file on record`.

## `POST /clubs/:id/docs/:key/view-url` — presigned preview

Body: `{ objectKey? }` (required to disambiguate a multi-file doc; the key must be ON
RECORD — that check is the security gate). Returns a 15-minute presigned GET.
`200 → { viewUrl }   404 no file on record`.

## `POST /clubs/:id/reg-link` — issue a registration link

Generates a server-side `crypto.randomUUID()` token, stores `TOKEN#<token> → {tenant,
clubId, createdAt, expiresAt}`, deletes the previous token, and sets `club.playerRegLink`.
`200 → { playerRegLink: { token, createdAt, expiresAt } }`. The link expires 30 days later; the
portal calls this route again to renew an expired link (see
[registration.md](registration.md#link-lifetime-and-where-the-token-travels)). Admins of the
tenant and the club's own reps.

**The token never rides a club read.** Every club record the API returns (`GET /clubs`,
`GET /clubs/:id`, and the club returned by `PATCH /clubs/:id`, notes, exco and document
writes) carries `playerRegLink` as presence only: `{ createdAt, expiresAt? }` (`expiresAt` on
links minted since link expiry), or absent when the club has no link, and comm-log events
carry no `idempotencyKey` (server bookkeeping; the onboarding send's key is built from a
SHA-256 of the token, and older rows held the token itself). The live token comes from the copy
route below and from this mint's own response, nowhere else. `PATCH /clubs/:id` ignores
`playerRegLink` and `commLog` in its body (both are server-owned), so sending back a read can
never overwrite the link or undo a regenerate.

## `POST /clubs/:id/reg-link/copy` — copy the registration link

The only read of the live token: the SPA builds `/register/:id?t=<token>` from it when the
link is copied, emailed or sent over WhatsApp (the share dialog shows a masked link until
then). Same callers as the mint (the tenant's admins, the club's own reps; anyone else `403`,
signed out `401`). `Cache-Control: no-store`. Audited once per call as `link.copy` targeted at
the club; the token is never recorded in the entry or the request log.

```
200 → { playerRegLink: { token, createdAt, expiresAt? } }
404 → club not found, or no live registration link: none, past its expiresAt, or a legacy
      link past the stored cutoff (the public page would refuse it; the portal renews it)
```

The public registration page (`GET/POST /register/:clubId`) still takes the token it is
given; nothing about it changes.

> The affiliation form locks on `affiliation === "complete"` — submission is the only
> journey gate; the platform tracks no club payments.

## Veterans squad selection

Veterans cricket is cross-club: a veterans side is fielded by one club but drawn from players
registered at many. These routes let a veterans club **request** a player and the player's
**primary** club **confirm** — see [ADR 0013](../architecture/0013-veterans-squad-selection.md).
Accept records the capture-only second-club affiliation (`VETAFFIL#`); it never moves the
player, adds a roster row, or changes any count.

### `PUT /clubs/:id/players/:nk/veterans-club` — set affiliation (own club / admin)

The player's **own** club sets the second club they play veterans cricket for (the capture-only
path — the roster field, not the request flow). Body `{ veteransClubId }` (required, non-empty).
The value is resolved to a real club and must not be the player's own club.

```
200 → PlayerRegistration   400 veteransClubId required   403 wrong club   404 player not found   409 player changed; refetch
```

### `DELETE /clubs/:id/players/:nk/veterans-club` — clear affiliation (own club / admin)

Clears the affiliation. `200 → PlayerRegistration   403 wrong club   404 player not found   409 player changed; refetch`.

### `GET /clubs/:id/veterans-affiliates` — list affiliates (own club / admin)

Players from **other** clubs who play veterans cricket for this club. The projection **omits**
`naturalKey` (the veterans club is not the player's own club and must not see that PII). Removal
of a bogus declaration stays with the union / primary club. `200 → VeteransAffiliatePublic[]`.

### `GET /clubs/:id/veterans-candidates?q=` — finder (own club / admin)

Search players tenant-wide to request for veterans cricket. **Gated**: 403 unless this club is a
participant in a **released veterans series** (not gated on `club.leagues`, which any rep can
set). Requires `q` ≥ 3 characters. Returns only an opaque `candidateId` HMAC handle + display
name + primary club — never the natural key, ID number, dob or contact. Excludes the club's own
players, non-active rows, players already affiliated to a veterans club, and players already in a
veterans league. Capped at 20 with a `truncated` flag. Every call is logged to CloudWatch.

```
200 → { candidates: VeteransCandidate[]; truncated: boolean }
400 → search needs at least 3 characters
403 → club is not entered in a released veterans series
```

### `POST /clubs/:id/veterans-requests` — open a request (veterans club)

Body `{ primaryClubId, candidateId, leagueKey?, note? }`. Resolves the opaque `candidateId` back
to a player over the primary club's projected rows, re-runs the finder exclusions, and 409s a
duplicate pending request for the same player. `201 → VeteransRequestPublic` (no natural key);
the primary chair is emailed. `leagueKey`, when given, must be a veterans league **this club is
actually fixtured in** (else `400`); `note`, when given, must be a string ≤ 500 chars (else `400`).

### `GET /clubs/:id/veterans-requests` — list a club's requests (own club / admin)

`200 → { inbound; outbound: VeteransRequestPublic[] }` — `inbound` are the requests this club must
action (it is the primary club), `outbound` the requests it has sent (it is the veterans club).
**Shape difference:** `inbound` items **carry `playerNaturalKey`** — those canonical rows live in
this club's own partition and it already receives the natural key on its roster GET (no new
exposure; the frontend uses it to deep-link the player). `outbound` (mirror) items, the admin list,
and every single-request reply are `VeteransRequestPublic` (natural key stripped).

### `POST /clubs/:id/veterans-requests/:rid/accept | decline` — primary club resolves

The player's **primary** club confirms or declines. Decline body `{ reason?, version? }` (`reason`,
when given, must be a string ≤ 500 chars, else `400`); accept body `{ version? }`. Accept
re-validates against the live player row and writes the affiliation. The veterans chair is emailed
the outcome. `resolvedVia` is `'portal'`, or `'admin'` when an admin acts through the club route
(both chairs are then emailed).

### `POST /clubs/:id/veterans-requests/:rid/withdraw` — veterans club withdraws

The **veterans** club retracts its own pending request (it reads the mirror for the primary club
id). `200 → VeteransRequestPublic`.

**Error table (request-resolution routes):**

| Status | When                                                                                                                                                                                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | Admin route missing `primaryClubId`; or a `reason`/`note` that is not a string ≤ 500 chars; or (create) a `leagueKey` that is not a veterans league this club is entered in                                                     |
| `403`  | A rep acting on a club that is not theirs                                                                                                                                                                                       |
| `404`  | The request id does not exist (`veterans request not found`)                                                                                                                                                                    |
| `409`  | Stale `version`, or the request is already resolved (`veterans request already resolved`), or (accept only) the player is no longer registered / not active / already plays veterans for another club — show the server message |

### Admin overrides

`GET /admin/veterans-requests` → `VeteransRequestPublic[]` (every request once, via the canonical
gsi1). `POST /admin/veterans-requests/:rid/accept | decline` carry `{ primaryClubId, reason?,
version? }`, resolve with `resolvedVia: 'admin'`, and email **both** chairs. Same error table
(plus `400` when `primaryClubId` is absent).
