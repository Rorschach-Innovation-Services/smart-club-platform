# Canary players

Canary players are decoy player rows that no legitimate flow ever looks up. They sit in a decoy
tenant that no real member uses. When a registration lookup, a clearance lookup or a chair
roster parse (in any tenant) resolves a canary's identity, or a roster read of the decoy tenant
reaches one, the API raises `CanaryTouched`. That is an EMF metric with an alarm, a Sentry
`fatal` and one log line. Inside the decoy tenant, the roster screens, exports, the Medicoach
push and every message send leave canaries out, and fail closed when the config cannot be read.

Code: `packages/api/src/canary.ts`. Seeding CLI: `packages/api/scripts/seed-canaries.ts`.

## Decisions (owner, December 2026)

1. **A decoy tenant only.** No canary is ever seeded into a real tenant's club. In a real club
   a canary would alarm on every Players view, and real admins would see one more "person" and
   act on it. The config row lists the decoy tenants (`decoyTenants`). Exclusion and the
   roster-read alarm apply **only** there. In a real tenant nothing is ever filtered out.
2. **Keys are stored as HMAC tags under a secret, never in plain text.** The config row
   (`PLATFORM#CANARY` / `CONFIG`) holds `keyTags`: HMAC-SHA256 of each canary's natural key
   under the `CanaryKeySecret` SST secret (domain-separated, `smart-club-canary-v1`). A plain
   hash is not enough, because a natural key is itself derived from an ID number anyone can
   hash. Someone who can read the table cannot tell from the config which rows are canaries.
3. **Decoy ID numbers look exactly like a junior citizen's.** The format is YYMMDD from a real
   date of birth (ages 12 to 17), then a uniformly drawn 4-digit sequence (the gender block
   follows from it), citizenship `0`, `8`, and a valid Luhn digit. No digit gives a decoy away.
   An earlier design used citizenship digits 3 to 9, which Home Affairs never issues. That was
   guaranteed unissued, but anyone who knew the rule could spot and skip the decoys.

## Why a decoy cannot hurt a real person

A plausible number can, by chance, be one that Home Affairs has issued to a real person. No
format can be both guaranteed unissued and undetectable, so the design keeps a collision
harmless instead:

- **Seed time:** the CLI refuses any drawn number that a player row on the stage already holds,
  in any tenant and any club. It draws again, up to 25 times. It checks again after the
  activation wait, and skips a row whose number appeared in the meantime.
- **Scope:** exclusion is decided per tenant. A real person with the same number in a real
  tenant is never hidden from a roster, an export, the Medicoach push or a message. Only the
  decoy tenant filters.
- **Detection:** if that person later registers, or a club looks them up, the lookup raises
  `CanaryTouched` in their tenant. That is a false alarm, never a refusal: the lookup carries
  on. The log line names the canary by its short reference (`canary`, 12 hex digits), so the
  operator can retire it (below).

What is left: a real person who shares a decoy's number and is looked up raises one alarm per
lookup until the decoy is retired. Nothing is withheld from them.

## The secret, and what happens without it

`CanaryKeySecret` follows the repo's secret pattern (`packages/api/src/env.ts`
`canaryKeySecret()`: the `CANARY_KEY_SECRET` env var or the SST resource). It is linked to the
API, the Medicoach sync puller and the clearance reminders cron. Set it per stage:

```bash
sst secret set CanaryKeySecret "$(openssl rand -hex 32)" --stage <stage>
```

- **No secret and no tags:** the feature is dark and quiet. The code deploys and runs normally.
  This is the state of every stage until the steps below are done.
- **The seeder without the secret** refuses to seed (exit 1), so it cannot publish tags that
  nothing could match.
- **Tags but no secret at runtime** (a secret removed or not linked): the config is unusable,
  and that is loud. Every config load emits `CanaryConfigUnusable` (an alarm) and a Sentry
  `fatal`. The decoy tenant fails closed: its rosters, exports and sends refuse (a 503 on the
  document-request route, an error count in the scripts). Real tenants carry on. Lookup
  detection cannot match anything until the secret is back.
- **Never rotate the secret** while tags exist. A new secret leaves every listed tag unmatched.
  To rotate, retire every canary, change the secret, then seed again.

## Config reads

The API caches the config row for 5 minutes, and each read has a 2-second deadline. When a
refresh fails, the last good copy is served for at most 10 minutes (`CANARY_MAX_STALE_MS`).
After that, the decoy tenant fails closed and lookup detection fails open (it is reported, and
the lookup carries on).

## Steps (operator)

1. Set `CanaryKeySecret` on the stage (above) and deploy, so the API and the jobs have it.
2. Create the decoy tenant and one club through the operator portal like any other, so it
   looks real. Do not invite real members to it.
3. Do a dry run of the first seed. It declares the tenant, but nothing is written on a dry run:

   ```bash
   sst shell --stage <stage> -- npx tsx packages/api/scripts/seed-canaries.ts \
     --tenant=<decoy slug> --club=<clubId> --declare-decoy --count=3
   ```

   It refuses a tenant that is not declared, and on every run (dry or apply, first seed or
   later) it refuses a tenant that holds any player that is not a listed canary. A real tenant
   always has real players, so it can never be declared.

4. Run the same command with `--apply`. It does three things, in order:
   1. It publishes the new tags (and the tenant declaration) with a version-conditioned write.
      A concurrent run makes it re-read and merge, so no run drops another's tags.
   2. It waits 11 minutes (`CANARY_ACTIVATION_MS`, longer than the 10-minute stale limit), so
      every warm API container knows the new tags before any row exists.
   3. It checks the tenant and the numbers again, then writes the players without the Medicoach
      player-sync hook.

   A run stopped part-way leaves listed tags with no rows, which is harmless.

5. Later seeds into the same decoy tenant need no `--declare-decoy`. Check what is set up with
   `--list`. It prints the tag count, the decoy tenants, and each canary row by reference, club
   and masked number.

ID numbers are printed masked (date part only) and are written nowhere but the canary rows
themselves.

## Retiring a canary

Retire a canary when a `CanaryTouched` alarm turns out to be a real person who holds the same
number (the lookup was legitimate), or before you rotate the secret.

1. Read the reference from the `canary-touched` log line (`canary` field) or from `--list`.
2. Do a dry run, then apply:

   ```bash
   sst shell --stage <stage> -- npx tsx packages/api/scripts/seed-canaries.ts \
     --tenant=<decoy slug> --retire=<ref>            # dry run
   … --apply
   ```

   This deletes the canary's rows in the decoy tenant first (without the sync hook), then
   removes its tag with the same version-conditioned write. Lookups of that number stop
   alarming once the API's cache refreshes (within 5 minutes).

3. Seed a replacement if you want one.
