# POPIA compliance

The platform stores personal information of club officials and players — including
**minors** (junior leagues U11/U13/U15) — so South Africa's Protection of Personal
Information Act (POPIA) applies. This guide records the design choices that support
compliance. It is engineering guidance, not legal advice; confirm specifics with counsel.

## Data residency

All persistent data lives in a single DynamoDB table in **af-south-1 (Cape Town)**, and all
compute (Lambda) and storage (S3) run in the same region. Stored data does not leave South
Africa. CloudFront (static assets) is the only global component and holds no personal
information. Two outbound flows are documented exceptions below: outbound messaging (SES
eu-west-1 and WhatsApp) and error reports to Sentry (EU region). Residency was the reason AWS af-south-1 was chosen — see
[ADR 0001](../architecture/0001-aws-native-dynamodb.md).

### Cross-border transfer (outbound messaging)

One flow is a **deliberate, documented exception** to the residency rule (error reports to
Sentry are the other, see below): the **staff invite** to an admin or rep. When an admin sends it (`POST /admin/users` /
`/admin/users/:sub/resend` with `channels`, `packages/api/src/notify/`), the invitee's
**email (and cell, for WhatsApp)** is transmitted to:

- **Amazon SES in `eu-west-1` (Ireland)** for the email — this account's verified sending
  identity with production access lives in eu-west-1 (af-south-1 SES exists but is
  sandboxed for this account, so it cannot send to unverified recipients); and
- **Meta Platforms (WhatsApp Cloud API, global/US)** for the WhatsApp message — an inherently
  global processor.

**Sign-in (OTP) email is not part of this exception**: Cognito requires its SES identity
to live in the pool's own region, so OTP codes are sent from SES **af-south-1** (set by
`packages/api/src/enable-passwordless.ts` once that region's identity is verified and
production access is granted) — staff emails stay in the residency region. Until then the
pool uses Cognito's default sender, also region-local.

The invite flow is a cross-border transfer of personal information under **POPIA s72**.
Basis and controls:

- **Lawful basis:** operational communication necessary to deliver the service the person is
  being given access to (the invitee's details are provided for exactly this purpose). Confirm
  the s72 ground (consent / necessity for the contract) with counsel before enabling real
  sends.
- **Data minimisation:** only the contact fields and a sign-in link leave the region — no
  player or minor data is ever sent through this path. (Historic chair-onboarding invites,
  recorded in club `commLog`s before that flow was retired in favour of club
  self-registration, fall under the same exception.)
- **Chair onboarding send (reg link + tutorials):** when a chair completes affiliation, the
  same path delivers their club's player-registration link plus a link to the how-to-use-the-app
  tutorial videos, over email + WhatsApp (recorded in `commLog` as `kind: 'reglink'`). Only the
  chair's own contact fields and two non-sensitive links (the reg link; the public `/tutorials`
  page) leave the region — no player/minor data. The reg link is operational communication
  necessary to deliver the service; the **tutorials link is product guidance** and is the weaker
  fit for the s72 "necessity for the contract" ground — confirm its basis with counsel alongside
  the invite flow. If in doubt, the tutorials link can be dropped from the outbound messages
  (it also lives on the in-app Help panel) without affecting the reg-link delivery.
- **Clearance-pending chairman notice:** when a player clearance opens against a club (a
  destination club requests a player, a self-registration declares a previous club, or the
  union office reallocates a clearance), the from-club chair's **email and cell** leave the
  region via the same processors, and — unlike the flows above — the message body carries the
  **player's name**, which for a self-registered minor is a **child's name** crossing to Meta
  and SES (recorded in `commLog` as `kind: 'clearance'`). Basis: operational communication
  necessary to run the transfer/clearance process the union is contracted to provide; the
  child-name element rides the same necessity ground but is the weaker fit — confirm with
  counsel alongside the invite flow. Controls: no ID number, contact detail, or other player
  field is included (name only); sends are capped per club per day (anti-abuse of the public
  registration route); and the same dry-run gate applies.
