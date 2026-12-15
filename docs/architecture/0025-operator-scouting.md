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
deleted. Files are capped at 12 MB, the same limit as the `dev:local` upload sink.

Upload is three steps: `POST …/files/presign` (300 s presigned PUT), the browser PUTs the
file, then `POST …/files` commits it. Reading is `GET …/files`: the manifest plus a 300 s
presigned GET per file.

### Settings per client

One item, `TENANT#<slug>#SCOUTCFG` / `SCOUTCFG`, edited on the data page:

| Field                     | What it does                                                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------------- |
| `franchise`               | One lowercase word naming the client's franchise in pro scorecards (`lions`). Unset = none.    |
| `unions`                  | Union names as they appear in results and WebSports exports (`Gauteng`).                       |
| `tierKeywords`            | Competition words that mark high-school and premier tiers.                                     |
| `schoolCompetitions`      | Words that mark one of the client's own leagues as school cricket.                             |
| `websportsMinLeagueGames` | League games a club or school needs in the results to count as the client's side (default 10). |

These replace what the standalone app hard-coded for the Lions: `FOCUS_BY_TENANT` in
`scouting-focus.ts` and the Gauteng competition names in `pathways.ts` (Johnny Waite, Gauteng
Cup High, Petrian, Enza). The generic tier rules stay built in.

### The browser computes everything

The API stores and serves. The browser parses the CSVs, maps the derived parts and runs the
analytics (ADR 0004). `ScoutingDataProvider` (`src/scouting/data.tsx`) loads every part, the
manifest, each file's text and the settings, keyed by slug, and hands the views
`ScoutingEvent[]`, `ProMatch[]` and `PathMatch[]`. The views read only from the provider,
never from the platform API module and never from bundled samples. ESLint enforces both: no
`../api` imports in `src/scouting/**`, and no `__fixtures__` imports outside tests.

Raw files rather than parsed JSON means a parser fix applies to every file already uploaded,
and the stored file is the original export.

### Scorecard-only data is shown as unknown, never zero

The synced scorecard has batting, bowling and fall of wickets. It has no dot balls, no
over-by-over record, no deliveries and no fielding team name. So derived matches carry
`detail: 'scorecard'`, bowlers' `dots: null` and an empty `perOver`. Dot-ball figures render
as "n/a — scorecard only". The worm, runs per over, phases and wagon wheels are hidden for
those matches, with the reason shown. Nothing is zero-filled.

Which side batted is matched to the fixture, not taken from the scorecard's batting team name
(the scorer's label can differ from the club's). The rule is in the top comment of
`src/scouting/from-platform.ts`. Matches where the side had to be guessed from innings order
are counted on the provenance bar.

### Every screen says whose data it is

A provenance bar on every area names the client, the number of synced scorecards and their
date range, the uploaded files and how many have ball-by-ball, and when it loaded. Anything
that failed to load is listed there. Partial data is never shown as complete.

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
- **Browser storage.** Watch lists, shortlists and pro tracking are per browser, under
  `smartclub.<slug>.*` keys in `localStorage`. They hold player names on operators' machines.
- **Tenant erasure** removes the manifest, the settings and every object under
  `<slug>/scouting/` (`eraseTenantData`).
- **Bundle size.** The scouting code is a separate lazy-loaded chunk (`React.lazy` on the
  route), so the main bundle does not grow for anyone who never opens it.
- **Audit.** Commit, delete and settings changes are audited as `scouting.file-upload`,
  `scouting.file-delete` and `scouting.settings-update` (operator visibility, ADR 0023).
  Presign is not audited (nothing is stored).
- **Load cost.** Every visit loads all of a client's scorecards and files into the browser.
  That is fine for a few hundred matches and a handful of files. A client with thousands of
  matches would need caching or server-side summaries.

## Alternatives considered

- **A DynamoDB item per match** (the `feature/pathways` model). A match with ball-by-ball is
  close to DynamoDB's 400 KB item limit (that branch capped items at 380 KB), and a parser fix
  would mean rewriting every item. Raw files in S3 have neither problem.
- **Parse on upload, store JSON.** Smaller reads, but the stored data would freeze whatever the
  parser did on the day, and the original export would be lost. Rejected for the same reasons
  as above.
- **A platform-wide match library** shared across clients. Rejected by the per-client
  requirement: one client's uploads must never be visible under another.
