# ADR 0025 — Operator scouting and talent ID, per client

**Status:** Proposed (December 2026). Built on `feat/operator-scouting`, not yet deployed.
Plan: `plans/2026-12-15-operator-scouting.md`. Contract: [`docs/api/tenant.md`](../api/tenant.md#operator-scouting-operator-only).
Operator guide: [`docs/guides/scouting.md`](../guides/scouting.md).

## Context

The scouting dashboards started as a standalone app, `lions-scouting`: four areas (Player
scouting, Schools, Professional team, Pathways), about 36,000 lines, every number computed in
the browser. It read its data from a git-ignored folder (`src/scouting-local/`) at build time.
Without that folder it showed invented sample data. A build made on a machine that had the
folder bundled real player data into the JavaScript.

The same code also sat on the platform's unmerged branch `origin/feature/pathways`. There it
was a **union-admin** tab, and professional matches went into one **platform-wide** library,
`TENANT#*#PROMATCH`, that every union's admins could read.

Neither shape fits what the owner asked for:

- **Operators only.** Talent ID is a service the platform runs for a client. Union admins and
  club reps do not see it.
- **Per client.** One client at a time. Nothing one client uploads is visible under another.
- **Real data only.** No sample or invented data outside tests. Every screen says whose data it
  shows and where it came from.

## Decision

### An operator page per client, behind a flag

The dashboards live in the operator portal at `/platform/tenants/:slug/scouting`, with a data
page at `/platform/tenants/:slug/scouting/data`. They sit behind the `/platform/*` operator
guard (ADR 0006) like every other operator route.

A new feature flag, `scouting` ("Scouting & Talent ID"), turns it on per client. It defaults
to **off**. Every scouting API route checks it: an unknown client is `404`, a client with the
flag off is `403` (`code: "scouting_disabled"`).

### Two sources of data, both the client's own

**Derived.** The client's own platform data, read through one endpoint:
`GET /platform/tenants/:slug/scouting/source?part=…`. The parts are `client`, `clubs`,
`fixtures` (with results), `scorecards` (synced from Medicoach or imported from CSA),
`register` and `clearances`. Each part is an **allowlist projection**
(`packages/api/src/scouting-source.ts`): objects are built field by field, never spread, so
player refs, ID numbers, contact details, dates of birth and Medicoach ids cannot leak in.
Parts page by serialized size (3.5 MB a page, under the Lambda response cap) with a `next`
cursor.

**Uploaded.** CSVs the operator uploads for the client, in three kinds:

| Kind        | Files                                                                         |
| ----------- | ----------------------------------------------------------------------------- |
| `pro`       | The franchise "Scorecard CSV" and "Ball by Ball" CSV exports, paired by match |
| `results`   | The union's results export (one row per match, no player names)               |
| `websports` | A WebSports Match Centre export (one row per delivery)                        |

Files are stored **raw** in the private Uploads bucket at
`<slug>/scouting/<kind>/<fileId>.csv` (in `dev:local`, `local/<slug>/scouting/…`). Each file has
a manifest row at `TENANT#<slug>#SCOUTFILE` / `SCOUTFILE#<kind>#<fileId>`: name, kind, size,
sha256, a parse summary (matches, rows, date range), and who uploaded it when. The server
recomputes size and sha256 from the stored object on commit and ignores what the browser
claims. The same bytes already in the client's manifest are a `409` and the new copy is
deleted; a `SCOUTSHA#<sha256>` row written in the same transaction as the manifest row makes
the check exact under concurrent commits. Files are capped at 12 MB, the same limit as the
`dev:local` upload sink.

Upload is three steps: `POST …/files/presign` (300 s presigned PUT), the browser PUTs the
file, then `POST …/files` commits it. Reading is `GET …/files`: the manifest plus a 300 s
presigned GET per file.

The PUT goes to a staging prefix, `scouting-pending/<slug>/<kind>/<fileId>.csv` (in
`dev:local`, `local/scouting-pending/…`), that the commit copies from. Uncommitted uploads
there expire within a day. `scouting-pending` is a reserved client slug (the new-client form
refuses it too). The PUT is bound to the byte count given at presign (Content-Length is
signed), so the browser presigns and PUTs the same `Blob`.

How the data page words each failure:

| Failure                                     | Says                                                                                | Retried by the next **Upload** |
| ------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------ |
| PUT `403` (link expired, or size differs)   | "The upload link expired or the file changed — try again."                          | yes                            |
| Request never reached the server            | "The upload didn’t reach the server. Check your connection and try again."          | yes                            |
| Commit `409 upload_changed`                 | "The file changed while it was being saved — upload it again."                      | yes                            |
| Commit `409 commit_conflict` (or other 409) | "Another upload was saving at the same moment — try again." (the file list reloads) | yes                            |
| Commit `409 duplicate`                      | "Already uploaded as “<name>”."                                                     | no                             |
| Anything unexpected                         | "Something went wrong uploading this file — try again." (reported to Sentry)        | yes                            |
| Delete `503 storage_unavailable` (or 5xx)   | "Couldn’t delete <name> — try again." (the row stays)                               | —                              |

### Settings per client

One item, `TENANT#<slug>#SCOUTCFG` / `SCOUTCFG`, edited on the data page, where the settings
card comes first (above the uploads): Professional team shows no squad until `franchise` is
set, and an unset franchise puts a "Set up <client> first" note at the top of the page. Each
field offers the names found in the client's own data ("Found in your data: …", from
`detectedNames()` in `src/scouting/from-platform.ts`): franchises from the uploaded pro team
names, and competition and division names for the keyword fields. `unions` has no source
column in any export, so it stays free text.

