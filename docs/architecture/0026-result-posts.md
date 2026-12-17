# ADR 0026 — Weekend results posts: built from synced data, drawn in the browser

**Status:** Proposed (December 2026). Built in the `smart-club-result-posts` worktree, not yet
reviewed or deployed. Contract: `docs/api/result-posts.md`. Operator steps:
`docs/runbooks/result-posts-enable.md`. Adding a client's look:
`docs/guides/result-post-templates.md`.

## Context

Every weekend the KZN Coastal union posts a carousel of 1080 × 1080 images: results with a
top batter (BAT) and best bowler (BOWL) for each side, logs with bonus points (BP) and net
run rate, a round-up and top performances. The 17–18 October 2026 set (the standalone
`kzn-weekly-results` project, 19 slides) was put together by hand. The data was pulled by
script, corrected by hand and frozen into HTML, so a result corrected after the matches meant
editing posts by hand.

The owner's decisions:

- Union admins generate the posts **inside Smart Club, on demand, from the latest data**, so
  a corrected result shows up the next time they regenerate.
- Dolphins first. Other unions get their own templates once their styles are agreed.
- Unconfirmed results are included, with a warning checklist. Download is never blocked.
- Download only: no images are kept. Admins who downloaded a weekend are told when its data
  changes, in-app, by email and by WhatsApp, for 7 days.
- Admins can edit headlines and highlights and hide slides. Scores, names and logs are never
  hand-edited.
- Premier (scored on the CSA site this season) must show as played across the whole app, not
  just in the posts.
- One points rule per league, bonus included, used by the posts, the in-app tables and
  knockout seeding alike.

## Decision

### 1. Synced data only, one model in the engine

`GET /admin/result-posts?from&to` reads what Smart Club already stores: series and season
runs, Medicoach results and scorecards, CSA-imported Premier results and scorecards, office
confirmations, venues and the tenant's leagues. It passes them to the pure
`buildWeekendPosts` (`packages/engine/src/resultPosts.ts`). That function owns every rule:

- League mapping (series, else season run, else an "Other" section with a warning).
- Matching innings to sides: by score first, then by name, else TBC with a warning. This
  matters because a scorer's device often names a side differently (`HMCC 1st XI`).
- BAT/BOWL picks (`packages/engine/src/performers.ts`). Run-outs never count as bowler
  wickets.
- Margins, venues, highlights, warnings and pagination into slides with **stable ids**
  (`kind:league:group:page`).
- The **format label** of a group ("T20", "50 overs"), from the series' overs per innings
  (`matchFormatLabel`). A results slide shows it in its kicker ("KZN Coastal · T20 · Group 1");
  a league or logs slide carries it only when all its groups share one format.
- The **league category** (`men`, `women` or `mixed`) that splits top performances into
  separate lists. It comes from the league's operator-set `category`; only when that is
  absent is it guessed from the league's label.

The loader (`packages/api/src/result-posts.ts`, `loadWeekendPosts`) is shared by the route
and the sync's change check, so both see the same model. Nothing is written by the GET.

