# Request limits and the read-breadth meter

Security plan Phase 2, Task 2.2. This guide covers the per-user request limiter, the per-person
daily caps and the read-breadth meter: what they count, where their numbers live, how to switch
the meter to enforce, and what to look at when an alarm fires.

## Layers

| Layer                 | Where                                   | Limit                                                                       | Over the limit                                     |
| --------------------- | --------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------- |
| Gateway throttle      | `sst.config.ts` (API section constants) | 50 requests a second, burst 100, for the whole API                          | 429 from API Gateway; the Lambda never runs        |
| Reserved concurrency  | `sst.config.ts`                         | 50 on prod, 10 on other stages                                              | throttled invocations (the account pool is safe)   |
| Per-user limiter      | `packages/api/src/user-rate-limit.ts`   | 300 signed-in requests a minute per Cognito `sub`                           | 429 `rate-limited`                                 |
| Daily caps            | `packages/api/src/index.ts`             | 20 clearance requests and 300 club exports a day per person (UTC day)       | 429 `clearance-daily-limit` / `export-daily-limit` |
| Roster-intake meter   | `packages/api/src/index.ts`             | 10,000 committed roster-intake rows a day per operator (UTC day), every row | 429 `roster-intake-daily-cap`                      |
| Roster parse rows     | `packages/api/src/roster-parse.ts`      | 500 data rows per parse request (chair upload and operator intake)          | 400 / `parseable: false`, `ROSTER_TOO_MANY_ROWS`   |
| Signed-in upload size | `packages/api/src/index.ts`             | 15 MB ceiling on every signed-in presigned PUT, signed as Content-Length    | 400 `UPLOAD_SIZE_REQUIRED` / `UPLOAD_TOO_LARGE`    |
| Public route counters | unchanged                               | registration, signup and upload links                                       | 429                                                |
| Read-breadth meter    | `packages/api/src/read-breadth.ts`      | relative to the caller's roster size (below); shadow unless the row says so | shadow: metric + log; enforce: 429                 |

The offline stack (`LOCAL_AUTH=1`, never set in AWS) skips the per-minute limiter so the
integration suites, which make thousands of requests as one dev identity, are not throttled. Its
own suite (`packages/api/test/security-phase2.int.test.ts`) turns it on.

### Owner decisions (Dec 2026): upload size, roster rows, intake meter

- **Upload size.** A presigned PUT has no policy, so the ID-document and club-document presigns
  (`/clubs/:id/players/:nk/id-doc/upload-url`, `/clubs/:id/docs/:key/upload-url`) now take the
  file's `size` and sign it as the PUT's Content-Length. S3 then refuses any other body. A
  missing size is `400 UPLOAD_SIZE_REQUIRED`. A size over the route's own cap is
  `400 UPLOAD_TOO_LARGE`: 5 MB for ID documents, 10 MB for club documents, never above the
  15 MB ceiling (`SIGNED_IN_UPLOAD_MAX_BYTES`). The doc-intake presign already took a size and
  now signs it too. The scouting presign (12 MB) already did both. The record routes (`PATCH`) keep their own size checks.
  The SPA sends `file.size`. A tab loaded before the release gets the size error until it is
  reloaded (the SPA and the API deploy together).
- **Roster rows.** One parse request holds at most 500 data rows across every worksheet. The
  check runs before any roster read. A bigger sheet is refused with the row count and a
  "split it" message, and no row is returned.
- **Intake meter.** `takeDailyAllowance` (the clearance and export pattern) now takes an
  amount. The roster-intake commit charges every row of the batch to the operator's
  `ROSTER_INTAKE` day before any write, and a refused batch takes nothing. Refusals count as
  `UserRateLimited{limiter=roster_intake}`. A storage error fails open with
  `UserRateLimitError`, like the other allowances.

## Per-user limiter

`authenticate` calls `enforceUserRateLimit` once the caller is known, so every signed-in route is
covered. Each request is one conditional `UpdateItem` `ADD` on `RATE#USER#<sub>` /
`W#<epoch minute>`, with a TTL an hour after the window. There is no read. The daily caps use the
same item family with sort key `<ACTION>#<epoch day>`.

The limiter **fails open**: a DynamoDB error lets the request through and emits
`UserRateLimitError{limiter}`.

## Read-breadth meter

The d6 incident was an ordinary account reading far more people than any real user does. Request
rate does not catch a slow sweep, so the meter counts breadth: how many players one person has
been shown, per tenant, over 1 hour, 24 hours and 7 days.

Every handler that returns player personal data calls `notePlayersRead(c, players)` just before
it responds: the roster list, the player detail route, the admin export and the veterans finder.

