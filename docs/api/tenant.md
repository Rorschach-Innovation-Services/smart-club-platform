# API — Tenant config & current user

## `GET /tenant` — branding (public)

Resolves the tenant from the host (prod) or `x-tenant` / `?tenant=` (dev) and returns the
**public** subset of config: branding (name, title, logo, favicon, color tokens, copy
slots), the submission deadline, the league catalogue, the district list, the tutorial
videos, the per-tenant feature flags, the season calendars and the compliance-doc
catalogue. `knownClubs` is not exposed here. `districts` and `requiredDocs` are the
resolved lists — a legacy row without the field falls back to the shared defaults; an
explicit `[]` (freshly created client) comes through empty.

```
200 → { tenant, branding, submissionDeadline, leagues, districts, requiredDocs,
        tutorials, features, calendars, transferWindows, transferWindowStatus?,
        resultPosts? }
400 → unknown tenant          (nothing presented: no usable host, Origin, x-tenant or ?tenant=)
404 → tenant not found        (a label was presented but names no client, or is retired)
```

**Public address ([ADR 0024](../architecture/0024-public-address-separate-from-slug.md)).**
The host label (or `x-tenant` / `?tenant=` value) is a **public address label**, not
necessarily the tenant's internal ID. Every presented label goes through one lookup: an
active `PUBLICADDR#<label>` record → its tenant; a retired one → 404; no record → the tenant
whose slug equals the label, if its CONFIG row exists, else 404. A vanity host in
`TENANT_HOST_MAP` skips the lookup. `tenant` in the payload is always the **internal ID** —
the SPA must use it, not the host label, wherever it compares with membership tenant IDs.
Authenticated routes resolve the same way: an unknown or retired label is
`404 tenant not found`, nothing presented is `400 tenant could not be resolved`. Other
warm API containers may honour a just-retired label for up to 60 seconds.

`requiredDocs` rides the public payload ([ADR 0009](../architecture/0009-per-tenant-required-docs.md)):
doc names and behaviour flags are as public as league and district names, and the rep
portal reads only this payload. The operator-only `matchHints` (bulk-intake classifier
keywords) are stripped — they are served solely on `GET /platform/tenants/:slug`.

