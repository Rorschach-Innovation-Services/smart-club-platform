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
3. A **Scouting** card appears on the client's page. Its **Open scouting** button opens the
   dashboards. The **Data & settings** button above the dashboards opens the data page
   (uploads and settings) at `/platform/tenants/<slug>/scouting/data`. Its **Open Scouting**
   button goes back to the dashboards.

With the flag off, every scouting route answers `403`. The scouting pages say
"Scouting is off for <client>." and offer **Open <client> settings**. Turning it off again
hides the dashboards but keeps the client's files and settings.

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

On the data page, in **Upload CSVs**, drop one or more CSVs on **Drop CSV files here** (or
**choose files**). Each file is read in your browser first and listed under **Files to
upload** before anything is saved:

- **Kind**: what the file was read as, e.g. "Professional · Scorecard".
- **What's in it**: its matches or games, their date range and how many have ball by ball.
  For a franchise file, each match also gets one of these outcomes against the files already
  uploaded: **New match**, **Adds ball by ball**, **Adds the scorecard**, **Already uploaded**
  (with the file it came from), **Conflicts**, **Not recognised** or **Unreadable**.
- **Status**: **Ready**, or **Can’t upload** with the reason. Take a file off the list with
  **Remove**, or empty it with **Clear list**.

Nothing is saved until you choose **Upload N files**. Each file then shows **Preparing…**,
**Uploading…** and **Saving…**, and ends as **Uploaded** or **Not uploaded** with the reason.

| Kind                                        | What it is                                                                                                                                                                                                            |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Professional** (Scorecard / Ball by ball) | The franchise exports, one file per match. Upload both for a match and they are paired (same date, teams and gender, first-innings totals close). A scorecard alone works; ball by ball adds the over-by-over charts. |
| **Results**                                 | The union's results export, one row per match: Site, Competition, Division, Match Type, Date, Team 1, Result and the scores. No player names. Places every school and club match on the pathway.                      |
| **WebSports**                               | The WebSports Match Centre ball-by-ball export, one row per delivery. Only games played by one of the client's sides are kept (see **WebSports: minimum league games** below).                                        |

The kind is detected from the file's columns, not its name. A file that is none of these is
refused with "Not a recognised export: …".

## What each source feeds

| Source                         | Player scouting | Schools | Professional team | Pathways                                   |
| ------------------------------ | :-------------: | :-----: | :---------------: | ------------------------------------------ |
| Synced scorecards (derived)    |        ✓        |         |                   | Milestones (age-group and club stages)     |
| Fixtures and results (derived) |                 |    ✓    |                   | Pyramid & leagues                          |
| Register, clearances (derived) |                 |         |       Exits       |                                            |
| Professional uploads           |                 |         |   ✓ (every tab)   | Milestones (professional stage), Improvers |
| Results uploads                |                 |    ✓    |                   | Pyramid & leagues                          |
| WebSports uploads              |        ✓        |         |                   | Milestones                                 |

Professional team needs the **Franchise word** setting as well as the pro uploads. A team
counts as a squad from 3 uploaded matches. Professional team tells you which case you are in:

- no franchise word set: "No franchise is set for <client>, so none of the N squads in the
  uploaded scorecards is shown as theirs. Set the franchise word in the Scouting settings."
- the franchise has 1 or 2 uploaded matches: "“lions” has 2 uploaded matches; a squad shows
  from 3."
- no squad matches the franchise word: "None of the squads in the uploaded scorecards is
  <client>'s franchise (“lions”)."

## Settings

In the **Scouting settings** card on the data page; **Save settings** stores them. They
replace what used to be hard-coded for the Lions. Lists take one entry per line (or
comma-separated).

| Setting                             | What it does                                                                                                                                                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Franchise word**                  | One lowercase word that names the client's franchise in pro scorecards, e.g. `lions` for "DP World Lions" and "DP World Lions Women". Empty: no pro squad is the client's. Other franchises' games still set the format averages. |
| **Union names**                     | Union names as they appear in results and WebSports exports, e.g. `Gauteng`. Uploaded events from these unions count as the client's.                                                                                             |
| **High-school competition words**   | Words in a competition or division name that mark top high-school cricket, matched as plain text (not case-sensitive). The general rules (U14–U19, 1st XI…) are built in.                                                         |
| **Premier league words**            | Words in a competition or division name that mark the top club league, matched the same way.                                                                                                                                      |
| **School competition words**        | Words that mark one of the client's own leagues as school cricket, so its fixtures go under Schools instead of clubs.                                                                                                             |
| **WebSports: minimum league games** | A side counts as the client's in WebSports files once it has this many league games in the client's results (1–100, default 10). Stops a touring side that played once from counting.                                             |

The franchise word must be one lowercase word: letters, digits or hyphens, 2–31 characters,
starting with a letter. Union names take up to 20 entries, each word list up to 30.

## What the screens tell you

Every area has a bar at the top: the client's name, how many synced scorecards (and their
date range), how many uploaded files (and how many have ball-by-ball), when it loaded, and
the uploaded file names. Anything that failed to load is listed in red under
"Incomplete — some data didn’t load:". Treat the page as incomplete until it's gone.

With nothing at all for the client, each area says "No scorecards or uploads for <client>
yet." with an **Add data** button that opens the data page.

### n/a — scorecard only {#na-scorecard-only}

Synced scorecards don't record dot balls or what happened in each over. Where a figure needs
them, it shows **n/a — scorecard only** instead of a number. The worm, runs per over, phases
and wagon wheels are hidden for those matches. Upload the ball-by-ball file to fill them in.
A zero always means zero, never "unknown".

### Needs a scouting report

Some views are built on a hand-written scouting report (a list of scouted players with their
league numbers). Scouting can't take those yet. Where one is needed, the view says it
"needs a scouting report — none is loaded" and shows everything else:

- Player scouting → Shortlist: "The selection shortlist needs a scouting report" (the watch
  list still works);
- Pathways → Milestones: "The Scouted-club stage needs a scouting report";
- Professional team → Call-ups: "The scouting-pool part of Call-ups needs a scouting report"
  (watch-list candidates still show);
- Professional team → Exits: "Scouting-pool sightings need a scouting report".

### Needs player-journey records

Some views follow each player season by season across school, club, representative and
franchise cricket. There is no way to load those records yet, so these say "Needs
player-journey records — not yet supported for <client>.":

- Pathways → Players and Route to professional;
- Schools → School players at a glance, School player leaderboards and The school's players.

## Deleting and replacing files

The **Uploaded files** card on the data page lists every file: its name, kind, what it holds,
and when and by whom it was uploaded. **Delete** asks "Delete this file?": **Yes, delete**
removes the stored file and its row, **Keep** cancels. The dashboards reload without it.

To fix a file, delete it and upload the corrected one. Do the same when a player asks to be
erased and their name is in an uploaded file: erasing the player on the platform cannot reach
inside a CSV (see [POPIA](popia-compliance.md#scouting)).

## Limits

- **12 MB per file.** Split larger exports. A bigger file shows "The file is N MB — the limit
  is 12 MB per file." in the preview and can't be uploaded.
- **CSV only** (the name must end in `.csv`): "Only .csv exports can be uploaded."
- **Duplicates.** A file with exactly the same bytes as one already uploaded for the client is
  refused at upload: it shows **Not uploaded** and "Already uploaded as “<existing file>”."
  The same match in two different files (two scorecard exports of one game) shows as
  **Already uploaded** in the preview and is counted once.
- Watch lists, shortlists and pro tracking are kept in your browser, per client. They don't
  follow you to another machine and other operators don't see them.
