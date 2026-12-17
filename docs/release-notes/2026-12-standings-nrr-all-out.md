# Net run rate now counts games where a side was bowled out

Branch `fix/standings-nrr-all-out`. Also the PR description.

## What changed

Medicoach writes an all-out innings as `178 all out (19.2)`. Smart club's score reader didn't
recognise that wording, so every game with a bowled-out side was left out of net run rate (NRR)
without any warning. Points, wins and form were unaffected, because they come from the winner,
not the scores.

The reader now accepts `N all out`, with or without overs, and treats `N/10` as all out too. A
bowled-out side is charged its full overs quota, which is the standard rule. The quota is the
series' overs per side. Neither the fixture nor medicoach's result records a per-game quota, so a
rain-shortened game is charged the series' overs as well. If the series has no overs set, the side
is charged the overs it actually faced.

## What users will see

- **League tables can reorder.** NRR is the first tiebreak after points. Teams level on points
  can swap places once their bowled-out games count. Each table's NRR figures change wherever a
  team played such a game.
- **Knockout seeding follows the tables.** `advanceCompetition` fills a knockout from the same
  group rows (`seriesTable`). A competition whose group order changes gets the new order the next
  time its knockout is filled. A knockout that is already filled is not refilled by this change.
- The web app's tables (`src/competitions.ts`) and the API's (`packages/api/src/competitions.ts`)
  both use the engine's `computeStandings`, so they change together.

## Checking a stage before deploying

`packages/api/scripts/standings-nrr-diff.ts` is read-only. It computes every series table of a
tenant (or of every tenant) with the old and new score reader and prints each team whose NRR or
position changes:

```
sst shell --stage <stage> -- npx tsx packages/api/scripts/standings-nrr-diff.ts --stage=<stage> [--tenant=<id>]
```

Run it against prod before the deploy and look at every `ORDER CHANGES` line. Each one is a table,
and maybe a knockout seeding, that will look different after the deploy.
