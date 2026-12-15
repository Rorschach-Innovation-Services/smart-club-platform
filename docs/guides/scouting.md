# Scouting and talent ID (operator guide)

Scouting gives a platform operator four dashboards for one client: **Player scouting**,
**Schools**, **Professional team** and **Pathways**. They are built from that client's own
data and nothing else. The design is in
[ADR 0025](../architecture/0025-operator-scouting.md). How the ratings, benchmarks and tiers
are worked out is in [`docs/scouting/`](../scouting/README.md).

## Who can see it

Platform operators only. It lives in the operator portal at
`/platform/tenants/<slug>/scouting`. Union admins and club reps never see it, and the API
refuses them (`403`) even if they guess the address.

You look at one client at a time. Nothing you upload for one client shows up under another.

## Turning it on for a client

1. `/platform` → the client → settings page.
2. Under **Features**, tick **Scouting & Talent ID** and save. It is off by default.
3. A **Scouting** card appears on the client's page. It opens the dashboards. The data page
   (uploads and settings, the **Data & settings** button) is at
   `/platform/tenants/<slug>/scouting/data`.

With the flag off, every scouting route answers `403` and nothing is shown. Turning it off
again hides the dashboards but keeps the client's files and settings.

## What the client's own data gives you

Without any uploads, Scouting reads what the platform already holds for the client:

| Data                                       | Used for                                                    |
| ------------------------------------------ | ----------------------------------------------------------- |
| Synced scorecards (Medicoach, CSA imports) | Player scouting: one event per series, the client's sides   |
| Fixtures and results                       | Schools and Pathways → Pyramid & leagues (one match a row)  |
| Clubs                                      | Telling the client's sides apart from opponents             |
| Register (active registrations)            | Professional team → Exits: where a player is registered now |
| Clearances                                 | Professional team → Exits: moves between clubs              |

Only the fields the dashboards need are sent: names, clubs, dates, scores. No ID numbers,
contact details or dates of birth.

A synced scorecard has batting, bowling and fall of wickets. It has no dot balls and no
over-by-over record. See [n/a — scorecard only](#na-scorecard-only).

## Uploads

On the data page, drop one or more CSVs. Each file is read in your browser first and you see
what it holds (matches, pairs, duplicates, problems) before anything is saved. Then it is
uploaded and committed.

| Upload                                   | What it is                                                                                                                                                                                                            |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Scorecard CSV** / **Ball-by-Ball CSV** | The franchise exports, one file per match. Upload both for a match and they are paired (same date, teams and gender, first-innings totals close). A scorecard alone works; ball-by-ball adds the over-by-over charts. |
| **Union results export**                 | One row per match: Site, Competition, Division, Match Type, Date, Team 1, Result and the scores. No player names. Places every school and club match on the pathway.                                                  |
| **WebSports CSV**                        | The WebSports Match Centre export, one row per delivery. Only games played by one of the client's sides are kept (see `websportsMinLeagueGames` below).                                                               |

The kind is detected from the file's columns, not its name.

## What each source feeds

| Source                         | Player scouting | Schools | Professional team | Pathways                                   |
| ------------------------------ | :-------------: | :-----: | :---------------: | ------------------------------------------ |
| Synced scorecards (derived)    |        ✓        |         |                   | Milestones (age-group and club stages)     |
| Fixtures and results (derived) |                 |    ✓    |                   | Pyramid & leagues                          |
| Register, clearances (derived) |                 |         |       Exits       |                                            |
| Scorecard / Ball-by-Ball CSVs  |                 |         |   ✓ (every tab)   | Milestones (professional stage), Improvers |
| Union results export           |                 |    ✓    |                   | Pyramid & leagues                          |
| WebSports CSV                  |        ✓        |         |                   | Milestones                                 |

Professional team needs the **franchise** setting as well as the pro uploads. Without it, no
squad counts as the client's and the tab says so.

## Settings

On the data page. They replace what used to be hard-coded for the Lions.

| Setting                            | What it does                                                                                                                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Franchise**                      | One lowercase word that names the client's franchise in pro scorecards, e.g. `lions` for "DP World Lions" and "DP World Lions Women". Other franchises' games still set the format averages.           |
| **Unions**                         | Union names as they appear in results and WebSports exports, e.g. `Gauteng`. Uploaded events from these unions count as the client's.                                                                  |
| **Tier keywords**                  | Competition words that mark a **high-school** or **premier** tier, matched as plain text (not case-sensitive) on competition and division. The general rules (U14–U19, 1st XI, premier…) are built in. |
| **School competition words**       | Words that mark one of the client's own leagues as school cricket, so its fixtures go under Schools instead of clubs.                                                                                  |
| **WebSports minimum league games** | A club or school counts as the client's side once it has this many league games in the client's results (default 10). Stops a touring side that played once from counting as the client's.             |

The franchise must be one lowercase word (letters, digits or hyphens, 2–31 characters,
starting with a letter). Unions take up to 20 names, each word list up to 30.

## What the screens tell you

Every area has a bar at the top: the client's name, how many synced scorecards (and their
date range), how many uploaded files (and how many have ball-by-ball), and when it loaded.
Anything that failed to load is listed in red. Treat the page as incomplete until it's gone.

### n/a — scorecard only {#na-scorecard-only}

Synced scorecards don't record dot balls or what happened in each over. Where a figure needs
them, it shows **n/a — scorecard only** instead of a number. The worm, runs per over, phases
and wagon wheels are hidden for those matches. Upload the ball-by-ball file to fill them in.
A zero always means zero, never "unknown".

### Needs a scouting report

Some views are built on a hand-written scouting report (a list of scouted players with their
league numbers). Scouting can't take those yet. Where one is needed, the view says
**needs a scouting report** and shows everything else:

- Player scouting → Shortlist profiles (the watch list still works);
- Pathways → Milestones, the Scouted-club stage;
- Professional team → Call-ups, the pool section (watch-list candidates still show);
- Professional team → Exits, sightings in a scouting pool.

### Needs player-journey records

Some views follow each player season by season across school, club, representative and
franchise cricket. There is no way to load those records yet, so these say **needs
player-journey records**:

- Pathways → Players and Route to professional;
- Schools → the player glance, player leaderboards and school roster.

## Deleting and replacing files

The data page lists every file with who uploaded it and when. **Delete** (after a confirm)
removes the stored file and its row. The dashboards reload without it.

To fix a file, delete it and upload the corrected one. Do the same when a player asks to be
erased and their name is in an uploaded file: erasing the player on the platform cannot reach
inside a CSV (see [POPIA](popia-compliance.md#scouting)).

## Limits

- **12 MB per file.** Split larger exports.
- **CSV only** (the name must end in `.csv`).
- **Duplicates.** A file with exactly the same bytes as one already uploaded for the client is
  refused, naming the existing file. The same match in two different files (two scorecard
  exports of one game) is shown as a duplicate in the preview and counted once.
- Watch lists, shortlists and pro tracking are kept in your browser, per client. They don't
  follow you to another machine and other operators don't see them.
