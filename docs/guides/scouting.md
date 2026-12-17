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
2. Under **Features**, set **Scouting & Talent ID** to **On** and save. It is off by default.
   Each flag there has three choices: **Default** (not set for this client, so the platform
   default applies, named as "Default (off)" or "Default (on)"), **On** and **Off**. Choosing
   **Default** and saving removes the flag from the client, so it follows the default again.
3. A **Scouting** card appears on the client's page. Its **Open scouting** button opens the
   dashboards. The **Data & settings** button above the dashboards opens the data page
   (settings and uploads) at `/platform/tenants/<slug>/scouting/data`. Its **Open scouting**
   button goes back to the dashboards. On both pages, **Client settings** goes back to the
   client's settings page.
4. Set the client up before uploading: see [Settings](#settings). With no franchise set, the
   data page opens with "Set up <client> first." above the settings.

With the flag off, every scouting route answers `403`. The scouting pages say
"Scouting is off for <client>." and offer **Open <client> settings**. Turning it off again
hides the dashboards but keeps the client's files and settings.

If a later check of the settings fails for another reason (a network blip, a server error)
after the page has loaded, the page stays up and says "Couldn’t refresh <client>’s scouting
settings — showing the ones loaded earlier." Only a `403`, a `404` (no such client) or a
failure before anything has loaded replaces the page with the message.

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

A synced scorecard has batting, bowling and fall of wickets. Cards from Medicoach's newer
format can also carry dot balls, runs per over and every delivery; older cards and CSA imports
don't. See [n/a — scorecard only](#na-scorecard-only).

## Uploads

On the data page, below the settings, in **Upload CSVs**, drop one or more CSVs on **Drop CSV files here** (or
**choose files**). Each file is read in your browser first and listed under **Files to
upload** before anything is saved:

- **Kind**: what the file was read as: "Professional · Scorecard", "Professional · Ball by
  ball", "Results" or "WebSports".
- **What's in it**: its matches or games, their date range and, when there are any, how many
  have ball by ball. A scorecard that looks cut short (an innings that stops before its overs
  without being bowled out, or a chase that stops short of its target) shows "This scorecard
  may be incomplete: …". That is a warning, not a refusal: check the export unless the game
  was shortened.
  For a franchise file, each match also gets one of these outcomes against the files already
  uploaded: **New match**, **Adds ball by ball**, **Adds the scorecard**, **Already uploaded**
  (with the file it came from), **Conflicts**, **Not recognised** or **Unreadable**.
- **Status**: **Ready**, or **Can’t upload** with the reason. Take a file off the list with
  **Remove**, or empty it with **Clear list**.

Nothing is saved until you choose **Upload N files**. Each file then shows **Preparing…**,
**Uploading…** and **Saving…**, and ends as **Uploaded** or with the reason it failed. When
it's done, "Uploaded N files — the dashboards now include them." shows beside the buttons.

A failed file shows **Failed — will retry** when trying again can help, and the button then
counts it: **Upload N files (M to retry)** sends it again with any new files. The reasons:

- "The upload link expired or the file changed — try again." (the file store refused the
  upload, usually because the link was older than five minutes);
- "The upload didn’t reach the server. Check your connection and try again.";
- "The file changed while it was being saved — upload it again." (the copy the server read
  was replaced before it was kept);
- "Another upload was saving at the same moment — try again." (the **Uploaded files** list is
  read again);
- "Something went wrong uploading this file — try again." (an unexpected error; it is
  reported to the platform team).

A file already uploaded under another name shows **Not uploaded** and "Already uploaded as
“<existing file>”." It is not retried.

A file is first sent to a holding area and only becomes the client's when it is saved. One
that is sent but never saved (the browser closed mid-upload) is removed within a day; it never
shows on the dashboards.

Files dropped while an upload is running are ignored, with "Uploading — drop more files once
this upload finishes." under the drop zone.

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
| Synced scorecards (derived)    |        ✓        |         | Franchise games ¹ | Milestones (age-group and club stages)     |
| Fixtures and results (derived) |                 |    ✓    |                   | Pyramid & leagues                          |
| Register, clearances (derived) |                 |         |       Exits       |                                            |
| Professional uploads           |                 |         |   ✓ (every tab)   | Milestones (professional stage), Improvers |
| Results uploads                |                 |    ✓    |                   | Pyramid & leagues                          |
| WebSports uploads              |        ✓        |         |                   | Milestones                                 |

¹ A synced scorecard where one side is the **Franchise** (as below) is also a professional
match; it is a women's game when its team names say women, ladies or girls (or "(W)", or end in
a bare "W"), or, when no team name says men, its
series, league or division says women and not also men ("Women's T20" is; "Men & Women Premier
League" isn't). Uploads read their team names the same way. It keeps what the card has: batting, bowling, fall of wickets, extras with
penalties, and dot balls, runs per over and every delivery when the card carries them. A card
without deliveries shows the over charts and dot figures as
[n/a — scorecard only](#na-scorecard-only), never zero. When the same game is synced and
uploaded (same date, gender and two sides, "DP World Lions" and "Central Gauteng Lions"
counting as the same side, and the same side batting first for about the same total), it shows
once: the copy with ball-by-ball, otherwise the upload. In Pathways → Milestones it counts
once, at the professional stage.

Professional team needs the **Franchise** setting. Its matches are the pro uploads plus the
client's synced franchise games, and the label above the squad says where they came from:
"Uploaded scorecards · 12 matches", "Synced scorecards · 8 matches", or for both "Scorecards ·
20 matches (8 synced, 12 uploaded)", followed by how many are ball by ball. A team counts as a
squad from 3 matches. Professional team tells you which case you are in:

- nothing at all and no franchise set: "No professional-team scorecards for <client> yet."
  and "Set <client>’s franchise to include synced matches…" with a **Set the franchise**
  button (it opens the data page at the settings);
- nothing at all with a franchise set: "No professional-team scorecards for <client> yet."
  and "Synced scorecards were checked too: none of the 40 has a side named “Lions”.";
- uploads but no franchise set: "Set <client>’s franchise first." with the teams the uploaded matches
  name ("The uploads name Hawks and Kestrels, but none is shown as <client>’s until…"; when
  no team has 3 matches yet it adds "A squad needs at least 3 matches.") and a **Set the
  franchise** button, which opens the data page at the settings with
  the **Franchise** field ready;
- the franchise has 1 or 2 matches: "“Lions” has 2 uploaded matches; a squad shows from 3."
  ("synced matches" when they are all synced; "2 matches (1 synced, 1 uploaded)" when mixed);
- no squad matches the franchise: "None of the squads in the uploaded scorecards is
  <client>’s franchise (“Lions”), and no synced scorecard has a side of that name."

## Settings

In the **Scouting settings** card, the first card on the data page; **Save settings** stores
them. They replace what used to be hard-coded for the Lions. Lists take one entry per line
(or comma-separated).

Under each field, "Found in your data:" lists names from the client's own data that the field
doesn't hold yet: for **Franchise**, the franchises in the uploaded pro scorecards ("Hawks"
for Highveld Hawks; click one to use it, or pick it from the field's dropdown); for the three
word lists, the competition and division names in the results uploads and the client's own
series (click **+ name** to add it as a line). Eight show at first; **Show all N** shows the
rest. While the data is still loading the field says "Looking for names in …". **Union names**
has nothing to suggest (no export has a union column), so type it as the files write it. The
data page reads only what the suggestions need (the uploaded pro and results files, the
client's fixtures and clubs), never the register, clearances or scorecards.

What you type stays while you work on the page: uploading or deleting a file, or coming back
to the browser tab, doesn't reset the form. "Scouting settings saved — the dashboards now use
them." shows beside **Save settings** once they are stored, and the form then shows what was
stored.

If another operator saved the client's settings after you opened the page, your save is
refused (nothing is written) and the card says "Someone else saved these settings while you
were editing. Reload to see theirs, then make your change again." What you typed stays on the
page until you choose **Reload**, which fills the form with their settings.

| Setting                             | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Franchise**                       | Franchise words as pro team names write them, whole words, any case. Sponsor or region words may come before the name; only gender words (Women, Men and the like) or "Cricket" may come after it: `Lions` is "DP World Lions", "Central Gauteng Lions", "Lions Women", "Lions (W)" and "Lions Men". A sides, academies, age groups and clubs are not the franchise: not "Lions A", "Lions Academy", "Lions U-19" or "Western Province Cricket Club" for `Western Province`. The squads, the counts on the page and the synced games all use this rule. Its synced games join Professional team. Empty: no pro squad or synced game is the client's. Other franchises' games set the format averages. |
| **Union names**                     | Union names as they appear in results and WebSports exports, e.g. `Gauteng`. Uploaded events from these unions count as the client's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **High-school competition words**   | Words in a competition or division name that mark top high-school cricket, matched as plain text (not case-sensitive). The general rules (U14–U19, 1st XI…) are built in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Premier league words**            | Words in a competition or division name that mark the top club league, matched the same way.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **School competition words**        | Words that mark one of the client's own leagues as school cricket, so its fixtures go under Schools instead of clubs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **WebSports: minimum league games** | A side counts as the client's in WebSports files once it has this many league games in the client's results (1–100, default 10). Stops a touring side that played once from counting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

The franchise is 2–60 letters, digits, spaces, hyphens, apostrophes or full stops, starting
with a letter or digit (e.g. “Lions” or “Western Province”). Union names take up to 20
entries, each word list up to 30.

A game that is both uploaded and synced shows once when the date, gender and both sides match
and the first innings is by the same side with totals within 6 runs. The franchise matches
under any sponsor name, and a club named like it ("Hawks CC" for the Hawks) is never the
franchise. When both copies have the franchise as a side, the opponent matches by its own word,
with or without a sponsor or a trailing "CC", "Club" or "Cricket Club": "DP World Lions v Six
Gun Grill Titans" and "Lions v Titans" on the same day are one game, and so are "Titans Cricket
Club" and "Titans", or "Kestrels" and "Kestrels CC". An A side, academy or age group stays
another side ("Titans A" is not the Titans). A synced card corrected by more than 6 runs after
the upload shows as a second game: re-upload the corrected scorecard or delete the stale one.

That loose opponent match reads the opponent's own name word, so "Eastern Storm" and "Western
Storm" both read as "Storm". It is only used when everything else agrees: the same date and
gender, the franchise as a side in both copies, the same side batting first, and first-innings
totals within 6 runs. When either copy has no innings, the opponent has to match by its whole
name (gender and trailing club words aside), so "Lions v Eastern Storm" never pairs with "Lions v
Western Storm", and "Six Gun Grill Titans" doesn't pair with "Titans" on a card without innings.

## What the screens tell you

Every area has a bar at the top: the client's name, how many synced scorecards (with their
date range, and "scorecard detail" when none has every delivery or "N with ball-by-ball" when
some do), how many uploaded files (and how many have ball-by-ball) and when it loaded.
**Show files (N)** lists the uploaded file names; **Hide files** folds them away. Anything
that failed to load is listed in red under "Incomplete — some data didn’t load:". Treat the
page as incomplete until it's gone. Something that loaded earlier and only failed to refresh
is a note instead ("… couldn’t be refreshed (<reason>) — showing what was loaded earlier."):
the data shown is whole, just not re-read. Notes also say when synced scorecards were left
out: "N synced scorecards had no fixture to place them and are left out." or "N synced
scorecards had no innings recorded and are left out." (neither counts towards the date range).

The client's data is read when the page opens and after an upload or delete, not every time
you come back to the browser tab; the shared lists and settings are re-read then.

A link to a Player scouting competition the client's data doesn't have (an old link) opens
the first competition with "The competition in this link isn’t in <client>’s data — showing
<competition> instead."

Each area's tab shows a count of the client's matches it reads: Player scouting the matches
in its competitions, Schools the school matches, Professional team the franchise's matches,
Pathways everything across the stages. A tab with nothing shows a grey 0; hover a count for
what it counts. If Player scouting has no competitions but other areas have data, it says "No
synced scorecards or WebSports uploads for <client> yet. The counts on the tabs above show
where <client>’s data is."

With nothing at all for the client, each area shows a card headed "No scorecards or uploads
for <client> yet", one line on what feeds each area, and an **Add data** button that opens the
data page.

### Shared lists

The watch list (Player scouting), the shortlist of clubs and schools (Schools, Pathways →
Pyramid & leagues) and tracking in Professional team → Call-ups are the client's, shared by
every operator working on it. Anyone's change shows for everyone on their next load. A change
shows at once; if the server refuses it, it is undone (back to what the server last
confirmed) and the page says, for example, "Couldn’t save “<name>” to the shared watch list —
<reason>. The change was undone; try again." (**Dismiss** clears it). When going back to what
the server holds changes nothing on screen (removing someone the server never had listed),
the message ends "The list shows what was last saved." instead. If an earlier click on
the same entry fails while a later one is on show, nothing is undone and the page says "A
change to “<name>” couldn’t be saved — the lists will reload."; they are read again once
every change has settled. When another operator changed the same entry at the same
moment, the reason is "another operator changed it at the same time", and the lists are read
again. Several clicks on one entry (add, then remove) reach the server in the order you made
them. A list holds up to 2,000 entries. Nothing is kept in your browser.

While the lists are loading, or if they couldn't be loaded, the **Watch**, **☆ Shortlist** and
**+ Track** buttons are off (hover one for why), so a change can't replace a list you haven't
seen. A failed load says "Shared lists (watch list, shortlist, tracking) couldn’t be loaded:
<reason> Until they load, the watch list, shortlist and tracking can’t be changed." with
**Retry**. Once the lists have loaded, a later read that fails doesn't turn them off: the lists
you have stay on show and usable, with a note, "Couldn’t refresh the shared lists (<reason>) —
showing what was loaded earlier.", and **Retry**.

### Players moving clubs

In Professional team → Exits, a player whose clearance to another club is still open shows as
"moving to <club> (clearance pending)", with a **Moving** count beside the others. They count
as neither gone nor staying until the clearance is decided.

### Export and print

**Export to Excel** downloads what the view shows as a workbook named
"<client> – <view> – YYYY-MM-DD.xlsx":

- Player scouting → Shortlist: the watch list (with who added each player, and when) and the
  selection shortlist;
- Player scouting → Leaderboards: every leaderboard, one sheet each, for the team chosen;
- Professional team (beside the format and season filters): the squad leaderboard, Call-ups
  and Exits for the squad, format and season shown;
- Schools → Shortlist and Pathways → Pyramid & leagues → Shortlist: the shortlisted clubs and
  schools.

Every workbook opens on an **About** sheet: the client, the data sources (the bar's line),
when and by whom it was exported, and "Confidential — selection use".

**Print / Save as PDF** (top right of the dashboards) prints the page alone, without the
navigation, tabs or buttons. Every page carries the client, the data sources and the date at
the top and "Confidential — selection use" at the foot. Choose "Save as PDF" in the print
dialog for a file.

An exported or printed file leaves the platform: keep it to the people selecting, and delete
it when a player asks to be erased (see [POPIA](popia-compliance.md#scouting)).

### n/a — scorecard only {#na-scorecard-only}

Older synced scorecards don't record dot balls or what happened in each over. Where a figure
needs them, it shows **n/a — scorecard only** instead of a number. The worm, runs per over,
phases and wagon wheels are hidden for those matches. Cards in Medicoach's newer format fill
in whatever they carry (dot balls, runs per over, every delivery); for professional matches,
upload the ball-by-ball file (a synced franchise game with every delivery needs none). A zero always means zero, never "unknown". A very long card is
stored without its deliveries (over 350 KB), keeping its dot balls and runs per over.

The overs allotted come from the fixture. When it doesn't record them, the match shows
"n/a" in the **Ovs** column and "<faced> overs (allotment n/a)" under each side's score, and
the phases (powerplay, middle, death) are not shown, with "n/a — the overs allotted aren’t
recorded for this match": they are cut from the allotment, which is never guessed from the
format.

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

The **Uploaded files** card on the data page lists every file: its name, kind
("Professional · Scorecard", "Professional · Ball by ball", "Results" or "WebSports"), what it
holds, and when and by whom it was uploaded. **Delete** asks "Delete this file?": **Yes, delete**
removes the stored file and its row, **Keep** cancels. The dashboards reload without it. If
the stored file couldn't be removed, the row stays and the card says "Couldn’t delete <name>
— try again."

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
- Shared lists hold up to 2,000 entries each, per client.
