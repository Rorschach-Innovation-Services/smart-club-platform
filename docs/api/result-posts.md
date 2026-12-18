# API: Weekend results posts

The data behind the admin "Results posts" page: one weekend's results, logs, round-up and top
performances, ready for a client template to draw as social-media images. Built from the
latest synced data on every call (Medicoach results and scorecards, CSA-imported Premier
results, office confirmations and the standings engine). No posts and no images are stored or
made on the server: the browser renders the slides (ADR 0004). After a download, only a small
fingerprint is kept so that later changes can be flagged (see [Change tracking](#change-tracking-after-download)).

Source: the route in `packages/api/src/index.ts`, the loader in
`packages/api/src/result-posts.ts` (`loadWeekendPosts`, reused by the sync's change check), and
the model in `packages/engine/src/resultPosts.ts` (`buildWeekendPosts`, pure).

## `GET /admin/result-posts?from=YYYY-MM-DD&to=YYYY-MM-DD`

Admin only (the `/admin/*` middleware: a club rep gets `403`). Scoped to the caller's tenant.

| Status                            | When                                                                                                 |
| --------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `200`                             | The weekend's posts (below). `Cache-Control: no-store`: the BAT/BOWL lines carry player names.       |
| `400 { code: 'rp-validation' }`   | `from` or `to` missing, not a real `YYYY-MM-DD` date, `from` after `to`, or more than 14 days apart. |
| `401 { code: 'unauthenticated' }` | Not signed in.                                                                                       |
| `403 { code: 'forbidden' }`       | Not an admin of this tenant.                                                                         |
| `404 { code: 'feature_off' }`     | `features.resultPosts` is off for this tenant.                                                       |

**Error bodies.** Every `/admin/result-posts*` route answers an error as `{ error, code }`, with
`error` a plain sentence the page shows as is (e.g. `"The weekend’s first day must not be after
its last day."`). The routes' own errors carry their codes; a wrapper
(`resultPostsErrorBody` in `index.ts`) adds one to anything else that reaches these paths:
`unauthenticated` (401), `forbidden` (403), `not_found` (404), `too_large` (413), `internal`
(5xx, with `"Something went wrong on our side. Try again in a minute."`).

What it reads, in parallel: every series and season run (league mapping, and logs as at `to`
need the whole season), every current result and confirmation, the tenant config (league
order, labels and `points`), the venue registry and the clubs (names for legacy series). It
then reads scorecards for the window's fixtures only (fixtures dated `from`–`to` between two
real sides, not cancelled), at most 8 reads in flight.

### Response: `WeekendPosts & { sinceDownload, edits }`

```ts
{
  sinceDownload: SinceDownload | null;       // see Change tracking; null: never downloaded
  edits: SlideEdits | null;                  // see Shared slide edits; null: nobody edited this weekend
  from: string; to: string;                 // as asked
  dataAsAt: string | null;                  // newest stored timestamp behind the posts
  counts: { fixtures, resultsIn, confirmed, withScorecards: number };
  leagues: Array<{                           // config order, then unknown keys, then "Other"
    key: string;                             // League.key, or '_other' (no league at all)
    label: string;
    isOther: boolean;
    groups: Array<{
      key: string; label: string; seriesId: string; seriesName: string;
      knockout: boolean;
      cards: ResultCard[];
      log: { points: PointsRules; hasBonus: boolean; rows: LogRow[] } | null; // null: knockout
    }>;
  }>;
  roundUp: { leaders: LeaderLine[]; highlights: Array<{ kind, text, cardKey, leagueKey }> };
  performances: Array<{ category: 'men' | 'women'; batting: PerformanceEntry[]; bowling: PerformanceEntry[] }>;
  warnings: PostWarning[];
  slides: PostSlide[];                       // round-up, performances, then per league results + logs
}

ResultCard {
  key: `${seriesId}:${fixtureId}`; seriesId; fixtureId; leagueKey; groupKey; groupLabel;
  date; time; round;
  status: 'result' | 'tie' | 'no-result' | 'abandoned' | 'awaiting';
  sides: [CardSide, CardSide];               // batted first, then second
  battingOrderKnown: boolean;
  winnerName; winnerShortName; margin;       // margin e.g. "63 runs", "9 wickets"
  summary; venue;
  confirmed: boolean; changedSinceConfirmed: boolean;
  source: 'live' | 'manual' | 'import' | null;
  bonus: { awarded: boolean; ratio: number } | null;
}

CardSide {
  teamId; name; shortName; score;            // "194/4", "131"
  overs;                                     // "20 ov", "all out · 16.1 ov"
  runs; wickets; balls; allOut; isWinner;
  bat:  { name, runs, balls, notOut, text } | null;   // null ⇒ TBC
  bowl: { name, wickets, runs, overs, text } | null;  // null ⇒ TBC
}

LogRow { pos, teamId, name, played, won, lost, tied, noResult,
         bonusPoints: number | null, nrr: number | null, points }

PostWarning {
  id: `${code}:${seriesId}:${fixtureId|'*'}`;
  code: 'no-result' | 'not-confirmed' | 'changed-since-confirmed' | 'scorecard-pending'
      | 'scorecard-none' | 'missing-overs' | 'innings-unmatched' | 'totals-disagree'
      | 'chase-overshoot' | 'all-out-unknown' | 'all-out-not-in-score' | 'no-winner'
      | 'unmapped-league' | 'roundup-truncated';
  seriesId; fixtureId: string | null; label; leagueKey; date;
  message; effect;                           // plain English: what is wrong, what it means for the post
  action: 'refresh' | 'review-result' | 'fix-in-medicoach' | 'set-league' | 'none';
}

PostSlide = { id: 'kind:league:group:page', index, title, subtitle } & (
  | { kind: 'roundup'; leaders; highlights }
  | { kind: 'performances'; lists }
  | { kind: 'results'; leagueKey; groupKey; groupLabel; page; pages; cards }
  | { kind: 'logs'; leagueKey; groups: Array<{ groupKey, groupLabel, hasBonus, rows, continued }> }
)
```

The types are exported from `packages/engine/src/resultPosts.ts`; that file is the source of
truth. Slide ids are stable across regenerations, so the shared slide edits are keyed by them.

## Shared slide edits

Admins can replace a slide's headline or highlight and hide slides. The edits are stored on the
server per tenant and weekend, so every admin (and every tab) sees the same ones. They replaced
the earlier per-tab `sessionStorage`. Scores, names and logs are never editable.

```ts
SlideEdits {
  overrides: { [slideId]: { hidden?: true; title?: string; highlight?: string } };
  updatedAt: string;                          // ISO, the latest write
  updatedBy: { name?: string; email?: string }; // the latest editor (their display name when set)
  rev: number;                                // bumps on every write
}
```

- An absent field means automatic: the engine's own title or highlight, slide shown.
- **Orphans are kept.** A slide id the current posts no longer have (a group renamed, a page
  that went away) stays stored; the page ignores it, and it applies again if the slide returns.

### `PUT /admin/result-posts/edits`

Admin only, `features.resultPosts` (else `404 feature_off`). Body:

```ts
{ from: 'YYYY-MM-DD',
  slideId: 'results:premier:group-1:2',
  patch: { hidden?: boolean; title?: string | null; highlight?: string | null },
  rev?: number }                              // the edits' rev the page last saw (0: none)
```

- `title`/`highlight`: trimmed; `null` or empty text goes back to automatic. `hidden: false`
  shows the slide again. A slide left with no edit is removed from `overrides`.
- **Validation** (`400 { code: 'rp-validation' }`, plain message): `from` a real date; `slideId`
  shaped `kind:league:group:page` (no spaces, ≤ 200 characters); `patch` an object with at
  least one of the three fields and nothing else; `hidden` a boolean; `title` at most 80
  characters and one line; `highlight` at most 240 characters (line breaks allowed, no other
  control characters); at most **400** edited slides per weekend (orphans count), and at most
  300 KiB of edits once serialised (`RESULT_POSTS_EDITS_MAX_BYTES`, "Too many edits for one
  weekend", so the item stays under DynamoDB's 400 KB limit). `rev` a whole number ≥ 0.
- **Concurrency.** Writes are guarded on the stored `rev`. With `rev` in the body, a write over
  someone else's newer edits is refused: `409 { code: 'rp-edit-conflict', error, edits }` with
  the current edits, so the page can show them and let the admin redo the change. Without
  `rev`, the patch is merged onto the latest edits (retried on a race, then 409).
- `200 SlideEdits`: the new edits. Audited as `result-posts.edit` (`counts: { slides }`).

### Storage: `RESULTPOSTEDITS#<from>`

One item per tenant and weekend, in the results-posts partition: pk `TENANT#<t>#RESULTPOSTS`, sk
`RESULTPOSTEDITS#<from>` (`ResultPostsEdits` in `types.ts`): `from`, `overrides`, `updatedAt`,
`updatedBy { sub, name?, email? }` and `rev`. The GET and PUT never return the editor's `sub`.
Repo: `getResultPostsEdits`, `putResultPostsEdits(tenant, edits, expectedRev)` (conditional;
`null` on a lost race). Tenant erasure and cohort clear delete it with the download watches
(they remove the whole partition).

### Rules the model follows

- **League:** `series.leagueKey`, else the season run's `leagueKey`. A series with neither goes
  under "Other" with an `unmapped-league` warning. A knockout series gets results, never a log.
- **Points:** `resolvePoints`: the competition's own points when the admin chose them, else
  the league's `points` (see below), else 4/2/2/0. The same rule drives the in-app tables and
  knockout seeding, so the posts and the app always agree.
- **Unconfirmed results** are included, with a warning. Nothing blocks a download.

## Change tracking (after download)

When an admin downloads the full set (the ZIP, "Download all") or "Download changed slides",
the SPA records the download; a single PNG never does. When the response says
`fingerprintMatched: false`, the SPA shows "These results changed while you were downloading —
download again." The server
keeps a **fingerprint** of the weekend's posts and watches the weekend for **7 days** after its
last day. Source: `packages/engine/src/resultPostsDiff.ts` (`fingerprintPosts`, `diffPosts`,
`isPostsFingerprint`, pure), the repo's `RESULTPOSTS#` functions and the routes in `index.ts`.

### The fingerprint (`PostsFingerprint`, version 1)

```ts
{
  v: 1; from; to;
  slides: { [slideId]: { h: hash, q?: hash, t: 'Premier League · Results · Group 1' } }; // content hash; `index` excluded; q: quiet hash
  cards:  { [`${seriesId}:${fixtureId}`]: {
    label: 'Delta v Chatsworth United', status,
    sides: [{ id: teamId, name, score, overs, bat: hash | null, bowl: hash | null }, …],
    winner, margin, confirmed: boolean,
    slides: slideId[] } };                   // results page; round-up / performances when they cite it
  logs:   { [seriesId]: { label: 'Premier League Group 1 log',
    rows: hash,                              // ordered (team, pos, P/W/L/T/NR, BP, NRR, points)
    order: hash,                             // team order alone
    slides: slideId[] } };
}
```

- **No player names.** Team names, scores, margins and slide titles are kept as plain text. The
  BAT and BOWL lines, and whole slides, are kept only as hashes (cyrb53 with two seeds: 28 hex
  characters). Player erasure needs no change, because a stored fingerprint never names a player.
- **Slide hashes cover only what is drawn.** A results card's `confirmed`,
  `changedSinceConfirmed`, `source`, `summary` and `bonus` are not on the slide, so they are
  left out of the slide hash: an office confirmation alone changes no slide. (Fingerprints
  stored before this rule hashed them, so their results slides read as changed once, until the
  next download.)
- **A no-result gaining scores is not a change.** A no-result's or abandoned match's side
  gaining a score it lacked (null → a score) is drawn, but deliberately not notify-worthy: those
  scores decide nothing (no winner, no points, no NRR), and medicoach once sent no-results
  without them. Each slide also carries `q`, its hash with every such card's scores (and what is
  read off them) blanked; a slide whose `h` differs but whose `q` matches is unchanged, and no
  `score`/`overs` line is written for such a side. A score that changes or goes still is one,
  and so is any status change. `h` is exactly what it always was, so a fingerprint stored before
  `q` existed still matches unchanged content; it compares `h` alone, so a weekend downloaded
  before then whose no-result later gains scores reads as changed once.
- **Limits** (`POSTS_FINGERPRINT_LIMITS`, enforced by `isPostsFingerprint`): at most 256 KiB
  once serialised (UTF-8 JSON), 300 slides, 600 cards and 200 logs. Every label, title, score
  and id is at most 200 characters, and a card or log lists at most 20 slide ids. These caps
  sit far above any real weekend and well under DynamoDB's 400 KB item limit.

### The diff (`diffPosts(fingerprint, currentPosts)`)

`{ changes: PostChange[], affectedSlides: string[], signature: string }`.
`PostChange = { key, kind, subject, text, stored, slideIds }`. `text` is the plain-English line;
`stored` is the same line without a player name (`UKZN v African Warriors: top batter changed`;
equal to `text` for every other kind). Only `stored` lines are ever persisted:

| `kind`                                                       | Example `text`                                                                        |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `score` / `overs`                                            | `Delta v Chatsworth United: score 67/1 → 68/1`                                        |
| `top-batter` / `best-bowler`                                 | `UKZN v African Warriors: top batter changed (now Mika Nobody 52*)`                   |
| `result` / `margin`                                          | `…: result changed (now Delta won by 9 wickets)`, `…: margin 8 wickets → 9 wickets`   |
| `status`                                                     | `…: match now abandoned`, `…: now no result`, `…: result now in (…)`                  |
| `confirmed` / `unconfirmed`                                  | `…: result now confirmed by the office`                                               |
| `card-added` / `card-removed`                                | `…: new result added (…)`, `…: no longer in the posts`                                |
| `log-positions` / `log-points` / `log-added` / `log-removed` | `Premier League Group 1 log: positions changed`                                       |
| `slide-changed` / `slide-added` / `slide-removed`            | `Weekend round-up · Log leaders: slide updated` (only when no line above explains it) |

- Sides are matched by team, so a batting order that only became known later doesn't count as a change.
- A status change carries no "score … → no score" line for the scores it took away: the status
  line says what happened.
- A new player name appears only from the **current** data ("now …"), and only in `text`. The
  fingerprint has no names to show.
- `confirmed` / `unconfirmed` lines touch no slide (`slideIds: []`): the confirmation isn't drawn.
- `slideIds` and `affectedSlides` are **current** slide ids: a card that moved to another page
  points at its new page. A round-up or performances slide counts only when its content really changed.
- `signature` is a hash of the sorted change keys and lines. The same changes always give the
  same signature. No changes gives the constant `EMPTY_POSTS_DIFF_SIGNATURE`.

### Storage: `RESULTPOSTS#<from>`

One item per tenant and weekend: pk `TENANT#<t>#RESULTPOSTS`, sk `RESULTPOSTS#<from>`
(`ResultPostsWatch` in `types.ts`).

| Field                                       | Notes                                                                                                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `from`, `to`                                | The downloaded window.                                                                                                                                              |
| `fingerprint`                               | The **server-computed** fingerprint of the latest download.                                                                                                         |
| `downloadedAt`, `downloadedBy`              | `{ sub, email?, name? }` of the latest downloader (`name`: their display name at download time).                                                                    |
| `downloaders`                               | User subs, de-duplicated, newest last, at most 20 (who the alerts notify).                                                                                          |
| `watchUntil`                                | `to` + 7 days at 23:59 SAST (`…T21:59:59.999Z`). Set by the server, never by the client.                                                                            |
| `pendingChanges?`                           | `{ count, lines (≤ 10), signature, checkedAt }` from the latest check. `lines` are the name-free `stored` lines.                                                    |
| `handledSignature?`                         | The pending signature an admin marked handled.                                                                                                                      |
| `lastNotifiedSignature?`, `lastNotifiedAt?` | The notice throttle (`lastNotifiedAt` is per recipient sub, kept across downloads). `lastNotifiedSignature` is dropped by a new download.                           |
| `notifiedSignatures?`                       | Per recipient sub, the signature they were last notified of.                                                                                                        |
| `checkDue?`                                 | Set when a check is owed (out of time, a confirmation, a failed check, a CSA import); the next cron run re-checks. Cleared once a check and its notice step finish. |
| `notices?`                                  | The notices' comm log (see [Alerts](#alerts-results-posts-changed)), newest 60. Kept across downloads.                                                              |
| `expiresAt`                                 | DynamoDB TTL (epoch seconds): 30 days after `watchUntil` the item is deleted.                                                                                       |
| `rev`                                       | Optimistic-concurrency counter (bumped by a download, a notice claim, the comm log and "Mark as handled").                                                          |

Repo: `putResultPostsDownload` (replaces the fingerprint, adds the downloader, sets
`watchUntil` and `expiresAt`, clears `pendingChanges`, `handledSignature`,
`notifiedSignatures` and `lastNotifiedSignature`), `getResultPostsWatch`,
`listResultPostsWatches`, `listWatchedResultPosts(tenant, nowIso)` (`watchUntil ≥ now`; reads
only sort keys from 22 days back), `setResultPostsPendingChanges(tenant, from, downloadedAt,
pending | null, { keepCheckDue? })` (conditional on the same download still being stored: it
returns `false` if the check raced a new download) and `markResultPostsHandled(tenant, from,
signature)` (bumps `rev`, so a racing check's claim fails). The alerts add
`markResultPostsCheckDue`, `clearResultPostsCheckDue`, `claimResultPostsNotice` (guarded on
`rev` and `downloadedAt`) and `appendResultPostsNotices`. Tenant erasure and cohort clear
delete the items, and the TTL deletes each 30 days after its weekend stops being watched. They
hold user ids, the latest downloader's email and name, never player data.

### `POST /admin/result-posts/downloads`

Body `{ from, to, fingerprint }`. Admin only, `features.resultPosts` (else `404 feature_off`).

- The window is validated as for the GET. The fingerprint must pass `isPostsFingerprint` and be
  for the same window. Otherwise the route returns `400 { code: 'rp-validation' }`, including for
  a body that isn't JSON. A body over the fingerprint cap plus 4 KiB gets `413`. The server's
  own fingerprint must pass `isPostsFingerprint` too (a team name over 200 characters, or a
  weekend over the limits): otherwise `400 rp-validation` and nothing is stored.
- **The stored fingerprint is the server's.** The server rebuilds the posts with
  `loadWeekendPosts` and fingerprints them itself, so a client can't store a fingerprint that
  hides or fakes changes. The client's fingerprint is only compared with the server's:
  `fingerprintMatched: false` means the data changed between loading the page and downloading
  (the mismatch is logged without names), and the SPA can offer to regenerate. Trade-off: in
  that case the stored baseline is the newer data, not exactly what the admin downloaded.
- `200 { from, to, downloadedAt, watchUntil, final, fingerprintMatched }`. Audited as
  `result-posts.download`.

### `GET /admin/result-posts` → `sinceDownload`

The live diff between the stored fingerprint and the posts just built, or `null` when this
window was never downloaded. A download for the same `from` with a different `to` also gives
`null`, because it fingerprinted different slides.

```ts
SinceDownload {
  downloadedAt: string;
  by: { email?: string; name?: string };      // the latest downloader; `name` is their CURRENT display name (PUT /me/name), else the stored one
  changes: PostChange[]; affectedSlides: string[]; signature: string;
  watchUntil: string;
  final: boolean;                             // now > watchUntil: no longer watched (still diffed)
  handled: boolean;                           // an admin marked exactly these changes handled
}
```

### `GET /admin/result-posts/alerts`

`200 Array<{ from, to, count, lines, watchUntil }>` (`lines`: the stored, name-free lines; the
page's GET has the full ones in `sinceDownload`): the watched weekends (`now ≤ watchUntil`)
whose stored `pendingChanges.count > 0` and whose `pendingChanges.signature` isn't the
`handledSignature`. It reads the items only and recomputes nothing. The sync's check
([Alerts](#alerts-results-posts-changed)) keeps `pendingChanges` fresh. `Cache-Control: no-store`.

### `POST /admin/result-posts/handled`

Body `{ from }`. Recomputes the live diff for the downloaded window and stores it as
`pendingChanges` (name-free lines), then sets `handledSignature` to its signature and bumps
`rev`, so a notice a racing check was about to claim is not sent. The dot then clears and stays
clear until something else changes. `200 { from, handledSignature, count }`. Returns
`404 { code: 'rp-no-download' }` if the weekend was never downloaded, and `400 rp-validation`
if `from` isn't a date. Audited as `result-posts.mark-handled`.

## Alerts: results posts changed

Source: `packages/api/src/result-posts-watch.ts` (`checkResultPostsChanges`), the email
`sendResultPostsChangedEmail` (`notify/email.ts`) and the WhatsApp template
`result_posts_changed_v1` (`notify/whatsapp.ts`, registry entry `resultPostsChanged`; see the
[runbook](../runbooks/whatsapp-templates.md#appendix--result_posts_changed_v1-results-posts-changed--not-yet-submitted)).

### When a weekend is checked

- **After every medicoach sync run** (`runTenantSync`: the 15-minute cron and "Sync now"),
  after the pull and the scorecard sweep. Only when the tenant has `features.resultPosts`.
  - The run stored or cleared a result, or the sweep stored an available scorecard
    (`ScorecardSweepSummary.stored`): every watched weekend is rebuilt with `loadWeekendPosts`,
    diffed, and its `pendingChanges` stored (count, at most 10 name-free lines, signature;
    `null` when nothing changed). The tenant's season data is read once per run.
  - Otherwise nothing is rebuilt. The run only retries notices still held (below) from the
    stored `pendingChanges`, and checks weekends flagged `checkDue`.
  - **"Sync now" budget:** the check runs inside the same `deadlineMs` as the rest of the run
    (20 s, under the 30 s gateway limit). Weekends it has no time for are flagged `checkDue`
    and the next cron run checks them even if it pulled nothing.
- **Every cron run, for a tenant without the medicoach sync** (`features.resultPosts` on,
  `features.medicoachSync` off): the same retry of held notices and check of `checkDue`
  weekends, as its own step (`medicoach-sync/cron.ts`, trigger `kind: 'cron'`). Tenants with
  the sync get it from `runTenantSync`, never twice.
- **After an office result confirmation**, and after withdrawing one
  (`POST`/`DELETE /series/:id/fixtures/:fixtureId/result/confirm`): only the watched weekends
  whose window holds that fixture's date. First those weekends are flagged `checkDue`
  (`markResultPostsConfirmationDue`: one cheap guarded write each, awaited). Then the check
  runs inline on exactly those weekends with a 3 s deadline (`RESULT_POSTS_CONFIRM_WAIT_MS`),
  and the route waits that long. **Nothing is sent after the response:** when the wait ends the
  route closes a gate and the check claims no further notice; a notice claimed before that is
  finished before the route answers. A check and notice step that finish clear `checkDue`;
  anything left keeps it, and the next cron run (which always rechecks `checkDue` weekends, even
  when it pulled nothing) does the check and sends the alert.
- A check that throws flags its weekend `checkDue` (best effort), so the next cron run retries.
- Only watched weekends (`now ≤ watchUntil`). A final weekend is never checked or alerted.
- The check never fails the sync run or the confirmation. Each weekend is isolated; a failure
  is a log line with counts and an error name (`[result-posts] <tenant>: …`, never a player name
  or an address) and a Sentry event.

### Who is notified, and when

A notice goes when the weekend's change signature is not empty, not the `handledSignature`
(an admin marked these changes handled) and not the `lastNotifiedSignature`.

- **Recipients:** everyone in `downloaders` who is **still an admin of the tenant** (a user with
  an `admin` membership for it) **or a platform operator** (`{ tenantId: '*', role: 'operator' }`:
  operators download on a union's behalf without an admin membership). Anyone else is skipped
  and logged `not-admin`. Each gets the
  address on their user profile (`email`) and, for WhatsApp, `UserProfile.cell`. Admins add
  their own cell (self-serve, `PUT /me/cell`, see [tenant.md](tenant.md#put-mecell--set-or-clear-your-own-whatsapp-cell-authenticated))
  from step 3 of the Results posts page: a prompt when none is set, else a masked line
  (`+27 82 *** 4567 · Change · Remove`). An admin without one is `no-cell` on WhatsApp and
  still gets the email. The cell is used for nothing else.
- **Channels:** email always. WhatsApp only when the tenant's `whatsappInvites` feature is on
  (default on) **and** the template is `registered`. While it is pending, each notice logs
  WhatsApp as `skipped` / `template-pending`. A notice with no link (no canonical origin)
  still emails, with instructions instead of the link, and skips WhatsApp as `no-link`.
- **Link:** `<tenant canonical origin>/admin/result_posts?from=<from>` (`tenantWebOrigin`).
- **Quiet hours:** notices go only from 07:00 to 20:00 SAST. Outside that window the notice is
  held and the first cron run inside it sends it, from the stored `pendingChanges` (so a held
  notice carries the name-free lines), even when that run pulled nothing new.
- **Throttle:** at most one notice per weekend per recipient in 12 hours (`lastNotifiedAt`). A
  recipient held by the throttle gets the latest changes once it lifts. The same changes are
  never sent to the same recipient twice (`notifiedSignatures`).
- **At most once:** the notice is claimed on the item (guarded by `rev`) **before** it is sent,
  so a cron run and a confirmation racing never double-send. A send that fails is recorded and
  not retried.
- **Comm log:** every attempt adds one row per recipient and channel to the item's `notices`:
  `{ sub, channel, status: 'sent' | 'skipped' | 'failed', reason?, signature, at, messageId? }`.
  Reasons: `no-email`, `no-cell`, `no-link`, `not-admin`, `template-pending`, `send-failed`.
  No addresses are stored.

**Greeting:** the recipient's own display name (`UserProfile.name`, set with `PUT /me/name`),
first word only: `"Hi Sipho,"` in the email and `{{1}}` of the WhatsApp template. Without a
name: `"Hi there,"`. The WhatsApp template opens the same way (`Hi {{1}},`).

The email (subject `"<Union> results posts for Sat 17 – Sun 18 Oct have changed"`) lists up to
10 change lines from the live diff; these can name players (BAT/BOWL lines), so they go only to
the admins who downloaded the posts, never into a log, the stored item or the WhatsApp. Without SES or Meta credentials
(`NOTIFY_DRY_RUN=1`, local dev) both channels are dry runs: a log line, nothing sent.

`TenantSyncSummary.resultPosts` (the "Sync now" response) carries
`{ checked, changed, notified, held, failed, deferred }` when the check did anything.

### "Sync now" for the weekend on screen

`POST /integrations/medicoach/sync-now` takes an optional body `{ from, to }` (the Results posts
page sends its weekend). It is validated like the posts window (real dates, `from` ≤ `to`, at
most 14 days apart); otherwise `400 { code: 'sync-validation' }` with a plain message. No body,
an empty body or `{}` is the default run, unchanged.

With a window, after the pull the scorecard sweep (`sweepScorecards(deps, tenant, { priority,
deadlineMs })`) fetches the cards of fixtures **dated in that window first** (newest result
first within it), then the rest. It is still capped at 25 fetches a run
(`SCORECARD_SWEEP_MAX_FETCHES`), still stops after 3 failures in a row, and starts no new fetch
past the run's deadline (20 s for "Sync now"). Only results that already need a card are
fetched (`needsScorecardFetch`); the window changes the order, not what is fetched.

## Config (operator-only)

| Field                       | Where                      | Notes                                                                                                                     |
| --------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `features.resultPosts`      | `TenantConfig.features`    | Boolean, default off. Turns the page and this route on.                                                                   |
| `resultPosts: { template }` | `TenantConfig.resultPosts` | The SPA template key, e.g. `'dolphins-pipeline'`: lower-case letters, digits and dashes, up to 40. `null` clears it.      |
| `leagues[].points`          | `TenantConfig.leagues`     | `{ win, tie, noResult, loss, bonus?: { minRunRateRatio, points } }`. Whole numbers 0–20; the ratio is 1–5.                |
| `leagues[].category`        | `TenantConfig.leagues`     | `'men' \| 'women' \| 'mixed'` (engine `LeaguePlayingCategory`): who plays in the league, for the posts. `null` clears it. |

- `PUT /platform/tenants/:slug` (operator) writes all four and validates them (`400`
  otherwise). For a league sent **without** `points` or `category`, the stored value is kept (a
  portal tab built before the field existed can't wipe it). `null` clears either. A `category`
  other than `men`, `women` or `mixed` is a 400 on both the operator and the tenant-admin save.
- `PUT /tenant/config` (tenant admin) drops `features` and `resultPosts`. A tenant-admin
  leagues save (rename, reorder) keeps each league's stored `points` and `category`, like
  `setup` and `captainsReport`; any it sends are ignored.
- `GET /tenant` serves `resultPosts` when it is set (a template key, no personal data), next
  to `features`.

A Dolphins example: Premier `{ win: 4, tie: 2, noResult: 2, loss: 0, bonus: { minRunRateRatio:
1.25, points: 1 } }`; EMCU `{ win: 2, tie: 1, noResult: 1, loss: 0 }`.

`PATCH /competitions/:id` with `points` marks them the admin's choice (`pointsExplicit`), so they
override the league's from then on. A competition created without `points` keeps the default
stamp and follows its league. `points: null` drops the competition's own points (back to the
default stamp, no `pointsExplicit`), so it follows its league again.