`transferWindows` (`[]` when none) and `transferWindowStatus` ride the public payload too:
windows are published union dates with no personal data, and the public registration form
needs the status before submit. The status is **computed by the server** on the tenant's
calendar day, so the form never trusts the device clock at a window boundary. It is absent when
no windows are configured (unrestricted) — see
[`transferWindows`](#transfer-windows) below.

Used at first paint for theming: the SPA ships a neutral default theme and applies
`branding` (colors, copy, favicon, `--hero-image`) at runtime — see
[ADR 0006](../architecture/0006-platform-operator-and-tenant-registry.md). `features` is a
boolean map read via `useFeature`/`hasFeature`, so each flag carries its own default and an
empty map means "all defaults".

There is no `competitionDefaults` on this payload. Its allowlist used to carry the three
fields a form prefilled from (`matchFormats`, `matchDays`, `timeSlots`); those reverted to
built-ins, and the two fields that survive — `travel` and `venueAliases` — never ride the
anonymous payload. They are on `GET /tenant/config`; a client resolves an absent value to the
built-in (`resolveCompetitionDefaults`, `packages/engine/src/defaults.ts`).

## `GET /tenant/config` — tenant setup config (authenticated)

An explicit allowlist, not the raw row. Any tenant member may read it (reps included), so
it is a projection by construction — a denylist would expose every field later added to
`TenantConfig`. Writing is admin-only.

```
200 → { tenant, branding, submissionDeadline, leagues, districts, requiredDocs,
        tutorials, features, calendars, transferWindows, transferWindowStatus?,
        structures, competitionDefaults, setupCompletedAt }
401 → not authenticated
404 → tenant not found
```

Deliberately held back: `clubSignupLink` (a live credential, managed via
`/admin/club-signup-link` — see [signup.md](signup.md)), `knownClubs` (reachable via
`/clubs/directory`), `adminCount` (an internal counter for the last-admin guard) and
`setupCompletedBy` (an operator's email). `requiredDocs` moved OFF this held-back list
with [ADR 0009](../architecture/0009-per-tenant-required-docs.md) — it now rides both
here and the public `GET /tenant`, so the admin console needs no second source.

This is where the admin console reads `structures` from. They are deliberately **not** on the
public `GET /tenant`: that route is anonymous and hit on every public page load, and up to 50
structures × 20 stages of competition configuration is payload nobody on that path reads.
`calendars` are on both — the create-series form reads them off the already-fetched public
payload.

`competitionDefaults` is served whole here (`{}` when the tenant set none), travel cost and
venue aliases included. The club portal reads its travel-cost estimate from it, which is why
reps fetch this route too.

## `PUT /tenant/config` — update config (admin)

Body: partial `TenantConfig` (branding, `submissionDeadline`, `knownClubs`). Merged over
the current config. `200 → TenantConfig`. The same strip-and-merge core backs the
operator's `PUT /platform/tenants/:slug`
([ADR 0006](../architecture/0006-platform-operator-and-tenant-registry.md)).

> The Medicoach sync ref switches `features.syncRefV2Only` and `features.syncRefV1Off` are
> never changed by a config write. `PUT /platform/tenants/:slug` accepts them only unchanged.
> It answers 400 to a different value, a non-boolean or a case-only near miss
> (`syncRefV2only`). It keeps the stored values when `features` leaves them out.
> `POST /platform/tenants` refuses either one. `repo.putTenantConfig` carries the stored values
> on every save, scripts included, so a stale whole-row save cannot wipe them. They change only
> through `packages/api/scripts/set-sync-ref-flags.ts`, which runs the gates
> ([medicoach-sync-ref-v2.md](../runbooks/medicoach-sync-ref-v2.md)).

> `clubSignupLink` is stripped from patches — it is managed only via
> `/admin/club-signup-link` ([signup.md](signup.md)) so a concurrent Settings save can't
> resurrect a revoked link.

> The `leagues` catalogue IS tenant-editable here (whole-array replace, validated:
> unique string keys, non-blank labels, and each `league.district` must be a tenant
> district or the "All districts" sentinel) and operator-editable via
> `PUT /platform/tenants/:slug` — the operator route additionally rejects (409)
> removing a league clubs are still registered for.
>
> A league's operator bindings — `League.setup` (`{ structureId, calendarId }`) and the
> deprecated `League.competitions` it may still carry — are **operator-only**, even though
> `leagues` itself is tenant-editable here (`preserveOperatorBindings`): a tenant-admin PUT
> that touches `leagues` has each incoming league's `setup` and `competitions` overwritten
> with whatever is currently stored for that key (absent for a brand-new key). This route
> can rename or reorder leagues but can never mint, drop or forge a binding — and an admin
> console that builds its leagues list from a stale cache (no `setup` on it) cannot wipe
> one. Set leagues up via `PUT /platform/tenants/:slug` only.
> The same holds for a league's `points` (its table rule, with an optional run-rate bonus),
> `captainsReport` and `category` (its playing category for the results posts' top
> performances): operator-set, kept from the stored row on a tenant-admin save. See
> [result-posts.md](result-posts.md#config-operator-only).

> `competitionDefaults` ([ADR 0014](../architecture/0014-seasons-one-vocabulary-one-path-one-engine.md))
> is **admin-level setup data**, like `leagues`: writable here AND via
> `PUT /platform/tenants/:slug`. Both routes run the same shape guard
> (`validateCompetitionDefaults`) and store the normalised result:
>
> ```
> competitionDefaults: {
>   travel?: { costPerKm, carsPerAwayTrip }        // both numbers ≥ 0
>   venueAliases?: Record<string, string>          // ground name → the ground it means; ≤500
> }
> ```
>
> Only these two survive, config-only (no console UI). The retired `matchFormats`,
> `matchDays` and `timeSlots` are neither validated nor stored: sent by an old console, they
> are dropped from the saved value and the built-ins apply (formats Twenty20 / One-Day /
> Multi-Day / The Hundred, Saturday, 08:00 / 13:30; overs now live on the structure). The
> whole object replaces the stored one (send every field you want to keep). An absent field
> means "use the built-in value": R4.50/km × 3 cars. Venue alias keys and values are stored in `normaliseName` form (lowercase,
> punctuation and generic words such as "Cricket Club" dropped), so "Riverside Bowl" is
> stored as `riversidebowl`; a name that normalises to nothing is a 400. The release,
> in-season and clash-check gates merge these aliases over the code default
> (`DEFAULT_VENUE_ALIASES`).

> `requiredDocs` is **operator-only** (stripped here) and edited via
> `PUT /platform/tenants/:slug`, which validates each entry's shape and rejects (409)
> removing a doc key any club still holds data for — archive the entry instead
> ([ADR 0009](../architecture/0009-per-tenant-required-docs.md)).

> `districts` is **operator-only** (stripped here like `features`/`tutorials`/`adminCount`,
> ADR 0006) and edited via `PUT /platform/tenants/:slug`, which rejects (409) removing a
> district that clubs or leagues still reference. A tenant row without the field resolves
> to the shared defaults at read time; a freshly created client starts at `[]` (club signup
> blocked until configured). CQI remains a frozen shared default per
> [ADR 0005](../architecture/0005-frozen-catalogues-v1.md) (amended — see its status note).

> `structures` (competition structures — the stage pipelines leagues bind to) is
> **operator-only** and edited via `PUT /platform/tenants/:slug`. Validated on write:
> ≥1 stage, unique structure and stage ids, known format / entrant / cadence kinds, and —
> the load-bearing one — a stage's `derivedFrom.fromStage` must name an **earlier** stage.
> A forward or self reference is a cycle, and a season built from one would be
> permanently unresolvable with no obvious cause. `overs` (optional) is a whole number
> 1-200 — the one surviving match-format field, feeding `Series.maxOvers`. Deleting a
> structure a league's `setup` still names is rejected (409 "… is still used by N league(s)
> (…) — change their setup first"); a running season is unaffected either way because it
> holds its own snapshot. A league's `setup` is cross-checked (`validateSetups`) against the
> post-patch view of structures and calendars — both must exist, and no stage may play past
> the calendar's last block — so one PUT may legitimately add a structure and the league
> setup that uses it together. Stored `competitions[]`, a league `note` and a stage's
> `ladder`/`outcome` are inert: never validated, never rejected, never stripped. Read via
> the authenticated `GET /tenant/config`, not the public `GET /tenant`.
>
> Each `StageSpec.schedule` names a `blockIndex` (0-based position into whichever calendar
> the league's setup binds), not a calendar or block id — a structure carries no calendar
> identity of its own, so the same structure is reusable across different calendars. See
> the [ordinal block refs addendum](../architecture/0008-configurable-league-structures.md#addendum-2026-08-02-ordinal-block-references-and-the-season-wizard).
>
> `structure.version` is **server-owned**: a client's `version` in the body is ignored, and
> the server deep-compares incoming content (everything but `version`) against what's
> stored for that id, minting `existing.version + 1` only when something actually changed.
> A no-op resave keeps the existing number; an unrecognised id starts at `1`.

> `calendars` (season calendars — playing blocks, breaks, excluded dates) is
> **operator-only** on the same basis, edited via `PUT /platform/tenants/:slug`, which
> rejects (409) removing a calendar a series is scheduled against. Validated on write:
> ≥1 block per calendar, unique calendar and block ids, and strict `YYYY-MM-DD` dates with
> `end >= start` on every block and break (lenient parsing would roll `2026-02-31` into
> March). Public to READ — playing dates carry no personal data and the create-series form
> reads them off the `GET /tenant` payload. See
> [ADR 0008](../architecture/0008-configurable-league-structures.md).
>
> Editing a calendar's blocks while a series is still scheduled against it is **not**
> rejected — the response gains a `warnings[]` array ("N series are scheduled against
> '<label>'; regenerating them will follow the new dates") when this happens, present only
> when non-empty so an unaffected save's response shape is unchanged. Only removing the
> calendar outright (or a block a stage still needs) 409s; editing its dates is a live
> reference by design — see the addendum linked above.
>
> The same `warnings[]` carries two setup lines, both scoped to what the save changed (a
> rename-only save fires neither): **coverage** — a calendar block no league set up on it
> plays in (aggregated across every setup on the calendar) — and **re-point** — a save that
> changes a league's `setup.calendarId` appends "N ungenerated season run(s) of "<league>"
> will follow the new dates", because a run follows its league's live setup until its first
> generate.

> <a id="transfer-windows"></a>`transferWindows` — the periods in which a player clearance may be
> opened ([ADR 0017](../architecture/0017-transfer-windows-and-auto-reject.md)) — is
> **operator-only**: stripped here, written only via `PUT /platform/tenants/:slug` as a
> whole-array replace (the operator card sends the full list).
>
> ```
> transferWindows: [ { label, start, end } ]   // ≤12; label 1–60 chars (trimmed);
>                                              // start/end real YYYY-MM-DD, start ≤ end
> ```
>
> Validated by `validateTransferWindows` (unknown keys are a 400; lenient dates like
> `2026-02-30` are rejected) and stored sorted by `start`. Overlaps are allowed. **Absent or
> `[]` means unrestricted** — an empty list never locks a tenant out. Dates are inclusive tenant
> wall-clock days (SAST, [ADR 0008](../architecture/0008-configurable-league-structures.md)): at
> 23:00 SAST on a window's last day registration is still open. Outside every window ALL player
> registration (new and transfer) is closed on every path.
>
> Read back on both `GET /tenant` and `GET /tenant/config`, each with a server-computed
> `transferWindowStatus: { open, current?, next? }` (`current` = the window containing today,
> `next` = the earliest window starting after today; absent when no windows are configured).
> The status is response-only: `applyTenantConfigPatch` strips it from every write, so a console
> echoing the row back cannot persist it. What "closed" does to each registration path is in
> [clearances.md](clearances.md#transfer-windows-and-auto-reject).

## `GET` / `PUT /platform/tenants/:slug` — the operator's view of one tenant

`GET` returns the full config row plus **response-only** address fields
([ADR 0024](../architecture/0024-public-address-separate-from-slug.md)):

- `liveUrl`: where the client is already reachable (its vanity origin, else the wildcard host
  of its public label; `null` in the dormant pre-wildcard state), computed per read by
  `canonicalWebOrigin`. It replaces the deleted `GET /platform/tenants/:slug/dns` sheet.
- `publicSlug`: the effective public address label (the slug until the address is changed).
- `publicSlugHistory`: labels the client has retired, oldest first (`[]` if never changed).

None is stored: the `PUT` builds its patch from an explicit field whitelist that has none of
them (and the shared patch core strips them), so a console echoing the row back cannot persist
them. `GET /platform/tenants` carries the same three fields on every row.

## `PUT /platform/tenants/:slug/address` — change a client's web address (operator only)

Body `{ publicSlug, expectedCurrent }`. `publicSlug` is the new label (trimmed, lowercased,
validated like a new slug: 2–32 chars, DNS-label shape, not reserved). `expectedCurrent` is the
label the operator saw (the `publicSlug` from the GET) — optimistic concurrency. The slug stays
the internal ID. The old label is **retired**: it stops resolving at once (≤60 s on other
containers) and is never reissued to another client. A client may reclaim one of its own
retired labels, including its own slug. Audited as `tenant.address.update`
(`publicSlug: old → new`).

```
200 → { publicSlug, publicSlugHistory, liveUrl }
400 → publicSlug required
      expectedCurrent required
      address must be 2–32 chars: … (the validateTenantSlug reason, "slug" → "address")
      address "<x>" is reserved
      the address is already "<x>"                                   code: unchanged
404 → tenant not found
409 → this client has its own domain — its address is set in infra/tenants.ts, not here
      address "<x>" is in use by another client                      code: label-active
      address "<x>" was used by another client and cannot be reissued code: label-retired
      address "<x>" is another client's internal ID                  code: label-is-tenant
      the address was changed by someone else — reload and try again code: stale
```

`stale` also covers a lost race: a concurrent change touching the same items
(`TransactionConflict`) writes nothing and answers the same 409.

`POST /platform/tenants` also answers 409 when the requested slug is, or was, any client's
public address: `"<slug>" is, or was, a client's web address and cannot be used as a new
client's ID`; and, when the create raced another write on the same slug or label, a
retryable 409 `another change to "<slug>" was in progress at the same moment — try again`.

`PUT` may write `League.setup` (the tenant-admin `PUT /tenant/config` cannot). The deprecated
`League.competitions` is inert during the dual window and handled per incoming league:

| Incoming `competitions`                | Result                                                                                                    |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| absent                                 | the stored value is kept — nothing is ever stripped on save                                               |
| deep-equal to stored (empty ≡ absent)  | accepted unchanged                                                                                        |
| anything else (an edit, a new binding) | `409 "this console is out of date — refresh it and try again"` (`code: "console_stale"`), nothing written |

## Operator bulk document intake (operator only)

Three routes behind the platform gate (`/platform/*` → `authenticate` +
`requirePlatformOperator`), backing the operator console's bulk-intake wizard. They exist
because the tenant-side doc routes are unreachable from the platform host, and because a
100-file drop must not cost 100 read-modify-write cycles.

### `POST /platform/tenants/:slug/doc-intake/presign`

Body `{ items: [{ clubId, docKey, contentType, size }] }`, max 100 (400 beyond). Each item
is validated against the tenant's resolved catalogue (active, `kind: 'file'`, accepted
type, ≤ 10 MB) and its club's existence.

```
200 → { items: [ { ok: true, uploadUrl, objectKey, contentType } | { ok: false, error } ] }
```

Results are **positional** — one entry per request item, in order, so a single bad row
never fails the batch. Object keys use the same `${tenant}/${clubId}/${docKey}-${uuid}.${ext}`
convention as the tenant routes, so view/replace/delete and the erasure helpers all keep
working on intake-uploaded files.

### `POST /platform/tenants/:slug/doc-intake/commit`

Body `{ items: [{ clubId, docKey, objectKey, size, contentType, sourceName }] }`, max 100.
Groups by club and applies **one version-pinned write per club** (retried once on a
version conflict), so a 100-row batch over 12 clubs costs 12 writes. Multi-file docs
append, deduped on `objectKey`; single-file docs replace, best-effort deleting the
superseded object _after_ the write lands. `uploadedBy` (operator email) and `sourceName`
(original filename) are stored as an audit trail.

```
200 → { clubs: [ { clubId, ok: true, docs } | { clubId, ok: false, error } ] }
```

One result row **per club**, not per item: a club's batch is all-or-nothing, but one
club failing never stops the others.

### `POST /platform/tenants/:slug/clubs`

Body `{ name, district }`. Creates a shell club (district validated against the tenant's
list, id/name collision pre-checked) seeded with the tenant's own doc catalogue. **No**
chair, membership or Cognito provisioning — the chair attaches later via the normal
signup link. `201 → Club   400 unknown district / bad name   409 already exists`.

## Self-serve onboarding suite (operator only)

Seven routes behind the same platform gate as bulk document intake, backing the
structure/roster/reps operator wizards — see
[ADR 0010](../architecture/0010-self-serve-onboarding.md) for the design reasoning
(doc roles, provenance-as-revert-contract, the ID-number decision). Every parse/extract
response carries `Cache-Control: no-store` (PII). "Role-resolved doc key" below means
`docKeyForRole(requiredDocs, role)` (`catalogue.ts`) — a 409 naming the fix ("assign the
role in Required documents") if the tenant's catalogue has no active doc with that role.

### `POST /platform/tenants/:slug/roster-intake/parse`

Body `{ clubId, allowMissingId?, ageGroupMap? }` — **one club per call**, the wizard fans
out with bounded concurrency. Gate order: club exists → role-resolved `memberDatabase`
doc key → club has a stored file → stored size ≤ 10 MB (checked before any read) →
content type looks like a spreadsheet (else `200 { parseable: false, reason }`) →
workbook loads. `allowMissingId`/`ageGroupMap` are **parse inputs only** — exceptions
carry no row identity, so changing either requires re-parsing the club, never
client-side promotion of a previously-returned exception row.

```
200 → { parseable: true, sheets: [{ name, skipped, hasIdColumn, totalDataRows, rows,
         exceptions, unknownGenderRaw, unknownRaceRaw }], dobOnlyCount,
         juniorLeagueKeys, ageGroupRaws: [{ raw, leagueKey }] }
    | { parseable: false, reason }
    | { parseable: false, reason, code: 'ROSTER_TOO_MANY_ROWS', rows, maxRows: 500 }
```

At most **500 data rows** per parse request, across every sheet. A bigger member database comes
back `parseable: false` with the typed code and a "split it" reason, and no row is returned.

A junior row whose age band maps to nothing is an `unmapped-age-group` **exception**,
never silently committed team-less.

### `POST /platform/tenants/:slug/roster-intake/commit`

Body `{ items: [{ clubId, rowNumber, firstName, lastName, dob, idNumber?, gender?,
race?, team?, … }] }`, max 500 items — server groups by club. **All-before-any-write**:
every row is validated (name length, ISO dob, Luhn-valid id whose embedded dob matches,
gender/race normalized, team in the tenant's leagues) before any player is written; one
bad row 400s the whole request untouched. Cross-club identity conflicts (in-batch via
the shared duplicate detector, plus an existing-registration check) are a separate,
**non-fatal** category — excluded from the write and reported in `crossClubConflicts`.
Writes are per-row `createPlayer` (a conditional-check failure is an idempotent
re-commit, counted as `alreadyPresent`, never an error) followed by one
`reconcilePlayerCount` per touched club.

```
200 → { batchId, created, alreadyPresent, crossClubConflicts, playerCount }
```

**Metered:** each operator may commit at most 10,000 rows per UTC day
(`ROSTER_INTAKE_ROWS_PER_DAY`, the `takeDailyAllowance` counter). Every row in the batch is
charged before any write. A batch that does not fit is refused whole with
`429 { code: 'roster-intake-daily-cap' }` and takes nothing.

`batchId` is the provenance stamp written onto every created player:
`intake:roster:<slug>:<yyyymmdd>:<operatorEmail>`.

### `POST /platform/tenants/:slug/structure-intake/parse`

Body `{ filename, dataBase64 }` — the workbook as base64 (no S3 round trip; cap
2 MB checked on the base64 string length **before** decoding). Runs the manifest-free,
tenant-neutral section parser over every sheet — no league mapping, no club matching;
both are operator choices made client-side on the next screens.

```
200 → { sections: [{ sheet, header, rows: [{ raw, venue }] }], sheetsScanned,
         sheetsWithSections }
```

### `POST /platform/tenants/:slug/structure-intake/commit`

Body `{ newLeagues?, clubs: [{ clubId, overwrite?, plan: { leagues, leagueTeams,
teamRosters, firstTeamVenue? } }] }`, max 100 clubs. Ordering matters:

1. **Leagues append first, fail-fast for the whole request** — a duplicate league key
   409s before any club write runs.
2. Each club plan then validates and commits **independently** (doc-intake's per-club
   partial-result shape). A club with an existing plan and no `overwrite` is a per-club
   409 ("confirm overwrite to replace it"); `overwrite: true` regenerates every team id
   and is checked against the tenant's fixture/series data first — a referenced id 409s
   ("teams are referenced by existing fixtures") instead of dangling a live fixture.
   Team ids (`tm_<clubId>_<key>_<n>`) are always server-generated.
3. A provenance note (`intake:structure:<slug>:<yyyymmdd>:<operatorEmail> — team plan
applied|overwritten`) is appended to the club, best-effort — it never fails the
   commit.

```
200 → { batchId, leaguesAppended, clubs: [{ clubId, ok, error?, teams?, women?,
         juniors? }] }
```

### `GET /platform/tenants/:slug/reps`

The coverage table's data — every **rep** in the tenant (admins excluded; those live in
Team & Access), enriched the same way as `GET /admin/users`, plus a per-club rep count
that **includes zero-rep clubs**.

```
200 → { reps: [{ sub, email, clubIds, invitedAt?, invitedBy?, status }],
         coverage: [{ clubId, repCount }] }
```

### `POST /platform/tenants/:slug/reps`

Body `{ email, clubIds, channels?, link? }` — a mirror of `POST /admin/users` pinned to
`role: 'rep'`, tenant resolved from the slug. Tightenings vs. the admin route: every
`clubId` is validated against the tenant's clubs; a user who already holds an **admin**
membership on this tenant is a 409 ("manage them in Team & Access") rather than a silent
demote — this route can never touch the admin tier, so `adminCount` delta is always 0.
`loginUrl` prefers the tenant's canonical web origin; a dormant tenant with no canonical
origin yet and no explicit `link` falls back to the request Origin, surfaced via a
`warning` field rather than shipped silently. `sendStaffInvite` only fires when
`channels` is non-empty — no channels means link-only, nothing sent automatically.

```
201 → { sub, email, loginUrl, results?, warning? }
409 → already a tenant admin | already active (use resend/edit role)
```

### `POST /platform/tenants/:slug/clubs/:clubId/committee-extract`

**Never invites** — produces candidates for the reps page's prefilled invite form. Same
gate order as roster-intake parse (role-resolved `committee` doc key → stored file →
size → content type), but an unreadable document is a **designed 200**, not an error:

```
200 → { status: 'ok', candidates: [{ name, role, email?, cell?, confidence, sheet,
         rowNumber }] }
    | { status: 'unparseable', reason }
```

`confidence` is `'high'` (a chair row), `'medium'` (vice/deputy), or `'low'` (any other
officer with an email) — a hint the invite modal always surfaces for review, never an
oracle that skips it.

### `POST /platform/tenants/:slug/clubs/:clubId/docs/:key/view-url`

Thin operator twin of the tenant-side `POST /clubs/:id/docs/:key/view-url` — same
on-record-objectKey gate (the requested key must already be on the club's `docMeta`,
never an arbitrary bucket key) — so the reps page can show a committee document beside
the manual invite form for an unparseable file.

```
200 → { viewUrl }        # 15-minute presigned GET, inline disposition
404 → no file on record for this document
```

## Operator scouting (operator only)

Nine routes under `/platform/tenants/:slug/scouting/`, behind the platform gate, backing the
operator's Scouting area. Design: [ADR 0025](../architecture/0025-operator-scouting.md).
Wire types: `packages/api/src/scouting-source.ts`, mirrored in `src/scouting/source-types.ts`
(keep the two in step).

Every route checks, in order:

| Status | When                                                                                                                  |
| ------ | --------------------------------------------------------------------------------------------------------------------- |
| `403`  | not a platform operator (union admins and reps included)                                                              |
| `404`  | `{ "error": "tenant not found" }`: unknown slug                                                                       |
| `403`  | `{ "error": "scouting not enabled for this client", "code": "scouting_disabled" }`: flag `scouting` off (the default) |

Commit, delete, settings and shared-list writes are audited (`scouting.file-upload`,
`scouting.file-delete`, `scouting.settings-update`, `scouting.list-change`, operator
visibility). Presign is not.

### `POST /platform/tenants/:slug/scouting/files/presign`

Body `{ kind, name, bytes }`. `kind` is `pro` | `results` | `websports`; `name` must end in
`.csv` (≤ 200 characters); `bytes` a whole number > 0 and ≤ 12 MB. Nothing is stored yet.

```
200 → { fileId, uploadUrl }     # 120 s presigned PUT, Content-Type text/csv,
                                # Content-Length = bytes (signed: S3 refuses any other size)
400 → bad kind / name / size
```

The URL uploads to a staging key, `scouting-pending/<slug>/<kind>/<fileId>.csv`
(`dev:local`: `local/scouting-pending/<slug>/…`, and `uploadUrl` points at the local sink).
A bucket lifecycle rule (sst.config.ts) deletes anything under `scouting-pending/` a day after
it was written, so an upload that is never committed does not stay. The presigned URL can only
ever write a staging object, never a committed file. The browser must send exactly `bytes`
bytes (a `File` body does). Tenant erasure deletes both `<slug>/scouting/` and
`scouting-pending/<slug>/`. `scouting-pending` is a reserved tenant slug.

The URL is valid for 120 seconds and is not revoked when its file is saved, so a PUT that
reuses it inside that window writes a new staging object after the commit has deleted the
first. Nothing in the API can prevent that; the lifecycle rule removes the stray within a day.
S3 checks the expiry when the upload starts, so a large upload that starts in time still
completes. The web client PUTs straight after the presign, and a retry asks for a new URL.

### `POST /platform/tenants/:slug/scouting/files`

Commit an uploaded file. Body `{ fileId, kind, name, summary }`; `summary` is
`{ matches?, rows?, withBalls?, from?, to? }` (whole numbers; `YYYY-MM-DD` dates), counted by
the browser's parse. The server reads the staged object and sets `bytes` and `sha256` from it;
any size or hash the browser sends is ignored.

```
201 → ScoutFile { fileId, kind, name, bytes, sha256, summary, uploadedAt, uploadedBy }
200 → ScoutFile                 # already committed (retry; the stored file, as first committed)
400 → malformed fileId / kind / name / summary; no uploaded object; empty or > 12 MB
409 → { "error": "this file is already uploaded as \"<name>\"", "code": "duplicate",
        "existing": { fileId, name } }
409 → { "error": …, "code": "upload_changed", "message": … }    # re-uploaded mid-commit
409 → { "error": …, "code": "commit_conflict", "message": … }   # lost a race (see below)
```

Steps: HEAD the staged object (size checked before any byte is read), read it and hash it,
copy it to `<slug>/scouting/<kind>/<fileId>.csv` (S3: `CopySourceIfMatch` on the ETag that was
read, so the stored bytes are the hashed bytes), write the manifest row, then delete the
staged object (best effort; a PUT that reuses the presigned URL after this leaves a staging
object that only the lifecycle rule removes). If the process stops part-way, what is left is a staged object
(expires within a day) or a committed object with no manifest row (tenant erasure purges the
prefix). When the manifest write throws, the staged object is kept, so the same commit can be
retried, and the manifest row for the `fileId` is read again: with no row, the committed object
is deleted and the error is answered (500); with a row for the same bytes (the write landed
after all), the stored file is answered (200); with a row for other bytes, the error is
answered and the object is kept.

A `409 duplicate` means the same bytes are already in this client's manifest. The check is
exact: a `SCOUTSHA#<sha256>` row is written in the same DynamoDB transaction as the manifest
row, so two commits of the same bytes racing each other can't both land. The new object is
deleted. An empty or oversized object is deleted too. `upload_changed`: the staged object was
replaced between the read and the copy (upload again). `commit_conflict`: a concurrent commit
of the same `fileId` landed and the file was deleted again before this one could answer it;
nothing was stored and nothing is audited (reload the file list).

### `GET /platform/tenants/:slug/scouting/files`

```
200 → { files: [ ScoutFile & { url } ] }   # oldest first; url is a 300 s presigned GET
```

### `DELETE /platform/tenants/:slug/scouting/files/:fileId`

Deletes the stored object, then its manifest row. `200 → { ok: true }`; `404` when the file is
not in this client's manifest (another client's `fileId` included).

```
503 → { "error": …, "code": "storage_unavailable", "message": … }
```

The object must go first: if storage refuses the delete, the manifest row is kept (the file is
still listed, so nothing is orphaned) and the answer is a `503`. Retry the delete. An object
already gone counts as deleted, so the retry removes the row.

### `GET` / `PUT /platform/tenants/:slug/scouting/settings`

```
ScoutSettings {
  franchise?: string,                 # a phrase, 2–60 characters (see below)
  unions: string[],                   # ≤ 20
  tierKeywords: { highSchool: string[], premier: string[] },   # ≤ 30 each
  schoolCompetitions: string[],       # ≤ 30
  websportsMinLeagueGames: number     # whole number 1–100, default 10
}
```

`GET` returns the stored settings with defaults filled (an unset client gets empty lists and
`10`), plus `version`: a whole number, `0` until the first save, one higher after each. `PUT`
takes the same shape, drops unknown fields, trims entries (≤ 80 characters each) and returns
what it stored with its new `version`. `400` with a plain message on any invalid field.

A `PUT` whose settings, once validated, equal the stored ones writes nothing and records no
audit entry: `200` with the stored settings and the current `version` (not bumped). The
keyword lists (`tierKeywords.highSchool`, `tierKeywords.premier`, `schoolCompetitions`) are
compared as sets, ignoring order and repeats; `unions` keeps its order (the first union names
the client's WebSports sides), so reordering it is a change.

Optimistic concurrency: send `ifVersion` (the `version` the `GET` returned) in the `PUT` body.
If someone saved in between and the body differs from what is now stored, nothing is
written (a stale `ifVersion` with the current values is the no-op `200` above, as there is
nothing to conflict over):

```
409 → { "error": …, "code": "settings_conflict", "message": … }   # reload, then save again
400 → ifVersion not a whole number ≥ 0
```

Without `ifVersion` the last writer wins (kept for older clients).

`franchise` names the client's franchise as it appears in pro scorecard team names ("Lions",
"Western Province", "DP World Lions"). It is trimmed and its inner whitespace collapsed, then
must match `/^[\p{L}\p{N}][\p{L}\p{N} '\-.]{1,59}$/u`: 2–60 characters, letters, digits,
spaces, apostrophes, hyphens and full stops, starting with a letter or digit. Empty or blank
clears it. Values stored under the old one-word rule (`lions`) stay valid.

### `GET /platform/tenants/:slug/scouting/lists`

The client's shared lists, which every operator sees (they used to live in one browser's
`localStorage`): `watchlist` (Player scouting player keys), `shortlist` (Schools / Pyramid club
keys) and `tracking` (pro player keys with a status).

```
200 → ScoutLists { entries: [ ScoutListEntry { list, key, status?, at, by } ] }
        # status is tracking only: tracked | called-up; at = ISO instant added or last changed;
        # by = the operator's email
```

### `POST /platform/tenants/:slug/scouting/lists/:list`

One change to one list. `:list` is `watchlist` | `shortlist` | `tracking`. Each entry is its
own item, so two operators changing the same list at once never overwrite each other.

```
Body ScoutListChange { op: 'add' | 'remove', key, status? }
  key: non-empty, ≤ 200 characters, stored exactly as sent
  status: required for tracking (tracked | called-up); refused on watchlist / shortlist

201 → ScoutListEntry            # added
200 → ScoutListEntry            # tracking status changed, or already there unchanged
200 → { removed: key }          # remove; idempotent (also when the key was not there)
400 → unknown list, bad op / key / status
409 → { "error": "this list is full (2000 entries)", "code": "list_full" }
409 → { "error": "The list changed at the same time — reload and try again.",
        "code": "list_conflict", "message": … }
```

`list_conflict`: another operator added and removed (or changed and removed) the same key
while this add ran, twice in a row. Nothing was written and nothing is audited.

A list holds at most 2,000 entries. The cap applies to new keys only: a status change or a
remove on a full list still works. The cap is exact: each list keeps a count row that is
updated in the same DynamoDB transaction as the entry, so two adds racing at the limit can't
both land (the second gets the 409).

Audit: `scouting.list-change`, one target `{ type: 'scouting-list', id: '<list>:<key>',
label: key, op: create | update | delete }`. A tracking entry records `status` old → new in the
pro page's words (`Tracking`, `Called up`); watchlist and shortlist entries record no fields.
An add that changes nothing and a remove of a missing key name no target.

Erasure: tenant erasure deletes every list. Player erasure (`DELETE /admin/players/:nk`)
deletes the watchlist and tracking entries whose key has a `|`-separated segment equal to one
of the person's names (trimmed, case- and space-insensitive; the same names the scorecard scrub
uses), and scrubs the `scouting-list` audit entries for such keys, including keys removed
earlier. The count is `scoutListEntries` on the erasure result. Shortlist keys name clubs and
are left alone. A key that spells the person differently from every row the platform holds
(a nickname, initials) is not matched.

### `GET /platform/tenants/:slug/scouting/source?part=<part>&cursor=<c>`

The client's own platform data, projected through allowlists (no player refs, ID numbers,
contact details, dates of birth or Medicoach ids).

```
200 → { part, items: [...], next? }   # follow `next` until it is absent
400 → unknown part / invalid cursor
```

| `part`       | Item                                                                                                                                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client`     | `{ slug, name }`                                                                                                                                                                                                                               |
| `clubs`      | `{ id, name, short? }`                                                                                                                                                                                                                         |
| `fixtures`   | `{ seriesId, seriesName, leagueName?, division?, fixtureId, date, venue?, homeClubId?, awayClubId?, homeName, awayName, maxOvers?, result: { homeScore, awayScore, summary, winner, method, noResult } \| null }`; cancelled fixtures left out |
| `scorecards` | `{ seriesId, fixtureId, fetchedAt, sourceUrl?, innings: [{ battingTeamName, totalRuns, wickets, overs, extras, batters[], bowlers[], fallOfWickets[], perOver?, balls? }] }`; available cards only. Batters and bowlers may carry `dots?`      |
| `register`   | `{ name, club, since?, status?, pendingTo? }`; active registrations, plus players moving under an open clearance (see below)                                                                                                                   |
| `clearances` | `{ name, from, to, date, status }`                                                                                                                                                                                                             |

Pages are cut by serialized size (3.5 MB by default, under the Lambda response cap). The
cursor is opaque; scorecards page through DynamoDB, the other parts by offset. A scorecards
cursor holds the sort key of the last row handled, and the next page resumes strictly after
it, so a DynamoDB page cut short by the budget is read again only from the first card not
sent. A cursor whose key is not a scorecard key is a `400`.

**Scorecard v2 fields.** Medicoach scorecard v2 adds optional detail; absent means unknown,
never zero:

- `batters[].dots`, `bowlers[].dots`: dot balls faced / bowled.
- `perOver`: `[over (1-based), runs, wickets]` for every over bowled.
- `balls`: every ball-by-ball entry, in order: `[over (0-based), ball in over (1-based, every
entry counted), batter, bowler, runs off the bat, extra type ('' | 'wd' | 'nb' | 'b' | 'lb' |
'pen'), extra runs, wicket 0 | 1, zone (0–7, -1 for no scoring shot)]`.

Medicoach sends the batter and bowler as `order` numbers into the same innings' `batters[]` /
`bowlers[]` (contract §3). The server resolves them to those names before sending; order 0
becomes `''`. If any order in an innings matches no batter or bowler, or matches two, that
innings' `balls` is left out (`perOver` and `dots` are kept). The server never guesses a name.

An entry with bowler `''` is not a delivery. It is no legal ball, nobody faced it, and it never
counts towards balls faced, dots or bowling figures. There are two kinds:

- a penalty to the batting side: `[o, s, '', '', 0, 'pen', runs, 0, -1]`;
- a wicket that fell off the ball (retired out, a Mankad): `[o, s, dismissedBatter, '', 0, '',
0, 1, -1]`, where `dismissedBatter` is `''` when not on record. It is not the bowler's wicket.

The projection checks each value. A bad `dots` is left out. A `perOver` or `balls` list with any
malformed element is left out whole, so a list with gaps never passes as complete. A card that
would weigh more than 350 KB with its deliveries is stored without `balls` (DynamoDB's item
limit is 400 KB); `dots` and `perOver` are kept.

**Register: moving players.** A player whose registration is `clearance-pending` because an
open (pending) clearance leaves this club is still registered here. The item carries
`status: 'clearance-pending'` and `pendingTo` (the destination club's name). The pending
arrival row at the destination is not listed, and neither is a `clearance-pending` row with
no open clearance from its club. Inactive, rejected and placeholder rows are never listed.
Absent `status` means active.

## `GET /me` — current user (authenticated)

Returns the caller's `UserProfile` (`sub`, `email`, `memberships`, `onboardingSeen`, and
`lastLoginAt` / `cell` / `displayName` when set), falling back to token-derived values if no
`USER#` record exists yet. `cell` is returned only here, to the user themself: no admin listing
(`GET /admin/users`, the operator portal) includes it. `displayName` is the name an admin types
when correcting a result (ADR 0027): the correction route saves it, and the dialog prefills it
from here.

## `PATCH /me` — update onboarding-seen (authenticated)

Body: `{ onboardingSeen: { [clubId]: true } }`. Merged into the user record so the
onboarding modal is shown once per club, per user (not per session).

- Writes only the `onboardingSeen` attribute (`repo.mergeUserOnboardingSeen`, conditioned on
  the profile existing) of an existing profile. Memberships, cell, name and the tenant markers
  are never touched, so a membership change made at the same moment is never overwritten.
- A caller with no `USER#` record (never created, or removed/erased) gets
  `404 { code: 'profile-missing' }`, as `PUT /me/cell` and `PUT /me/name` do. A profile is never
  recreated from the token's claims: before this, a removed user whose token was still valid
  (up to an hour) came back on their old unions' user lists by dismissing a walkthrough.
- `onboardingSeen` must be an object of at most 500 `true`/`false` flags, keys 1–200
  characters; otherwise `400 { code: 'onboarding-invalid' }` and nothing is written. Omitting it
  returns the stored profile unchanged.
- Returns the updated `UserProfile`.
- **Local dev:** the offline stack's "login as" identities have no invite step, so the local
  server creates a missing profile from the `x-dev-auth` identity before `/me` requests
  (`packages/api/src/local/dev-profile.ts`, outside the Hono app; the Lambda never runs it).

## `PUT /me/name` — set or clear your own display name (authenticated)

Self-serve, like `PUT /me/cell`: a signed-in user edits only their **own** profile. The name
greets them in results-posts change notices ("Hi Sipho", first word; without a name, "Hi
there") and names them on the Results posts page (who downloaded, who last edited the slides).

Body: `{ "name": "Alex Example" }` to set, `{ "name": null }` to remove.

- Trimmed, then 1–60 characters, one line: no control characters (newlines and tabs
  included). Otherwise `400 { error, code: 'name-invalid' }` with a plain message, e.g.
  `"Your name can be at most 60 characters."`. A missing or non-string `name` is the same 400.
  Nothing is written.
- Writes only the `name` attribute (`repo.setUserName`: `SET` / `REMOVE`) of an existing
  profile. A caller with no `USER#` record (never created, or deleted/erased) gets
  `404 { code: 'profile-missing', error: "Your Smart Club profile wasn't found. Sign out and
back in." }`: a profile is never recreated from the token's claims. Returned on the user's
  own `GET /me` (`UserProfile.name`).
- Returns the updated `UserProfile`.
- **Audit:** `user.name.update` on the user (`op: update`), **not masked**
  (`{ field: 'name', from?, to? }`), in the request's union when the caller is a member of it,
  else the platform log.
- **Kept and erased with the profile:** the same six profile rebuilds that carry `cell`
  (signup membership, rep and admin invites, admin grants, the operator bootstrap) carry `name`
  over; a full user delete removes it with the `USER#` record.

## `PUT /me/cell` — set or clear your own WhatsApp cell (authenticated)

Self-serve: a signed-in user edits only their **own** profile (the caller's token `sub`; there
is no way to name another user). The number is used for one thing only: the WhatsApp leg of
the results-posts change alerts ([result-posts.md](result-posts.md#who-is-notified-and-when)).
The admin page (Results posts, step 3) offers it to admins.

Body: `{ "cell": "082 123 4567" }` to set, `{ "cell": null }` to remove.

- Only a South African cell is accepted (`toSaCellE164` in `notify/e164.ts`, built on
  `toE164`): `082 123 4567`, `+27 82 123 4567` and `27821234567` are all stored as
  `+27821234567` (27, then 6/7/8, then eight digits).
- Anything else (another country, a landline, text, an empty string, a missing `cell`) is
  `400 { error }` with a plain message, e.g. `"Enter a South African cell number, like
082 123 4567 or +27 82 123 4567."`. Nothing is written.
- Writes only the `cell` attribute (`repo.setUserCell`: `SET` / `REMOVE`), so a concurrent
  membership change is never overwritten. A caller with no `USER#` record gets
  `404 { code: 'profile-missing' }` (as `PUT /me/name`): a deleted profile is never recreated.
- Returns the updated `UserProfile` (as `GET /me`).
- **Audit:** `user.cell.update` on the user (`op: update`) with the change **masked**
  (`{ field: 'cell', masked: true }`, never the number), in the request's union when the caller
  is a member of it, else the platform log. See [audit.md](audit.md).
- **Kept and erased with the profile:** invites, re-invites, admin grants and the operator
  bootstrap rebuild the profile with `cell` carried over; a full user delete
  (`DELETE /admin/users/:sub` removing the last membership, tenant erasure) deletes the
  `USER#` record and the cell with it.
