# ADR 0027 — Result corrections from smart club, written through medicoach

**Status:** Proposed (December 2026). Built on `feat/result-correction` (smart club) and
`feat/sc-result-correction` (medicoach), not yet deployed. Contract:
`docs/integrations/medicoach-sync-contract.md` §9. **Amends ADR 0016**, whose ownership table
says a result is "read-only in every UI".

## Context

ADR 0016 makes medicoach the owner of every synced result. Smart club stores what the pull
brings (`FIXRESULT#`) and shows it read-only. When a scorer gets a card wrong, the league office
has to find someone with medicoach access, or wait for an administrator override on medicoach,
while the wrong result sits in smart club's standings.

The office wants to fix the result itself, from the Results tab, without smart club becoming a
second owner of results. Two owners would mean two truths and a merge rule nobody can explain.

## Decision

### Medicoach stays the owner

A correction is not a smart club write to `FIXRESULT#`. Smart club sends a summary scorecard to
medicoach (`POST /integrations/smartclub/fixtures/:externalRef/summary-correction`, HMAC-signed
like every §1–§8 route), and medicoach confirms it on the fixture's scoring match exactly as a
scorer's confirm would. The corrected result then reaches smart club through §1 `/changes` like
any other result. ADR 0016's ownership table still holds; only "read-only in every UI" changes:
a tenant admin can now ask the owner to change it.

`GET …/summary-correction` is the prefill: the confirmed summary card, else the ball-by-ball book
converted to a card, else the typed result's totals and method, else an empty card (`origin`
`summary` / `live` / `manual` / `none`). A scorer's open draft is never the prefill; it is
flagged as `openScorerDraft`.

Smart club's routes are `GET` and `POST /series/:id/fixtures/:fixtureId/result/correction`
(`packages/api/src/index.ts`). Both need the union's `medicoachSync` feature (409
`medicoach_sync_off`), a sync-mapped series (409 `fixture_not_synced`) and a configured medicoach
connection (409 `medicoach_not_configured`). Medicoach's refusals pass through with their status
and code; medicoach unreachable or off-contract is 502 `medicoach_unreachable`.

### Who

Tenant admins only: both routes sit behind `requireAdmin`, and the SPA offers the editor only
when the admin handlers are wired in: **Correct result** in an existing result's ⋯ menu, and
**Enter result** on a "Result missing" row (the same editor, titled to match). Club users and
public links never see it.

### The window

