# Medicoach ↔ Smart Club sync contract — v1

This is the source of truth for both repos. Copy the `examples/*.json` files verbatim into
`docs/integrations/medicoach-sync-examples/` in BOTH repos; each repo has a test that parses every
example with its own zod schema (drift fails CI).

## Direction & auth
- Smart club is always the CALLER (§1–8); medicoach never calls smart club except to forward
  WhatsApp statuses (below).
- One shared secret: smart club SST secret `MedicoachSyncSecret` == medicoach SST secret `SmartClubSyncSecret`.
  Base URL on smart club: SST secret `MedicoachSyncUrl` (e.g. https://api.medicoach.co.za). Empty secret/url ⇒ the caller
  runs in dry-run mode (logs only); the medicoach endpoints refuse every request (503) when their secret is empty.
- Headers:
  - `X-Sync-Timestamp: <unix epoch ms>`
  - `X-Sync-Signature: sha256=<lowercase hex HMAC-SHA256(secret, `${timestamp}.${METHOD}.${pathAndQuery}.${rawBody}`)>`
    - `pathAndQuery` is the request path + `?` + query string exactly as sent (no host). Empty body ⇒ empty string.
  - Reject if |now − timestamp| > 300 000 ms (401) or signature mismatch (401, constant-time compare).
- `tenant` is the smart club tenant slug (e.g. `dolphins`).
- **Sync auth v2 (§10, 2026-12-20): per-tenant keys + a signed nonce.** The single shared secret
  above is now the LEGACY path, kept working (counted and warned) until a stored switch refuses it.

## Refs (shared ids)
- Fixture: `smartclub:<t>:fixture:<seriesId>:<fixtureId>`, or for knockouts generated from a recipe
  `smartclub:<t>:fixture:recipe:<leagueKey>:<stream>:<slotId>`.
- Team: `smartclub:<t>:team:<leagueKey>:<teamId>` (same as the bundle).
- Player: `smartclub:<t>:player:<naturalKey>` (same as the bundle; PERSONAL DATA — never log).
- Smart club never stores medicoach ids; medicoach owns ref ↔ id.

## Field limits
- venue: string | null — at most 200 characters; senders must not exceed it and receivers truncate anything longer.

## 1. GET /integrations/smartclub/changes?tenant=<t>&since=<cursor>&limit=<n>
- `since` = opaque cursor string from a previous `nextCursor`; omit or `0` for a full resync.
- `limit` default 100, max 500. When more remain, `hasMore: true` — the caller loops with `nextCursor`.
- Only fixtures that have an `externalRef` for this tenant are returned, at most one row per `ref`.
- `nextCursor` on the final page is never later than medicoach's "now − 2 minutes", even when that
  is EARLIER than the `since` it was given (a late-committed write inside that window is then still
  picked up). Rows can therefore be re-sent; apply them idempotently by the rules below.

Response 200:
```ts
{
  version: 1,
  tenant: string,
  nextCursor: string,          // opaque; pass back as `since`
  hasMore: boolean,
  fixtures: FixtureChange[]
}
FixtureChange = {
  ref: string,                 // fixture ref
  syncStamp: string,           // ISO-8601 UTC, when medicoach last touched this fixture for sync
  schedule: {
    scheduledTime: string | null,   // ISO-8601 with offset, e.g. "2026-10-04T09:00:00+02:00"
    timeTbc: boolean,
    dateTbc: boolean,
    venue: string | null,           // free text, at most 200 characters (see Field limits)
    postponed: boolean,
    cancelled: boolean,
    changedAt: string               // ISO-8601 UTC: last schedule write in medicoach (any origin);
                                    // "1970-01-01T00:00:00.000Z" when the schedule was never edited in
                                    // medicoach (so any smart club edit is newer)
  },
  teams: {                     // resolved teams as team refs; null = not (yet) a known smart club team
                               // (including a team with no ref in this competition's league)
    homeRef: string | null,
    awayRef: string | null
  },
  result: null | {
    homeScore: string | null,       // display score, e.g. "184/6 (20)"
    awayScore: string | null,
    summary: string | null,         // e.g. "Crusaders won by 23 runs"
    winner: "home" | "away" | "tie" | "none" | null,
    method: "normal" | "run-rate" | "dls" | "no-result" | "abandoned" | "tie" | "forfeit" | null,
    noResult: boolean,
    source: "live" | "manual" | "import",   // import = migration/backfill/service principal → NO captain reports
    recordedAt: string,             // ISO-8601 UTC
    scoringSide: "home" | "away" | null,     // side whose team sheet the captain came from (live only);
                                             // null when the scoring team is not one of the fixture's sides
    captainRef: string | null,      // player ref of that side's captain; null when unknown
    medicoachMatchUrl: string | null,
    play?: null | {                 // OPTIONAL (additive, Oct 2026): time on the ground and balls
      startedAt: string | null,     //   first delivery (ISO UTC; scorer device clock)
      endedAt: string | null,       //   last delivery / match closed (ISO UTC; >= startedAt)
      legalBalls: number | null,    //   legal balls bowled, both innings (0..2000)
      deliveries: number | null     //   every delivery incl. extras (>= legalBalls, 0..3000)
    },
    medicoachMatchId?: string,      // the linked live match's id; ABSENT (never null) without a linked
                                    // match (manual / imported results). See §3.
    medicoachTournamentId?: string  // the medicoach competition of the fixture; present exactly when
                                    // medicoachMatchId is. Together they address the scorecard (§3).
  },
  resultClearedAt: string | null    // ISO-8601 UTC; set when a previously recorded result was removed/reopened
}
```
`play` is smart club's ground-use / pitch-load proxy (ADR 0021). Smart club drops a malformed
block to `null` rather than failing the page, and a result without it still syncs. Example:
`changes-result-with-play.json`. Smart club stores a result only when `recordedAt` is newer, so
adding `play` to an already-synced result needs a `resultRecordedAt` bump in medicoach.
Consumer rules (smart club):
- Result: store only if `result.recordedAt` > stored `recordedAt`. Clear only if `resultClearedAt` > stored `recordedAt`.
  A result recorded again after a clear (a live match reopened then completed again, or a fixture
  relinked onto a finished match) always has `recordedAt` strictly after that `resultClearedAt`.
- `cancelled: true` is also how medicoach reports a synced fixture that was removed. Medicoach
  refuses to delete a synced fixture (organisers mark it Cancelled), and never reports a removed
  copy of a fixture over the live one.
- Schedule: apply only if `schedule.changedAt` > smart club's `schedule.changedAt` for that fixture.
- Unknown refs are logged as "unmapped" (log count, never ref values for players).
- A chase against a REVISED target: a live book or a summary card reports `dls` only when the target
  was revised by DLS (a manual / ARR / other revision is `normal`, or `tie`). An Administrator's
  manual result entered from the admin-override prefill (`result-prefill.ts`) still records ANY
  revised target as `dls`: the manual result model has no other method that keeps the batting-first
  side's NRR credit.
- Scorecard: when a result carries `medicoachMatchId` + `medicoachTournamentId`, the full scorecard can be
  fetched from §3. Both are opaque medicoach ids: store them as given, never log them alongside refs.

## 2. POST /integrations/smartclub/schedule
Body:
```ts
{
  version: 1,
  tenant: string,
  changes: Array<{
    ref: string,
    op?: "upsert" | "create" | "delete",  // additive (2026-10-18): absent = "upsert" (see "Create/delete ops")
    schedule: {
      scheduledTime: string | null, timeTbc: boolean, dateTbc: boolean,
      venue: string | null,         // at most 200 characters (see Field limits)
      postponed: boolean, cancelled: boolean,
      changedAt: string            // ISO-8601 UTC: when the change was written in smart club
    },                             // required for every op; a "delete" reads only changedAt
    create?: {                     // additive (2026-10-18): present exactly when op === "create"
      competitionRef: string, sport: string,
      homeTeamRef?: string, awayTeamRef?: string,  // smart club team refs
      homeSlot?: Slot, awaySlot?: Slot,            // a side is a team ref OR a slot, never both
      stage: string, stageLabel?: string, groupName?: string, round?: number,
      venueLat?: number, venueLon?: number
    }
  }>                              // max 100
}
type Slot = { kind: "winner" | "loser", ofFixtureRef: string }  // the feeder fixture's ref
```
Response 200:
```ts
{ version: 1, results: Array<{ ref: string, status: "applied" | "stale" | "unchanged" | "unmapped" | "created" | "deleted" | "error", message?: string }> }
```
Medicoach rules: apply only if `changedAt` > the fixture's `scheduleChangedAt`; applying sets `scheduleChangedAt = changedAt`
(so the next pull does NOT bounce it back as newer) and stamps `syncStamp`. An upsert never soft-deletes — `cancelled` is a flag.
A `changedAt` more than 5 minutes ahead of medicoach's clock is refused with `error` (fix the sender's clock).
Gap fill (the one exception to most-recent-wins): when a change is stale BUT medicoach's stored venue is
null/empty AND the incoming venue is non-empty, medicoach writes ONLY the venue (same compare-and-set as an
applied change), sets `scheduleChangedAt` strictly after the stored value, stamps `syncStamp`, and answers
`applied` with message `venue filled`. Every other field medicoach holds stands, and a non-empty medicoach
venue is never overwritten this way. Typical case: smart club withheld the venue, medicoach edited the time,
then smart club revealed the venue — the reveal is stale, but the venue still lands. The next pull returns
medicoach's whole schedule (its time plus the filled venue) with a `changedAt` newer than smart club's.
Every applied change is audited in medicoach under the `smartclub-sync` principal.
`stale`/`unchanged`/`unmapped` are success outcomes for the caller (drop from outbox); `error` = retry later.
The rules above apply to `op: "upsert"` (or no `op`).

### Create/delete ops (2026-10-18, additive)
Smart club owns fixture existence. `created` and `deleted` are success outcomes (drop from outbox).
- `op: "create"`: medicoach resolves `competitionRef` and each team ref via the external-ref table and
  creates the fixture with `externalRef = ref` and the given schedule. `phase` is derived by medicoach.
  - `created`: the fixture was created, or `ref` is already mapped to a live fixture (idempotent).
  - `unmapped` (with `message`): the competition or a team is not carried yet, or a team/competition
    is unresolvable or ambiguous. These are permanent; the sender routes the ref to awaiting-carry.
  - `error`: transient only, e.g. a slot's `ofFixtureRef` is not created yet. Retried.
  - Smart club never exports `pos:`/`tbd:` sides, so there is no group-position slot. Undated
    fixtures (`scheduledTime: null`) are never sent as creates; the create goes once a date exists.
  - Medicoach may ignore `round`, `venueLat` and `venueLon` on the create payload.
- `op: "delete"`: only `schedule.changedAt` is read, and it is NOT used for ordering — a delete always
  wins. Medicoach soft-deletes the fixture even when it has a recorded result or dependants, and
  marks the external-ref row deleted, so §1 stops reporting the fixture (no `cancelled` echo).
  - `deleted`: soft-deleted, or already gone / never mapped (idempotent). A delete never answers
    `unmapped`.
- Reclaim: a later create for a deleted ref reclaims it only when its home/away pair matches the
  deleted fixture's. Dependants whose sources pointed at the deleted fixture are re-pointed to the new one.
  A mismatched pair answers `unmapped` with a message.

## 3. GET /integrations/smartclub/matches/:matchId/scorecard?tournamentId=<id>&tenant=<t>
- Same HMAC signing as §1 and §2; `pathAndQuery` is exactly
  `/integrations/smartclub/matches/<matchId>/scorecard?tournamentId=<tournamentId>&tenant=<tenant>`
  (params in that order; the whole query string is signed, so `tenant` is covered by the signature).
