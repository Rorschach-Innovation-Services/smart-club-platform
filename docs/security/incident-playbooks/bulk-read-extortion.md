# Playbook: bulk read and extortion (Smart Club)

> Owner: Carlton Ndhlovu (Information Officer, incident lead) · Written:
> 2026-12-20 · Review: after every use and at the annual tabletop (below).
> The Medicoach copy, with the full notice templates and the tabletop /
> pen-test checklist, lives in the medicoach repo:
> `docs/security/incident-playbooks/bulk-read-extortion.md` and `templates/`.
> This file is the Smart Club equivalent: same steps, Smart Club's own controls.
> Engineering guidance, not legal advice; confirm specifics with counsel.

## The scenario

Modelled on the d6 breach (Nov 2026): the attacker **signs up as an ordinary
club rep or official** (or phishes one), reads every roster, registration and
document that account can reach, then demands a ransom. Smart Club holds union
and club registers: player names, ID numbers, dates of birth, guardians,
contacts, addresses, **race** (special personal information, POPIA s26), ID
document images, clearance certificates, and many **minors** (U9 up).

SEV1 from the first credible signal. The POPIA clock starts at awareness.

## Which controls exist today (be honest about this)

As of 2026-12-20 the Smart Club security work is in **open pull requests**.
A control that is not merged and deployed does not exist in an incident.
Update this table when each one ships.

| Control                                                                                                                                                                                                                                                                                                                                                                                                           | Pull request            | Status 2026-12-20 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ----------------- |
| Read audit (`kind: 'read'` rows for `clubs.read`, `club.players.read`, `player.id-doc.view`, `clearance.certificate.view`, `club.doc.view`, `user.sign-in`), canaries (`PLATFORM#CANARY/CONFIG`), `SecurityAlarms` topic, alarms `Api4xxSpike`, `Api429Spike`, `ApiLambdaErrorRate`, `CognitoSignInVolume`, `RegistrationLookupVolume`, `RegistrationLookupLinkVolume`, `ClearanceRequestVolume`, `CanaryTouched` | #40 (Phase 0 detection) | open              |
| **Club-signup approval** (`POST /club-signup` → 202 pending; admin queue `AdminClubSignups`; approve / reject audited), signup link expiry, Turnstile, `ClubSignupBurst` alarm                                                                                                                                                                                                                                    | #41 (Phase 1)           | open              |
| **Throttling** (API Gateway 50 rps / burst 100; reserved concurrency 50 prod; per-Cognito-`sub` 300 req/min limiter), **read-breadth meter** (enforce row `PLATFORM#SECURITY` / `READ_BREADTH`), lookup-oracle removal, roster list projection (no ID number / DOB / contacts in the list)                                                                                                                        | #42 (Phase 2)           | open              |
| Expiring registration links, **rotatable link keys** (`CaptainsReportLinkKeys`, `SquadLinkKeys`, `DocRequestLinkKeys`)                                                                                                                                                                                                                                                                                            | #43 (Phase 4)           | open              |
| Prod table deletion protection, uploads versioning, **AWS Backup** daily 35 d (Vault Lock off), startup refusals, SPA headers, local-snapshot gitignore rules                                                                                                                                                                                                                                                     | #44 (Phase 6/7)         | open              |
| Per-user **Cognito sign-out** (`adminGlobalSignOut` → `AdminUserGlobalSignOut`), membership removal / demote, tenant erasure, `MedicoachSyncSecret`                                                                                                                                                                                                                                                               | `main`                  | live              |

**On `main` today a club signup becomes a rep immediately.** Until #41
deploys, the front door is open, and the fallback for every "stop the
account" step is removing its memberships by hand and signing it out.

## D. Detect

1. A ransom message (to the union, a club or Medicoach). Preserve it whole; do
   not reply.