From 00:00 on the fixture's day to 00:00 on the fixture's day + 8, in the fixture's timezone
(`opensAt ≤ now < closesAt`), so "until 7 days after the match". Medicoach is the authority
(`correctionWindowFor`, using the fixture's institution timezone). Smart club pre-checks the same
rule in union time with ONE implementation, `packages/api/src/correction-window.ts`, used by the
API (`correctionWindow`) and re-exported to the SPA (`src/result-correction/window.ts`), so a
hidden button and a 409 agree. Its only import is `TENANT_UTC_OFFSET_MINUTES` from the
import-free `tenant-time.ts`, which the SPA already shares. That offset is one constant for every
union, so the SPA needs nothing from the server to apply it. An undated fixture (date TBC, or none) fails closed on both sides: `open: false`
with both bounds `null`, 409 `CORRECTION_WINDOW_CLOSED` / `correction_window_closed`.

### A summary card supersedes a live book

When the fixture was scored ball by ball, the correction flips the match to
`cricketScoringMode: "summary"` and stamps `supersededLiveAt` in the same transaction as the
card. The deliveries are kept, but:

- every later live write is refused, at write time as well as on read
  (`lib/cricket-scoring-mode-guard.ts`: each persisting live write carries a not-summary-mode
  condition, which maps back to 409 `CRICKET_SCORING_MODE_CONFLICT`);
- readers use the card and ignore the superseded book: the scorecard read seam, player stats,
  the computed summary, public reads and Smart Club `/live`. The overlay shows nothing rather
  than the old ball-by-ball score.

A finished book (scored to completion, abandoned, no result) and a STALLED one (no live save for 2
hours or more) are superseded like any other, provided it has not moved since the prefill. A book
a scorer is still scoring is not: the prefill says `liveInProgress: true` with `lastBallAt`
(medicoach's server clock only, never the device's), and the POST is refused with 409
`LIVE_BOOK_IN_PROGRESS`. The dialog shows "Being scored live in Medicoach — last update {time}.
You can correct it once scoring has been idle for 2 hours, from {time + 2h}." (SAST), holds
Review and Confirm, and offers **Check again** (a fresh prefill that keeps the admin's edits).
The same 409 on submit raises the same banner.

A book that was never finished and is not being scored now (no live save for 2 hours, not
completed) is an **unfinished** book: the scorer may still hold unsynced balls on a phone. The
prefill says `liveUnfinished: true` (absent from an older medicoach ⇒ false), and medicoach
refuses the POST with 409 `LIVE_BOOK_UNFINISHED` `{ lastBallAt }` unless it carries
`replaceUnfinishedLiveBook: true` (`LIVE_BOOK_IN_PROGRESS` still wins inside the 2 hours,
consent or not). Medicoach includes the flag in its idempotency hash only when it is true. The
dialog shows "This match was being scored ball by ball and the scorer never finished it. They
may still have unsynced balls on their phone. If they sync later, Medicoach keeps their balls
for review, but this correction stays the result." with a required **Replace the unfinished live
book** checkbox: Review and Confirm are held until it is ticked (the footer says so), and the
POST then sends the consent. The same 409 on submit refetches the prefill (the edits are kept,
as **Check again** keeps them) and raises the same banner and checkbox, even if the fresh
prefill does not say so. Balls a scorer syncs after the supersede are not lost: medicoach saves
them for its staff to review (never applied, never sent to smart club) and keeps them 180 days.
The 409 code those late writes get is unchanged. The prefill can be `liveInProgress` and
`liveUnfinished` at once (an unfinished book saved under 2 hours ago); the in-progress hold wins.

A revised chase target records how it was revised (`result.revisedTarget.method`: DLS, Manual,
ARR or Other; DLS is stored as no method). The Result step offers it as **Revision method** under
the DLS fields, as medicoach's result panel does; only a DLS revision reads "(DLS)", and the
vendored `summaryWireResult` keeps the derived line in step. One exception, by design in medicoach
(§1, an NRR constraint): an Administrator's typed result keeps any revised target as `dls`, so a
`manual`-origin prefill shows a revised target as DLS (no method), whatever it was revised by.
The admin can pick the right method before confirming; nothing in smart club infers it.

### Administrator overrides are cleared, fenced on what was read

A medicoach administrator's result override (`overridden: true` in the prefill) is CLEARED by a
correction: the override marker and the match's result lock are removed together, in the same
transaction. The write is fenced on the override as read: none, or exactly the one shown. An
override set or replaced since the GET refuses the POST (409 `CRICKET_SUMMARY_REV_CONFLICT`).
The conflict's `reason` names the fence (`result-overridden`, `balls-scored`, `card-changed`) and
each has its own words in the dialog, with the same **Reload latest** (asking before it discards
edits); an older medicoach without `reason` falls back to comparing `liveRev`. A
locked match with no override on the fixture means an override is landing (it locks the match
first), so the correction is refused rather than racing it.

### Refusals with nothing to retry

`PLAYOFF_NO_SUPER_OVER` asks the admin to clear the Super Over winner. `FIXTURE_RESULT_OVERRIDDEN`,
`FIXTURE_SCORED_BY_OTHER_TEAM`, `CRICKET_SCORING_MODE_CONFLICT` and `CANNOT_LINK_SHADOW_MATCH` say
what is wrong in plain words, refer the admin to the Medicoach team and offer only Close. 503
`CRICKET_SUMMARY_SHEET_CHECK_FAILED` is a coded refusal, not an outage: smart club's API passes
it through (a 5xx WITHOUT a code stays 502 `medicoach_unreachable`) and the dialog offers **Try
again** with the identical body and key. `CRICKET_SUMMARY_INVALID` also covers a scorebook photo
key that is not the match's own. A `BAD_REQUEST` (including a missing `liveRev` when a live book is
superseded, which would be a smart club bug) shows the generic message and reports to Sentry.
`FIXTURE_RESULT_STALE` comes from medicoach's override path, not this route; it is mapped
defensively to **Load the latest**. A refusal that a resend cannot fix (`CRICKET_SUMMARY_REV_CONFLICT`,
`IDEMPOTENCY_KEY_REUSED`, `FIXTURE_RESULT_STALE`, a closed window, `NO_MC_TEAM`,
`FIXTURE_NOT_FOUND`, the sync off or not configured, and every fatal refusal that offers only
Close) holds **Confirm correction** disabled until the admin acts on it (**Reload latest**,
**Load the latest**, or for the sync off / not configured **Check again**, which refetches the
prefill keeping the edits and lifts the hold when medicoach answers); editing the card does not
lift it. **Keep my changes** keeps the edits on screen, not the right to send them over a card
that moved: the fence stays until the latest card is loaded. A reload that fails says so in the
error box, keeps the hold, and keeps the admin's stashed draft (it is dropped only once the
latest card has loaded).