| Field                     | What it does                                                                                                                                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `franchise`               | The franchise as pro team names write it (`Lions`, `Western Province`): whole words in any case, sponsor or region words before, only gender words or "Cricket" after (`team-identity.ts`). 2–60 characters. Unset = none. |
| `unions`                  | Union names as they appear in results and WebSports exports (`Gauteng`).                                                                                                                                                   |
| `tierKeywords`            | Competition words that mark high-school and premier tiers.                                                                                                                                                                 |
| `schoolCompetitions`      | Words that mark one of the client's own leagues as school cricket.                                                                                                                                                         |
| `websportsMinLeagueGames` | League games a club or school needs in the results to count as the client's side (default 10).                                                                                                                             |

These replace what the standalone app hard-coded for the Lions: `FOCUS_BY_TENANT` in
`scouting-focus.ts` and the Gauteng competition names in `pathways.ts` (Johnny Waite, Gauteng
Cup High, Petrian, Enza). The generic tier rules stay built in.

The settings carry a `version`. The form saves with `ifVersion` (the version it was filled
from); a save another operator's has overtaken is a `409 settings_conflict`, and the card says
"Someone else saved these settings while you were editing. Reload to see theirs, then make
your change again." with **Reload**, keeping what was typed until then. The card is keyed on
the client only, so a refetch (after an upload, on window focus) never clears unsaved edits:
newer settings are taken up only while nothing is being edited. Uploads and deletes refresh
the files and the derived parts, not the settings or the lists.

The data page reads its suggestions without the dashboards' provider: the stored pro and
results files' text, and the `fixtures` and `clubs` parts, under the dashboards' own cache
keys (`src/scouting/keys.ts`), through `detectedNamesFromSources()`
(`src/scouting/detected-names.ts`). It never loads the register, clearances or scorecards,
and its chunk doesn't carry the dashboards' builders.

### The browser computes everything

The API stores and serves. The browser parses the CSVs, maps the derived parts and runs the
analytics (ADR 0004). `ScoutingDataProvider` (`src/scouting/data.tsx`) loads every part, the
manifest, each file's text and the settings, keyed by slug, and hands the views
`ScoutingEvent[]`, `ProMatch[]` and `PathMatch[]`. The views read only from the provider,
never from the platform API module and never from bundled samples. ESLint enforces both: no
`api` (or `api.ts`) and no global `query` imports in `src/scouting/**` (the cache is reached
with `useQueryClient()`), and no `__fixtures__` imports outside tests.

