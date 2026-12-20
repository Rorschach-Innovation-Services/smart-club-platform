# Backups, recovery and laptop data snapshots (ADR 0029)

Background: [ADR 0029](../architecture/0029-browser-headers-cors-and-backups.md) (security plan
Task 7.2). Three layers protect prod data:

| Layer                       | Covers            | Window                 | Where                                   |
| --------------------------- | ----------------- | ---------------------- | --------------------------------------- |
| DynamoDB PITR               | `Data` table      | 35 days, to the second | the table itself (same account)         |
| S3 versioning + lifecycle   | `Uploads` bucket  | 30 days per version    | the bucket itself                       |
| AWS Backup, daily 01:00 UTC | table + `Uploads` | 35 days                | vault `smart-club-prod` (no Vault Lock) |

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