- **EMCU scorer broadcast (Oct 2026, one-off CLI `send-emcu-scorer-broadcast.ts`).** Purpose:
  **scorer access for EMCU fixtures** on MediCoach. Each EMCU club chair's email and cell leave
  the region via the same processors: the email carries the club's MediCoach scorer logins
  (`scorer<n>.<code>@medicoach.co.za` + password — credentials, not personal information of the
  chair, but sensitive), the WhatsApp only says they were emailed (**no credentials on
  WhatsApp**). EMCU players' (including minors', on the registered — usually guardian — contact)
  email and cell leave the region for a notice that their matches are scored live and scouted on MediCoach (first
  name only). Basis: operational communication necessary to deliver live scoring of the
  fixtures the union runs; confirm with counsel alongside the invite flow. Controls: passwords
  are never logged or written to the run manifest / delivery rows (tests assert it), the
  credentials file stays outside both repos (mode 0600), and replies go to
  info@medicoach.co.za. **End-of-season step:** disable every `scorer*@medicoach.co.za` account
  in MediCoach.
- **Results posts changed alert (WhatsApp template `result_posts_changed_v1`).** Purpose: tell
  a union admin who downloaded a weekend's results posts that a result or scorecard behind them
  has changed, so they can repost (see [the API doc](../api/result-posts.md#alerts-results-posts-changed)).
  Only the **admin's own cell number** leaves the region via Meta, with the union name, the
  weekend, the number of changes and a link to the Results posts page. **No player data** is
  sent on WhatsApp: the change lines, which can name players, go only in the email to the
  admins who downloaded the posts. Collection: the admin opts in by adding their own number on
  the Results posts page (`PUT /me/cell`, [tenant.md](../api/tenant.md#put-mecell--set-or-clear-your-own-whatsapp-cell-authenticated));
  no one else can set it. Controls: the change is audited with the number **masked**
  (`user.cell.update`, never the number itself), and the number is removed when the user
  profile is deleted. Fallback: the alert is email-only until Meta approves the template, and
  for any admin with no cell number. Basis: operational communication necessary to deliver the
  service the admin uses; confirm with counsel alongside the invite flow.
- **Auditability:** sends are recorded (channel, recipient, status, timestamp, actor) so
  transfers are traceable. The per-send idempotency markers (`INVITE#<key>` items, still used
  by the fixtures broadcast) hold the recipient; both the `commLog` and the markers are
  deleted by tenant/cohort erasure (`repo.eraseTenantData` enumerates the markers
  explicitly — they're not in the club listing index).
- **Sub-processors:** AWS (SES, Ireland) and Meta Platforms (WhatsApp). Add both to the
  processor register / DPA set, with Sentry (EU region, error monitoring — see below).
- **Gate:** the path runs in dry-run until SES production access is granted and the secrets are
  set (`FROM_EMAIL`, `WHATSAPP_*`), so nothing leaves the region until this is signed off.

### Cross-border transfer (error monitoring: Sentry, EU region)

The API Lambdas and the SPA report errors to **Sentry** (Functional Software Inc.), project
`medicoach-ap`, stored in Sentry's **EU region (Germany, `de.sentry.io`)**. An error event is a
cross-border transfer under **POPIA s72**: it can carry a request method and URL, the browser
page URL, an error message and a stack trace, and an error message can quote a value the
request carried.

Controls:

- **`sendDefaultPii: false`** on both SDKs (`packages/api/src/instrument.ts`, `src/sentry.ts`):
  Sentry attaches no IP address, cookies or user identity to events. That setting does not
  remove a user an app sets itself, so neither app sets one: the SPA and the API send only tags
  (the union and the role), never a user id or email, and both `beforeSend` hooks drop any
  `user` an event carries (`minimiseEvent` in `src/sentry.ts`, `minimiseApiEvent` in
  `packages/api/src/instrument.ts`). A canary alarm's Sentry event names the place and the
  tenant only; who touched it is in the CloudWatch log, in the region.
- **Link tokens are scrubbed** from every event and breadcrumb before it leaves (`scrubReportTokens`
  in both files: `/r/`, `/sq/`, `/d/` and the other link paths, and `?t=` query values), and
  the dev identity header is dropped. Request bodies are never captured.
- **Errors only:** no performance tracing and no Session Replay.
- An empty DSN makes both SDKs a no-op, so a stage sends nothing until a DSN is set.

Basis: the legitimate interest in keeping the service working and secure (operational
monitoring), with data minimisation as above; confirm the s72 ground with counsel together
with the messaging flows. **Sub-processor:** add Sentry (EU region) to the processor register
/ DPA set beside AWS SES and Meta.

**Residency-improving follow-up:** a Dolphins-owned SES identity + WhatsApp Business account
do not change the regions involved by themselves (WhatsApp is inherently global), but SES
**is** available in af-south-1 — once that region has production access (already required
for Cognito OTP email, see deploy guide step 3), pointing the notify module's `SES_REGION`
at af-south-1 would bring invite email back into the residency region too. Tracked as tech
debt.

## Lawful processing & consent

- **Club reps** register their club via the public signup link and provide their own name,
  email and cell. The form carries a notice that the union stores these details to administer
  affiliation; consent is implied by submitting (no checkbox), and `signupConsentAt` is
  stamped server-side on the club record at submit time (see [signup.md](../api/signup.md)).
- **Players** register via a public link. The registration captures consent at submission
  time (`consentAt`, stamped server-side).
- **Minors** (computed from date of birth, under 18) require a **guardian name** before the
  registration is accepted; the server rejects a minor registration without it. Treat the
  guardian field as the record of parental consent. (If stronger proof is later required —
  guardian identity / signed consent — extend the registration payload; the field is already
  load-bearing.)
- Collect the minimum necessary fields. The current set is name, DOB, optional cell/email,
  and (for minors) guardian name.
- **Umpires and scorers** can register themselves through a per-role public link (see
  [Umpire and scorer registers](#officials)). The form has a required consent checkbox and
  the server stamps `consentAt` on the record.

## Veterans finder — data minimisation & opaque handles

The veterans squad-selection finder ([ADR 0013](../architecture/0013-veterans-squad-selection.md))
is a tenant-wide name search, so it is minimised by design. The server reads a fixed
`ProjectionExpression` (`sk, firstName, lastName, status, veteransClubId, team, clubId`) that
never touches `idNumber`, `dob`, `cell` or `email` — only the fields needed to show a name plus
primary club and apply the exclusions ever enter Lambda memory, and a test pins the projection so
it cannot silently grow. The finder returns an opaque `candidateId` =
`HMAC-SHA256(secret, tenant|primaryClubId|naturalKey)` rather than the player's identity key
(itself a sha256 identity hash, brute-forceable from a name plus an age guess if handed out): the
HMAC is irreversible and bound to the (tenant, primary club, player) triple, so it can only be
redeemed against that club's rows. Access is gated on the requesting club being fixtured in a
released veterans series (not on the self-settable `club.leagues`), and every finder call is
logged to CloudWatch (tenant, club, rep, query length, result count) as an enumeration-risk audit
trail.

## Roster list minimisation and read-breadth metering {#read-breadth}

The roster list (`GET /clubs/:id/players`) carries name, team, status and the non-identifying
fields the table needs; the ID number, date of birth, contact details, address, guardian and
race are only on the single-player detail route, for a tenant admin or the owning club's rep
(security plan Task 2.2; [clubs.md](../api/clubs.md)). The admin spreadsheet export has its own
audited, daily-capped route. A clearance request answers only `{status:'requested'}`, and a
registration that needs a clearance never names the previous club, so neither can be used to
look up where an ID number is registered.

The read-breadth meter ([security-read-breadth.md](security-read-breadth.md)) stores, per
signed-in person and tenant, **counts** of players read per hour, day and week, and for reads of
players at clubs the person does not represent, one marker per (window, player) holding the
player's natural key (a hash, not the ID number). No names and no ID numbers are stored. Every
counter and marker carries a DynamoDB TTL: it expires a week after its week ends (at most about
two weeks). Markers are not removed by player or tenant erasure; the TTL bounds them instead,
and a natural key of an erased player matches nothing once the player row is gone.

## Tenant isolation

Each union's data is partitioned under `TENANT#<t>#` and access is gated by the caller's
tenant membership, so one union cannot access another's personal data. See
[auth-and-roles.md](auth-and-roles.md).

## Erasure & offboarding {#erasure}

POPIA's right to erasure and contract-end offboarding are supported by tenant-prefixed
deletion:

- The signup links go first. The erase-tenant CLI's real run (`--confirm`) revokes the
  tenant's club and official signup links (`repo.revokeSignupLinks`) before it reads the
  members, so no public signup can create a rep's `USER#` record or Cognito account while
  members are being removed (`--dry-run` revokes nothing).
- A signup that passed its link check just before the revocation is caught by the route
  itself: `POST /club-signup` and `POST /official-signup` check the token again after their
  writes, and if it is gone they undo what that request wrote (the club, the membership it
  added and, if the request created it, the `USER#` record and Cognito account; or the pending
  official) and answer `410`. A user who already had an account keeps it and every other
  membership; a rep of another club in the union is meant to keep that club; an admin's
  record is not touched. This is a limit, not a guarantee: the membership write and its undo
  are unguarded read-modify-writes of the `USER#` record (`ensureSignupMembership`), so in a
  window of milliseconds during the erasure a signup can write back a membership the erasure
  had just removed. Rerunning the erasure removes it, so rerun it if a signup was in flight.
- A club signup **replay** (the chair resubmitting their own club's name) re-checks the token
  the same way. This covers a resubmit that started before the erasure deleted the chair's
  `USER#` record and login: without the re-check it would recreate both, with a membership
  in the erased tenant. On a revoked link the replay undoes its membership write (deleting
  the record and Cognito account it recreated) and answers `410`; it leaves the club to the
  erasure.
- These paths are tested against a real table with the erasure interleaved mid-request
  (`signup-erasure-race.int.test.ts`), and the Cognito delete is tested against a fake user
  pool (`signup-undo-cognito.int.test.ts`). A re-check that fails to read answers `500` and
  keeps the records already written. If an erasure had already listed the tenant, it misses
  them: rerun the erasure, which finds them under the tenant's partitions and user markers.
- `repo.eraseTenantData(tenant)` revokes the links again (harmless if already done), so no
  public signup can land a club while the erasure is listing what to delete. It then
  queries each of the tenant's partitions (no table Scan) and batch-deletes all clubs,
  series, players, and the tenant config. The config and the Scouting settings row
  (`SCOUTCFG`) are deleted by key even if the listing missed them.
- Users (`USER#<sub>`) are not tenant-prefixed; they are enumerated for a tenant via the
  `TENANT#<t>#TYPE#USER` GSI (`repo.listTenantUsers`) and deleted, along with their Cognito
  accounts.

**Running a tenant erasure.** It is irreversible, so rehearse it first with `--dry-run`,
against the same stage:

```sh
sst shell --stage <stage> -- npx tsx packages/api/src/erase-tenant.ts <tenant> --dry-run
sst shell --stage <stage> -- npx tsx packages/api/src/erase-tenant.ts <tenant> --confirm
```

The dry run runs the same reads as the erasure and changes nothing. It prints:

- the members: how many lose their `USER#` record and Cognito account (this tenant was their
  only membership) and how many only lose this membership, each listed as `a***@domain`;
- the user links (this tenant's user markers) the member step removes, one per member;
- the table items it would delete after that, in all and per partition (clubs, players,
  clearances, audit trail, the Scouting partitions `SCOUTFILE`, `SCOUTLIST`, `SCOUTCFG`, …).
  The tenant config is counted only if it exists, so a wrong slug shows 0;
- the upload objects named by a row, and the objects under each purged prefix (including
  `<tenant>/scouting/` and `scouting-pending/<tenant>/`);
- the signup tokens it would revoke and whether public address labels would be retired.

Broadcast delivery rows (`<tenant>#BCAST#<runId>`, written by the one-off WhatsApp broadcast
scripts) hold a recipient's name and number. The run id is a timestamp the script picks, so
erasure cannot work it out. Instead, every delivery write also writes a run pointer in the
tenant's `BCASTRUNS` partition, and erasure walks the runs through it (group "broadcast
deliveries"). Rows written before 2026-12-24 have no pointer and cannot be listed without a
scan. They expire on their own within 180 days of sending, so all are gone by 2027-06-22. Until
then, both the dry run and the `--confirm` run end with a note saying so.

The `--confirm` run also deletes every old version and delete marker under each purged prefix
(the Uploads bucket is versioned, ADR 0029), and its final check counts them: the erasure fence
lifts only when no current object, old version or delete marker remains. The operator's
credentials therefore need `s3:ListBucketVersions` and `s3:DeleteObjectVersion` on the Uploads
bucket, besides the list, get and delete it already used. Without them the run stops with the
rows and the fence in place; rerun it with the right role.

The dry run and the erasure share one key list (`repo.planTenantErasure` and
`repo.eraseTenantData` both read it from the same collector), so the `--confirm` run deletes
what the dry run counted, plus anything written in between. The `--confirm` run prints
`<items> items + <links> user link(s) removed`: the dry run's `table items` and `user links`
figures. Check that `no tenant config
found` is absent (a wrong slug) and that the member split is what you expect, then run
`--confirm`. The two flags cannot be combined, and with neither the script refuses.

For an individual **player** erasure request, a union admin uses "Erase player" in the admin
player modal, which calls `DELETE /admin/players/:nk`. It removes the person from every club in
the tenant: player rows, clearances (with certificates and ID documents), registration reviews,
veterans requests; it scrubs captain's reports that name them and the `captainRef` on pending
`REPORTOPEN#` markers; and it writes a PII-free `PLAYERERASE#` audit row. See the
[API reference](../api/clearances.md#player-erasure) for the contract and what it does **not**
cover (past comm-log entries, `INVITE#` markers, data already exported to Medicoach). For an
official, delete the `USER#` record + Cognito user.

## Scouting and talent ID {#scouting}

Operator Scouting ([ADR 0025](../architecture/0025-operator-scouting.md), operator guide
[scouting.md](scouting.md)) rates players against each other and flags who to promote,
watch or call up. That is **profiling** of identifiable players, and it includes **juniors**
(school and age-group cricket from U9 up).

**Who sees it.** Platform operators only, one client at a time, behind the `scouting` flag
(off by default). Union admins and club reps cannot open it; the API answers `403` to them.
Nothing uploaded for one client is readable under another.

**Lawful basis: open question.** This guide does not settle it. Before turning the flag on
for a client, the client contract (or a data processing addendum) should say that the
platform profiles the client's players, juniors included, for talent identification, on the
client's instruction. Questions for the client and its information officer:

- the POPIA ground for profiling (and, for children, the s35 ground or guardian consent the
  client relies on);
- whether players and guardians are told, at registration or otherwise;
- who at the client may receive the outputs, and how long uploaded files are kept.

**What is held, and where.** All in af-south-1.

| Data                                    | Where                                                                                      | Personal information                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Uploaded CSVs (pro, results, WebSports) | Uploads bucket (private), `<slug>/scouting/<kind>/<fileId>.csv`                            | Player names in pro scorecards, ball-by-ball and WebSports files; results exports hold team names only |
| Uploads not yet committed               | Uploads bucket (private), `scouting-pending/<slug>/<kind>/<fileId>.csv`                    | As above; deleted by a bucket lifecycle rule within a day of upload                                    |
| File manifest                           | DynamoDB, `TENANT#<slug>#SCOUTFILE`                                                        | File name, size, sha256, parse counts, uploader's email                                                |
| Settings                                | DynamoDB, `TENANT#<slug>#SCOUTCFG`                                                         | None (franchise, union names, keywords), plus the editor's email                                       |
| Shared lists                            | DynamoDB, `TENANT#<slug>#SCOUTLIST` (one item per entry)                                   | Player names (watch list, pro tracking) and club or school names (shortlist), plus who added each      |
| Derived data                            | Not stored. Read from the client's own items on each load and projected through allowlists | See below                                                                                              |

The derived projections send only: client slug and name; club id and name; fixtures (series,
league, division, date, venue, side labels, club ids, overs, result); scorecards (batting team
name, batters' and bowlers' names and figures, fall of wickets, and from Medicoach's newer
cards dot balls, runs per over and each delivery's batter and bowler names, resolved on each
load from the scorecard's batter and bowler lists); register entries
(player name, club name, registration date, and the destination club of an open clearance);
clearances (player name, from and to club, date, status). No ID numbers, dates of birth, contact details, player refs or Medicoach ids
(`packages/api/src/scouting-source.ts`; tests check the forbidden fields are absent).

All analysis runs in the operator's browser. Nothing computed (ratings, signals) is stored on
the server; the shared lists store only the names an operator chose to add.

**Erasure.**

- **Tenant erasure** (`eraseTenantData`) removes the manifest, the settings and every object
  under `<slug>/scouting/` and `scouting-pending/<slug>/`.
- **Tenant erasure** also removes every shared-list entry (`TENANT#<slug>#SCOUTLIST`).
- **Player erasure** (`DELETE /admin/players/:nk`) removes the player from derived data: the
  register and clearances are erased at source, synced scorecards are scrubbed (the stored
  deliveries name players by batting / bowling order, not by name, so they show the scrubbed
  name), and Scouting re-reads them on every load. It
  also removes the player's shared-list entries and scrubs the audit records of those
  entries.

**Residuals.**

- **Names inside uploaded CSVs.** Player erasure cannot reach them. The operator deletes the
  file (or replaces it with a copy without the player) from the client's Scouting data page.
  The erase request should be passed to the operator for any client with Scouting on.
- **Exports and printouts.** Excel exports and printed or saved PDFs are files operators
  hold, outside the platform: no erasure reaches them. Each is marked "Confidential — selection
  use" (the workbook's About sheet, the printed footer) and names the client, the sources and
  who exported it. Operators keep them to the people selecting and delete them when a player
  is erased or a client leaves.
- **Old browser lists (mostly gone).** Before the lists were shared, they lived in each
  operator's browser `localStorage` (`smartclub.<slug>.*`). The scouting page offers to move
  any such entries to the shared lists or discard them, and clears them either way; nothing
  new is written to the browser. Until an operator opens the page on that browser, the old
  entries stay there.
- Uploaded files keep the uploader's email in the manifest until the file or the client is
  deleted.
- **List entries naming people who are not the client's players.** The watch list and pro
  tracking hold names typed or picked from uploaded pro and WebSports CSVs, and each change is
  recorded in the audit trail (`scouting.list-change`, target id `<list>:<key>`). When that
  person is not a registered player of the client, no player erasure matches them: there is
  no player record to erase. The operator removes the entry by hand from the Scouting page;
  the audit records of it stay until the client is erased.
- **Spelling.** Player erasure matches list entries by name: a key segment equal to one of
  the person's names as the platform holds them (trimmed, case- and space-insensitive). A key
  that spells the person differently (a nickname, initials, a typo) is not matched, and
  neither are its audit records. The operator checks the lists for such variants when passing
  on an erase request.
- **Uploads never committed.** A file uploaded but not committed (the tab closed mid-upload,
  or the commit refused it) sits under `scouting-pending/<slug>/` until a bucket lifecycle
  rule deletes it, within a day (its bytes then stay one more day as a noncurrent version, see
  Retention). Nothing lists it and no one can download it in that time.

## Umpire and scorer registers {#officials}

The union's umpire and scorer registers hold named individuals who are sent appointment
notices. Contact details are shown only to administrators. See the
[officials API](../api/officials.md) for the contract.

**Collected through the public link.** The office shares one link per role
(`/officials/register?t=<token>`); replacing or turning it off kills the old token at once.
Umpires give first names, surname, cell phone and an optional email. Scorers give the same
plus an optional ID number, emergency contact number and home address. The submit requires a
ticked consent box (the details are used by the union's office to appoint the person and
contact them about fixtures); the server records `consentAt` and `source:
'self-registration'`. The record waits as **pending** (inactive, not appointable) until an
admin approves it, merges it into an existing entry, or rejects it. Reject hard-deletes the
pending record. A merge never overwrites a held phone or email without the admin choosing;
`consentAt` moves to the target and the pending copy is then deleted. The public response is
the same whether or not the person was already on the register. A submission never changes an
existing record: each one is filed separately, so someone holding the link who knows a
person's cell cannot overwrite that person's details. Same-cell pending entries are shown to
the admin side by side, and rejecting one leaves the others.

**Erasure (Delete).** An admin's Delete on an umpire or scorer (`DELETE /umpires/:id`,
`/scorers/:id`) wipes:

- the record's name, full name, aliases, phone, email and (scorers) ID number, emergency
  contact and address, and the same on every record merged into it;
- the official from every fixture not yet played (dated today or later, undated, or date
  TBC), and their name on the officials rows of played fixtures;
- for umpires, the name fields on captain's reports (`umpiresSnapshot[].name`,
  `umpires[].name`, `umpires[].attributed.freeTextName`); a pending report on a fixture not
  yet played drops the entry instead;
- unsent appointment notices (and every notice on fixtures not yet played).

It keeps an anonymous stub under the same id (`Removed umpire` / `Removed scorer`, inactive),
so past appointments and ratings, which are keyed by id, still resolve. Each run writes a
PII-free `OFFICIALERASE#` audit row (role, id, actor, counts). Delete can be re-run on an
erased record to finish an interrupted erase.

**Known residuals.**

- Ids are name slugs (for example `u-a-ngubane`), so the id kept on the stub still hints at
  the name. Re-keying would break rating attribution.
- Free-text umpire names typed by captains, with no register id, are not found by an erase.
- A captain's draft save that read its report just before an erase can write the old name
  back. Re-running Delete clears it.
- If a later appointments sheet still names an erased umpire, an upload with "create
  umpires" on makes a fresh record rather than reviving the stub.
- Erasing on a match day removes the official from that day's fixture, and from its pending
  captain's-report card, even if the match has already been played: today counts as "not yet
  played".
- Registry ids (name slugs) persist in CloudWatch logs written before the erase. The erase
  and pending-merge log lines themselves carry only the role, counts and the audit row id.

## Retention

Define a retention period per season and schedule deletion of stale player registrations.
Not automated in v1 — flagged as an operational follow-up.

**Audit trail:** every audit row (headline, detail and pointers) expires **2 years (730 days)**
after the change it records, through DynamoDB TTL; reads hide expired rows before TTL
deletes them. Erasing a union deletes all of its audit rows at once.

**Recovery copies (ADR 0029):** erased data does not vanish from the recovery layers at once.
A deleted or overwritten file in the Uploads bucket stays as a noncurrent S3 version for
**30 days**, EXCEPT on erasure: erasing a person deletes every version and delete marker
of their documents at once, and erasing a union deletes every version and delete marker under
its prefixes before it reports done (owner decision, Dec 2026; `upload-versions.ts`); table rows stay in
point-in-time recovery for **35 days**; on prod, the daily AWS Backup copy of the table and the
Uploads bucket is kept **35 days**, under a governance-mode Vault Lock (deleted early only by
removing the lock, which pages), and copied to the dedicated backup account for the same 35 days
once that is set up. For an erased person's or union's files the bound is therefore
**35 days** (the recovery points taken before the erasure). For other deletions and overwrites it is still about
65 days (a recovery point taken up to 30 days later can hold the noncurrent version, and is kept
35 days). A table row has no noncurrent copy for a later backup to
capture, so its bound stays 35 days (PITR, and the backups taken before the erasure). None of these copies is served by the platform. A restore from any of
them re-applies every erasure made after the recovery point before the data is used
(`docs/runbooks/backups-and-recovery.md`).

### Retired document types

When a compliance document type is removed from `REQUIRED_DOCS`, already-uploaded PDFs
become unreachable from the product (the UI only renders `REQUIRED_DOCS`) and would sit
orphaned in the uploads bucket — the same data-minimisation problem as replaced files.
Run the matching cleanup script per tenant **after** the API deploy. The API rejects doc
keys outside its `DOC_KEYS` allowlist (plus keys already on the club record), so once the
backend ships, stale pre-deploy SPA tabs cannot repopulate the retired key:

```sh
# dry-run first, then with --confirm
sst shell --stage <stage> -- npx tsx packages/api/src/cleanup-club-inventory.ts <tenant>
sst shell --stage <stage> -- npx tsx packages/api/src/cleanup-club-inventory.ts <tenant> --confirm
```

Done for Club Inventory (retired from the 2026/27 requirements, June 2026). Note the
removal also retroactively shifts doc-completion counts: clubs missing only the retired
document flip to complete on deploy, and tracker exports lose that column — flag this to
the union office if reports were already circulated.

## Auditability

The platform keeps an audit trail of every change a person makes through the API (ADR 0023;
contract: `docs/api/audit.md`). Affiliation changes also record `changedBy`/`changedAt`, and
self-registered clubs carry `onboardedVia`/`signupConsentAt`.

**What is recorded.** One entry per change: who (the signed-in person by account, or the public
link and the opaque id of the person it was sent to), when, the action, the records it touched
and — for every area — the fields that changed, old → new: officials, team & access, union
settings, clubs and club documents, players and registration, clearances, series and fixtures,
competitions, seasons, venues, postponements, captain's reports, squads and team captains,
document requests, Match Centre console decisions and the operator portal's imports. Link
copies and message sends a person triggers are recorded with send counts.

**What is masked** (recorded as "changed", never the value): ID and passport numbers, dates of
birth, addresses (a player's, a club ground's, a venue's; a club's named sides are recorded by
name only), emergency and guardian contacts, a player's contacts and demographics, club
committee members' details (names, contacts, ID numbers — an entry says which office changed,
never who holds it; term dates are kept), document keys, file names and metadata, and all free
text — notes, reasons, comments, report remarks, scorecard feedback, a captain's name typed
into a report, a free-text umpire's name and squad guest names. A setting's value is masked
when its name, or a key name inside it, reads as a credential (token, secret, password, API
key, webhook). Tokens, query strings and raw paths are never stored.

**Retention.** 2 years (see Retention), then deleted by TTL.

**Who can see it.** Union admins see their own union's entries (Activity, and History on each
record). Platform operators see every union's entries, including operator-only ones (the
operator portal's settings and imports). Club reps cannot read the trail.

**What erasure removes.** Every player, umpire, scorer and club named by value carries a
pointer, so erasure finds it without a scan (staff and the union's published contacts are the
exceptions — see Residuals):

- erasing a player strips their name and values from every entry and blanks their natural key;
- erasing an umpire or scorer strips their name, contacts and the captain's-report ratings
  given to them (the registry id, a name slug, stays);
- deleting a club redacts that club's side of every entry, including the names of its players
  mentioned in clearances, veterans requests, registration reviews and document requests, and
  its name where other records carry it (match labels read "Removed club v …", fixture sides,
  competition team lists); entries about a surviving club keep that side. A player on its
  roster who is registered at no other club is erased from the trail as a player erase would
  (name, values and natural key), including entries written at an earlier club. A player
  still registered elsewhere keeps their natural key and the entries recorded at other clubs,
  but entries recorded at the deleted club lose their name. A player removed from the roster
  before the club delete keeps their natural key in entry ids and pointers until they are
  erased (`DELETE /admin/players/:nk`, which works even when no player row is left). The
  player scrub runs before anything is deleted; if it cannot finish (a read DynamoDB left
  unprocessed, or it runs past about 15 seconds) the delete fails with a 500 before any
  delete and can simply be retried. A delete that fails after the scrub leaves the club in
  place with those players already out of the trail; retrying it completes the erasure;
- erasing a union removes all its audit rows; clearing a cohort removes the cohort's entries
  and strips cohort records from those that stay.

**Not covered.** Changes nobody made through the API in person: scheduled jobs (reminders, the
Match Centre sync, report and squad openings), the sync a "Sync now" starts (only who started
it is recorded), command-line scripts and direct table edits. History before 12 November 2026
is not reconstructed. Views and exports of personal data are not part of this trail (exports
keep their own `EXPORT#` record).

**Residuals.** Staff emails (who acted, team members' records, the operator who marked setup
complete) stay on entries until they expire or the union is erased (owner's decision); so do
the union's published contact details (support line, officials contact line, organisation
phone and email). Names typed with no record behind them are stored as typed: an unlisted
match's opponent on a captain's report or squad, and a fixture's typed venue. After a club
delete its id (a slug of its name) stays in record ids and pointers, the operator's club
directory in settings entries keeps club names, and a report's or squad's opponent whose
club could not be resolved when it was recorded keeps its name. A
forwarded captain's report or squad link names the new recipient (erasable with that player)
but not the previous one. A survivor keeps values a merge gave it until the survivor is
erased. The trail is an application record, not tamper-proof against someone with direct AWS
access to the table.
