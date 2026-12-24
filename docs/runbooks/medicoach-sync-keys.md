# Medicoach sync keys: provisioning, rotation, failure modes (contract §10)

Each Smart Club tenant signs its Medicoach calls with its own key once it has one (sync auth v2,
[medicoach-sync-contract.md](../integrations/medicoach-sync-contract.md) §10). A tenant without a
key signs legacy v1 with the shared `MedicoachSyncSecret`. This page covers giving a tenant a key,
rotating it, and what goes wrong.

**Read this before Medicoach refuses legacy calls** (its stored switch
`smartclub-sync-legacy-auth`). From then on a tenant without a working key gets 401 on every call:
no fixtures, no results, no player pushes.

## Where the keys live

- Smart Club: the SST secret `MedicoachSyncKeys`, one JSON object for every tenant on the stage:

  ```json
  { "<tenant>": { "kid": "sc-<tenant>-1", "secret": "<at least 32 characters>" } }
  ```

- Medicoach: the SST secret `SmartClubSyncKeyring`, which holds the same `kid` and `secret` plus
  the key's `tenants` and `scopes`. Medicoach owns the bindings. A key can only do what Medicoach
  granted, whatever Smart Club holds.
- The two `secret` values must be identical for each `kid`.

## Provisioning a tenant

1. **Medicoach's API carrying §10 must be live on the stage first.** A keyed request to an older
   Medicoach gets 401 (contract §10.5).
2. **Generate one secret** for the tenant: `openssl rand -hex 32` (64 characters). Never reuse a
   secret across tenants or stages.
3. **Medicoach registers the key** (Medicoach team): a `SmartClubSyncKeyring` entry with
   `kid: "sc-<tenant>-<n>"`, `tenants: ["<tenant>"]` and the scopes. **Include `erase`.** The
   player flush owes every POPIA erasure. Without `erase`, Medicoach answers 403
   `SYNC_KEY_SCOPE_FORBIDDEN` to every erase batch, and the erasure stays queued in Smart Club
   until the scope is granted. The flush sends each operation in its own batches, so upserts and
   removals still go through. The usual grant is `push`, `remove`, `erase`, `read-live`. Medicoach
   then deploys.
4. **Smart Club adds the entry**, keeping every other tenant's entry. Set the WHOLE value:

   ```sh
   npx sst secret set MedicoachSyncKeys '{"<t1>":{"kid":"sc-<t1>-1","secret":"…"},"<t2>":{…}}' --stage <stage>
   ```

   Then deploy. SST secrets are read at deploy time, so `sst secret set` alone changes nothing
   that is running.

5. **Smoke it** (read-only, one signed GET):

   ```sh
   npx sst shell --stage <stage> -- npx tsx packages/api/scripts/smoke-medicoach-signing.ts \
     --stage <stage> --tenant <tenant> --expect-key sc-<tenant>-1
   ```

   Expect `signed-ok` and `signed v2 with key sc-<tenant>-1`. With `--expect-key` a stage that
   would sign legacy v1 or with another key exits 1 before any request, so a legacy fallback
   cannot pass. The smoke makes a GET only, so it proves the key and `read-live`, not `push` /
   `remove` / `erase`: a key without `push` passes and is still refused for result corrections. Watch the next player flush
   in the admin page (Medicoach sync → Players) for a `SYNC_KEY_SCOPE_FORBIDDEN` row.

Do steps 3 to 5 for every new tenant during onboarding
([medicoach-client-onboarding.md](medicoach-client-onboarding.md), step 0).

## Validation (both sides)

Smart Club checks each entry the way Medicoach does. The secret is trimmed, and must then be at
least 32 characters with no comma (Medicoach reads `a,b` as a rotation pair). The kid must match
`^[a-z0-9][a-z0-9._-]{2,63}$`. A bad entry is reported to Sentry
(`job: medicoach-sync-keys`, tenant slug and field name only) and **that tenant signs legacy v1**.

**Bad JSON drops every tenant to legacy v1.** Before Medicoach refuses legacy calls that is a
quiet downgrade. After it, it is a total outage. Check the value with `jq . <<< '<value>'` before
`sst secret set`, and smoke one tenant after every deploy that changes it.

## Rotation

1. Medicoach sets the kid's secret to `old,new` and deploys (both verify).
2. Smart Club sets the tenant's entry to `new` and deploys. Smoke it.
3. Medicoach sets the secret to `new` and deploys.

A new kid (`sc-<tenant>-2`) works the same way: Medicoach adds the second key, Smart Club switches
the entry's `kid` and `secret`, then Medicoach removes the first key.

## What the admin page and logs say

| Answer                               | Meaning                                                                                                                                                | Fix                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| `HTTP 401 key sc-<tenant>-1`         | Medicoach did not accept this tenant's key: kid not registered (yet), secret differs, or Medicoach dropped its copy (a short secret, a duplicated kid) | Compare both entries; check Medicoach's Sentry for keyring problems |
| `HTTP 401` (no key named)            | The tenant signs legacy v1: `MedicoachSyncSecret` differs, or Medicoach refuses legacy calls and this tenant has no key                                | Give the tenant a key, or fix the shared secret                     |
| `HTTP 403 SYNC_KEY_TENANT_FORBIDDEN` | The key is bound to another tenant                                                                                                                     | Fix the entry in either keyring                                     |
| `HTTP 403 SYNC_KEY_SCOPE_FORBIDDEN`  | The key lacks the scope for this request                                                                                                               | Medicoach grants the scope                                          |

On a 401 or `SYNC_KEY_TENANT_FORBIDDEN` the player flush stops after the first request of the run:
every later batch would be refused too, and each carries personal data. On
`SYNC_KEY_SCOPE_FORBIDDEN` it stops that operation only. The rows stay queued with the reason and
are sent again once the key is fixed. A 403 is never hot-retried.

## Exposure of the keys on Smart Club's side

`MedicoachSyncKeys` is linked to the API Lambda and the sync cron, and it reaches them through
the link only. It is no longer copied into the plain environment. The same applies to
`SyncRefPepper` and the three link keyrings (`CaptainsReportLinkKeys`, `SquadLinkKeys`,
`DocRequestLinkKeys`). SST writes linked values into an encrypted file in the function bundle
(`resource.enc`). The decryption key is in the env as `SST_KEY`. The runtime decrypts that file
itself (`packages/api/src/env.ts`, `linkedResources` / `linkedSecret`) and does not use the
`sst` SDK's `Resource`.

What this changes for exposure:

- `lambda:GetFunctionConfiguration` alone no longer shows any tenant's key: the env holds only
  `SST_KEY`.
- Reading the keys now needs both the configuration (for `SST_KEY`) and the code bundle
  (`lambda:GetFunction`, for the file). Keep both on these two functions limited to deployers.
- `MedicoachSyncSecret` is a fixed-size single value and is still in the plain env.

Per-tenant keys still limit a leak to ONE key. Medicoach reads its keyring through the SST link
only.

When a set is missing, the runtime fails loudly in both cases:

- The function cannot decrypt the link file: it logs `sst-link-file-unreadable` and throws.
- The secret is not linked to that function: it logs `sst-secret-not-linked` once per cold
  start and treats the secret as unset.

Locally and in tests, the `MEDICOACH_SYNC_KEYS`-style env var still wins. Under `sst shell`,
the `SST_RESOURCE_*` copy wins. `src/lambdaEnv.test.ts` fails the build if one of these sets is
copied back into a function's env, or if an env block's estimated size passes 3.5 KB (the
Lambda limit is 4 KB).