- `matchId` = a result's `medicoachMatchId`; `tournamentId` = its `medicoachTournamentId`. Both are
  `[A-Za-z0-9_-]{1,128}`. `tournamentId` is REQUIRED: medicoach finds the match through that
  competition's synced fixtures (a match has no index by id alone).
- `matchId` travels as a literal path segment, never percent-encoded. Smart club enforces this on
  send: it only requests a `matchId` made of `[A-Za-z0-9._:~-]` that is not `.` or `..`, because it
  signs exactly the path it sends while the deployed medicoach (API Gateway → Lambda) verifies
  against the decoded path (see §9). A stored match id outside that set is never fetched.
- `tenant` is REQUIRED, with the same meaning and format as §1's `tenant` (the smart club tenant slug,
  `[a-z0-9][a-z0-9-]{0,62}`). Only fixtures whose `ref` belongs to that tenant are considered.
- 400 `"<param> is required"` when `tournamentId` or `tenant` is missing or empty; 400
  `"<param> is invalid"` when either is present but malformed; 400 `"matchId is invalid"` when `matchId`
  is malformed.
- 404 when no SYNCED fixture of that tournament (one with a smart club `ref`) OWNED BY THAT TENANT is
  linked to that match, or the match was deleted. Also 404 when the fixture's result was set by a
  medicoach administrator over its live match (a result override): that result is a manual one — §1
  sends it with `source: "manual"` and no `medicoachMatchId` — so its scorecard is not served.
  Clearing the override restores the live result (re-recorded after the clear) and the scorecard.
  Another tenant's match is the same constant 404 as a
  match that does not exist: nothing about it is revealed.
- Scorecards are computed on every call (never stored) from the match's record: its ball-by-ball book,
  or its CONFIRMED summary scorecard (a scorebook entered after the game, or a §9 result correction).
  When a §9 correction supersedes a ball-by-ball book, the confirmed card is the scorecard from then
  on; the old balls are kept by medicoach but never served. Time Cricket reads its paged ball log.
  Cricket only.

Response 200 — a match with no ball bowled yet:
```ts
{ available: false, matchId: string }
```
Response 200 — otherwise (example: `scorecard-live-match.json`):
```ts
{
  available: true,
  matchId: string,
  matchState?: string,              // e.g. "Umzinto won by 8 runs"; limited overs, once decided
  innings: Array<{                  // batting order; innings with no ball, run or batter are left out
    battingTeamName: string,        // the fixture's side name
    totalRuns: number, wickets: number,
    overs: string,                  // over.ball, e.g. "19.4"
    extras: { byes: number, legByes: number, wides: number, noBalls: number, penalties: number, total: number },
    batters: Array<{
      order: number,                // 1-based order at the crease
      name: string,
      runs: number, ballsFaced: number, fours: number, sixes: number,
      strikeRate: number,           // 2 dp
      howOut: string,               // "c E. Dlamini b D. Mokoena", "not out", "run out (A. Smith)"
      dismissal?: string            // dismissal type ("caught", "bowled", "retired hurt"…); absent while not out
    }>,
    bowlers: Array<{
      order: number,                // 1-based order of first appearance
      name: string,
      overs: string,                // "4.0"
      maidens: number, runsConceded: number, wickets: number,
      economy: number,              // 2 dp
      wides: number, noBalls: number   // deliveries, not runs
    }>,
    fallOfWickets: Array<{ wicket: number, runs: number, overs: string, batterName: string }>
  }>
}
```
- Players are NAMES ONLY: no player ids, emails or refs ever appear. A player with no usable name on
  record (blank, or an email in the name slot) reads `"Unknown"`.

### Ball-level detail (2026-12-15, additive)
Changelog: added 2026-12-15; the per-ball batter and bowler became `order` numbers (were names)
before release. Neither repo had shipped the earlier shape, so the contract stays v1.

Four OPTIONAL fields, sent only when the match was scored ball by ball (example:
`scorecard-ball-detail.json`). A match recorded as a summary scorecard has no deliveries, so they are
ABSENT (never `0`, never `null`, never `[]`). Absent always means unknown. A receiver that does not
know them ignores them.
```ts
batters[].dots?: number   // legal balls faced with 0 runs off the bat (a bye / leg-bye off a legal
                          // ball is a dot to the batter; a wide or no-ball never is)
bowlers[].dots?: number   // legal balls with 0 runs charged to the bowler (byes / leg-byes are not
                          // charged, so they are dots; a wicket ball with 0 off it is a dot)
innings[].perOver?: Array<[overNumber: number,   // 1-based (NOT the same base as balls[].over)
                           runs: number,         // every run added to the total in the over: off the
                                                 // bat, extras, batting-side penalties
                           wickets: number]>     // every wicket of the over, on a delivery or not
innings[].balls?: Array<[over: number,           // 0-based: perOver's over n holds the entries whose
                                                 // over is n - 1
                         ballInOver: number,     // 1-based position in the over, counting EVERY
                                                 // entry (wides, no-balls and the non-delivery
                                                 // entries below included)
                         batterOrder: number,    // batters[].order of the striker; 0 = none
                         bowlerOrder: number,    // bowlers[].order of the bowler; 0 = not a delivery
                         runsOffBat: number,
                         extraType: "" | "wd" | "nb" | "b" | "lb" | "pen",
                         extraRuns: number,      // all non-bat runs of the entry (a wide's or
                                                 // no-ball's own run included)
                         wicket: 0 | 1,
                         zone: number]>          // 0–7, or -1 (below)
```
- Numbering: `perOver` over numbers are 1-based and `balls[].over` is 0-based, so the entries of
  `perOver[k]` (over number `k + 1`) are the `balls` entries whose `over` is `k`. `ballInOver` is
  1-based.
- `balls` is in over order and, within an over, in the order the scorer recorded it. `perOver` and
  `balls` are sent together or not at all. `perOver` lists exactly the overs with at least one delivery: the card's complete overs, plus
  one for an over in progress (even one that so far holds only wides or no-balls, while `overs`
  still reads e.g. `"1.0"`).
- Players are identified by their `order` in the SAME innings' `batters[]` / `bowlers[]` (1-based,
  unique within the innings), never by name, so two players with the same name (or two `"Unknown"`)
  stay distinct. Every batter who faced a delivery (a wide included) is listed in `batters[]`, and
  every bowler of a delivery in `bowlers[]`.
