# Scouting: Schools, Pathways and the client's own view

**Status:** operator-only, per client (December 2026). The design is
[ADR 0025](../architecture/0025-operator-scouting.md); how to run it for a client is the
[operator guide](../guides/scouting.md). This doc covers the method. The first version
(October 2026) was a standalone prototype with sample data; that model is gone.

## Read this first (two minutes)

**What it covers.** Two of the four Scouting areas, and how a client's own view works:

| Area                      | URL              | What it is                                                                                                                                                                                                                     |
| ------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Schools**               | `?view=schools`  | School cricket from the client's results, laid out like Player scouting (ladders, leaderboards, maps, teams, shortlist).                                                                                                       |
| **Pathways**              | `?view=pathways` | Milestones (the bar at each stage), **Players** (performance and participation by age bracket), **Route to professional** (where each player is, came from, and where the pipeline leaks), Improvers, and the pyramid beneath. |
| **The client's own view** | any              | Every area shows the client's own players, sides and franchise, as its Scouting settings define them.                                                                                                                          |

**To run it.** An operator opens `/platform/tenants/<slug>/scouting` for a client with the
`scouting` flag on. With no data it says "No scorecards or uploads for <client> yet" and links
to the data page. There is no sample data outside tests.

**To check it.** `npx vitest run src/scouting && npm run typecheck && npm run lint`.

**Files, in reading order.** All under `src/scouting/`.

| File                   | Role                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| `data.tsx`             | `ScoutingDataProvider`: loads the client's data and files; the dependency audit is its top comment.       |
| `from-platform.ts`     | Maps derived scorecards and fixtures, and parses uploaded files, into the shapes below. Pure.             |
| `scouting-focus.ts`    | The client's own view (`focusOf`, `focusEvents`, `focusPools`, `isOurFranchise`), from settings.          |
| `pathways.ts`          | Reads a results export; tiers, ages, formats, clubs; ladders, summaries, pipeline. Pure.                  |
| `milestones.ts`        | Stages, the bar at each stage, ratings within a stage, outliers, improvers. Pure.                         |
| `websports.ts`         | Reads a WebSports ball-by-ball export into the match shape. Pure.                                         |
| `scouting-build.ts`    | Builds a scouting event from scorecards or from a report's players. Pure.                                 |
| `results-scouting.tsx` | The Schools page and the pyramid page (one component, optional site lock).                                |
| `pathways-page.tsx`    | The Pathways page (Milestones · Players · Route to professional · Improvers · Pyramid).                   |
| `journeys.ts`          | Player journeys: tallies, bracket benchmarks, outliers, climbers, flow, funnel. Pure.                     |
| `journeys-page.tsx`    | The Players and Route to professional views.                                                              |
| `journeys-charts.tsx`  | Bracket ladder, participation, boom and bust, innings columns, flow, funnel, route strip.                 |
| `pathways-charts.tsx`  | Pyramid, heat grid, weekly columns, milestone ladder, stage strips, percentile track.                     |
| `notices.tsx`          | The provenance bar and the "no data", "needs a scouting report" and "needs player-journey records" notes. |
| `scouting-page.tsx`    | The area switch (Player scouting · Schools · Professional team · Pathways).                               |
| `__fixtures__/`        | Invented data for tests only. ESLint blocks imports from non-test files.                                  |

---

## The client's own view

`src/scouting/scouting-focus.ts`. The focus comes from the client's slug, its name and its
Scouting settings (`franchise`, `unions`). With a focus:

- **Player scouting** offers the client's events: one per series from its synced scorecards
  (union = the client's slug, so always its own), plus uploaded WebSports events. Scouting
  reports would add the client's club players as a report-style event; those can't be loaded
  yet. In a mixed event (a festival) the scorecards keep both sides but only the client's
  players are listed (`ourTeams`).
- **Professional team** shows only the franchise's squads (one word in the squad name, from
  the `franchise` setting). Other franchises' games still set the format averages. With no
  franchise set, no squad is the client's.
- **Pathways** rates only the client's players; the pyramid's professional apex counts the
  franchise's matches.
- **Schools** is the client's own results already.