2. `CanaryTouched` (#40): a planted player was read or looked up.
3. `ReadBreadthExceeded` (#42): one account read far more players than its own
   clubs hold.
4. `ClubSignupBurst` (#41), `CognitoSignInVolume`, `RegistrationLookupVolume`,
   `ClearanceRequestVolume` (#40): a burst of new accounts or lookups.
5. `Api429Spike`, `UserRateLimitedSpike` (#42): automation hitting the limits.
6. Today without the PRs: a union admin noticing unknown reps on a club; the
   invite dates in Team & Access (the table cannot be sorted: to order by
   date, open the browser's developer tools on that page, copy the response of
   its `/admin/users` request and sort the rows by `invitedAt`, newest first);
   API Gateway access logs (route keys only, no tokens, once #40 lands).

## C. Contain (kill switches)

Stop new reads, cut sessions, close the door. Stored rows and API calls, not
deploy-time flags, unless marked.

| #   | Switch                          | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Effect                                                                                                                              | Today's fallback                                                                                                                                                                                                                               |
| --- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | **Read-breadth enforce**        | `APPLY=1 CONFIRM_TABLE=<table> sst shell --stage prod -- npx tsx packages/api/scripts/set-read-breadth-mode.ts --mode=enforce --by=<you>` (dry run first without APPLY; reads back, audits; every container within 5 min). Undo: `--mode=shadow`                                                                                                                                                                                                                                                                                                                                                                                                              | over-budget accounts get 429                                                                                                        | C3 per account                                                                                                                                                                                                                                 |
| C2  | **Club-signup approval**        | with #41 live, every new signup is already pending: reject the attacker's pending rows in `AdminClubSignups`, stop approving until the incident closes, and let signup links expire (or reissue)                                                                                                                                                                                                                                                                                                                                                                                                                                                              | no new rep gets data                                                                                                                | revoke the signup link now (Settings → signup link → Revoke, or `DELETE /admin/club-signup-link`): a copy the attacker holds keeps working until it is revoked. Then remove the reps by hand (C3), and issue a new link only after containment |
| C3  | **Attacker accounts**           | capture the account first (E7): removing an account's last membership deletes its user profile and its Cognito user. Then remove its memberships (the admin remove / demote paths call `adminGlobalSignOut`; the last removal also deletes the Cognito user). Removal does not stop reads at once: the API takes memberships from the ID token's claim, so a token issued before the removal keeps working until it expires (60 minutes, the Cognito default; the `WebClient` sets no validity). Until then, turn on C1, note the removal time, and count every read up to the token's expiry as part of the incident (E2). No per-account block exists today | refresh tokens die; an already-issued ID / access token lives until the pool TTL (`adminGlobalSignOut` revokes refresh tokens only) | (live)                                                                                                                                                                                                                                         |
| C4  | **Sign everyone out (Cognito)** | there is no bulk API: loop `aws cognito-idp list-users` → `admin-user-global-sign-out` per user (Admin role, prod pool). For a whole-pool compromise also shorten the app client's ID / access token validity                                                                                                                                                                                                                                                                                                                                                                                                                                                 | every refresh token revoked                                                                                                         | (live, slow on a large pool)                                                                                                                                                                                                                   |
| C5  | **Throttling**                  | already on with #42 (gateway 50 rps, per-`sub` 300/min). To tighten during an incident, lower the gateway route throttle (a deploy)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | flood cut                                                                                                                           | none on `main`                                                                                                                                                                                                                                 |
| C6  | **Sync keys**                   | set `MedicoachSyncSecret` to empty on Smart Club (`sst secret set MedicoachSyncSecret "" --stage prod` + deploy: empty is the puller's dry-run switch) AND `SmartClubSyncSecret` to empty on Medicoach (its endpoints then answer 503). Rotate both to one new value afterwards                                                                                                                                                                                                                                                                                                                                                                               | the Medicoach ↔ Smart Club sync stops both ways                                                                                     | (live, needs deploys)                                                                                                                                                                                                                          |
| C7  | **Signed-link keys**            | prepend a new key to `CaptainsReportLinkKeys` / `SquadLinkKeys` / `DocRequestLinkKeys`, then drop the old one (`docs/runbooks/link-key-rotation.md`, #43)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | leaked captain / squad / document links stop                                                                                        | `sst secret set CaptainsReportLinkSecret <new value> --stage prod`, then deploy: the functions read the value injected at deploy, so old links stop only once the deploy completes (all of them)                                               |
| C8  | **Vendor credentials**          | WhatsApp (Meta), Turnstile, SES, any import credentials: revoke and reissue                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | no data leaves via an integration                                                                                                   | (live)                                                                                                                                                                                                                                         |

Never delete the attacker's rows or audit records: they are evidence.

## E. Evidence

| #   | Source                    | How                                                                                                                                                                                                                                      |
| --- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | the ransom message        | original with headers, sender, wallet                                                                                                                                                                                                    |
| E2  | read audit (#40)          | the `kind: 'read'` audit rows for the attacker's Cognito `sub`s, keyed by actor (never a Scan): which clubs, which players, which ID documents                                                                                           |
| E3  | sign-in audit (#40)       | `user.sign-in` rows: when the accounts first signed in, from where                                                                                                                                                                       |
| E4  | signup trail              | the club-signup rows and approval decisions (#41), the signup link used                                                                                                                                                                  |
| E5  | CloudTrail                | the shared account trail (Medicoach `SecurityTrail`, 400 days): Cognito admin calls, exports, IAM changes                                                                                                                                |
| E6  | API Gateway / Lambda logs | the attacker's request pattern by route key and source IP                                                                                                                                                                                |
| E7  | the attacker's accounts   | BEFORE C3 removes them: each account's `/admin/users` row (email, role, clubs, invite date, status) and its Cognito user (`aws cognito-idp admin-get-user`), saved with who captured it, when, and where it is stored (chain of custody) |

**Which tenants and clubs were touched.** From E2, group the players read by
their club, and the clubs by tenant (union / school), using keyed reads of the
player, club and tenant records only. Smart Club has no script for this yet;
the Medicoach repo's `scripts/security/touched-institutions.ts` is the pattern
to port (read-only, keyed reads, an unresolved player reported, never dropped,
exit 1 on any read error). Without E2 (#40 not live), the honest exposure is
every player in every club the accounts could reach.

## N. Notify (POPIA)

Each **tenant** (the union, league or school that contracts Smart Club) is the
**responsible party**; Smart Club, run by Medicoach's company, is the
**operator** (s21: tell the responsible party immediately). Clubs inside a
tenant are told through the tenant unless the contract says otherwise.

1. **Each tenant, the same day**: the Medicoach `templates/institution-notice.md`
   with "institution" read as "union / league / school", the tenant's own
   numbers (clubs, players, whether ID documents or race were read), the parent
   / member notice and the scam warning attached, ready to send.
2. **The Information Regulator** as soon as reasonably possible (working
   deadline 72 h): the Medicoach `templates/regulator-s22-notice.md`, one filing
   naming every tenant in its annexure. Flag special personal information
   (race, ID documents) and children's information explicitly.
3. **Players, guardians and officials** through the tenant (or by us on its
   written request): the Medicoach `templates/parent-notice.md`. If ID numbers
   were read, add: "watch for credit applications in your name; you can ask a
   credit bureau for a free report".
4. SAPS case number; the cyber insurer if any.

Every notice carries the **scam warning** (the d6 lesson: fraudsters phished
parents within days using the school's name). Smart Club wording: neither the
union, the club nor Smart Club will ever ask for a payment, a "registration
fee" by link, a password, a one-time code or an app install by WhatsApp, SMS
or phone; check through the union's published number.

## R. Ransom: we do not pay

No payment, no negotiation, no acknowledgement. Payment cannot buy proof of
deletion, it marks us and our tenants as payers, and it funds the next attack.
The incident lead owns every outbound statement.

## The owner's local PII snapshots (flagged in #44)

PR #44 found **81 local files of personal data** (exports and snapshots,
`packages/api/*.json` and an `.xlsx`) in the owner's laptop checkout. None is
tracked in git, and #44 adds blanket gitignore rules. They are still copies of
real player data outside AWS, outside the backups' retention and outside every
erasure path, so:

- **They are in scope for this playbook.** A lost or stolen laptop, or malware
  on it, is a breach of those files: treat it as SEV1 and notify on the
  tenants whose players they hold.
- **Before an incident (do now):** follow the steps in
  `docs/runbooks/backups-and-recovery.md` (#44). Inventory each file (tenant,
  record count, fields); move any that are still needed into encrypted storage
  in af-south-1 (not a personal cloud drive); securely delete the rest,
  including copies in Trash, Downloads, sync clients and machine backups; record
  the result (file names, counts, date, never the contents) in that runbook.
- **During an erasure or restore:** a person erased from the platform may still
  be in a snapshot. Until the snapshots are gone, say so in the erasure reply,
  and include them in the erasure replay after any restore.

## Backups and erasure

#44 adds a daily AWS Backup plan kept 35 days, with Vault Lock off and
re-erasure after a restore as an owner decision. The Medicoach decision record
(`docs/security/backups-and-restore.md` in the medicoach repo) sets out the
governance-vs-compliance trade-off against POPIA erasure; the same reasoning
applies here: a locked recovery point cannot be erased, so lock only a short
fixed retention, and never restore without replaying erasures. #44 also notes
that erasure deletes objects without a version id, so an erased document lives
on 30 days as an old S3 version plus up to 35 days in Backup.

## P. Post-mortem (within 10 working days)

Timeline (UTC); the entry path (which signup link, which role, why the role
could read that widely); which signal fired first and which should have;
exposure per tenant and how it was proven; notices sent against the 72 h
deadline; switches used and how long each took; missing controls with owners.

## Annual tabletop and pen test

Use the Medicoach checklist (`docs/security/incident-playbooks/tabletop-and-pentest-checklist.md`
in the medicoach repo) with these Smart Club items added, on a non-prod stage
only:

- [ ] Self-sign-up as a club rep: with #41, the account is pending and every
      data route answers 403 until an admin approves.
- [ ] As a rep, list the roster (no ID number / DOB / contacts, #42), open
      another club's player (403), request clearances in a loop (capped at
      20/day, no club name leaked).
- [ ] Hit the per-`sub` limiter and the read-breadth budget; confirm the alarms.
- [ ] Read a canary; confirm `CanaryTouched` fires (and decide #40's open
      question: in-tenant canaries hidden from their own roster never fire).
- [ ] Sign a test account out with `admin-user-global-sign-out`; confirm its
      refresh fails and measure how long its ID token still works.
- [ ] Rotate one link key set end to end (#43).
- [ ] Confirm the owner's local snapshot inventory is empty or encrypted.