- **In-scope reads** (a player at one of the caller's clubs; the whole tenant for an admin) are
  counted in memory, per container and per person, and flushed at most once a minute with one
  `UpdateItem` `ADD`. Nothing is written per player.
- **Out-of-scope reads** (a player at a club the caller does not represent) are counted exactly:
  one conditional `Put` marker per (window bucket, player), so re-reading the same player never
  counts twice. These should be near zero, so they cost almost nothing.

Storage, all under `pk = BREADTH#<tenant>#<sub>`:

| Sort key                            | Holds                                                                  |
| ----------------------------------- | ---------------------------------------------------------------------- |
| `C#w<week>`                         | counters: `in_h<hour>`, `in_d<day>`, `in_w<week>`, and the `out_` ones |
| `M#<h\|d\|w><bucket>#<natural key>` | one out-of-scope marker                                                |

Buckets are the epoch hour, the epoch day and the 7-day block holding it. Every item expires a
week after its week ends. No item holds a name or an ID number; a marker holds the player's
natural key (a hash).

Every metered response logs one `read-breadth` line: `requestId`, `route` (the pattern, never the
raw path), `tenant`, `sub`, `role`, `inScope`, `outOfScope`. Never a player key or name.

### Thresholds

A threshold is `max(floor, ceil(multiple × roster))`, where `roster` is the summed `playerCount`
of the caller's clubs (the whole tenant for an admin), cached for 10 minutes.

| Scope        | 1 hour           | 24 hours          | 7 days             |
| ------------ | ---------------- | ----------------- | ------------------ |
| in scope     | ×50, floor 2,000 | ×200, floor 5,000 | ×600, floor 15,000 |
| out of scope | ×0.5, floor 25   | ×1, floor 50      | ×2, floor 100      |

The in-scope multiples are generous: an admin register load counts the whole tenant, and pages
refetch on focus. They bound a sweep, not a busy day. A rep has little reason to see players at
other clubs (the veterans finder is the main legitimate path), so the out-of-scope floors are
small.

### Mode and config row

The mode comes from a **stored row**, never an env flag: `pk = PLATFORM#SECURITY`,
`sk = READ_BREADTH`. An absent row means shadow with the defaults above. Any field the row
leaves out keeps its default; a malformed value is ignored.

```jsonc
{
  "mode": "shadow", // or "enforce"
  "thresholds": {
    "in": { "h": { "multiple": 50, "floor": 2000 } }, // any subset of scope / window / field
    "out": { "d": { "floor": 80 } },
  },
}
```

- `shadow`: a crossed threshold emits `ReadBreadthExceeded{scope,window}` and a
  `read-breadth-exceeded` log line (with `count`, `threshold`, `roster`). The read goes through.
- `enforce`: the same, and the person is refused with 429 `read-breadth-exceeded` until that
  window ends. Each container learns of it at its next flush, so another container can lag by up
  to a minute.

Containers cache the row for 5 minutes, so a change takes up to 5 minutes to apply everywhere.
Change the mode only with the operator script, never by hand-editing the table. It is a dry run
by default, and writes only with `APPLY=1` and `CONFIRM_TABLE` equal to the table the shell points
at. It changes `mode` alone and keeps the thresholds. After writing it reads the row back and
records a platform audit entry naming you (`security.read-breadth.mode`).

```sh
sst shell --stage <stage> -- npx tsx packages/api/scripts/set-read-breadth-mode.ts --status
sst shell --stage <stage> -- npx tsx packages/api/scripts/set-read-breadth-mode.ts --mode=enforce --by=<you>
APPLY=1 CONFIRM_TABLE=<table> sst shell --stage <stage> -- \
  npx tsx packages/api/scripts/set-read-breadth-mode.ts --mode=enforce --by=<you>
# back to shadow: the same with --mode=shadow
```

Exit codes:

- 2: the read-back did not show the new mode. Investigate.
- 3: the change is made, but its audit entry failed. Record the change by hand.

Thresholds are still set by a reviewed one-off script (`repo.putReadBreadthConfig` writes the whole
row). Run shadow for at least two weeks and compare the `read-breadth-exceeded` lines with real use
before switching to enforce.

The meter **fails open**: a config read, roster read, counter write or marker write that fails
lets the request through and emits `ReadBreadthError{stage}` (`config`, `roster`, `flush`,
`markers`).

## Alarms

All on the `SecurityAlarms` topic (`sst.config.ts`), each summed over 5 minutes:

| Alarm                  | Fires at | Meaning                                                     |
| ---------------------- | -------- | ----------------------------------------------------------- |
| `UserRateLimitedSpike` | ≥ 20     | many requests refused by the per-user limiter or daily caps |
| `UserRateLimitError`   | ≥ 5      | the limiter cannot write its counter (it is failing open)   |
| `ReadBreadthExceeded`  | ≥ 1      | someone crossed a breadth threshold                         |
| `ReadBreadthError`     | ≥ 5      | the meter cannot read or write (it is failing open)         |

## Investigating

CloudWatch Logs Insights on the API function's log group:

```
fields @timestamp, tenant, sub, role, scope, window, count, threshold, roster, route, requestId
| filter msg = "read-breadth-exceeded"
| sort @timestamp desc
| limit 50
```

To see what one person read:

```
fields @timestamp, route, inScope, outOfScope, requestId
| filter msg = "read-breadth" and sub = "<sub>"
| sort @timestamp desc
```

Join `requestId` to the API Gateway access log for the source IP and user agent, and to the
audit feed (`club.players.read`, `player.read`, `club.players.export.read`) for the clubs and
players involved.