A replay whose card a scorer has since replaced carries `currentRev`; smart club reads its absence
as null, and the success toast adds "A newer version has since been saved in Medicoach".

### Side-effects

Medicoach runs the usual post-confirm tail (`runConfirmedSummaryTail`: score, register, the
summary recompute that stamps the fixture for `/changes`, a playoff's tie-break, guests,
Rewards) with the full-time WhatsApp and the news article always suppressed. A correction is
silent on medicoach.

Smart club's captain's-report hooks run as for any synced result. The corrected result arrives
through the normal puller, inside the sync cron Lambda, which carries the WhatsApp and email
config, so the 20:00 gate and "never twice" apply unchanged.

### Safety

- **All checks, then one conditional transaction.** In order: idempotency replay, the window,
  every pure check (strict validation, reconcile, team sheet, the winner-change /
  downstream-played rule), the open scorer draft (refused unless `overwriteScorerDraft`), the
  `liveRev` and override fences. Only then one `Transaction.write`: the rev-fenced card, the live
  supersede, the fixture claim and/or override clear, and the idempotency record. All or nothing.
  Never a reopen → save → confirm chain with a discard rollback: a discard soft-deletes a fixture
  match with no confirmed card.
- **`rev` and `liveRev` fences.** The POST sends back the prefill's `rev` (the summary card's
  revision) and, when it would supersede a live book, its `liveRev`. A ball recorded, a card
  saved, the fixture's link or its override changed since the GET: 409
  `CRICKET_SUMMARY_REV_CONFLICT`, and the editor offers "Reload latest".
- **Idempotency key.** The SPA generates one key per opening; medicoach binds it to the request
  body for 30 days. The same key and body is a replay (the stored outcome, nothing rewritten); the
  same key with another body is 409 `IDEMPOTENCY_KEY_REUSED`. The idempotency record is written in
  the transaction with `tailDone: false`. If the tail then throws or times out, a replay finishes
  it before answering, so a retry of a 5xx or a timeout with the same key is always safe.