The parse runs again only when some data really changed: each stage is memoised on the
queries' data references, which TanStack Query keeps while a refetch returns equal data. The
parts and the file list are not refetched on window focus; uploads and deletes invalidate them.
A read that fails after data loaded earlier is a provenance note ("couldn’t be refreshed …
showing what was loaded earlier"), not an "Incomplete" error, and the page's flag check only
takes the page down on a `403`/`404` or when nothing has loaded ("Couldn’t refresh
<client>’s scouting settings — showing the ones loaded earlier." otherwise).

Raw files rather than parsed JSON means a parser fix applies to every file already uploaded,
and the stored file is the original export.

### Scorecard-only data is shown as unknown, never zero

A v1 synced scorecard has batting, bowling and fall of wickets. It has no dot balls, no
over-by-over record, no deliveries and no fielding team name. So derived matches carry
`detail: 'scorecard'`, bowlers' `dots: null` and an empty `perOver`. Dot-ball figures render
as "n/a — scorecard only". The worm, runs per over, phases and wagon wheels are hidden for
those matches, with the reason shown. The overs allotted come from the fixture's `maxOvers`;
without it a derived match's `overs` is `null` ("n/a" in the Ovs column, "<faced> overs
(allotment n/a)" on the match) and its phases are not shown, since they are cut from the
allotment and a format's overs are never guessed. Nothing is zero-filled.

Medicoach scorecard v2 adds three optional fields per innings, additively: `dots` on batters
and bowlers, `perOver` (`[over, runs, wickets]`) and `balls` (every delivery, the tuple in
`src/scouting/source-types.ts`). Each is used where a card has it and stays unknown where it
doesn't; a match is `detail: 'balls'` only when every innings carries deliveries. Deliveries
are heavy: a card whose serialized size passes 350 KB is stored without `balls` (dots and
per-over stay; `SCORECARD_ITEM_MAX_BYTES` in `medicoach-sync/scorecard-fetch.ts`). The
captain's report form never receives the v2 fields (`formInnings`, `captains-reports.ts`).

Some entries in `balls` are not deliveries: any entry with an empty bowler (`isDelivery` in
`scouting-matches.ts`). A batting-side penalty arrives between deliveries as
`[over, ball, '', '', 0, 'pen', runs, 0, -1]`: its runs count to the over and the innings. An
off-ball wicket (retired out, run out backing up before the ball) arrives as
`[over, ball, dismissedBatter, '', 0, '', 0, 1, -1]`: its wicket counts to the over and the
innings (the worm's and Manhattan's fall-of-wicket markers, the phase wickets). Neither is a
ball faced or bowled, a dot, a bowler's wicket or a player (`isLegalBall`; players come from the
card's batting and bowling tables only). Zone `-1` means no zone (no scoring shot, or a shot
Medicoach holds only as a legacy section); wagon wheels skip it.

Uploaded scorecards get the same caution: a Scorecard CSV whose innings stops short of the
match's overs without being bowled out (and short of its target, for a chase) may be
incomplete, and the upload preview says so as a warning. It does not block the upload; a
rain-shortened game looks the same.

Which side batted is matched to the fixture, not taken from the scorecard's batting team name
(the scorer's label can differ from the club's). The rule is in the top comment of
`src/scouting/from-platform.ts`. Matches where the side had to be guessed from innings order
are counted on the provenance bar, as are cards with no fixture ("had no fixture to place
them") and cards with no innings ("had no innings recorded"); neither counts in the date
range.

A derived match's id is `fx-<seriesId>-<fixtureId>`: importers number every series' fixtures
f1…fn (the API keys results `<seriesId>#<fixtureId>`), so the fixture id alone repeats. Results
from uploads and from the client's fixtures merge by pairing (`mergePathMatches`): the same
date and sides pair a derived match with an uploaded one (the uploaded one is kept, each
uploaded match standing in for one derived match at most); within one source, rows are told
apart by id, so a same-day double-header keeps both games.

Professional team reads the pro uploads and, when `franchise` is set, the client's synced
franchise games: a derived match with a side that is the franchise becomes a `ProMatch`
(`syncedProMatches` / `proMatchFromSynced` in `from-platform.ts`). Who a side is has one
module, `src/scouting/team-identity.ts`, read by the squads, the page notes (`isOurFranchise`),
the synced games and the merge. A side is the franchise (`isFranchiseSide`) when its name has
the franchise phrase as whole words, anything before it (sponsor and region words: "DP World",
"Hollywoodbets", "Central Gauteng") and only gender words or "Cricket" after it, with no age
marker anywhere (U19, U-19, U/19, U 19, Under-19): "DP World Lions", "Vitamin D Lions" and
"Lions Women's" are; "Lions A", "Lions II", "Lions Cubs", "Lions Academy", "Lions U-19", "Boland
Landbou" and a union's club "Western Province Cricket Club" are not. `detectSquads` keys the
squads by `settings.franchise` when it is set (one per gender, from `MIN_SQUAD_MATCHES` games);
without it, by the phrase each name would be the franchise under (`candidatePhrase`: none for a
name ending in a marker), so a squad is never "a-men" or "academy-men". `isUs` is
`isFranchiseSide` against the squad's phrase, so "Eastern Province" is not the Western Province
squad. Gender is one rule for uploads and synced cards (`genderOfTeamOrCompetition`): team names
first: a team name with a women's word (women, women's, ladies, female, girl, girls, "(W)", or a
last word "W" once trailing club words are set aside: "Lions W", "Lions W.", "Lions-W", "Titans W
CC") makes it women; otherwise a team name with a men's word (men, men's, male, boy, boys) makes
it men, even in a women's competition. Only then a series, league or division that says women
and not also men, boys or mixed makes it women; otherwise men. Pathways keeps its own `genderOf` for club and school results. It keeps what the card carries (innings, batting, bowling, fall of
wickets, extras with `pen`, dots, `perOver`, `balls`, `detail`), unknown staying unknown; its
deliveries are renumbered from over 1, as an uploaded ball-by-ball's are (a synced card counts
from 0). The format comes from the fixture's allotment (else the format word, else the longest
innings), the result from the fixture (else from the totals, as for an upload). The pro
analytics treat a bowler's missing dots as unknown (`dots: null`, dot shares over the known
balls only, "n/a — scorecard only" on screen). A game both uploaded and synced is kept once
(`mergeProMatches` / `sameProGame` under `settings.franchise`: same date and gender; the same
two sides, either way round, the franchise by its phrase whatever the sponsor (and never a club
named like it: "Hawks CC" is not the Hawks); and, as the uploader's `sameGame`, the first
innings by the same side within 6 runs when both have one). When both copies have the franchise
as a side, the rest already agrees so closely that the opponent, and the first innings' batting
side, are read loosely (`opponentIdentity`): by its own word (`candidatePhrase` of the name less
gender and trailing club words, so "Old Edwardians CC" is "Edwardians"), else its whole
name less gender words and a trailing "CC" / "Club" / "Cricket Club" — "Six Gun Grill Titans" is
"Titans", "Titans Cricket Club" is "Titans", "Kestrels CC" is "Kestrels", while a name ending in
a marker has no own word, so "Titans A" is neither "Titans" nor "Warriors A". A defensive
rule, which no operator sees today: the loose reading needs the first innings, so when either
copy has none the opponent matches by `sideIdentity` only (`syncedProMatches` drops a synced
card without innings and the scorecard parser returns null for an upload without one, so both
copies always have innings now). Gender words are women's ("Women", "(W)", a trailing "W") and
men's ("Men", "Men's", "Male"); both may follow the franchise and are dropped when reading a
side, and the gender rule above reads them (with "Girls" and "Boys") team names first: a
women's word makes it women, a men's word men, and only with neither does a competition
that says women (and not men, boys or mixed) make it women; otherwise men. Otherwise every
side is its whole name less gender and trailing club words (`sideIdentity`). A synced card corrected after the upload by more than 6 runs
reads as another game; that limit is kept (two games on one day differ in their first innings)
and the guide tells the operator to re-upload or delete the stale copy: the copy with ball-by-ball, else the upload. The copy kept carries `syncedId`, the derived match's id, and
views that also read the events (Pathways → Milestones, Professional team → Exits, the
Pathways tab count) skip that match in the events, so a synced franchise game counts once.