There is no second data path (no scraping Medicoach Live from the posts feature, no upload of
corrected spreadsheets). A wrong result is fixed where it lives (Medicoach, the CSA import or
the office's confirmation), and the posts follow.

### 2. Points and bonus in the shared standings engine

`PointsRules` gained an optional `bonus: { minRunRateRatio, points }`. `computeStandings`
adds `bonusPoints` when the winner's run rate is at least the ratio times the loser's. A side
bowled out counts as facing its full overs, as for NRR. With no overs a bonus can't be judged,
and the posts warn about it. "All out" is a score's "/10" or "all out" ("131 all out (18.2)");
nothing else counts in the standings. When a score has no wickets but the matching scorecard
innings is 10 down, the card may show the side "all out", but that is display only: the log,
NRR and the card's bonus count what the stored score says, so a weekend's log always matches
the in-app table and every other weekend's log. The posts raise `all-out-not-in-score`
(fix the score in Medicoach) instead, and `missing-overs` is judged from the score alone
too: a bare "120" is missing its overs even when the scorecard shows the side 10 down (the
warning's effect then says NRR and the bonus can't be judged). (An earlier version passed the scorecard's word to the
standings as a hint for the weekend's own fixtures, so the same match counted differently in
different posts and in the app.) With no scorecard, a score with no wickets short of the
quota raises `all-out-unknown`. A series' overs per innings is read by one helper,
`maxOversOf` (engine `standings.ts`), for the posts, the admin tables and the API: a positive
number or a numeric string ("20"). A forfeit counts as a win
in the log but isn't played on the cards (no BAT/BOWL, margin, bonus or scorecard checks).

`resolvePoints(series, league)` picks the rule: the competition's own points when the admin
chose them (`pointsExplicit`, or a stored value that isn't the default stamp), else the
league's `points`, else 4/2/2/0. Every standings caller uses it: the posts, `seriesTable`,
the SPA's `seriesStandings` and `CompetitionsPanel` (which shows a BP column when a bonus
applies), and knockout seeding. With no bonus configured the output is exactly as before.
The competition settings form opens with the points in force and says where they come from
("League rule" or "This competition"); an edit keeps the league's bonus unless it's unticked,
and "Use the league's points" sends `PATCH /competitions/:id { points: null }`, which puts back
the default stamp without `pointsExplicit`.

League `points` are operator-set (`PUT /platform/tenants/:slug`). A tenant-admin leagues save
keeps them, like `setup` and `captainsReport`.

### 3. The CSA import writes results

`packages/api/scripts/import-csa-scorecards.ts` now stores a FIXRESULT
(`resultSource: 'import'`) next to each Premier scorecard, so Premier reads as played in
Fixtures, the tables and the posts. It never overwrites a `live` result unless the match is
named in `--overwrite-results`, re-runs are idempotent, and it never goes through the sync's
`onResultStored` hook (no reports opened, no notices). The import is needed only until
Premier is scored live in Medicoach, planned from the second half of this season.

### 4. Drawn in the browser, per-tenant templates

Slides are React components rendered by the SPA and turned into PNGs with `html-to-image`,
one slide at a time; a ZIP is built with `fflate`. This follows ADR 0004 (thin API, compute
client-side): no headless browser on Lambda, no image storage.

- **Templates** live in `src/result-posts/templates/<id>/` and are registered in
  `src/result-posts/templates/index.ts`. A tenant picks one with `resultPosts.template`
  (operator-only). The first is `dolphins-pipeline`, ported from the KZN posts.
- **Pagination** (cards a slide, log rows a slide) is per template but lives in the engine
  (`packages/engine/src/resultPostTemplates.ts`), so the API, the SPA and the sync's change
  check page a weekend identically and slide ids agree everywhere.
- **Fonts** are self-hosted woff2 under template-only family names (`RP Montserrat`,
  `RP Permanent Marker`), so they never collide with the app's Google-hosted Montserrat.
  The export builds the font-embed CSS once and passes it to every slide as `fontEmbedCSS`.
  It is built only from this page's own same-origin `@font-face` rules for the families the
  slide uses (`prepareFontEmbedCSS` in `src/result-posts/exportPng.ts`), with each font file
  inlined as a data URL. Cross-origin sheets (the app's Google Fonts link) are skipped without
  reading them, and html-to-image never reads the stylesheets itself once `fontEmbedCSS` is
  set, so an export logs no `SecurityError`.
  Images are decoded before each render, and the SVG is drawn to the canvas again until two
  draws at least 50 ms apart match and the artboard's sampled corners and edges are opaque,
  and one more draw at least 100 ms later matches too (opaque edges prove the background has
  landed, not the logos); it gives up after about 1.6 s (`drawUntilStable`). This works
  around Safari dropping images inside `foreignObject` on the first draw (and repeating that
  transparent frame on an immediate redraw). Templates must therefore be opaque edge to edge:
  draws that settle with transparent edges stop with "This template has see-through edges, so
  the image can't be checked. Ask your Smart Club contact." rather than "The slide kept
  changing while it was drawn". All slides of one export share a single canvas, released at
  the end, to keep peak memory down on iOS. A Playwright check (`e2e/result-posts.e2e.ts`) renders a
  real slide and proves the brush font and background are in the PNG (another font served
  under the brush font's URL changes the heading), and that a font the export can't fetch
  stops the export with a message instead of saving an image in a fallback font.
- Admin edits and hidden slides are **shared**: see section 9.

### 5. Download-only, with a server-computed fingerprint

After a download the SPA calls `POST /admin/result-posts/downloads`. The server **rebuilds the
posts itself** and stores the engine's `fingerprintPosts` of them (one `RESULTPOSTS#<from>`
item per tenant and weekend). The client's fingerprint is only compared, never stored, so a
client can't hide or fake changes.

Only a whole-set download is recorded: "Download all" / the ZIP, or "Download changed slides".
The stored fingerprint covers the whole weekend and clears its pending changes, so a single
slide's PNG is not recorded (with changes pending, the page says to download all changed slides
to clear the alert). When the server answers `fingerprintMatched: false`, the page says the
results changed during the download and offers to download again: the same set ("all", or the
exact slides of the changed-slides download, even though the server has already cleared the
pending changes it was made from). "Download again" waits while the posts are being refetched,
and if none of those exact slides is still showing it downloads all visible slides instead and
says so.

The fingerprint holds team names, scores, margins and slide titles as text, and hashes of the
BAT/BOWL lines and whole slides (only what the templates draw: an office confirmation alone
changes no slide). **No images and no player names are stored**, so player erasure needs no
change. `diffPosts` turns the stored fingerprint and the current model into plain-English
change lines with the slide ids they affect. Each line also has a name-free `stored` form
("…: top batter changed"); only that form is persisted (`pendingChanges.lines`), while the
email and the page take the full lines from the live diff. The watch item carries a DynamoDB
TTL 30 days after `watchUntil`.

### 6. A 7-day watch window

A weekend is watched until its last day + 7 days, 23:59 SAST (`watchUntil`, set by the
server). After that its posts are taken as out: it is no longer checked or alerted, but it can
still be regenerated and the page still shows the live diff, marked "Final".

### 7. Alerts: in-app, email and WhatsApp

At the end of each Medicoach sync run (cron and Sync now), in a cron step of its own for
tenants without the Medicoach sync (and for a sync tenant whose cron run failed, e.g.
Medicoach was down, so held notices and `checkDue` weekends don't wait for it), and after an
office confirmation,
`checkResultPostsChanges` (`packages/api/src/result-posts-watch.ts`) rebuilds the watched
weekends that could have changed, stores `pendingChanges` and notifies the admins who
downloaded them:

- **In-app:** a gold dot on the "Results posts" nav item (`GET /admin/result-posts/alerts`,
  which only reads), a changed banner naming who downloaded ("Changed since Sipho downloaded
  these…", their email only when they have no display name), Changed tags on slides,
  "Download changed slides" and "Mark as handled". The dot has its own `alert` tone (#F5C451,
  announced as "Results posts changed"), because the nav's `gold` tone is this theme's brand
  green. A changed slide that is hidden is not downloaded; the banner says how many are
  hidden and offers Show.
- **Email** with the change list (which can name players, so it goes only to the downloaders).
- **WhatsApp** template `result_posts_changed_v1` with the union, weekend, change count and
  link, never player data. It needs Meta approval; until then it is skipped as
  `template-pending` and the email still goes.
- **Recipients:** the downloaders who are still admins of the tenant, **or platform
  operators** (an operator downloads on a union's behalf without an admin membership). Anyone
  else is skipped and logged `not-admin`.
- **After an office confirmation** (or withdrawing one), the watched weekends holding that
  fixture's date are first flagged `checkDue` (one cheap guarded write each, awaited). Then the
  check runs inline with a 3 s deadline, and the route waits that long. Nothing is sent after
  the response (a Lambda may freeze once it answers): when the wait ends a gate closes and no
  further notice is claimed, while a notice already claimed is finished before the route
  answers. `checkDue` is cleared only once the check and its notice step are done; anything
  left keeps it, and the next cron run does the check and sends the alert. A failed check
  flags its weekend too. A lost check is never forgotten.
- Quiet hours 07:00–20:00 SAST, at most one notice per weekend per recipient in 12 hours, a
  claim on the item before sending (no double sends; "Mark as handled" bumps the item's `rev`,
  so a racing claim fails), and a comm-log row for every attempt.
  The check never fails the sync or the confirmation.
- The CSA import writes outside the sync, so after a `--confirm` that changed something it
  flags the watched weekends on those dates `checkDue`; the next cron run checks them.

### 8. Admins add their own WhatsApp cell and display name

Admins set or clear their own number on the Results posts page (`PUT /me/cell`). Nobody else
can set it, the audit entry masks it, and an admin without one gets email only. See the POPIA
guide's cross-border section for the WhatsApp transfer.

Next to it, an optional display name (`PUT /me/name`, 1–60 characters, audited as
`user.name.update`). Other admins see it in "Changed since Sipho downloaded these…" and "Last
edited by Sipho at 09:12", and alerts greet the admin by its first word ("Hi Sipho"; without a
name, "Hi there"). The WhatsApp template `result_posts_changed_v1` opens the same way
("Hi {{1}},"); it is still pending Meta approval, so its text could change.

### 9. Shared slide edits

Hidden slides, headlines and highlights are stored on the server per tenant and weekend
(`RESULTPOSTEDITS#<from>`, `PUT /admin/result-posts/edits`), keyed by stable slide id, so every
admin and every tab sees the same posts and an edit survives a new result arriving. They
replaced the first version's per-tab `sessionStorage`.

- The GET returns them as `edits` (`overrides`, `updatedAt`, `updatedBy`, `rev`). The page
  shows "Last edited by <name> at <time>" under step 3 when there are any.
- **Optimistic, one write at a time** (`src/result-posts/sharedEdits.ts`): a change shows at
  once. Hide/Show saves straight away; typed text saves once typing pauses for 600 ms (or on
  Done). Each write sends the `rev` the page last saw, except the text still waiting when the
  page is closed: those PUTs go out together with `keepalive` on `pagehide`, without a `rev`,
  so the server merges each onto the latest edits (with one shared `rev`, only the first
  would land). Coming back from the back/forward cache (`pageshow` with `persisted`), the page
  refetches the posts and adopts their edits and `rev` before any new write goes out, so the
  keepalive PUTs it sent on leaving don't make its next write a false 409.
- **Conflicts:** a write over someone else's newer edit gets `409 rp-edit-conflict` with the
  current edits. The page adopts them, drops its unsaved changes and says "Someone else
  changed this slide just now — showing their version."
- Empty or automatic text is stored as "automatic" (no override), so a slide keeps following
  the data. A slide can't be given an empty highlight; the automatic one returns.
- **Orphans** (ids the current posts no longer have) are kept on the server and ignored by
  the page; they apply again if the slide returns.
- **Migration:** the first time a weekend loads, choices the old page left in
  `sessionStorage` are pushed to the server once (only when the server has none, orphans
  skipped), then the old key is removed.
- Scores, names and logs are still never editable.

### 10. Captions and the feed preview

Step 3 suggests a caption for the carousel (`buildCaptions` in
`packages/engine/src/resultPostCaptions.ts`, pure). It is built from the visible slides only,
with the shared edits and the template's hashtags (`hashtagsForTemplate`), and every sentence
restates something on the slides. It leaves out the union's name: the post goes out from the
union's own account, whose name a feed already shows above the caption, so it opens "Weekend
round-up, Sat 12 – Sun 13 Dec 🏏" rather than repeating the account name. The page shows it
read-only with "Copy caption" (the Clipboard API, falling back to selecting the text) and its
length against the 2,200-character limit. The detail view shows each slide's own caption with
Copy.

"Preview as a post" opens a phone-width mock-up of a generic social-feed post: the union's
avatar and name, the square carousel (pointer swipe, arrow buttons, ←/→, dots) and the caption
cut to two lines with "more". It uses the visible slides with the current edits, the shared
Modal (focus trap, Esc), and `aria-roledescription="carousel"`. It imitates no real
platform's brand.

### 11. The operator screen

Operators switch the feature on for a client from the platform console
(`src/platform-result-posts.tsx`) rather than with the runbook's curl steps: the
`features.resultPosts` flag, the template, and each league's points (with the optional bonus)
and category, all on `PUT /platform/tenants/:slug`. The save reads the client again and writes
the whole list back, so a stale tab can't undo a change made elsewhere.

## Consequences

- One source of truth for points: turning on a league's bonus changes the in-app tables and
  knockout seeding as well as the posts. That is intended, but it is a visible change for the
  union and has to be agreed first (see the runbook's open question on tie points).
- A corrected result needs no post editing: regenerate and download. Admins who already
  downloaded are told what changed.
- Rendering depends on the admin's browser. Chromium is covered by an e2e render check;
  WebKit needs the same check run on a machine with the WebKit browser installed.
- Each new client look is code (a template folder plus a pagination entry), reviewed like any
  other change. There is no template editor.
- Premier depends on the operator re-running the CSA import each weekend until Premier is
  scored live in Medicoach.
- The WhatsApp channel is inert until Meta approves the template.
- Shared edits mean one admin's hide or headline is every admin's. Concurrent edits are
  refused rather than merged, so a race costs a redo, never a silent overwrite.
- The results-posts reads (posts, alerts) give up after 20 s, and "Sync now" after 32 s (just
  past the sync Lambda's 30 s), with a plain "took too long" message, so a stalled request never
  leaves the page spinning. Other API calls have no client timeout: an abandoned write may still
  land, and a "try again" would send it twice. A write that does time out says it may still
  have gone through and asks for a refresh before trying again. The results-posts queries
  retry other failures once but never a timeout, so the message shows after about 20 s, not
  40 s.

### Not covered

- Other unions' templates (the registry is ready).
- Saved image history, posting straight to social media (the caption is copied by hand),
  alerts to people who didn't download, and club-rep access.
- Locking a weekend after its watch window (only the watching stops).
- The union's own Top Achievers artwork.

## Alternatives rejected

- **Render on the server (headless Chromium on Lambda) and store the PNGs.** Heavy to run in
  af-south-1, adds image storage with player names in it, and breaks ADR 0004.
- **Store the generated posts or images to detect changes.** A fingerprint of hashes detects
  the same changes without keeping player names.
- **Keep edits per tab in `sessionStorage`** (the first version). Two admins preparing the
  same weekend saw different posts, and an edit was lost with the tab.
- **Pull Medicoach Live directly for the posts** (as the standalone script did). Two data
  paths would disagree with the app; corrections made in Smart Club would be lost.
- **Bonus points only in the posts.** The posted logs would disagree with the in-app tables
  and with knockout seeding.
- **Let admins edit scores or logs on the slides.** Posts would drift from the official
  record; the fix belongs at the source.
- **One generic template with colour settings.** Each union's artwork differs in layout, not
  just colour; a per-tenant component is simpler than a layout language.