- **A created match is removed on failure.** A fixture with no medicoach match gets the scoring
  team's summary match created first (as a scorer's "Enter scorecard" would), and only after every
  pure check has passed. If the correction then fails, that match is hard-deleted, conditionally,
  and only when THIS request created it (`smartClubCorrectionCreatedBy` equals the request's claim)
  and it is still exactly as created. A resumed or raced-in match is left alone.
- **Confirm only the stamped result.** Medicoach's answer carries `result.recordedAt`, the exact
  stamp §1 will carry. Smart club stores a pending confirmation (`RESULTCORR#<series>#<fixture>`
  in the `FIXRESULT` partition, keyed to the idempotency key) and confirms in the admin's name
  (`RESULTCONF#`, note "Corrected in Smart Club") only a stored result whose `recordedAt` equals
  it. Any other result (a scorer's later save) is not confirmed and reads as changed. The pending
  row is claimed conditionally, so concurrent sync runs confirm once; the puller applies it as
  results land, and the route applies it immediately in case the cron got there first. An
  unapplied row older than 7 days is deleted when a different result lands (garbage collection
  only). That confirmation also stores `correctedAt` (the pending row's), and GET /series shows
  it as `confirmation.corrected: { at }` (additive; a row written before, with only the note,
  uses `confirmedAt`): the Results card reads "Corrected by …" instead of "Confirmed by …". The
  name is the same `confirmedByLabel` as any confirmation (the profile's email, never the typed
  name), so nothing new is stored to scrub on erasure.
- **Async sync invoke.** After a correction the route queues one tenant run of the existing sync
  Lambda (`InvocationType: 'Event'`, `sync-trigger.ts`), never a pull inside the request: a pull
  can outlast API Gateway's 30 s, and the cron Lambda holds the notice config. The function's
  async invoke config allows no retries (`MaximumRetryAttempts: 0`): a failed run is covered by
  the next scheduled one. The API loads the Lambda SDK only when it queues a run. The SPA then
  polls `GET /series/:id/fixtures/:fixtureId/result` (`{ recordedAt, summary } | null`, one read
  of the tenant's `FIXRESULT#` row, admins only) 3, 6, 12 and 24 s apart (45 s in all), and
  refetches the series once when the stamped result, or a later one, is there. If it is not
  there by then, the card says "Saved in Medicoach" with **Sync now** until it is. Meanwhile the
  card does not show the old result: on the 2xx the SPA lays medicoach's corrected result
  (§9 `result`, confirmed for the admin, marked pending) over the card at once
  (`src/result-correction/optimistic.ts`), unless a newer version has since replaced it
  (`currentRev`). It is an overlay held in app state, never a write into the query cache, so no
  refetch meanwhile (window focus, navigation, a request already in flight, which the SPA also
  cancels) can put the old result back. It stops applying as soon as the series data holds the
  corrected result or a later one; a poll that gives up drops it, so the card then shows what
  smart club holds, with the notice, even if that refetch fails; a sign-out or tenant switch
  drops it too. While pending, the card offers no **Undo** (there is no stored confirmation to
  withdraw yet). If the invoke fails, or `MEDICOACH_SYNC_FUNCTION_NAME` is unset, the 15-minute
  cron still brings it.

### Scores arriving on a stored no-result

Medicoach nulled a no-result's innings scores in §1 and will start sending them (for display, as
a corrected no-result shows them). On a fixture already stored, they arrive as a newer version
that differs only in `homeScore` / `awayScore`. The puller treats that update
(`isNoResultScoresOnlyUpdate`: both versions no-results; winner, method, summary, source,
scoring side and `play` unchanged; a score differs) as something nobody needs to act on:

- **The confirmation is carried.** `putNoResultScoresCarryingConfirmation` stores the result and
  moves the office's `RESULTCONF#` to the new `recordedAt` in one transaction, only if it still
  names the previous stamp (confirmer, time, note and `correctedAt` kept), so the card does not
  read "changed since confirmed". A confirmation withdrawn or re-made meanwhile is left as the
  office left it; a transaction conflict is retried twice, then the result is stored plainly.
- **No captain's-report noise.** An abandoned match's update writes no `REPORTOPEN#` marker and
  runs no hook (its reports were voided on the first version). A plain no-result's runs the
  idempotent hook as any newer result: nobody already notified is notified again, and a captain
  named only now re-addresses the pending report.
- **No scorecard fetch** (the card is not `played`), and **no result-posts notice**: a quiet
  card's side gaining a score is not a notify-worthy change (`resultPostsDiff.ts`, the quiet
  slide hash; docs/api/result-posts.md).

Any other newer version (an outcome, summary, scoring-side or `play` change) is an ordinary
result. A first arrival behaves as before.

### Validation: medicoach's own module, vendored

The editor judges the card with medicoach's pure `packages/types/src/cricket-summary` module,
bundled into `src/vendor/medicoach-cricket-summary/` by `npm run vendor:mc-summary`
(`scripts/vendor-medicoach-summary.mjs`, esbuild plus dts-bundle-generator, both files checked
in, never hand-edited). Medicoach re-validates on submit (422 `CRICKET_SUMMARY_INVALID` /
`CRICKET_SUMMARY_UNBALANCED`), so the vendored copy is for feedback, not authority.

Drift is detected, not prevented: the prefill carries `validatorSha`, the sha256 (hex) of
medicoach's `summaryValidatorProbe()`, and the vendor script records the same hash of the bundled
probe as `VALIDATOR_SHA`. On a mismatch the editor still works but logs a warning and sends one
Sentry message so someone re-vendors.

It is also caught locally, before a deploy. `src/result-correction/vendor-drift.test.ts` bundles
medicoach's module from `MC_DIR` in memory, using the vendor script's own code
(`scripts/mc-summary-bundle.mjs`). It hashes the probe and fails if the hash differs from
`VALIDATOR_SHA`, naming `npm run vendor:mc-summary`. It is opt-in: it runs only when `MC_DIR` is
set (`it.runIf`), and esbuild is loaded inside the test, so the ordinary root vitest run does no
bundling. With `MC_DIR` set, a missing checkout or one that predates §9 (no probe) fails, naming
the reason. The deploy runbook (`docs/guides/deploy-and-spike.md`) runs it first.

### Audit

Smart club audits the POST (ADR 0023) as a `fixture-result` target, op `correct`, with summary,
scores, winner and method before and after: exactly one entry per applied correction. The entry's
actor carries the name the admin gave (`actor.name`) beside the email snapshot. The Activity
view always leads with the signed-in email and shows the name only as a separate, self-reported
line (`Name given: "Thandi"`), never on its own. A typed name is self-reported, so it must not
pose as an identity: `displayNameProblem` (`display-name.ts`, shared by API and dialog) refuses
`@ < > ( )`, a URL scheme, `www.` or a host-like word (two or more letters before a common
top-level domain, so an initial such as "T.Me Khumalo" is still a name). The API answers 400
`invalid_actor_name` before anything is snapshotted, sent to medicoach (whose audit also keeps
the email) or saved to the profile, and the dialog refuses the same names inline. The route
is a `skip` in the audit registry, so the middleware writes only what the handler records. The
handler records (`auditSet` + `auditTarget`) only when this request claims the pending row's
`auditedAt`, or, when there is no row to track, when it deletes the intent's open-index row or
medicoach did not answer `replay`. Nothing else writes an entry: a retry or a replay of a
recorded correction, a medicoach refusal (4xx: nothing changed), or medicoach unreachable (5xx:
unknown; the retry with the same key, or the reconcile sweep, records it). The route and the
sweep share the bookkeeping (`recordAppliedCorrection`).

There is no "started" row (that is only for `bulk` routes). One would close as `failed` on
every refusal, which is the noise this removes. A correction that commits in medicoach but whose
request dies before the claim is recorded by the retry, which the dialog sends with the same key
and medicoach answers as a replay, or, if nobody retries, by the reconcile sweep (see
Consequences). The remaining hole is narrow: the claim is written but the
process dies before the middleware flushes. That correction then has no smart club entry, and
medicoach's audit still records it.

"Before" is the result smart club held when the correction was first sent, not when the answer
came back. Before calling medicoach the route writes an intent snapshot,
`RESULTCORRINTENT#<series>#<fixture>#<key>` in the `FIXRESULT` partition:
`{ idempotencyKey, before: { homeScore, awayScore, winner, method, summary, recordedAt } | null,
at, actor: { sub, email, name?, role, operator? } }`, written `attribute_not_exists`, in one
transaction with its open-index row (the reconcile sweep's). A retry with the same key reads the first snapshot, so a
lost answer followed by the cron storing the corrected result cannot turn "before" into "after".
A definite medicoach refusal (any §9 error except `IDEMPOTENCY_KEY_REUSED`) deletes the snapshot
taken at that `at`, and its open-index row. The dialog keeps one key per opening and resends it with the edited card,
and that attempt must snapshot afresh. The snapshot expires through the table's DynamoDB TTL
(`expiresAt`, 30 days, medicoach's idempotency binding), and deleting the series deletes it.
Medicoach audits `CRICKET_SUMMARY_SC_CORRECTION`, plus `TOURNAMENT_FIXTURE_RESULT_OVERRIDE_CLEAR`
when an override was cleared, recording the actor.

## Consequences

- **The actor is the admin's own name.** The dialog's review step requires "Your name (shown in
  Medicoach's records)". It is prefilled from the profile's `displayName` (`GET /me`) and sent
  as `actorName`. The API normalises it (control characters removed, whitespace collapsed,
  trimmed, at most 80 characters) and sends `actor: { name: actorName || email, email }`. After
  medicoach accepts the correction, the API saves the name as the profile's `displayName` (a
  targeted update, best effort, only when it differs). A missing profile is created to hold the
  name only on the offline stack (`LOCAL_AUTH=1`, whose dev-auth admins no invite wrote). On a
  deployed stage a missing profile means the admin was offboarded while their token was still
  valid, so the save is skipped, leaving only a Sentry breadcrumb with no name or email. Every
  whole-profile write (invites, grants, signup) spreads the stored profile, so the name survives
  them. Medicoach
  stores the name in the card's `confirmedBy` and its audit rows. Both the name and the email are
  personal data, never logged or sent to Sentry. A caller that sends no name (an older SPA)
  still gets the email.
- **An unknown outcome is retried exactly as sent.** A submit that times out (20 s), or that
  ends in `medicoach_unreachable` (unreachable, 5xx, off-contract), a smart club 5xx or no
  answer at all, may have been applied in medicoach. The dialog does not say "nothing was
  changed". It locks the card (fieldset and name disabled, no way back to editing) and offers
  only **Try again**, which resends the identical body with the same key: "We couldn't confirm
  whether Medicoach saved this. Try again to find out — it's safe, it won't be applied twice."
  Medicoach answers a replay if it had applied it, or its real verdict if not, which unlocks the
  card. On the server, the unknown attempt keeps its intent snapshot and claims nothing, so the
  replayed retry writes the audit entry and the pending confirmation then (tested through a real
  timeout). A retry that medicoach answers with any verdict (a refusal, `LIVE_BOOK_IN_PROGRESS`)
  clears the error and the lock.
- **Closing a locked card asks first.** While the outcome is unknown, every close request (the
  ×, Escape, the backdrop, a Cancel) is intercepted, and "Discard your changes?" is not used. The
  dialog asks instead: "If Medicoach saved it, Smart Club will find it within about 20 minutes
  and record it in Activity. Try again now to find out straight away." (The cron runs every 15
  minutes and asks about intents over 5 minutes old.) **Try again** is the default (it has focus)
  and resends the identical body; **Close anyway** closes and sends Sentry an info event
  ("closed with the outcome unknown"; the sweep warns if it stays unknown) carrying the series and fixture ids and the
  idempotency key, no personal data. There is no background re-POST: the reconcile sweep below
  finds the outcome instead.
- **Closed: an unknown outcome is reconciled (the "Close anyway" gap).** Before this, a
  correction medicoach applied whose answer never reached smart club, closed without a retry,
  had no smart club audit entry and no pending confirmation. Now:
  - **The open index.** The intent snapshot is written in the same transaction as an
    open-index row, `RESULTCORROPEN#<at>#<series>#<fixture>#<key>` in the tenant's `FIXRESULT`
    partition, with the snapshot's TTL (sorted by the snapshot's instant, so the sweep reads only
    what is old enough). It sits in that partition, not a partition of its own, so tenant
    erasure, a cohort clear and a series delete take it with everything else. The row is deleted
    once the correction is claimed (recorded) or definitively refused.
  - **The sweep** (`medicoach-sync/correction-sweep.ts`) runs in the sync Lambda's per-tenant
    run, cron and API-queued alike (`reconcileCorrections`; "Sync now" inside the API leaves it
    to them), after the outboxes and before the pull. Queries of the index (intents older than
    5 minutes, oldest first, 25 rows a page, paged with `ExclusiveStartKey` past rows kept for
    later, until 25 asks or the end), a GetItem of each intent and its series, never a scan.
    It has its own 30 s budget per tenant inside the run's deadline, and each ask times out
    after 5 s. For each it calls §9 `POST …/summary-correction/reconcile` `{ tenant, idempotencyKey }`,
    which never applies anything:
    - `applied: true` (with the POST's 200 data, `replay: true`) → exactly the route's
      bookkeeping, through ONE shared function (`correction-record.ts`,
      `recordAppliedCorrection`): the pending `RESULTCORR#` row, the once-only
      `fixture-result.correct` entry and the open row cleared. The entry's actor is the admin who
      submitted (the intent stores their `sub`, email, name, role and operator flag), with
      `via: 'reconcile'` (Activity: "Recorded later by the Medicoach sync"), "before" is the
      snapshot, and the pending row's `correctedAt` is the intent's `at` (when it was sent). It
      is written standalone (`writeReconciledCorrectionAudit`, the same entry builder as the
      middleware), since the sweep runs outside any request. If that write throws after the
      claim, the claim is released (`auditedAt` removed only while it is this run's stamp, or
      the open row put back) so the next run records it;
    - `applied: false` → the open row and the intent are deleted. Medicoach writes its record
      and its outcome in one transaction, so it never answers `inFlight`; the sweep still keeps
      such a row for the next run, defensively;
    - 409 `IDEMPOTENCY_KEY_REUSED` → the key is bound to another fixture or tenant, so the
      answer says nothing about this intent: cleaned up as "not applied", with a Sentry warning;
    - medicoach unreachable, or our signature refused (401/403) → the tenant's sweep stops at
      once (every other ask would fail the same way); the row stays for the next run;
    - any other refusal → the row stays and the next run asks again. Once it is over 24 hours
      old the sweep sends ONE Sentry warning (ids and key only), stamping `warnedAt` on the row;
    - rows that can never be answered are deleted so they cannot block the ones behind them: a
      fixture no longer in its series (no ref to ask by; one warning), a 404
      `FIXTURE_NOT_FOUND` from the reconcile (nothing committed under the key and medicoach
      does not know the tenant or ref; one warning), and an intent over 29
      days old, which is never asked about (medicoach's key binding also lasts 30 days, after
      which `applied: false` proves nothing) and is deleted after its one warning. The
      snapshot itself expires with its TTL.
  - **Once only, whoever learns of it.** The claim is the pending row's `auditedAt` when the
    row is ours. That row is never rewritten by the same key (a concurrent caller's claims would
    be wiped): a refused write re-reads it to learn whether it is ours; with no row of ours to track (`result: null`, or a newer correction holds the
    row) it is the conditional delete of the open row, or medicoach's first, non-replay answer
    (which reaches exactly one request). Two overlapping sweeps, or a sweep racing the admin's
    **Try again**, record one entry (tested with a forced interleaving: one caller's claim
    lands between the other's read and write, with and without a result).
  - A snapshot written before the sweep existed has no actor and no open row: it is never
    reconciled. The narrow loss in the audit section (the claim written, the process dead before
    the entry is flushed) remains.
- **Medicoach binds the key to one fixture.** It records which tenant and fixture each committed
  key was spent on (30 days), and a POST or reconcile sending that key for another fixture is
  409 `IDEMPOTENCY_KEY_REUSED`. Smart club mints a fresh UUID per correction, so this only
  catches a client bug. The POST passes it through like any reuse (the snapshot is kept), and
  the sweep's reconcile then gets the same 409 and cleans the intent up.
- **Medicoach binds the key to the body, actor included.** Because the locked card cannot be
  edited, a retry is never a different body. If `IDEMPOTENCY_KEY_REUSED` still comes back (an
  earlier version of this correction was saved, e.g. from another tab), the dialog says so and
  offers **Load the latest**, which refetches the prefill and starts a new key.
- **Errors in plain words.** `BAD_REQUEST`, and any code the dialog has no words for, show a
  generic message. The detail goes to Sentry (warning level), never to the admin. A 500 from smart
  club's API is reported by its error handler at error level.
- **A token with no email, or no user id (`sub`), is refused** (400) before anything is
  snapshotted or sent, rather than recording `unknown` as the corrector. Confirming a result
  without a `sub` is refused the same way.
- **A medicoach audit row can be lost.** Medicoach writes its audit row after the transaction
  commits and before the tail. If the process dies between the commit and the audit, the
  correction stands without it, and a replay finishes the tail but does not write the audit again.
  Smart club's own audit entry still names the admin.
- **A smart club audit entry can be lost, narrowly.** Smart club claims `auditedAt` and then the
  middleware flushes the entry after the response. A Lambda that dies between the two leaves the
  correction without a smart club entry, and a retry does not write it again. Medicoach's audit
  still records it.
- **Bundle size.** 138 kB raw / 38.5 kB gzip, lazy chunk (`CorrectResultDialog-*.js`, the
  dialog plus the vendored validator; 139 kB / 38.9 kB after this review's fixes). Only an admin
  who opens it pays for it. It is loaded with `lazyWithRetry` (`src/lazy-retry.ts`), scoped to
  this editor only (nothing global; other dynamic imports such as exceljs, xlsx and docx-preview
  are untouched, and nothing listens for `vite:preloadError`). A failed load is retried once at
  once. A module that arrives without its component (undefined) counts as a failed chunk, never
  a TypeError. If it still fails (a deploy removed the old chunk), the dialog says "Smart Club
  was updated — reload the page to continue" with **Reload page** (the admin's click, never
  automatic) and **Close**; opening the editor again later imports it afresh. Sentry tags a
  failed load `crash: chunk-load`, apart from code crashes, and the dialog's shell says
  "Loading…" while it loads.
- **Re-bundle before enabling.** Smart club must re-vendor medicoach's summary module from the
  commit medicoach deployed (`npm run vendor:mc-summary`) before corrections are enabled, so the
  prefill's `validatorSha` matches (the contract's deploy note; the steps are in
  `docs/guides/deploy-and-spike.md`).
- **Deploy order.** Medicoach must be deployed before smart club. Smart club's routes call §9
  endpoints that do not exist on an older medicoach. Medicoach's routes are additive and stay
  unused until smart club calls them.
- **Re-vendoring is still manual, and drift is caught locally on request.** The drift test runs
  only with `MC_DIR` set, pointing at the medicoach being deployed, and fails when that
  checkout's validator differs from the vendored copy (or has no §9 module). A plain root vitest
  run skips it, so it protects only someone who runs it. The deploy runbook says to. The Sentry
  warning remains the production signal.
- A correction in the last minutes of the window can pass smart club's pre-check and still be
  refused by medicoach (fixture timezone versus union time, clock skew). Medicoach's 409 is shown as
  the same "outside the window" message.
- **No emails in confirmations or corrections (owner's decision, erasure).**
  `RESULTCONF#.confirmedBy` and `RESULTCORR#.correctedBy` hold the admin's opaque id (the Cognito
  `sub`), never an email, so offboarding or erasing a person leaves nothing to scrub there. The
  confirm route refuses a token with no `sub`. On read, GET /series labels each confirmer from
  the profiles, one BatchGet of the `USER#` rows (never a scan): `confirmation.confirmedByLabel`
  is the profile's sign-in email, as ADR 0023 labels an audit actor, never its self-reported
  `displayName`; with no profile left, "Former staff member". If the profiles cannot be read,
  the page still loads and an id reads the neutral "Admin" (not "Former staff member"); the
  confirm route, whose row is already stored, then labels it with the token's email. The
  Results card shows the label (an email before its `@`, as before) and the CSV the full label;
  the id itself is never shown. Rows written before the change still hold an email (detected
  by `@`) and display as they did; `packages/api/src/backfill-result-confirmers.ts` rewrites
  them (dry run by default, `--confirm`, `--stage`, `--tenant`; the series list, then two
  Queries per series; emails mapped through the tenant's user markers, then the operators'
  markers; an email with no account, or more than one, becomes `former-staff`; each write
  conditional on the email it read). Someone who has left the union but still has a profile
  (a member of another union, say) is NOT in this tenant's markers, so their old confirmations
  become `former-staff` too. That is deliberate: the backfill only names people who are still
  staff of this union, and never reaches into another tenant's membership to do it.
- **The intent snapshot keeps an email, for 30 days.** The sweep needs the submitting admin's
  email for the audit actor, so `RESULTCORRINTENT#.actor` holds it. It expires with the
  snapshot (DynamoDB TTL, `expiresAt`, 30 days: medicoach's idempotency binding), and goes with
  the series or the tenant. ADR 0023's audit rows keep their actor email snapshot and 2-year
  retention, unchanged.
- An unapplied pending row older than 7 days is deleted when a different result lands (garbage
  collection only).
- **Closed:** a retried request no longer writes an extra, diff-less audit entry. A lost answer
  followed by the cron storing the corrected result no longer makes the audit's "before" equal
  its "after" (the intent snapshot). A correction closed with its outcome unknown is no longer
  left unrecorded (the reconcile sweep).