### Every screen says whose data it is

A provenance bar on every area names the client, the number of synced scorecards and their
date range ("scorecard detail" when none carries deliveries, else how many do), the number of
uploaded files and how many have ball-by-ball, and when it loaded. The file names fold behind
"Show files (N)". Anything that failed to load is listed there. Partial data is never shown as
complete. Each area's tab carries a count of the client's matches it reads (a muted 0 when it
has none), so an operator sees where the data is without opening each area.

### Shared lists, per client

The watch list (Player scouting), the club and school shortlist (Schools, Pathways → Pyramid)
and pro tracking (Professional team → Call-ups) are stored per client on the server, shared
by every operator working on that client: `TENANT#<slug>#SCOUTLIST`, one item per entry
(`LIST#<list>#<sha1 of key>`), so two operators changing a list at once never overwrite each
other. `GET …/scouting/lists` reads all three; `POST …/scouting/lists/:list` makes one change
(add, a tracking status, or remove). A list holds at most 2,000 entries; a `COUNT#<list>` row
updated in the same transaction as the entry makes the cap exact. Changes are audited as
`scouting.list-change`. The page shows a change at once and undoes it, with the reason, if the
server refuses it (a `409 list_conflict`, a change that lost a race with another operator's,
reads "another operator changed it at the same time"). Changes to one entry are queued and
sent in order, and the lists are read again once every change has settled. While the lists
are loading or failed to load, every list button is disabled with the reason, so a change
can't write over a list the page hasn't read. Nothing is stored in the browser.