`ScoutingEvent` carries two optional fields for this: `union` and `ourTeams` (codes of the
client's sides).

## Pathways → Milestones and Improvers

`src/scouting/milestones.ts`. No source has dates of birth, so a **stage is a level of cricket**:

| Stage                   | Source                                          | Note                                                                                    |
| ----------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------- |
| An age group (e.g. U13) | Age-group events (synced scorecards, WebSports) | Juniors qualify on half the senior sample.                                              |
| Senior club             | Club and university matches                     | A stage is drawn only with 8+ qualifying players.                                       |
| Scouted club            | A national scouting report (not loadable yet)   | Its selection: the top of club cricket, not all of it. Shows "needs a scouting report". |
| Professional            | The client's pro scorecard uploads              | Everyone in those games unless a focus narrows it.                                      |

Per stage, format and gender: the spread of each measure (10th–90th percentile, middle half,
median) and the **top-10% mark, the benchmark**; every player **rated within their own stage**
(100 = the stage median; √ of the two core indices, shrunk on small samples with the national
report's 30/60/120 and 24/48/96 balls); **outliers** (both core measures 15%+ above the stage);
the **benchmark players** (top 10%); **players seen at two stages**, by percentile within each
(age-group names are never matched to senior names); and **improvers**, franchise players rated
within each season, latest against the one before.

Raw numbers are not compared across stages: the opposition gets harder going up (franchise T20
batters strike more slowly than the report's club batters), so standing within a stage is what
carries to the next.

## Pathways → Players and Route to professional (player journeys)

The results export has teams and no players, so these two views run on a different input: **one
record per player, season by season, across every setting** they appear in (school, club,
representative weeks, the franchise). The rules and numbers are in `src/scouting/journeys.ts`.

**Players** (`?view=pathways&pw=players`). From the youngest age bracket (U9) to the franchise:

- the bar at each age bracket: every rated player's batting average (or economy) as a dot, the
  middle half as a box, the median, and the top-10% benchmark; click a dot to follow that player
  up the ladder;
- participation: median balls faced and bowled per player each season, per bracket;
- boom and bust: the share of innings under / over a mark that grows with the age group
  (`BANDS`);
- outliers (top tenth on average _and_ quicker than the middle on strike rate; for bowlers, top
  tenth on economy _and_ quicker than the middle to a wicket) and climbers (30+ percentile points
  higher at the next bracket they were rated in);
- a table of every player at every bracket (balls faced, average, median, strike rate, bust and
  boom share, a percentile rating, the eye) and a detail card for one player: the journey, each
  bracket, and every innings in order.

A rating is always the percentile among players at the **same age bracket, format and gender**
(50 = typical); raw numbers are never compared across brackets. Rated means 5+ innings, 60+ balls
faced and 3+ dismissals (batting), or 8+ overs in 4+ spells with a wicket (bowling); below that a
player is listed, not ranked (`MIN_BAT`, `MIN_BOWL`).

**Route to professional** (`?view=pathways&pw=route`). Where every player is in the system:

- who is playing this season, who was first seen this season, who was last seen earlier, and who
  has a gap season;
- the **watch list** (the eye, shared with Player scouting): for each watched player, the school or
  club they came from, games played in each setting, and a season-by-season strip (age group, and
  school / club / representative / franchise games);
- who comes in and who goes, season by season; the pipeline bracket by bracket, with the biggest
  drop-off marked (the step into the franchise is always narrow, so it isn't flagged);
- school scene against club scene: the share of each bracket's games played in each setting;
- how the franchise players got there (the order they first appeared in school, club and
  franchise cricket, median seasons and games before) and where players started (per school: seen,
  also in club cricket, reached the franchise);
- a table of everyone, filterable by status, school and name.

Only what the data says is shown: "left the data" means no games recorded since before the latest
season, which may mean they stopped or moved to cricket that isn't recorded. **Location is not in
yet.**

**School players in the Schools tab** (`?view=schools`). The same player data, school games only,
so Schools is about players first: the Overview has "School players to watch" (the school
cricketers who stand out at their age bracket, with the eye); Leaderboards opens on a player
leaderboard (school, age group, balls faced, average, median, rating; a school filter; click a
player for their journey and every innings) with the schools' own table behind a switch; a
school's card under Teams lists its players. A school player is rated only against school players
of the same age group. `schoolOnly` and `teamsOf` (`src/scouting/journeys.ts`) do the narrowing; the page
pieces are `PlayerPerformance({ scope: 'school' })`, `SchoolPlayersGlance` and `SchoolRoster` in
`src/scouting/journeys-page.tsx`. Until player-journey records can be loaded, these three
pieces show "needs player-journey records".

**The data.** One record per player, `JourneyPlayer` in `src/scouting/journeys.ts`:

```ts
{ id, name, gender: 'men' | 'women',
  rows: [{ season, setting: 'school'|'club'|'rep'|'pro', team, level, bracket: 'U9'…'Pro',
           format, games, bat: [{ r, b, out }], bowl: [{ b, r, w }] }] }
```

There is no way to load these records for a client yet, so the provider passes an empty list
and the Players and Route views say "needs player-journey records". Building them from the
client's scorecards (or an upload) is the open piece; see _Open points_. The tests run on
invented players in `src/scouting/__fixtures__/journeys-sample.ts`.

## Schools, and Pathways → Pyramid & leagues

`src/scouting/results-scouting.tsx`, laid out like Player scouting (Overview · Matches · Leaderboards ·
Performance map · Teams · Shortlist) with sides and institutions where that page has players.
One filter bar over everything (site, gender, tier, age, format, competition, dates, search,
practice games), kept in the URL.

- **Overview**: the pyramid (matches per tier, schools v clubs, the franchise above), a tier ×
  age heat grid, formats by tier, matches per week, a competition table; with a competition
  chosen, its ladder, a batting-v-bowling strength map and how its games are won.
- **Leaderboards**: sides or institutions on win %, net run rate, runs per over, runs conceded,
  average score, close games won; minimum-games control.
- **Performance map**: every side's scoring rate v runs conceded (100 = the selection's average);
  competitions by close finishes v ladder evenness.
- **Teams**: who fields the ladder (club × age rung), juniors v seniors, a card per institution.
- **Shortlist**: institutions followed across the season (per browser, like the watchlist).

## Data

Everything is one client's own data. Nothing is bundled into the build.

| Source                   | Format                                                               | Reader                             | Comes from                                   |
| ------------------------ | -------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------- |
| Fixtures and results     | The client's own series, fixtures and stored results                 | `pathMatchesFromFixtures`          | Derived (`/scouting/source?part=fixtures`)   |
| Synced scorecards        | Batting, bowling, fall of wickets (no dots, no overs)                | `eventsFromPlatform`               | Derived (`/scouting/source?part=scorecards`) |
| Union results export     | CSV, one row per match (Site, Competition, Division, teams, scores…) | `parseResults` (`pathways.ts`)     | Upload, kind `results`                       |
| WebSports ball by ball   | CSV of the Match Centre feed, one row per delivery                   | `parseWebSports`, `websportsEvent` | Upload, kind `websports`                     |
| Franchise scorecards     | "Scorecard CSV" and "Ball by Ball" exports                           | `match-import.ts`                  | Upload, kind `pro`                           |
| National scouting report | `ScoutPool`                                                          | `linesFromPool`                    | Not loadable yet                             |

Uploaded results come first; the client's own fixtures are added when the same game (same
date, same two sides) isn't already there (`mergePathMatches`). A derived fixture is a school
match when its series, league or division names contain one of the settings'
`schoolCompetitions` words; otherwise it is a club match.

Rules worth knowing in the results reader: Team 1 is the side batting first; tiers come from
competition and division names (`tierOf`: generic rules built in, plus the client's
`tierKeywords` for high-school and premier); age from "U13A" / "Under 13"; format from the
allotted overs, else the words, else the longer innings, else "not recorded" (about a quarter
of club games); clubs grouped by name with grade, age, side number, gender and season tokens
stripped (`clubName`, a heuristic, and the UI says so); a close finish is 10 runs or 2 wickets
or less.

WebSports: runs off the bat are separated from extras (the feed's `RunsOffBall` includes them);
dismissals and shot areas come from the description (six areas onto six of the wheel's eight
zones); a non-striker run out is recorded against the striker because the feed names only the
striker. Only the client's games are kept: a side is the client's when its club or school
played `websportsMinLeagueGames` (default 10) or more league games in the client's results,
uploaded or derived (`ownClubs`, `websportsEvent` in `from-platform.ts`). With no results to
tell sides apart, nothing is kept and the provenance bar says why.

## Tests

| File                                         | Covers                                                                                                    |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `src/scouting/pathways.test.ts`              | The results reader, tiers, ages, formats, club naming, ladders, summaries.                                |
| `src/scouting/milestones.test.ts`            | Lines from scorecards and pools, quantiles, ratings, outliers, benchmarks, improvers.                     |
| `src/scouting/websports.test.ts`             | Ball codes, extras, dismissals, zones, fall of wickets, results, keeping games.                           |
| `src/scouting/scouting-focus.test.ts`        | The client focus from settings; building events from scorecards and from a report.                        |
| `src/scouting/results-scouting.dom.test.tsx` | The six views, the filter bar, a ladder, leaderboards, a club card, the shortlist.                        |
| `src/scouting/pathways-page.dom.test.tsx`    | Milestones, Improvers, the pyramid underneath.                                                            |
| `src/scouting/journeys.test.ts`              | Tallies, bust/boom, journeys, ratings, outliers, climbers, flow, funnel, routes.                          |
| `src/scouting/journeys-page.dom.test.tsx`    | The Pathways tabs, Players (ladder, table, detail), Route (watch list, filters).                          |
| `src/scouting/from-platform.test.ts`         | Derived scorecards and fixtures: batting side matching, no zero-filled dots or overs, focus.              |
| `src/scouting/data.dom.test.tsx`             | Empty states naming the client, provenance, every page of every part, load errors, per-client watch list. |
| `src/scouting/pro-team-page.dom.test.tsx`    | Includes: only the franchise named in settings is the client's squad.                                     |

## Open points

1. **Player records for the lower stages.** The Players and Route views, and the Schools player
   pieces, need one record per player per season (the shape above). The results export has no
   player names. Building the records from the client's synced scorecards, or taking them as an
   upload, would turn these views on. Also still to do: players' **location**, and an
   automated, blind provisional-selection view on top of these ratings.
2. **Scouting reports.** The Scouted-club stage and the club players' report event need a
   `ScoutPool` upload.
3. **Girls and women** have only the professional stage: no girls' event or women's report yet.
4. **Shortlists and the watch list are shared per client** on the server (the client's
   `shortlist` and `watchlist` lists, ADR 0025); every operator working on the client sees the
   same lists.
