# Medicoach player ref v2: dual-write, re-push, v2-only (contract §11)

A v1 player ref carries an unsalted hash of the person's ID number. A v2 ref carries an HMAC of
it under the shared pepper `SyncRefPepper`. This page is Smart Club's half of the rollout in
[medicoach-sync-contract.md](../integrations/medicoach-sync-contract.md) §11.4.

## The rule that makes it safe

**Smart Club sends a person v2-only only after Medicoach has acknowledged a dual-write for them.**

- A dual-write entry carries both refs (`ref` = v1, `refV2`).
- When Medicoach answers an entry that carried `refV2` with an applied result (`created`,
  `linked`, `updated`, `unchanged`, `removed`, `erased`, `stale`), it has recorded the alias
  `refV2 → ref`. The flush stores that fact per person (`PLAYERSYNCV2ACK#<naturalKey>` in the
  tenant's SYNC partition, with the acknowledged key).
- A `needs-review`, `unmapped-team` or `error` answer records nothing, on either side.
- On a v2-only tenant, a person with an acknowledgement under their current key gets the v2 ref
  alone. Everyone else still gets both refs. That includes a person registered after the switch,
  until their first push is acknowledged.

So Medicoach never meets a v2 ref it holds no alias for, and no Smart Club person is ever known to
Medicoach by the v2 ref alone. Their canonical ref there is always the v1 one.

## Pepper

`sst secret set SyncRefPepper '<kid>:<secret>' --stage <stage>`, the same value Medicoach holds.

- The value is a ring, `kid:secret[,kid:secret]`, current first, parsed as Medicoach parses it.
  Each secret must be at least 32 characters; a shorter one, a bad kid or a repeated kid is
  dropped and reported.
- Smart Club derives with the first valid entry. A row's stored key keeps the kid it was derived
  under.
- After a rotation, a person whose key changed is sent both refs again until Medicoach
  acknowledges the new key. Both aliases point at the same canonical ref.

## Steps (each only after the previous one is live)

1. Medicoach accepts both forms (contract §11.4 steps 1 and 2).
2. Set `SyncRefPepper` here and deploy. Player writes now stamp `syncRefV2Key`, and the flush
   dual-writes.
3. **Backfill keys**, then **re-push everyone**:

   ```sh
   npx sst shell --stage <stage> -- npx tsx packages/api/scripts/backfill-sync-ref-v2.ts --stage <stage> --tenant <t>
   APPLY=1 npx sst shell --stage <stage> -- npx tsx packages/api/scripts/backfill-sync-ref-v2.ts --stage <stage> --tenant <t>
   npx sst shell --stage <stage> -- npm --prefix packages/api run enqueue-players -- --tenant <t> --all
   npx sst shell --stage <stage> -- npm --prefix packages/api run enqueue-players -- --tenant <t> --all --confirm
   ```

   `--all` queues every person Smart Club holds rows for. That includes inactive, pending and
   placeholder-only people, who go out as `remove`, because Medicoach may still hold any of them.
   Plain `--confirm` queues only the people who belong on a team.

4. **Gate**: once the flush has drained, run the backfill with `--verify`. It exits 1 until every
   row carries a key AND Medicoach has acknowledged every person (opted-out people aside) under
   that key. Resolve held players on the admin page (Medicoach sync → Players) and re-run.
5. **Switch the tenant to v2-only** (`features.syncRefV2Only: true`, operator only), only after
   `--verify` passes.

## Squads and `captainRef`

Squads move to v2 together with the player push (chosen over blocking step 5):

- A §8 squad carries a person's v2 ref on a v2-only tenant when Medicoach has acknowledged them.
  Otherwise it carries the v1 ref, which Medicoach resolves directly.
- `captainRef` from Medicoach is the canonical ref, which is v1 under the rule above. A v2
  `captainRef` is still mapped back to the person through the acknowledgements, so the captain
  step is never skipped.
- The migration bundle `externalRef` and the §7 live refs stay v1 (contract §11.4, known gaps).

## Failure modes

- **Pepper unset or malformed while v2-only is on**: the player push is **held**. Nothing is
  sent, the rows stay queued, the admin page shows "Player changes are on hold", and Sentry gets
  `job: sync-ref-v2`. It never falls back to v1-only. Set the pepper and deploy; the next run
  sends everything.
- **Pepper unset while v2-only is off**: entries carry `refV2` only for people Medicoach already
  acknowledged (from the stored key). Everyone else goes out v1.

## Rollback

Set `features.syncRefV2Only` to `false`; no deploy is needed. This is safe at any point. Every
person's canonical ref on Medicoach is v1, and an acknowledged person keeps getting `refV2` next
to it (from the stored key, even without a pepper), so no alias is lost or repointed.

Erasure is unaffected. An acknowledged person's erase goes out v2-only and Medicoach resolves it
through the alias. Once the erase is applied, the acknowledgement is deleted, so a re-registration
starts again from a dual-write.