### Pending clearances

The `register` part marks a player with an open outbound clearance as
`status: 'clearance-pending'` with `pendingTo`. Professional team → Exits shows such a player
as "moving to <club> (clearance pending)", counted apart from those gone and those staying.

### Exports and printing

Operators can export what a view shows to Excel: Player scouting's Shortlist (watch list and
selection shortlist) and Leaderboards, Professional team (squad leaderboard, Call-ups and
Exits for the squad and filters shown), and the Schools or Pyramid shortlist. Each workbook is
named `<client> – <view> – YYYY-MM-DD.xlsx` and opens on an About sheet: the client, the data
sources (the provenance line), when and by whom it was exported, and "Confidential — selection
use". exceljs is loaded on first export only (`src/scouting/export.ts`). The file name drops path,
reserved and control characters. "Print / Save as PDF" prints the page alone (no navigation or
buttons) with the client, the sources and the date at the top of every page and the
confidentiality line at the foot. The print rules are scoped to a page holding the scouting
root (`.sc-page`, `body:has(.sc-page)`), so the stylesheet, once loaded, never hides buttons or
navigation when another page is printed.

## Consequences

- **Not supported yet:** hand-written scouting reports (`ScoutPool`), hand-written
  `ScoutingEvent`s, and player-journey records. The views that need them say so and keep the
  rest (dependency audit in the top comment of `src/scouting/data.tsx`):
  - "needs a scouting report": Player scouting shortlist profiles, the Scouted-club stage in
    Pathways → Milestones, the pool section of Professional team → Call-ups and pool sightings
    in Exits;
  - "needs player-journey records": Pathways → Players and Route to professional, and the
    Schools player glance, player leaderboards and school roster.
- **`feature/pathways` is not merged.** `main` has drifted by about 270 commits, and its
  storage model (platform-wide library) and union-admin tab contradict this decision. Its pure
  analytics and view files were copied into `src/scouting/`. The branch should be closed and
  archived, along with the standalone `lions-scouting` app once the operator page replaces it.
- **Player erasure residual.** Erasing a player removes them from derived data: the register
  and clearances are erased at source and synced scorecards are scrubbed, and the browser
  re-reads them on every load. Names inside an uploaded CSV cannot be reached. The operator
  deletes or replaces the file. See [POPIA](../guides/popia-compliance.md#scouting).
- **Shared lists hold names on the server.** The watch list, shortlist and tracking entries
  are player or club names. They are erased with the tenant and when a named player is erased
  (the entries and their audit records).
- **Exports are files the operator holds.** An exported workbook or PDF leaves the platform:
  no erasure reaches it. The About sheet and the printed footer say it is confidential.
- **Tenant erasure** removes the manifest, the settings and every object under
  `<slug>/scouting/` (`eraseTenantData`).
- **Bundle size.** The scouting code is a separate lazy-loaded chunk (`React.lazy` on the
  route), so the main bundle does not grow for anyone who never opens it.
- **Audit.** Commit, delete, settings and list changes are audited as
  `scouting.file-upload`, `scouting.file-delete`, `scouting.settings-update` and
  `scouting.list-change` (operator visibility, ADR 0023). Presign and exports are not audited
  (nothing is stored).
- **Load cost.** Every visit loads all of a client's scorecards and files into the browser.
  `scripts/scouting-perf.ts` times the parse: about 1.9 s for 2,000 uploaded and 3,000 synced
  scorecards and about 4.9 s for 6,000 and 9,000 on a developer laptop, after pairing uploads
  by day rather than across the whole library. Beyond that, caching or server-side summaries
  would be needed.

## Follow-ups

- **Pools and journeys are not loaded yet.** `ScoutingData.pools` and `.journeys` are always
  empty: no loader reads scouting reports or player-journey records for a client. The views
  that need them keep their code and say what they need (see Consequences). Loading them is a
  follow-up; no issue is filed for it yet.

## Alternatives considered

- **A DynamoDB item per match** (the `feature/pathways` model). A match with ball-by-ball is
  close to DynamoDB's 400 KB item limit (that branch capped items at 380 KB), and a parser fix
  would mean rewriting every item. Raw files in S3 have neither problem.
- **Parse on upload, store JSON.** Smaller reads, but the stored data would freeze whatever the
  parser did on the day, and the original export would be lost. Rejected for the same reasons
  as above.
- **A platform-wide match library** shared across clients. Rejected by the per-client
  requirement: one client's uploads must never be visible under another.