- Not every entry is a delivery. A delivery always has a bowler, so `bowlerOrder` is 0 exactly when
  the entry is NOT a delivery: it is no legal ball, nobody faced it, and it never counts towards
  balls faced, dots or the bowler's figures. There are two kinds:
  - a penalty awarded to the batting side between deliveries:
    `[over, ballInOver, 0, 0, 0, "pen", runs, 0, -1]` (batter 0 as well);
  - a wicket that fell off the ball (retired out, or a Mankad: the non-striker run out before the
    ball is bowled): `[over, ballInOver, batterOrder, 0, 0, "", 0, 1, -1]`, where `batterOrder` is the
    DISMISSED batter (0 if not on record).
  Each takes the next `ballInOver` of its over. A penalty is in the over Medicoach's over log puts it
  in, so `perOver` runs match the over-by-over totals Medicoach shows: one recorded between overs
  is the NEXT over's (ahead of its first delivery), unless an umpire's extra ball then reopens the
  previous over, which takes the penalty back with it. Only a penalty after the innings' last
  delivery (no delivery follows it in that over) sits in the over of the delivery before it, so it
  never opens an over of its own. A wicket off the ball sits in the over of the delivery recorded
  before it (in over 1, before its first delivery, when none came before), matching its
  `fallOfWickets[].overs` (`"5.0"` is over 5's). A fielding-side award is the other innings' runs
  and never appears.
- `wicket: 1` on a delivery means a wicket fell to it. The dismissed batter is not necessarily the
  striker (a run out at the non-striker's end): take the batter from `fallOfWickets`. Pairing rule:
  the n-th `wicket: 1` entry of `balls` (counting from 1, in `balls` order) pairs with the
  `fallOfWickets` entry whose `wicket === n`. `fallOfWickets[].wicket` counts EVERY wicket of the
  innings, but a wicket with no dismissed batter on record (e.g. a legacy marker with no
  `batsmanOutId`) has no `fallOfWickets` entry, so its number is skipped. Such a wicket is a
  non-delivery entry with `batterOrder` 0, or a delivery whose `batterOrder` is the striker. Never
  pair by array index.
- Medicoach checks before sending: the `perOver` runs add up to `totalRuns` less any penalty runs
  carried in from the other innings (a fielding-side penalty awarded during the OTHER innings is
  added to this innings' `totalRuns` and `extras.penalties` but belongs to no over, so
  `totalRuns - sum(perOver runs)` is that carried-in amount), and the `perOver` wickets add up to
  `wickets`. Each `perOver` row is the sum of its `balls` entries (`runsOffBat + extraRuns`, and
  `wicket`). If an innings fails a check, or a delivery has no striker or bowler on record, its
  `perOver` and `balls` are left out (Medicoach reports it) and its `dots` are still sent. They are
  also left out while nothing has been bowled in the innings (a penalty or a wicket off the ball
  before the first delivery has no over yet); they appear with the first delivery.
- `extraType`, when a delivery has more than one kind of extra, is the first of `wd`, `nb`, `b`,
  `lb`, `pen` that applies (a no-ball run as byes is `nb`, with `extraRuns` = 1 + the byes).
  `pen` on a delivery (`bowlerOrder` > 0) is a batting-side penalty on an otherwise clean ball.
- `zone`, for a ball scored off the bat with a recorded shot position: 0 third man and slips, 1 gully
  and point, 2 cover, 3 extra cover and mid-off, 4 mid-on and long-on, 5 mid-wicket, 6 square leg,
  7 fine leg and leg slip. These are 45° sectors measured from the keeper round the batter's off side,
  relative to the batter's recorded hand (right-handed when none is recorded). -1 when no runs came
  off the bat, or the shot position is unknown. That includes an old-style shot recorded only as one of
  Medicoach's legacy 8 sections, which are centred on these sector boundaries.

## 4. POST /integrations/smartclub/players
Desired-state player push: each entry carries the player's FULL current desired placement
(details + the smart-club-mapped teams they should be on), or asks for removal/erasure.
Replays and out-of-order deliveries are harmless; ordering is guarded by `changedAt` per player
(compare-and-set against the player's stored `smartClubSyncChangedAt`, `>` strictly, one retry —
same discipline as /schedule). PERSONAL DATA: never log payload bodies; log refs only as counts.

Body:
```ts
{
  version: 1,
  tenant: string,
  dryRun?: boolean,              // true ⇒ compute and return outcomes, write NOTHING
  players: Array<{
    ref: string,                 // player ref (see Refs)
    op: "upsert" | "remove" | "erase",
    changedAt: string,           // ISO-8601 UTC: when this desired state was produced in smart club
    // upsert only (omitted for remove/erase):
    institutionRef?: string,     // primary club ref
    firstName?: string, lastName?: string,
    dob?: string,                // "YYYY-MM-DD"
    gender?: string,
    email?: string,              // may be absent; see email rules below
    cell?: string,
    isMinor?: boolean,           // derived from dob at build time when dob is present (under 18);
                                 //   the stored registration flag is only the fallback
    guardianName?: string,
    teamRefs?: string[],         // the COMPLETE set of smart-club-mapped teams the player belongs on
    fanOutTeamRefs?: string[],   // additive (2026-10-10): ADD-ONLY fan-out sides, disjoint from
                                 //   teamRefs; absent from a tenant without fan-out (see "Fan-out")
    veteransInstitutionRef?: string,
    resolution?:                 // admin's answer to an earlier needs-review, rides on the re-push
      | { action: "link", playerId: string }
      | { action: "create", acknowledgedCandidates: string[] }   // medicoach player ids the admin saw
  }>                             // max 50
}
```
Response 200:
```ts
{
  version: 1,
  results: Array<{
    ref: string,
    status: "created" | "linked" | "updated" | "unchanged" | "removed" | "erased"
          | "stale" | "needs-review" | "unmapped-team" | "error",
    message?: string,
    candidates?: Array<{         // needs-review only
      playerId: string, name: string, dob: string | null, institutionName: string | null
    }>,
    missingTeamRefs?: string[],  // unmapped-team only
    fieldDiffs?: Array<{ field: string, from: string | null, to: string | null }>
                                 // dryRun+updated only: what a real push would change (values redacted
                                 //   to "<set>"/"<cleared>" for email/cell/guardianName)
    heldRemovals?: string[]      // additive (2026-10-09), absent when empty: team refs whose removal
                                 //   medicoach HELD (see "Removal guards"). The status is unaffected;
                                 //   dry-run reports holds too. Senders may ignore it.
  }>
}
```
Medicoach rules:
- Resolve `ref` → player id via the external-ref table. On a miss, match in this order:
  1. SA-ID-hash equality (ref's natural key vs hashed `idNumber`) across ALL of the tenant's
     smart-club-mapped institutions, CORROBORATED by matching surname or dob → link. An
     uncorroborated or dob-conflicting hash match → `needs-review` (a mistyped ID must never
     merge two people). An uncorroborated hash candidate does not block a `resolution.create`.
  2. Exact normalised name + dob WITHIN the target institution only → link. The same match at a
     DIFFERENT institution → `needs-review`.
  3. Anything weaker, or MORE THAN ONE candidate at any tier → `needs-review` with `candidates`.
  4. No candidate → create, with email/cell on the player's own fields; a minor ALSO gets
     guardianName, guardianEmail (= email) and guardianNumber (= cell). A 409 identity-claim conflict on create is NOT a link: link only when
     the claim-holder's dob or SA-ID hash agrees AND the holder belongs to one of the tenant's
     smart-club-mapped institutions; otherwise `needs-review` with the holder as candidate.
  A `resolution` skips matching: `link` binds the ref to that player id; `create` creates unless
  new tier-1/2 candidates have appeared since (then `needs-review` again).
- Creation is race-safe: reserve the ref with a conditional put (pending), create, finalise.
  A lost race reads the winner and links. Pending reservations older than 10 min may be taken over.
- On link/create, write both the forward and reverse ref rows (with institution ids).
- Teams: resolve every `teamRefs` entry via the external-ref table; ANY miss ⇒ `unmapped-team`
  with `missingTeamRefs` and NO writes for that player. Otherwise add the player to each desired
  team (idempotent; reactivates soft-deleted memberships) and soft-remove memberships ONLY on
  smart-club-mapped teams no longer desired AND licensed for removal (see "Removal guards").
  Teams without a smart club ref are NEVER touched.
- Where a linked league/competition team keeps a projection player list, append/remove the player
  there too (new entries unticked), preserving existing squad ticks.
- Details: update only name, dob, contact and guardian fields. Name/email changes go through the
  identity-claim rekey in the same transaction. Email is asymmetric: fill a placeholder, never
  replace a real email (and never once the player's account is active). Email/cell always go to
  the player's own fields under that rule, minors included; for a minor (dob under 18 when a dob
  is pushed, else `isMinor`) guardianName/guardianEmail/guardianNumber are ADDITIONALLY filled
  from guardianName/email/cell. Guardian fields are never cleared. Names compare normalised
  (single `name` vs "firstName lastName"; case/space/middle-name tolerant).
- `remove`: soft-remove the ref's licensed memberships (its stored set minus what the athlete's
  other live refs want); a legacy ref with no stored set drops every smart-club-mapped membership
  (the player left the club; ops hand-fills included — a deliberate choice, recorded 2026-10-09,
  open for the product owner to revisit). Removals pass the roster floor. The player row is
  untouched.
- `erase`: soft-remove mapped memberships; anonymise the player (name → "Erased player"; clear
  dob/gender/race/nationality/contact/guardian/idNumber/email); release identity claims; delete BOTH ref rows. Stats stay
  on the anonymised id. On the athlete's last ref, Medicoach also renames the player on every
  roster copy it can reach (X-35b): tournament rosters the player's clubs host or take part in,
  league rosters (other tenants' leagues included) and their competition projections, §8 squad
  rows, memberships. Each entry keeps its id, shirt number, position and squad tick; only the name
  becomes "Erased player". If that rename fails the entry answers `error`; a retry is then
  `erased` (the tombstone), and Medicoach finishes the rename itself from a pending marker on the
  player (an Administrator resume). An erase whose ref is already gone is `erased` (idempotent
  no-op), never a matcher run.
- An upsert never places, re-adds, links or binds a person Medicoach holds as ERASED (Smart Club
  erased, soft-deleted with no merge survivor, or an owed name-erasure scrub; added 2026-12-22):
  a ref mapped to such a player, or whose merge survivor is one, answers `erased` with a message
  and writes nothing (no details, teams, rosters or stamp); a `resolution.link` to one answers
  `needs-review` (choose create instead), but only once the player is confirmed in this tenant's
  clubs: another tenant's player gets the usual not-in-tenant answer, erased or not; the matcher
  never offers or links one. No shape change:
  `erased` is already a success outcome. A genuine re-registration after an erase still clears the
  tombstone and creates a NEW player.
- `stale`, `unchanged`, `removed`, `erased` are success outcomes for the caller (drop from outbox);
  `needs-review` drops to the caller's review queue; `unmapped-team` parks; `error` = retry later.
- A `changedAt` more than 5 minutes ahead of medicoach's clock is refused with `error`.
- Every write is audited under the `smartclub-sync` principal.

### Medicoach name lock (2026-10-27)
A Medicoach Administrator can correct a Smart Club player's full name on the internal Smart Club
roster page. The correction LOCKS the name on the Medicoach player (`nameLockedAt`):
- A push never writes a locked player's `name`; every other field (DOB, contacts, teams) still
  applies. A push whose ONLY difference is the name returns `unchanged` (stamp still written).
- Dry-run `fieldDiffs` omit `name` for a locked player.
- Medicoach records the spelling each applied push carries (`smartClubName` on the ref row) and
  flags the player for review only when Smart Club sends a NEW spelling (different from the one it
  had when the admin locked). The admin can then accept Smart Club's spelling (which unlocks) or
  keep theirs.
- The matcher also checks a locked player's earlier Smart Club spellings, so a new ref carrying the
  pre-correction spelling + dob links instead of creating a duplicate.
- No request/response shape changes; Smart Club needs no change. Fixing the spelling in Smart Club
  too is still encouraged.

### Removal guards (2026-10-09)
Medicoach ops also place players on smart-club-mapped sides (competition sides Smart Club does
not place: women's, senior-men EMCU, 40+ veterans). Those memberships are indistinguishable from
the sync's own, so a removal needs a LICENCE, and a side is protected by a FLOOR:
- **Licence = the ref's stored set.** Each player ref's forward row stores
  `smartClubDesiredTeamIds`: the teams that ref last asked for (written atomically with the
  ordering stamp). An upsert may remove only a team in that stored set (prior ∪ newly stored).
  A ref with **no stored set** (written by the importer before sets existed, or freshly linked by
  the matcher or a `resolution.link`) removes **nothing**: the push applies its adds and stores
  its set as the baseline. Logged, not sent to Sentry: `smartclub_player_legacy_baseline` (one
  structured line per batch, counts only: `refs`, `sparedRemovals`). A hand-added membership is therefore in no set and no number of
  pushes removes it. The baseline for imported refs is backfilled from the import bundle by
  `scripts/backfill-smartclub-desired-sets.ts`.
- **Roster floor.** No upsert/remove removal may leave a mapped side with fewer than **11** live
  player memberships. Such a removal is **held**: not written, the team stays in the ref's stored
  set (stored ∪ held, a CAS write on the ref row) so the next push re-evaluates it, and the
  result keeps its normal status (`updated` / `unchanged` / `removed`) with `heldRemovals`. Never
  `needs-review`: that parks the person in Smart Club's identity review queue.
- **Batch threshold.** Before anything applies, the batch's removals are planned; if they exceed
  **25** memberships, or **20%** of the touched sides' live rosters, EVERY removal in the batch is
  held (adds still apply).
- Sentry: `smartclub-sync-removal-held` (warning, one per held side per batch; tags `teamId`,
  `reason` = `roster-floor` | `batch-threshold`; extras carry the counts).
- Thresholds live in one place: `SMARTCLUB_REMOVAL_LIMITS` in
  `apps/api/src/domains/integrations-smartclub/services/players.ts`.
- `erase` is exempt from both guards: a POPIA erasure is not held, and the tombstoned ref has no
  next push to re-evaluate a hold. (Its legacy-ref rule is unchanged: the last ref drops every
  mapped membership; a non-last ref drops only its own stored set.)
- Detection independent of cause: `GET /internal/league-roster-health` and the daily 06:00 SAST
  cron flag league sides with a fixture in the next 14 days whose team is under 11 live members
  (Sentry `league-roster-short-side`).

### Fan-out placement: `fanOutTeamRefs` (2026-10-10)
Smart Club places each eligible player on ALL of their club's competition sides, not only the
side of the league they registered in — the sides medicoach ops used to hand-fill (EMCU
divisions/streams, women's, 40+ veterans). Those sides ride a SEPARATE field because they are
add-only:
- **Who is placed** (Smart Club `medicoach-sync/player-placement.ts`, the same function the bundle
  exporter uses): a man aged ≥15 → every side of the club in every `senior-open` league; a woman
  ≥15 → every side in the club's `womens` leagues; a man ≥40 → every side in the club's
  `veterans` leagues (beside the `veteransInstitutionRef` rule). Ages at the run's civil date in
  the tenant's zone. A row without a usable gender or dob gets the `teamRefs` placement only.
- **Explicit classification only.** A league fans out only when the tenant recipe gives it a
  `category`; `junior`, unclassified, fixtures-only and excluded leagues never do. This is what
  keeps a fan-out ref from naming a team medicoach never imported (sub-union leagues): one unknown
  ref still makes the whole entry `unmapped-team` with no writes, exactly as for `teamRefs`.
- **Upsert: add-only.** Medicoach resolves fan-out refs like team refs, adds/revives those
  memberships, and stores them on the ref (`smartClubFanOutTeamIds`, beside
  `smartClubDesiredTeamIds`). A fan-out id is NEVER in an upsert's removal licence, whatever
  either set says on a later push — a recipe change, a classifier flip or a club rep unticking a
  league can never remove anyone.
- **The stored fan-out set is cumulative while placements stand.** Every upsert stores
  `pushed fan-out ∪ (previously stored fan-out ∩ sides the player is still LIVE on)`, so a side
  dropped from a later push (or a `[]`, or an absent field) stays in the set — and therefore in
  the `remove` licence — for as long as the player is on it. A side the player has left (removed
  by hand in medicoach, or by a licensed sync removal) drops out of the set on the next upsert. An
  absent field and `[]` mean the same thing. A fan-out side held by the floor guard on `remove` is
  recorded into the set and survives later upserts the same way.
- **`remove` / `erase`: everywhere.** The licence widens to stored-desired ∪ stored-fan-out, so a
  player who leaves the club comes off every side (`remove` still behind the floor + batch guards;
  `erase` stays exempt). The entry itself carries no team sets (detail fields are upsert-only).
- **Old senders / old tenants**: no `fanOutTeamRefs` on a ref that has never stored a fan-out set
  ⇒ behaviour byte-identical to before (no fan-out attribute is written). When a tenant has
  fan-out on, every upsert carries the field (possibly `[]`).
- **The bundle** (`people.players[].fanOutTeamRefs`) carries the same split, so a bundle import
  and the sync cannot drift.
- **Report squad cap**: whole-pool sides can exceed medicoach's `REPORT_SQUAD_CAP` (100); league-
  side reports above it are unsupported (recorded decision).
- Onboarding a tenant and the season-carry order: Smart Club
  `docs/runbooks/medicoach-client-onboarding.md`.

## Import/carry endpoints (v1)

Read-only ground truth for smart club's "released in smart club but never carried to medicoach"
check (Match Centre Connection Console, ADR 0020): fixtures awaiting a carry come from these
answers, never from the absence of write events. Versioned separately from sync v1 as import
contract v1 (`MEDICOACH_IMPORT_VERSION` in smart club, `SMARTCLUB_IMPORT_VERSION` in medicoach);
the payloads carry no `version` field. Both endpoints are signed exactly like §1/§2 (same headers,
same shared secret, same 401/503 rules) and write nothing. A medicoach that has not deployed them
answers 404; smart club treats that (and any other failure) as "medicoach not reachable for
reconciliation" and changes nothing.

### 5. GET /integrations/smartclub/import/connection-summary?tenant=<t>
- `pathAndQuery` is exactly `/integrations/smartclub/import/connection-summary?tenant=<tenant>`.

Response 200:
```ts
{
  tenant: string,
  generatedAt: string,           // ISO-8601 UTC
  competitions: Array<{
    ref: string,                 // competition ref medicoach has mapped (sorted by ref)
    fixtureCount: number         // mapped fixture refs in that competition's medicoach tournament
  }>,
  totals: {
    competitions: number,
    fixtures: number             // every mapped fixture ref of the tenant
  }
}
```
- Built from the external-ref table's tenant index (competition refs + fixture refs); never a scan.
- A fixture is attributed to a competition by the medicoach tournament both refs point at.
  `totals.fixtures` counts every mapped fixture ref, so it can exceed the sum of `fixtureCount`
  when a fixture's tournament has no mapped competition ref.
- An unknown tenant is not an error: `competitions: []`, zero totals. A malformed `tenant` is 400.

### 6. POST /integrations/smartclub/import/check-refs
Body:
```ts
{
  tenant: string,
  refs: string[]                 // 0..500; every ref must start with `smartclub:<tenant>:`
}
```
Response 200:
```ts
{
  mapped: string[],              // refs medicoach holds a live mapping for
  unmapped: string[]             // everything else (request order, duplicates collapsed)
}
```
- Every requested ref lands in exactly one list. An empty `refs` list is a reachability probe.
- 400 when the body is not the shape above (including more than 500 refs) or when ANY ref belongs
  to a different tenant than the body's `tenant` (a signed caller cannot probe another tenant).
- "Mapped" = a live external-ref row: not deleted, not an erase tombstone, not a pending player
  reservation. A ref of a kind medicoach doesn't map is `unmapped` (the fixture needs a bundle
  carry/top-up).
- Any ref kind may be checked. Player refs are PERSONAL DATA: medicoach never logs them.
- Smart club sends every fixture ref of its released, sync-mapped series (fixtures with a
  `pos:`/`tbd:` side are never exported and never sent), in chunks of ≤500, at most once a day per
  tenant from the sync cron, and on demand from the operator console.

## 7. GET /integrations/smartclub/live?tenant=<t>&date=YYYY-MM-DD

Read-only, for smart club's admin **Match monitor**: the live-scoring state of every match on one
day that is linked to one of this tenant's fixture refs. Smart club calls it on demand (the admin
page polls every 30 s while it is open), so it is NOT part of the cursor feed and stores nothing.
The `/changes` feed is unchanged: an in-progress match still never produces a `result` there.

- `date` is the SAST calendar day (UTC+2) of the fixture's scheduled date. Medicoach's
  `scheduledTime` is epoch ms; a fixture belongs to `date` when `scheduledTime` falls inside
  that SAST day. Fixtures whose date is still to be confirmed are skipped.
- Every match linked to a fixture with an `externalRef` for this tenant on that day; a fixture
  with no linked match is simply absent. Mirror copies are skipped (one row per ref).
- Same signing as the other endpoints. 400 for a malformed `tenant`/`date`.

Response 200 (example: `live-day.json`):
```ts
{
  version: 1,
  tenant: string,
  date: string,                 // as asked
  generatedAt: string,          // ISO-8601 UTC
  matches: Array<{
    ref: string,                // fixture ref
    status: "not_started" | "in_progress" | "innings_break" | "completed" | "abandoned",
    startedAt: string | null,   // first ball of the match (ISO UTC)
    endedAt: string | null,     // completed / abandoned at
    abandonReason: string | null, // the scorer's recorded reason, only when status is "abandoned"
    lastInputAt: string | null, // latest scoring save of any kind
    oversPerSide: number | null,
    oversChangeReason: "rain" | "agreed" | "correction" | null, // the latest overs change's reason (see below)
    innings: Array<{            // at most 4, in order
      number: number,           // 1..4
      battingSide: "home" | "away" | null,
      runs: number, wickets: number,
      overs: string,            // cricket overs, e.g. "12.3"
      startedAt: string | null, // first ball of the innings
      endedAt: string | null    // set once the innings is closed
    }>,
    deliveries: number,         // balls scored so far, legal and extras
    medianGapSec: number | null,// median gap between consecutive balls of one innings
    longGaps: Array<{           // gaps >= 120 s between consecutive balls of ONE innings,
                                // longest first, at most 50
      innings: number,
      over: string,             // the ball that ended the gap, e.g. "14.2"
      at: string,               // when that ball was scored (ISO UTC)
      gapSec: number,
      reason: "drinks" | "interruption" | null  // a break the scorer recorded inside the gap
    }>,
    undoCount: number | null,   // times the scorer undid a ball; null = not known for this match
    undoCountExact: boolean | null, // true = client-stamped exact count, false = may be
                                // understated (see below); null exactly when undoCount is null
    players: Array<{            // at most 60: both team sheets, then anyone added during play
      side: "home" | "away",
      name: string,             // as the scorer has it (max 120 chars)
      ref: string | null,       // smart club player ref when the player came from smart club
      addedDuringMatch: boolean,// added with "add player" after scoring began
      addedAt: string | null    // when it was first seen in a save (ISO UTC)
    }>,
    medicoachMatchUrl: string | null  // public match-centre page; see below
  }>
}
```
`players` is PERSONAL DATA (names, and refs that are hashed ID numbers): never logged on either
side. Smart club checks each player against the side's club roster (active registration at this
club / inactive or clearance pending / registered at another club / not registered; a player
with no ref is matched by name) and sends its admin page the status and the name — never the ref.

Field limits (medicoach clamps before sending, so one long value never fails a whole match):
`name` ≤ 120 chars, `abandonReason` ≤ 200 chars, `innings` ≤ 4, `longGaps` ≤ 50 (the longest
kept), `players` ≤ 60.
- **Player cap**: the 60-player cap never truncates `addedDuringMatch` entries. When a match has
  more than 60 players, team-sheet players are dropped first (from the end of the list); every
  player added during the match is always sent.

`undoCount` / `undoCountExact`:
- `undoCount` counts true undos only — a scored delivery popped off with Undo. Deleting balls
  through Edit Overs is never an undo.
- **Exact** (`undoCountExact: true`): the scoring clients (web and mobile) stamp one running
  counter per match on every live-scoring save; medicoach stores the highest value seen. Clients
  seed their counter from the stored value when they load the match, so reloads and device
  switches never reset it. A second scorer never lowers it either, but once more than one scorer
  has stamped the match it is served as approximate (below). Once any save for a match carries a
  stamped counter, the match is latched to the exact source and the fallback below never writes
  to it again.
- **Approximate** (`undoCountExact: false`): the count may be understated — it comes from the
  server-side estimate for unstamped saves, or more than one scorer has stamped this match.
  Smart club shows it as `~N`. The estimate: until a match is latched, saves from
  clients that don't stamp (older builds) are diffed on the server: delivery ids at the end of an
  innings present in the previous save and missing from the new one count as undos. Autosave
  batching can hide an undo followed by a re-score, and trailing Edit-Overs deletes look the same,
  so this is a lower-confidence count.
- `undoCount: null` (and `undoCountExact: null`) when neither source is available for the match.
  Smart club then leaves the undo flag dormant.

`abandonReason` / `oversChangeReason` (added 2026-10-16, both optional and additive):
- `abandonReason`: the reason the scorer recorded with the abandonment (the terminal marker's
  reason text), clamped to 200 chars. `null` for every other status, and for an abandonment with
  no recorded reason.
- `oversChangeReason`: the latest overs change's recorded reason, when the scorer gave one — `rain`
  (rain or bad light cut the overs), `agreed` (the captains agreed a shorter game) or
  `correction` (the scorer fixed a setup mistake; consumers should show nothing for a
  correction). `null` when the overs were never changed or no reason was recorded. Consumers
  must treat an unknown future string like `null`.

`addedDuringMatch` / `addedAt`: on each live-scoring save, a player id that appears in
`batsmenNames`/`bowlersNames` for the first time after the first ball, compared with the previous
save's records (not in `selectedPlayerIds` or the creation-time `guestPlayers`), is "added";
`addedAt` is that save's time and stays on the match through later saves (entries are never
removed).

`ref`: the player's smart club ref via the ExternalRef reverse rows (`refForInstitution`),
filtered to the side's institution; `guest-`/`opponent-` ids have none.

`medicoachMatchUrl`: the match's page on medicoach's public match centre, built from medicoach's
public match-centre origin (its `LIVE_BASE_URL`) as
`<origin>/<slug>/scorecard/<matchId>?tournamentId=<tournamentId>`. `null` when that origin is not
configured. Smart club only ever links to it (http/https only; anything else reads as null).

Deriving the fields in medicoach (cricket limited-overs, from the linked `PostMatchAnalysis`):
- Ball times are each delivery's `timestamp` (scorer device clock, epoch ms). The innings `start`
  marker can be re-timestamped when the setup is edited, so `startedAt` is the first BALL's time.
- `lastInputAt` = `liveScoringData.lastSaved`; innings `endedAt` = the `inningsComplete` marker
  (or the last ball of a closed innings); `endedAt` = the `gameComplete` marker / completion save.
- `innings_break` = innings 1 closed and innings 2 has no ball yet.
- A gap's `reason` comes from a `drinksBreakStart`/`End` or `matchInterruptionStart`/`End` marker
  between the two balls. A gap across innings is never listed (the break is innings times).
- Runs, wickets and overs as the scorecard shows them (§3).
- `abandonReason` = the abandonment (terminal) marker's recorded reason; `oversChangeReason` =
  the latest overs-change event's recorded reason.
- **Time Cricket** matches carry the counters only (status, times, innings, `deliveries`,
  `undoCount`, `players`): `medianGapSec` is null and `longGaps` is empty.

Consumer rules (smart club): nothing is stored; a failure answers the admin page with the day's
fixtures and the reason. A match that fails to parse is dropped on its own and counted; the rest
of the day still renders. Smart club applies its own thresholds (late start, delay, scorer
silence, long break, undo count) on top of these facts and flags every player the roster can't
vouch for.

## 8. POST /integrations/smartclub/fixture-squad

A captain's pre-match squad for ONE side of ONE synced fixture (captain squad-selection links).
Medicoach stores it on its own per-(fixture, side) row and uses it only to PREFILL the scorer's
start-scoring squad (web + mobile). It never writes the fixture row, the match row, a player, a
membership or a ref, and it never narrows any roster. Same signing as §2/§4. PERSONAL DATA (refs,
names): never log payload bodies.

Body (examples: `fixture-squad-upsert-request.json`, `fixture-squad-void-request.json`):
```ts
{
  version: 1,
  tenant: string,
  op?: "upsert" | "void",       // default "upsert"; "void" blanks the side's squad (fixture
                                //   cancelled / moved). players/guests may be empty for a void.
  fixtureRef: string,           // fixture ref (see Refs)
  side: "home" | "away",        // the fixture's side this squad is for
  teamRef?: string,             // the side's team ref; must belong to `tenant` (else 400). Informational:
                                //   medicoach takes the side's team from the fixture, not from this.
  players: Array<{ ref: string, name: string }>,   // selected registered players (≤ 60)
  guests: Array<{ name: string }>,                 // free-text guests (≤ 60)
  captainRef?: string,          // one of `players`; must belong to `tenant` (else 400)
  submittedAt: string,          // ISO-8601 UTC (strict, with offset): when the captain submitted.
                                //   For a void: when the void was produced.
}
```

Rules:
- **Idempotent upsert keyed (fixture, side)**, last `submittedAt` wins: the incoming instant must
  be STRICTLY newer than the stored one (compared as instants, not strings; CAS on the stored
  value, one retry). A replay or an older push answers `applied: false, reason: "stale"` and writes
  nothing. A void is ordered the same way, and a voided row keeps its `submittedAt`, so an older
  upsert arriving after the void cannot resurrect the squad.
- **Unmapped fixture** (`fixtureRef` not mapped, not this tenant's, or its fixture gone) ⇒ 200
  `applied: false, reason: "fixture-unmapped"`, nothing written. This one is **RETRYABLE**: a
  submit-triggered push can race ahead of the fixture's own §2 schedule push. The caller keeps the
  outbox row and retries (bounded). `stale` and `scoring-started` are terminal.
- **Player refs** resolve through medicoach's ref mapping (the same forward rows §4 writes). A ref
  that does not resolve — unknown, another tenant's, erased, or still pending — becomes a
  **name-only guest** (counted in `unmappedAsGuest`). No player, membership or ref is ever written
  here (§4 stays the single write path). Two refs of one medicoach player collapse to one entry.
- `captainRef` is recorded only when it resolves to a mapped player in `players`.
- **Scoring already started** (the fixture has a linked match): the squad is still stored, flagged
  as received after scoring start, and the answer is `applied: false, reason: "scoring-started"`.
  The match row is never touched; the prefill no longer matters for that game.
- Refs are never logged, stored on the squad row, or served to browsers: medicoach stores and
  serves medicoach player ids + names only.
- **Player erasure**: smart club re-pushes a rebuilt upsert (fresh `submittedAt`, the erased
  player absent) for a submitted squad whose match is still ahead. Stored squad rows, historical
  ones included, are covered on the Medicoach side: the §4 `erase` (and every Medicoach-side
  player erasure) renames the player's entry on them to "Erased player", keeping the `playerId`,
  conditioned on the stored `submittedAt` so a newer submission is never overwritten. A push that
  maps a ref to a player Medicoach has erased stores that entry as "Erased player" too, never the
  name sent. If Medicoach cannot check who is erased, the push answers 503 (retryable) and writes
  nothing.
- Interplay with §7: a prefilled squad means fewer players are added with "add player" after
  scoring begins, so `addedDuringMatch` shrinks for these fixtures — that is the point.
- 400 for a body that does not match the schema (field paths only), an invalid `submittedAt`, or a
  `teamRef` / `captainRef` of another tenant. 401/503 as for every endpoint.

Response 200 (examples: `fixture-squad-response-applied.json`, `fixture-squad-response-stale.json`,
`fixture-squad-response-fixture-unmapped.json`, `fixture-squad-response-scoring-started.json`):
```ts
{
  applied: boolean,
  mappedPlayers: number,        // selected players resolved to medicoach players
  unmappedAsGuest: number,      // selected players stored as name-only guests
  guests: number,               // free-text guests stored
  reason?: "stale" | "fixture-unmapped" | "scoring-started",   // only when applied is false
}
```

## 9. Result corrections (smart club → medicoach)

A smart club tenant admin corrects a cricket fixture's result by confirming a summary scorecard on
medicoach. Medicoach stays the source of truth: the card is confirmed on the fixture's scoring match
exactly as a scorer's confirm would be, and the corrected result reaches smart club through §1
`/changes` like any other result (the POST also answers it, see `result` below).

Same HMAC signing as every route here. `externalRef` is smart club's fixture ref (the value sent in
§2 `POST /schedule`), sent as ONE literal path segment, never percent-encoded, so `:` stays `:`
(e.g. `/integrations/smartclub/fixtures/smartclub:dolphins:fixture:s-1:f1/summary-correction`).
Smart club enforces this on send: it only sends a ref made of `[A-Za-z0-9._:~-]` that is not `.` or
`..`, and refuses any other ref before a request is made. Why: smart club signs exactly the path it
sends, while the deployed medicoach (API Gateway → Lambda) sees the DECODED path (API Gateway hands
the Lambda an already-decoded `rawPath`) and verifies the signature against it plus the raw query
string. A segment from that set is the same string on the wire, in the signature and after
decoding. §2 accepts any ref in a body, but a ref outside the set syncs and can't be corrected.

**Trust.** The `actor` (name + email) is ASSERTED by smart club inside the HMAC-signed body.
Medicoach does not authenticate the person: it trusts smart club, which holds the shared secret, to
have checked that the actor is a tenant admin allowed to correct results. Medicoach records the
assertion as given.

**Deploy (infra diff).** The correction runs the scorer's post-confirm tail on the Smart Club
Lambda (`ApiIntegrationsSmartclub`), which needs `AUDIT_TABLE_NAME`, `REWARDS_QUEUE_URL`,
`NEWS_ARTICLE_QUEUE_URL` and `sqs:SendMessage` on the rewards and news-article queues
(`infra/api.ts`, pinned by `infra/policies/smartclub-sync-lambda.test.ts`). It is an infra change:
`sst diff` shows the three env vars and the one IAM statement on that function, nothing else.
Deploy the API (with infra) BEFORE smart club enables corrections; without it a correction's
Rewards job is silently skipped and its audit rows land in the master table. Smart Club must also
re-bundle its vendored summary validator (`npm run vendor:mc-summary`) before enabling corrections,
so its `validatorSha` matches medicoach's.

### GET /integrations/smartclub/fixtures/:externalRef/summary-correction?tenant=<t>

200:
```jsonc
{ "data": {
  "externalRef": "string",
  "fixture": { "date": "YYYY-MM-DD" | null, "homeName": "string", "awayName": "string", "competitionName": "string" | null },
  "window": { "opensAt": "ISO" | null, "closesAt": "ISO" | null, "open": true },
  "scoringSide": "home" | "away",
  "sides": { "us": "string", "them": "string" },
  "competitionOversPerSide": 20 | null,
  "roster": [ { "id": "string", "name": "string" } ],
  "draft": { /* SummaryDraftCard */ },
  "rev": 0,
  "liveRev": 0 | null,
  "liveInProgress": false,
  "liveUnfinished": false,
  "lastBallAt": "ISO" | null,
  "origin": "summary" | "live" | "manual" | "none",
  "openScorerDraft": false,
  "overridden": false,
  "override": { "summary": "string" | null, "note": "string" | null, "at": "ISO", "by": "string" | null } | null,
  "staleLock": false,
  "currentResult": { "summary": "string", "winner": "home"|"away"|"tie"|"none", "method": "string" } | null,
  "validatorSha": "string"
} }
```
- `scoringSide`: the side whose medicoach team owns the card — the fixture's linked match's team, else
  the home team when it is on medicoach, else the away team. Neither side on medicoach → 409 `NO_MC_TEAM`.
  A mirror (the other team's copy of a match) is never the scoring match.
- `roster`: the scoring team's players only (`id` = medicoach player id, PERSONAL DATA). Opponent
  players use `opponent-…` ids, which the client generates from typed names.
- `draft` and `origin`, in priority order: the CONFIRMED summary card (`summary`); else the ball-by-ball
  book converted to a card (`live`, opposition ids already `opponent-…`); else the typed result's totals
  and method (`manual`); else an empty card (`none`). A scorer's open draft is never the prefill; it is
  flagged by `openScorerDraft`.
  A revised target carries `result.revisedTarget.method` (additive, optional: `manual` | `dls` | `arr` |
  `other`, absent = `dls`; `result.method` stays `dls`): any method but `dls` reaches `/changes` as a
  live revision does, method `normal` (or `tie`) with no "(DLS)". A `manual`-origin prefill (from
  an Administrator's typed result) carries any revised target as DLS (see §1: an NRR constraint).
- `rev`: send it back in the POST. 0 when the fixture has no summary yet.
- `liveRev`: the ball-by-ball book's revision when the POST would SUPERSEDE a live book (the scoring
  match exists and is not a summary match; `origin` is then normally `live`), else `null`. Send it
  back in the POST: a ball recorded after the GET moves it, and the POST is refused. A finished book
  (scored to completion, abandoned, no result) and a STALLED one (no ball for 2 hours or more) are
  superseded like any other, as long as it did not move.
- `liveInProgress` (additive): `true` when the live book the POST would supersede is NOT finished AND
  medicoach last received a live save for it less than 2 hours ago — a scorer is still scoring it.
  The POST then refuses with 409 `LIVE_BOOK_IN_PROGRESS`; show this up front and offer the
  correction once the book finishes or 2 hours after `lastBallAt`. `false` when there is no live
  book to supersede. Decided on medicoach's SERVER clock only: the scoring device's ball times are
  never consulted, so a device with a wrong clock cannot hold a correction off.
- `liveUnfinished` (additive): `true` when the match holds a live book that is NOT finished (not
  scored to completion, abandoned or no result), NOT already superseded, and NOT Time Cricket —
  whatever its age. The POST then refuses with 409 `LIVE_BOOK_UNFINISHED` unless it sends
  `replaceUnfinishedLiveBook: true`: ask the admin to confirm that the correction replaces a
  scorebook that was never finished. `liveInProgress` is unchanged and still refuses first (an
  unfinished book saved under 2 hours ago is `liveInProgress` AND `liveUnfinished`). `false` when
  there is no live book to supersede.
- `lastBallAt` (additive): when medicoach last saved the live book (server time, ISO), `null` when
  there is no live book or it has not been live-saved since this field shipped (then it is never
  "in progress").
- `overridden`: a medicoach administrator set this fixture's result, or the scoring match's book is
  still locked by one with no override standing (a stale lock). Show it as set by the union office
  either way. A correction CLEARS that override, or that stale lock.
- `override` (additive): the administrator's override standing on the fixture, else `null` (a stale
  lock alone is `null`). `summary`: the override's result as §1 sends it (`null` when §1 has none);
  `note`: the note the administrator typed with it, if any; `at`: when it was set; `by`: the
  setter's display name, `null` when medicoach can't resolve one. PERSONAL DATA (`by`).
- `staleLock` (additive): `true` when the scoring match's book is locked with NO override on the
  fixture. `overridden` is `true` then too (kept for older clients).
- `currentResult`: the result §1 reports for the fixture right now (`summary` and `method` as §1 sends
  them), or null when it reports none.
- `window`: opens at 00:00 on the fixture's day and closes at 00:00 on the fixture's day + 8, in the
  fixture's timezone (`opensAt` ≤ now < `closesAt`). An undated fixture (date TBC, or none) has
  `open: false` and both bounds `null`.
- `validatorSha`: sha256 (hex) of `summaryValidatorProbe()` from medicoach's
  `packages/types/src/cricket-summary` (the module smart club bundles). Hash the bundled probe the same
  way: equal means the bundled validator agrees with medicoach's.
- Errors: 404 `FIXTURE_NOT_FOUND` (unmapped, another tenant's, deleted, or not cricket), 409 `NO_MC_TEAM`,
  400 `BAD_REQUEST`.

### POST /integrations/smartclub/fixtures/:externalRef/summary-correction

Body:
```jsonc
{ "tenant": "string", "rev": 0, "liveRev": 0, "idempotencyKey": "uuid",
  "overwriteScorerDraft": false, "replaceUnfinishedLiveBook": false,
  "draft": { /* SummaryDraftCard, strict-valid */ },
  "actor": { "name": "string", "email": "string" } }
```
200:
```jsonc
{ "data": {
  "confirmed": { /* CricketSummaryScorecard */ },
  "rev": 1,
  "resultText": "Home won by 12 runs",
  "previousResultText": "string" | null,
  "result": {
    "recordedAt": "ISO",
    "homeScore": "string" | null, "awayScore": "string" | null,
    "winner": "home" | "away" | "tie" | "none" | null,
    "method": "string" | null,
    "summary": "string"
  } | null,
  "replay": false,
  "currentRev": 3            // replay only, and only when the card has since been replaced
} }
```
- `resultText`: the card's result line in §1's `summary` wording ("X won by 5 runs (DLS)", "X won by 3
  wickets (12 balls remaining)", "Abandoned", "No result"), with the fixture's side names. It is the
  vendored module's `summaryWireResult(card, { us: sides.us, them: sides.them, scoringSide }).summary`,
  so the dialog can show the admin these exact words before saving.
- `previousResultText`: §1's `summary` for the fixture before the correction (null when it had no result).
- `result`: the fixture's result exactly as §1 `/changes` emits it after the correction — the same
  score formatting ("184/6 (20)", "178 all out (19.2)"), `winner`, `method` and `summary` — with
  `recordedAt` = the `resultRecordedAt` the correction stamped, i.e. the `recordedAt` §1 will carry for
  it. Store these values as they are: they equal the feed's byte for byte. (`summary` is a string here;
  should §1 ever send `null` for it, this carries `""`.) `null` only if §1 would report no result.
- `liveRev` (optional): the GET's `liveRev`. REQUIRED, and must equal the book's current revision,
  when the correction supersedes a live book; ignored otherwise (send the GET's `null`, or omit it).
  It is part of the body an `idempotencyKey` is bound to.
- `replaceUnfinishedLiveBook` (optional, additive): the admin's consent to supersede an UNFINISHED
  live book (the GET's `liveUnfinished`). Required (`true`) when the book is unfinished; ignored
  otherwise. When `true` it is part of the body an `idempotencyKey` is bound to (a body without it,
  or with `false`, hashes exactly as before the field existed).
- `replay: true`: this `idempotencyKey` was already applied with the SAME body. The stored outcome
  (including `result`) is returned and the correction is not written again. Keys are honoured for 30
  days. If the first request's follow-up (below) did not finish — it failed or timed out after the
  card was committed — the replay finishes it before answering, so retrying a 5xx or a timeout with
  the SAME key and body is always safe and is how the §1 stamp is guaranteed. The follow-up is
  finished ONLY while the card is still exactly the one this correction wrote: if a scorer reopened,
  edited and re-confirmed it meanwhile, the replay runs nothing, answers this correction's stored
  outcome (`rev`, `resultText`, `previousResultText`) with `confirmed` and `result` as they stand
  NOW, and adds `currentRev` (the card's rev now).
- What a correction does, in ONE all-or-nothing write: confirms the card on the scoring match (fenced
  on `rev`, on `liveRev` when superseding a book, on the fixture's override as read — none, or
  exactly the one shown as `overridden` — and on the book's lock as read), SUPERSEDES a ball-by-ball book (the match becomes a summary match; any later ball-by-ball
  save is refused; the balls are kept but never read), claims the fixture for the card when it was not
  yet its result (replacing a typed result), and CLEARS an administrator's result override (the override
  marker and the book's lock together) or a stale lock (the book's lock, with no override on the
  fixture). Audited in medicoach as `CRICKET_SUMMARY_SC_CORRECTION` (and, when an override or a stale
  lock was cleared, also `TOURNAMENT_FIXTURE_RESULT_OVERRIDE_CLEAR`), recording the actor, in that
  same write: a committed correction always has its audit. Then the usual result follow-up runs
  (standings, §1 stamp, the tie-break of a playoff), WITHOUT the full-time WhatsApp or a news article.
- The card's `confirmedBy` is the opaque integration principal `smartclub-sync` (never the person).
  `actor.name` and `actor.email` are recorded ONLY on the audit rows. PERSONAL DATA.
- A fixture with no medicoach match yet gets the scoring team's summary match created first (as a
  scorer's "Enter scorecard" would), only once every check below has passed.

Errors are `{ "error": "human text", "code": "CODE", ...extra }` (flat, not §1's nested shape):

| HTTP | code | extra | when |
|---|---|---|---|
| 404 | FIXTURE_NOT_FOUND | | as GET |
| 409 | CORRECTION_WINDOW_CLOSED | `window` | outside the window, or undated |
| 409 | NO_MC_TEAM | | as GET |
| 409 | SCORER_DRAFT_OPEN | | a scorer's draft is open and `overwriteScorerDraft` is not `true` |
| 409 | CRICKET_SUMMARY_REV_CONFLICT | `reason`; `rev` (current); `liveRev` (current) when the match holds a live book | the card, the live book (a ball recorded), the fixture's link, its override (one set, or replaced), or the book's lock changed since the GET: re-GET. `reason` (additive) says which: `result-overridden` ("An administrator changed this result…"), `balls-scored` ("Balls were scored…"), `card-changed` ("This scorecard changed…") |
| 409 | LIVE_BOOK_IN_PROGRESS | `lastBallAt` (ISO \| null) | the live book is not finished and medicoach last saved it under 2 hours ago, server time (the GET's `liveInProgress`) |
| 409 | LIVE_BOOK_UNFINISHED | `lastBallAt` (ISO \| null) | the live book is not finished (the GET's `liveUnfinished`) and `replaceUnfinishedLiveBook` is not `true`. `LIVE_BOOK_IN_PROGRESS` wins inside 2 hours |
| 409 | CRICKET_SUMMARY_DOWNSTREAM_PLAYED | | the winner would change and a game fed by it was played |
| 409 | PLAYOFF_NO_SUPER_OVER | | the card names a Super Over winner in a playoff whose ties are decided on sixes then fours |
| 409 | FIXTURE_RESULT_OVERRIDDEN | | an administrator's override stands but its scored match is gone (nothing to correct onto): ask a medicoach administrator |
| 409 | FIXTURE_SCORED_BY_OTHER_TEAM | | creating the scoring team's summary match: the other team's match is linked to the fixture |
| 409 | CRICKET_SCORING_MODE_CONFLICT | | creating the summary match: the fixture's linked match is this team's ball-by-ball book seen only through its mirror |
| 409 | CANNOT_LINK_SHADOW_MATCH | | the scoring match is an unofficial (shadow) book |
| 409 | IDEMPOTENCY_KEY_REUSED | | the same key with a different body, or a key already used for ANOTHER fixture or tenant (see below) |
| 422 | CRICKET_SUMMARY_INVALID | `problems: string[]` | the card is not strict-valid, a team-sheet player is not the scoring club's, a scorebook photo key is not the match's own, or the fixture is Time Cricket |
| 422 | CRICKET_SUMMARY_UNBALANCED | `reconcile` (SummaryReconcile) | the card doesn't add up |
| 503 | CRICKET_SUMMARY_SHEET_CHECK_FAILED | | the team sheet couldn't be checked just now: retry with the SAME key |
| 400 | BAD_REQUEST | `issues` (zod) when malformed | the body is malformed, or `liveRev` is missing when the correction supersedes a live book |

Every refusal on this route uses the flat shape (any other typed 4xx medicoach raises on the way is
answered flat too, with its own code); a 5xx without a `code` is a failure, not a refusal: retry it
with the same key.

Order of checks: replay → key used elsewhere → window → validity / balance / photo keys / Super Over / team sheet /
downstream → open scorer draft → live book in progress → live book unfinished (consent) → `liveRev` present and current / override fences → the write (which re-asserts `rev`, `liveRev`, the override and the lock). A
refused request writes nothing; a summary match created for a correction that is then refused is
removed again.

**A key is bound to one fixture.** Medicoach records, with each committed correction, which tenant
and fixture its `idempotencyKey` was spent on (kept 30 days, as the replay). A later POST or
reconcile that sends that key for a DIFFERENT fixture or tenant is 409 `IDEMPOTENCY_KEY_REUSED`.
Keys spent before medicoach started recording this (corrections committed before this rule shipped)
carry no record: reusing one of those on another fixture is not detected and is treated as a fresh
key there. Smart club mints a new key per correction, so this only guards against a client bug.

**Late live balls are kept, not lost.** Once a correction supersedes a live book, every live-scoring
write to that match (the scoring app's live save and ball append, the match-day portal, the legacy
scoring route, an offline book's bind / confirming save) is refused with the same 409
`CRICKET_SCORING_MODE_CONFLICT` as before, now worded "This match's result was corrected by the union
office. Your scoring was saved for review." The refused payload is stored on medicoach for its staff
to review (never applied, never sent to smart club). Medicoach keeps the LATEST refused book per scorer
and write path (a newer one replaces it; an identical resend writes nothing) and up to 200 refused
ball batches per match; the first late write from each scorer is audited as
`LIVE_SCORING_AFTER_CORRECTION`. A payload medicoach could not store (a failed write, or a ball batch
past the per-match cap) keeps the old summary-match wording, so the message never claims scoring was
saved when it was not. A stored submission is kept 180 days from when medicoach received it, then
deleted. Nothing changes on this contract's wire.

### POST /integrations/smartclub/fixtures/:externalRef/summary-correction/reconcile

Read-only: did a correction commit under this `idempotencyKey`? Use it after a timeout or a lost
answer, instead of guessing. It NEVER applies a correction (it never writes a card).

Body (`tenant` and `idempotencyKey` only; anything else is 400 `BAD_REQUEST`):
```jsonc
{ "tenant": "string", "idempotencyKey": "uuid" }
```
200, not applied:
```jsonc
{ "data": { "applied": false } }
```
200, applied — the POST's own 200 `data`, as its replay answers it, plus `applied`:
```jsonc
{ "data": { "applied": true, "replay": true,
  "confirmed": { /* CricketSummaryScorecard */ }, "rev": 1, "resultText": "string",
  "previousResultText": "string" | null, "result": { /* as the POST */ } | null,
  "currentRev": 3   // only when the card has since been replaced
} }
```
- `applied: false`: no correction committed under this key for this tenant's fixture. Keys are kept
  for 30 days (as the POST's replay): after that, `applied: false` proves nothing.
- `applied: true`: committed. If its follow-up (standings, the §1 stamp, tie-break) never finished,
  reconcile finishes it first, exactly as the POST's replay does and fenced the same way (only while
  the card is still the one this correction wrote): the §1 stamp is then guaranteed. The body the
  key was first used with is not compared (reconcile sends none).
- There is no in-flight state: a correction's key record is written in the correction's own
  all-or-nothing write, together with its outcome, so it either exists with an outcome or not at all.
- Errors (flat shape, as the POST, checked in this order): 409 `IDEMPOTENCY_KEY_REUSED` when the key
  was used for ANOTHER fixture or tenant (a key spent before that was recorded is not detected, as the
  POST); 404 `FIXTURE_NOT_FOUND` when no correction committed under the key and the tenant / fixture
  ref is unknown (as GET); 400 `BAD_REQUEST` (malformed body or ref).

## 10. Sync auth v2 — per-tenant keys, nonce, mass-removal alarm (contract v1.10, 2026-12-20)

Additive to every §1–9 endpoint; the payloads are unchanged. Why: one global secret was every
tenant's door (`erase` included) — a leak of it was a leak of all of them. A tenant key is bound to
its tenants and scopes, so a leak is contained to that grant.

### 10.1 Keys
- Each tenant (or pairing) gets a key: `kid` → `{ secret, tenants, scopes }`.
  - `kid`: `/^[a-z0-9][a-z0-9._-]{2,63}$/` (convention `sc-<tenant>-<n>`).
  - `tenants`: the smart club tenant slugs the key may act for. A request's tenant is where its
    handler reads it — the `tenant` query on a GET, the body's `tenant` on a POST. Every
    `smartclub:` ref anywhere in the body must name that same tenant. (Medicoach maps a tenant to
    its institutions through the tenant's mapped teams, so a key can never reach an institution
    its tenants have no mapped side in.)
  - `scopes` ⊂ `push`, `remove`, `erase`, `read-live`:
    | scope | requests |
    |---|---|
    | `read-live` | every GET (`/changes`, `/live`, scorecards, `/import/connection-summary`, the §9 GET) and the read-only `POST /import/check-refs` |
    | `push` | `POST /schedule`, `POST /fixture-squad`, the §9 POSTs, and a `/players` entry with `op: "upsert"` (an upsert with fewer `teamRefs` still removes, within the §4 guards) |
    | `remove` | a `/players` entry with `op: "remove"` |
    | `erase` | a `/players` entry with `op: "erase"` — deliberately its own scope (POPIA, irreversible) |
    Each `/players` entry needs its op's scope. An entry whose scope the key lacks answers
    `error` with `message` starting `SYNC_KEY_SCOPE_FORBIDDEN` (not applied; a configuration error:
    do not retry it until the key carries the scope) and the rest of the batch applies. Only a
    batch in which every entry lacks its scope is a 403. (Smart club sends erase, remove and upsert
    as separate requests, so a mixed batch is the exception.)
- Medicoach: one linked SST secret, `SmartClubSyncKeyring` (JSON
  `{"keys":[{"kid","secret","tenants","scopes"}]}`); `secret` is `current` or `current,next`
  during a rotation (both verify: set `old,new` → smart club switches → set `new`). Smart club: SST
  secret `MedicoachSyncKeys`, `{"<tenant>": {"kid", "secret"}}`. The two `secret`s are equal per kid.
- Medicoach parses fail-closed: an invalid entry, a secret under 32 characters, an unknown scope
  or a duplicated `kid` is dropped (that kid then gets 401) and reported to Sentry.

### 10.2 Signing (keyed)
- Extra headers: `X-Sync-Key-Id: <kid>` and `X-Sync-Nonce: <nonce>` (`/^[A-Za-z0-9_-]{22,128}$/`;
  the sender uses 24 random bytes, base64url, a FRESH one per request — every retry included).
- Signed string: `v2.${kid}.${nonce}.${timestamp}.${METHOD}.${pathAndQuery}.${rawBody}`;
  `X-Sync-Signature: sha256=<lowercase hex HMAC-SHA256(key secret, that string)>`. Kid and nonce
  are inside the MAC, so neither can be swapped on a captured request.
- Known-answer vector (pinned in both repos): kid `sc-test-1`, nonce `AAAAAAAAAAAAAAAAAAAAAAAA`,
  timestamp `1700000000000`, `GET /integrations/smartclub/changes?tenant=t1`, empty body,
  secret `k1` ⇒ `6ef5bcc7cdbf73a9e18fc5ea771e8b92a8d9f50aa91f1f4e3960d8423926a200`.
- Smart club signs with the tenant's key when one is configured, otherwise legacy (§10.3).

### 10.3 Answers
| case | answer |
|---|---|
| unknown / malformed `kid`, missing or malformed nonce, bad timestamp, bad signature | 401 `UNAUTHORIZED` |
| nonce seen in the last 10 minutes (a replay) | 401 `UNAUTHORIZED` |
| verified key, tenant not bound / absent / a foreign ref in the body | 403 `SYNC_KEY_TENANT_FORBIDDEN` |
| verified key, missing scope (`/players`: every entry lacks it; else per entry, §10.1) | 403 `SYNC_KEY_SCOPE_FORBIDDEN` |
| nonce store unavailable | 503 `SYNC_UNAVAILABLE` (retry later with a NEW nonce) |
| no key and no legacy secret on the stage | 503 `SYNC_DISABLED` (unchanged) |
A 403 is a configuration error on one side: do not hot-retry it. A 403 does not consume the
nonce, and the replay check runs only after the signature verifies, so an unauthenticated caller
can never burn a nonce.

**Legacy (no `X-Sync-Key-Id`)**: the v1 string with the global secret, exactly as before. Every
legacy call is logged (`smartclub_sync_legacy_call`) and Sentry-warned (sampled). A legacy call is
one-time too: its signature is remembered for 10 minutes, so a byte-identical re-send is 401 —
every retry must be re-signed with a fresh timestamp. Legacy is refused (401) once the stored
switch is on: SystemConfig `smartclub-sync-legacy-auth` = `{"refuse": true}` (absent / anything
else = allowed; a read error keeps it allowed and is reported). Flip it only when no legacy call
has been logged for a full sync cycle on that stage.

The replay marker (`SmartClubSyncNonceEntity`, TTL 601 s) keys on `sha256(nonce)` per kid, or
`sha256(signature)` for a legacy call — never a raw request value.

### 10.4 Mass-removal alarm (extends §4 removal guards)
The §4 breaker HOLDS upsert/remove removals but exempts `erase`. A second, never-blocking tripwire
now watches every applied `/players` call: more than **10** players taken off mapped sides
(removals and erasures together), or more than **30 %** of any one side's live roster ⇒ Sentry
`smartclub-sync-mass-removal` (level `error`, tags tenant, team ids only) + a
`smartclub_player_mass_removal` CloudWatch line. The same alarm fires when one tenant's calls
take more than **20** players off mapped sides over this UTC hour and the previous one together.
Dry runs never alarm and are never counted. The result is unchanged.

### 10.5 Versioning
Additive within contract v1 (`version: 1` stays on every payload). A v2-capable sender talks to an
older medicoach only on the legacy path (an older medicoach ignores `X-Sync-Key-Id` and verifies
the v1 string, so a keyed request would 401): configure `MedicoachSyncKeys` only AFTER medicoach's
API carrying §10 is live on that stage.

## 11. Player ref v2 — keyed ID-number refs (contract v1.11, 2026-12-20)

Security programme plan 3.2. The v1 player ref's natural key is `sha256("sa-id-<id>")`, an
UNKEYED hash of a 13-digit SA ID number. The space is small enough to enumerate, so a leaked
ref reveals the ID number. v2 keys that hash with a secret pepper that both systems hold.

### 11.1 Form
```
smartclub:<tenant>:player:v2.<pepperKid>.<hex64>
hex64 = HMAC-SHA256(pepper[pepperKid], lowercase("sa-id-" + idNumber))
```
- `idNumber` is normalised like v1: the trimmed form, then the compact form (all whitespace
  removed). Smart Club emits the compact form; Medicoach accepts either when it checks an
  `idNumber`.
- The pepper is the cross-system secret `SyncRefPepper`, a RING (current first, next second, for
  rotation). Both sides MUST parse it with exactly this grammar:
  `ring = entry *("," entry)`; each entry is trimmed of surrounding whitespace and split on its
  FIRST `:` into `kid` and `secret`; `kid` matches `[a-z0-9-]{1,32}`; `secret` is at least 32
  characters and cannot contain `,` (it may contain `:`); a repeated kid is invalid. ANY
  malformed entry, an empty one included (a leading, trailing or doubled comma), makes the
  WHOLE value invalid: both sides refuse it, use no pepper at all and report it loudly, never
  the value. Neither side drops the bad entry and keeps the rest, because dropping a bad first
  entry would silently make the next pepper current. With no pepper, Smart Club's pushes carry
  no `refV2` (a v2-only tenant's push is held), and Medicoach corroborates no v2 key (§11.3)
  and refuses to run its alias backfill. An empty value is unset, not malformed. A one-entry
  ring `kid:secret` is the common case. The secret is a separate secret from the
  `idNumberIdx` pepper. Merging the two later is a re-key migration of every v2 ref, so they are
  kept apart until a deliberate decision is made.
- Known answer (both repos pin it): pepper secret `pepper-secret`, ID `0001015009087`, gives hex
  `499af34a38aae02d77359f3d96105a89af55ceb19fe12ccf0564e223d08a5812`, so with tenant `t1` and
  kid `p1` the ref is
  `smartclub:t1:player:v2.p1.499af34a38aae02d77359f3d96105a89af55ceb19fe12ccf0564e223d08a5812`.
  The vector uses a short secret on purpose. A real pepper must be at least 32 characters.

### 11.2 Dual-write: `refV2` on a §4 push entry
A §4 entry may carry `refV2` (optional; the schema is strict, so Medicoach deploys first) next to
its v1 `ref`.
- The `refV2` must be a v2 player ref of the push's tenant. Otherwise that entry is `error`.
- On a real run, Medicoach records an alias `refV2 → ref` BEFORE the entry applies, whatever its
  outcome (`needs-review` and `unmapped-team` included). The alias is keyed by `sha256(refV2)`, so
  no ref sits in a key. Dry runs record nothing.
- Any answer other than `error` to a real-run entry carrying `refV2` ACKNOWLEDGES its alias. An
  `error` answer acknowledges nothing.
- One athlete keeps ONE canonical ref. An alias never creates a second forward ref, so
  erase-on-last-ref and the erase tombstone work exactly as in §4.
- An alias is never repointed. A refused alias answers `error`, the entry is NOT applied, and
  the `message` is `REF_ALIAS_REFUSED: <reason>: <text>`. `<reason>` is one of three fixed
  values; `<text>` is for people and may change:
  - `own-row`: `refV2` already has its own Medicoach mapping (a person created or erased under
    the v2 ref alone). Aliasing would hide that mapping, so the person could never be erased
    (Sentry `smartclub-sync-ref-alias-refused`). Act: a Smart Club operator may resend that
    entry v2-only, with the v2 ref as `ref` and no `refV2`, for every op of that person.
  - `conflict`: `refV2` is already the alias of another canonical ref. The old alias stays
    (Sentry `smartclub-sync-ref-alias-conflict`). Act: a Medicoach operator investigates; Smart
    Club must not resend the entry in any form. `backfill-smartclub-ref-v2-aliases.ts --verify
    --list` reports each conflict's alias key. The operator then runs
    `repoint-smartclub-ref-alias.ts` (owner-run, dry run first): it repoints the alias at the
    v1 ref Smart Club named, or deletes it. It refuses a target that is an erase tombstone,
    missing, or in another tenant, and it never moves or deletes an erased person's alias (it
    keeps reaching the tombstone until it expires). Once it has run, Smart Club resends the
    entry in dual-write form.
  - `ref-not-v1`: `ref` is itself a v2 ref while `refV2` is sent (an alias always points at a
    v1 ref). Act: fix the entry's form; never resend it unchanged.
  Only `own-row` may be resent v2-only by an operator. A parser must still accept a message
  that is just `REF_ALIAS_REFUSED: <text>` (no known reason): treat it as needing a Medicoach
  operator, like `conflict`.
- An erase keeps the alias until the erase tombstone expires: the alias takes the tombstone's
  expiry, never a longer or shorter one. A late upsert under the v2 ref therefore reaches the v1
  tombstone and answers `stale`; it never recreates the player. A genuine re-registration (a
  newer upsert after the erase, sent dual-write like any first push) ends that expiry: once the
  v1 mapping is live again Medicoach keeps the alias for good. Until such a push the alias still
  expires with the old tombstone.
- The v1 ref stays the stored canonical ref of every athlete until step 5: v2 takes the ID-number
  hash off the wire, not out of Medicoach storage. Step 5 needs a re-key of every stored v1 ref
  (forward and reverse rows, tombstones, review rows and the stored team sets) to its v2 ref, then
  the alias rows go.

### 11.3 v2-only refs
When an entry's `ref` is itself a v2 ref, Medicoach resolves it through the alias to the
canonical ref, processes the entry under that ref, and echoes the SENT ref in the result.
- If the alias read fails, that entry is `error`, "could not apply; retry later". Medicoach never
  guesses.
- With no alias, an `erase` or `remove` of a v2 ref Medicoach holds no row for is NOT applied: the
  answer is `error` with `message` starting `REF_V2_UNALIASED`. Act: resend the entry in dual-write
  form (`ref` = v1, `refV2`). It is never answered `erased` or `removed`, because the person may be
  held under the v1 ref.
- With no alias, an upsert's v2 ref is a new ref. The tiered matcher still links it, and the v2 key
  corroborates an `idNumber` when the pepper kid is known. If the pepper kid is unknown, nothing
  corroborates (never a false match), and Medicoach reports `smartclub_sync_ref_pepper_missing`
  once per container.
- §8 squad `players[].ref` and `captainRef` resolve v2 refs through the same alias. A v1 squad ref
  cannot reach a person held under a v2 ref alone (Medicoach cannot derive one from the other), so
  for such a person Smart Club sends the v2 ref in §8. The §6 `captainRef` is the player's v1 ref
  when one exists, else the v2 ref Smart Club sent.

### 11.4 Rollout (each step only after the previous one is live)
1. This contract section, in both repos.
2. Medicoach API accepts both forms (`sst secret set SyncRefPepper '<kid>:<secret>'`; the
   alias table starts empty).
3. Smart Club dual-writes (`ref` = v1, `refV2`), using the same pepper. The owner runs Smart
   Club's backfill (`scripts/backfill-sync-ref-v2.ts`: dry run, `APPLY=1`, `--verify`). Then,
   per tenant, the owner runs Medicoach's `backfill-smartclub-ref-v2-aliases.ts` (dry run,
   `APPLY=1`, then `--verify` reads 0). It verifies each stored v1 ref against the player's
   stored `idNumber` and writes the alias itself, inactive and removed people included. Smart
   Club's dual-write re-push then covers the refs that report lists as unverifiable: every
   alias written or confirmed is recorded on Medicoach's own v1 mapping (a non-reversible
   hash), so `--verify` counts those people once their alias is live.
4. Smart Club emits v2 only, per tenant (`features.syncRefV2Only`), once Medicoach's `--verify`
   reads 0 for that tenant, and then ONLY for a person whose alias Medicoach has acknowledged
   (§11.2). Every other entry stays dual-write, a new registrant's first push included.
5. Phase B: v1 goes off the wire, per tenant, in two stored switches (§11.6, contract v1.12).
   Smart Club first (`features.syncRefV1Off`), Medicoach second (`smartclub-sync-ref-v1`).
6. Medicoach drops v1 from storage (re-key every stored v1 ref to its v2 ref, then the alias
   rows go), in a later contract version.

Rolling back step 4 (`syncRefV2Only` off) is UNSAFE once anyone is held under a v2 ref alone
(Medicoach reports `smartclub-sync-ref-v2-unaliased`): their dual-write entries answer
`REF_ALIAS_REFUSED: own-row`. Fix forward instead. If a rollback has happened, Smart Club sends each such
person's v2 ref as `ref`, with no `refV2`, for every op.

Known gaps, recorded:
- Closed: a v2-only ref with no alias for an athlete Medicoach holds under v1 (it would link
  through the matcher and give that player two refs). Step 4 sends v2 only for acknowledged
  aliases.
- The §7 live refs, the bundle `externalRef` and the captains-report refs stay v1 until a later
  version.
- Closed: Medicoach computes an alias only when the stored `idNumber` hashes to the v1 natural
  key. A person with no stored ID, a different stored ID, or a non-SA-ID natural key (passport,
  name and date of birth) is unverifiable, and only Smart Club's dual-write push can alias
  them. Medicoach records each alias on its v1 mapping, so `--verify` counts such a person once
  a dual-write push has aliased them (an erased person's alias never counts). The step 4 gate
  reads 0 once Smart Club has re-pushed every unverifiable person in dual-write form.

### 11.5 Versioning
This is contract v1.11. It is additive: `refV2` is optional, and v1 refs keep their meaning.
An older Medicoach rejects `refV2` under the strict schema, so Medicoach must deploy before
Smart Club sends it.

### 11.6 Phase B: v1 off the wire (contract v1.12, 2026-12-22)
Two stored switches, read at runtime (never a deploy-time flag). Both are absent on every
stage, which is today's behaviour (dual). Neither is flipped by a deploy: the owner flips them,
per tenant, only after the gates below read clean.

**Smart Club: `features.syncRefV1Off`** (tenant config, operator only, absent = off).
On, Smart Club sends no v1 player ref:
- Every §4 entry, of every op, is v2-only: the v2 ref as `ref`, no `refV2`. The key is the
  person's acknowledged key (§11.2, whatever its kid), else the key of a "v2 only" mark, else
  the person's current key. A row whose stored state needs a dual-write (an admin's Retry of an
  alias refusal) is held, unsent and loud, until the switch is off again; the hold survives an
  erasure of the person.
- An erase (or an erase owed before a re-registration) never uses the current key: only the
  acknowledged or marked key, which Medicoach is known to hold. Without one, or answered
  `REF_V2_UNALIASED`, the erase is parked (`erase-unaliased`, operator-visible) and never sent
  under a key that may be unaliased or another person's alias.
- With no usable pepper the whole push is held, as for `syncRefV2Only`. Never a fall back to v1.
- A non-`error` answer to a v2-only entry of a person with no acknowledgement records a "v2 only"
  mark for them: Medicoach may now hold them under the v2 ref alone, so they stay v2-only after
  a rollback (§11.4's rollback rule).
- `REF_V2_UNALIASED` is a normal failure (retried, loud), never resent dual-write (an erase
  answered so is parked, above).
- §8 squads carry the acknowledged or marked v2 ref. A player with neither is sent as a
  name-only guest, and is not the captain (loud, counts only).

**Medicoach: SystemConfig `smartclub-sync-ref-v1`** = `{"refuseTenants": ["<tenant>", ...]}`
(or `{"refuse": true}` for every tenant; absent, malformed or unreadable = v1 accepted, a
malformed or unreadable row is reported). Refused, for that tenant:
- A §4 entry whose `ref` is a v1 player ref (a dual-write entry included) answers `error` with
  `message` starting `REF_V1_REFUSED`, and is not applied. The rest of the batch applies; the
  answer is 200. Act: Smart Club's `features.syncRefV1Off` is off or not yet live for the
  tenant; fix that, never resend the entry with a v1 ref.
- A §8 squad player or `captainRef` given by a v1 ref is never mapped: the player is stored as a
  name-only guest, and no captain is recorded from it. The ref is still looked up read-only for
  erasure alone: an erased person (a tombstone, or a mapped player whose name is erased) is
  stored under the reserved erased name, never the pushed one; the player id is discarded.
- A person first created or linked under a v2 ref alone is expected, so Medicoach no longer
  warns `smartclub-sync-ref-v2-unaliased` for it.
- Every refusal is loud: CloudWatch `SmartClubSyncRefV1Refused{tenant,surface}`, a log line and
  a Sentry warning `smartclub-sync-ref-v1-refused`, counts only. While v1 is still accepted,
  Medicoach counts each accepted v1 ref (`SmartClubSyncRefV1Seen{tenant}`) and stamps
  `smartclub-sync-ref-v1-last-seen:<tenant>` (at most once per 10 minutes per container).

**Gates, per tenant (each step only after the previous one is live):**
1. Step 4 is on and stable for the tenant (`features.syncRefV2Only`).
2. Smart Club: `backfill-sync-ref-v2.ts --verify --phase-b` exits 0 (every row keyed, every
   person acknowledged or marked, opted-out people included; no row parked for an alias refusal
   or waiting for a dual-write resend; no owed erase for a person not acknowledged or marked).
   Medicoach: `backfill-smartclub-ref-v2-aliases.ts --verify` reads 0 for the tenant.
3. Switch Smart Club's `features.syncRefV1Off` on.
4. Wait at least 48 hours (a full sync cycle), then Medicoach:
   `verify-smartclub-ref-v1-off.ts --tenant <t> --writers-live-since <ISO>` exits 0 (alias
   coverage reads 0 AND no v1 ref accepted from the tenant for 48 hours).
5. Add the tenant to Medicoach's `smartclub-sync-ref-v1` `refuseTenants`.
The owner runs every script and flips every switch. Rollback is the switches, in reverse:
Medicoach first (take the tenant out of `refuseTenants`), then Smart Club
(`features.syncRefV1Off` off). Smart Club off while Medicoach still refuses would have every
dual-write entry refused. Rolling Smart Club back is safe: marked people stay v2-only.

Known gaps, recorded (unchanged by Phase B): the §6 `captainRef`, the §7 live refs, the bundle
`externalRef`, the captains-report refs and `POST /import/check-refs` still carry the stored
canonical ref, which is v1 for a person first known by v1, until step 6. Medicoach cannot derive a
v2 ref from a v1 ref.

Versioning: contract v1.12, additive. Both switches ship off. An older Medicoach answers a
v2-only entry exactly as step 4 does, so the Smart Club switch may go first.

## WhatsApp status forwarding (medicoach → smart club)

Smart club sends its WhatsApp notices through medicoach's Meta app/WABA, and a Meta app
has ONE callback URL per subscribed field — so smart club's delivery statuses (sent /
delivered / read / failed) arrive on medicoach's webhook. After its own Meta-signature
check passes, medicoach forwards them, fire-and-forget:

- `POST ${SmartClubBaseUrl}/integrations/whatsapp/status`
- Body: `{"statuses": [ ...Meta status objects, unchanged... ]}` — at most 500 per request.
- Headers: the v1 signing scheme and the SAME shared secret
  (`X-Sync-Timestamp`, `X-Sync-Signature: sha256=<hex HMAC-SHA256(secret,
  "${ts}.POST./integrations/whatsapp/status.${rawBody}")>`).
- Only statuses whose `value.metadata.phone_number_id` is smart club's sending number are
  forwarded. While the two platforms share one number, medicoach's own statuses are
  forwarded too; smart club ignores message ids it doesn't know (200 with counts).
- Fire-and-forget: ~3s timeout, no retries, never changes medicoach's response to Meta.
  Statuses only move a delivery forward (sent < delivered < read; failed is final), so
  drops and duplicates are both harmless.
- Skipped silently when `SmartClubBaseUrl` or the shared secret is unset on that stage.
