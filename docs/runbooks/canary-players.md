# Canary players

Canary players are decoy player rows whose identities no legitimate flow ever looks up. A lookup
or roster read that touches one raises `CanaryTouched` (EMF metric, alarmed; Sentry `fatal`), and
every roster screen, export, Medicoach push and message send leaves them out (failing closed).
Code: `packages/api/src/canary.ts`; seeding CLI: `packages/api/scripts/seed-canaries.ts`.

## Where canaries live: a decoy tenant only

Owner decision (Dec 2026): canaries live in a **decoy tenant only**. There are **no in-tenant
decoys**: a canary is never seeded into a real tenant's club.

- A roster read of a club holding a canary raises `CanaryTouched`, so a canary in a real club
  would page on every Players view of it.
- A decoy row among real members is one more "person" that real admins see and act on.

The CLI enforces this. The canary config row (`PLATFORM#CANARY` / `CONFIG`) lists the declared
decoy tenants in `decoyTenants`. The CLI refuses any tenant that is not listed. `--declare-decoy`
adds a tenant to the list, and is refused when the tenant holds any player that is not already a
listed canary. A real tenant always holds real players, so it can never be declared.

## Steps (operator)

1. Create the decoy tenant and one club through the operator portal like any other, so that it
   looks real. Do not invite real members to it.
2. Do a dry run of the first seed. It declares the tenant (nothing is written on a dry run):

   ```bash
   sst shell --stage <stage> -- npx tsx packages/api/scripts/seed-canaries.ts \
     --tenant=<decoy slug> --club=<clubId> --declare-decoy --count=3
   ```

3. Run the same command with `--apply`. This writes the config row first (the new natural keys
   and the decoy tenant), then the players.
4. Later seeds into the same decoy tenant need no `--declare-decoy`. Check what is set up with
   `--list`, which prints the canary count and the decoy tenants.

ID numbers are printed masked and are never written anywhere except the canary rows. The config
row holds natural keys (hashes) only.
