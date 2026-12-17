# CSA Premier import (scorecards + results)

KZNCU T20 Premier Men and Women are scored on the CSA site (cricketpvcms.co.za), not in
medicoach, so their scorecards and results reach Smart Club only through
`packages/api/scripts/import-csa-scorecards.ts`. Run it once per Premier weekend, from the
scraped workbook (Matches / Innings / Batting / Bowling sheets).

For each workbook match it finds the one Premier fixture on that date between those two
teams and stores:

- **The scorecard** (FIXSCORECARD, `medicoachMatchId: csa-<match id>`, `terminal: true`). The
  captain's report shows it and asks the captain to confirm it.
- **The result** (FIXRESULT, `resultSource: 'import'`). Scores use the medicoach display
  format (`194/4 (20)`, all out `131/10 (16.1)`, the CSA `8.6` overs written as `9`) and sit
  on the fixture's own home and away sides. With a result stored, the fixture reads as played
  in Fixtures, the standings, the competition tables and the results posts.

## What the import never does

It stores results directly, never through the sync's `onResultStored` hook. So it opens no
captain's report, writes no REPORTOPEN# marker and sends no notice. Premier reports open the
usual way (match-day opener / Monday 18:00 fallback). An imported result also starts
unconfirmed: the office confirms it in Fixtures like any other.

One consequence is guarded: once a result is stored, a deferred league's Monday 18:00
fallback no longer opens that fixture's card-less reports. So a fixture with **no report open
yet** is skipped before that time (`FIXRESULT: SKIPPED — no captain's report is open yet`).
Re-run after Monday 18:00 SAST to store it.

Results posts: a `--confirm` run that changes a card or a result flags every still-watched
results-posts download covering that date (`results posts for the weekend of <date>: flagged
for the next sync's change check`). The next 15-minute medicoach cron re-checks those
weekends and alerts the admins who downloaded them, with the usual quiet hours and throttle.
A re-run that changes nothing flags nothing.

## Overwrite rules

| Stored result                                 | What the import does                                                                   |
| --------------------------------------------- | -------------------------------------------------------------------------------------- |
| none, or a cleared one                        | stores the CSA result                                                                  |
| an earlier `import` result, same content      | nothing: `recordedAt` and any office confirmation stay                                 |
| an earlier `import` result, different content | replaces it (new `recordedAt`, so a confirmation shows "changed since confirmed")      |
| a medicoach `live` / `manual` result          | **keeps it** (`FIXRESULT: KEPT …`) unless the CSA match id is in `--overwrite-results` |

Use `--overwrite-results=<csa match id>,…` when medicoach holds the wrong result for a Premier
fixture. For example, the 18 Oct Premier copy of the Vets Premier Rhythm DHSOB v Chatsworth
Sporting match (90/2 v 87) sits where the real Premier result belongs (Chatsworth Sporting
194/4 beat DHSOB 77). An unknown or unmatched id is a hard stop: exit 1, nothing written. If
medicoach later records a newer change for that fixture, the normal sync replaces the import
again. Re-run with the flag if that happens.

## Run it

Dry run first (the default). It writes only a JSON backup next to `packages/api`
(`csa-scorecards-backup-<tenant>-*.json`, which now also holds each fixture's stored result) and
prints a `FIXRESULT:` line per match: `store`, `update`, `OVERWRITE live result with`,
`unchanged`, `KEPT …` or `SKIPPED — <reason>`.

```bash
npx sst shell --stage prod -- npx tsx packages/api/scripts/import-csa-scorecards.ts \
  --stage=prod --file="<workbook>.xlsx" --date=<YYYY-MM-DD>
```

Fix any "no candidate fixture" error with a `TEAM_ALIASES` entry in the script. Check each
`KEPT` line and decide whether the medicoach result is wrong. Then:

```bash
npx sst shell --stage prod -- npx tsx packages/api/scripts/import-csa-scorecards.ts \
  --stage=prod --file="<workbook>.xlsx" --date=<YYYY-MM-DD> \
  [--overwrite-results=<csa match id>,…] [--fill-summaries] --confirm
```

The summary line ends `results=<n>`. Re-running is safe: unchanged cards and results are not
rewritten.

## Re-run for 17–18 Oct 2026 and later Premier weekends

The 17–18 Oct import ran before results were written, so those Premier fixtures still show as
unplayed. Re-run it for each Premier date in the workbook:

1. Dry run `--date=2026-10-18` (and `--date=2026-10-17` if the workbook has Premier matches
   that day). Expect `store` for most fixtures and a `KEPT live result` line for Rhythm DHSOB v
   Chatsworth Sporting (the mislinked medicoach duplicate).
2. Confirm with `--overwrite-results=<that match's CSA id>`. Do not repeat `--fill-summaries`,
   since reports already carry their summaries.
3. Spot-check Fixtures and the Premier tables. Chatsworth Sporting should show 194/4 beating
   DHSOB 77 by 117 runs.

Run the same two steps for every later Premier weekend, once the CSA workbook for it is
scraped.
