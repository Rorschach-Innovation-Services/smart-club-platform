# Backups, recovery and laptop data snapshots (ADR 0029)

Background: [ADR 0029](../architecture/0029-browser-headers-cors-and-backups.md) (security plan
Task 7.2). Three layers protect prod data:

| Layer                       | Covers            | Window                 | Where                                   |
| --------------------------- | ----------------- | ---------------------- | --------------------------------------- |
| DynamoDB PITR               | `Data` table      | 35 days, to the second | the table itself (same account)         |
| S3 versioning + lifecycle   | `Uploads` bucket  | 30 days per version    | the bucket itself                       |
| AWS Backup, daily 01:00 UTC | table + `Uploads` | 35 days per point      | vault `smart-club-prod` (no Vault Lock) |

The windows stack for erased data: a recovery point can hold a version that was already
noncurrent, so an erased file can survive about 65 days in total (30 + 35). See the POPIA
register in `docs/guides/popia-compliance.md`.

The table also has deletion protection on prod: `DeleteTable` fails until it is switched off.

## Before the first prod deploy

AWS Backup must be allowed to protect DynamoDB and S3 in af-south-1:

```
aws backup describe-region-settings --region af-south-1 --profile medicoach
```

`ResourceTypeOptInPreference` must show `"DynamoDB": true` and `"S3": true`. If not, switch them
on in the AWS Backup console (Settings, Service opt-in). This is account-wide: Medicoach shares
the account, and turning a type on only allows plans to use it.

## Restores

- **Table, to a point in time** (preferred for "something changed rows in the last 35 days"):
  restore to a NEW table (`aws dynamodb restore-table-to-point-in-time`), compare, then copy back
  the rows you need. Never restore over the live table.
- **Table or bucket, from AWS Backup** (the table or bucket is gone, or PITR is older than the
  damage): AWS Backup console, vault `smart-club-prod`, pick the recovery point, restore to a new
  table or bucket.
- **One file in Uploads:** list its versions (`aws s3api list-object-versions --prefix <key>`) and
  copy the version you want back over the key.
- **Getting the restored data back into service.** A restore always lands in a NEW table or
  bucket, with a new name, outside the SST/Pulumi state. The Lambdas keep using the stage's own
  `Data` table and `Uploads` bucket (their names come from the SST resources), so never point them
  at the copy. Instead copy what you need back into the live resource:
  - **Table:** copy the needed items from the restored table into the live `Data` table (a
    reviewed script: Query by the affected partitions, BatchWrite into the live table; no Scan of
    the live table). If the live table itself was deleted, deploy first (`sst deploy --stage prod`
    recreates an empty `Data` table with its TTL, PITR and deletion protection), then copy every
    item across.
  - **Bucket:** `aws s3 sync s3://<restored-bucket> s3://<live Uploads bucket>` for the affected
    prefixes. If the live bucket was deleted, deploy first so SST recreates it with its
    versioning, lifecycle and CORS, then sync.
  - Copying into the SST-managed resources keeps their settings. A restored copy has none of them
    (TTL, PITR, deletion protection, versioning, lifecycle rules, CORS), so if it must ever serve
    traffic directly, re-apply each one by hand first. Delete the restored copy once the data is
    back.
- **After any restore, re-apply erasure.** A restore brings back anyone erased since the recovery
  point. Re-run the erasure for every person and tenant erased after that time before the restored
  data serves traffic. (There is no erasure ledger yet; until there is, the audit trail, ADR 0023,
  is the list.)

## Laptop data snapshots

Import and fix-up scripts write prod snapshots (club, player and contact data) as JSON into
`packages/api/` and, for fixture backups, the repo root; cohort exports write `.xlsx` there.
They are gitignored (see the blanket rule at the end of `.gitignore`), but they still sit
unencrypted on the laptop and in its backups. As of 2026-12-20 the main checkout held 76 such JSON
files and one `.xlsx` under `packages/api/`, and four fixture backups at the root.

Owner steps (no one else runs these; nothing here reads the files' contents):

1. **Create an encrypted home for them** in the prod account, once:
   a private bucket or a prefix in an existing private bucket, Block Public Access on,
   SSE-KMS, versioning on, and access for the owner's role only. Do not use `Uploads` (the API
   can read it) or `TutorialAssets` (public).
2. **Move them.** From the main checkout:

   ```
   cd packages/api
   ls *.json *.xlsx | grep -vE '^(package|package-lock|tsconfig|tsconfig\.seed)\.json$' > /tmp/sc-snapshots.txt
   while read f; do aws s3 cp "$f" "s3://<bucket>/smart-club/laptop-snapshots/$(date +%Y-%m-%d)/$f" --sse aws:kms --profile medicoach; done < /tmp/sc-snapshots.txt
   ```

   Repeat at the repo root for `*-backup-*.json` and `*.xlsx` (not `public/roster-template.xlsx`,
   which is a blank template and tracked).

3. **Check the copy** (`aws s3 ls --recursive` shows the same count and sizes).
4. **Purge the local copies:** delete the listed files, empty the Trash, and check that no other
   clone or worktree holds copies (`ls` in each). Time Machine or other laptop backups keep old
   copies until they age out; note the date.
5. **Decide retention** for the moved snapshots (they are revert material for one-off imports;
   most are useless after a few weeks) and set a lifecycle rule on the prefix.
6. **From now on,** run `--confirm` scripts from a directory that is not synced or backed up, and
   move each snapshot the same day.
