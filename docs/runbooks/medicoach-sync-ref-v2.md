# Medicoach player ref v2: dual-write, re-push, v2-only (contract §11)

A v1 player ref carries an unsalted hash of the person's ID number. A v2 ref carries an HMAC of
it under the shared pepper `SyncRefPepper`. This page is Smart Club's half of the rollout in
[medicoach-sync-contract.md](../integrations/medicoach-sync-contract.md) §11.4.

## The rule that makes it safe

**Smart Club sends a person v2-only only after Medicoach has acknowledged a dual-write for them.**

- A dual-write entry carries both refs (`ref` = v1, `refV2`).
- Medicoach records the alias `refV2 → ref` before the entry applies, whatever its outcome.
  So ANY answer other than `error` to an entry that carried `refV2` acknowledges it
  (`needs-review` and `unmapped-team` included; contract §11.2). The flush stores that fact per
  person (`PLAYERSYNCV2ACK#<naturalKey>` in the tenant's SYNC partition, with the acknowledged
  key).
- An `error` answer acknowledges nothing.
- On a v2-only tenant, a person with an acknowledgement under their current key gets the v2 ref
  alone. Everyone else still gets both refs. That includes a person registered after the switch,
  until their first push is acknowledged.

So Medicoach never meets a v2 ref it holds no alias for, and no Smart Club person is ever known to
Medicoach by the v2 ref alone. Their canonical ref there is always the v1 one.

## Pepper

`sst secret set SyncRefPepper '<kid>:<secret>' --stage <stage>`, the same value Medicoach holds.

- The value is a ring, `kid:secret[,kid:secret]`, current first, with the contract §11.1
  grammar: each entry trimmed and split on its first `:`, kid `[a-z0-9-]{1,32}`, secret at least
  32 characters, no repeated kid.
- **Any malformed entry rejects the whole value** (an empty entry, e.g. a trailing comma,
  included). Smart Club then has no pepper: it reports the entry positions loudly (never a value),
  sends no `refV2`, and holds the push on a v2-only tenant. Medicoach refuses the same value the
  same way, so fix the value for both sides.
- Smart Club derives with the first entry. A row's stored key keeps the kid it was derived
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
5. **Switch the tenant to v2-only** (`features.syncRefV2Only: true`, operator only, absent =
   off), only after this `--verify` passes AND Medicoach's
   `backfill-smartclub-ref-v2-aliases.ts --verify` reads 0 for the tenant (contract §11.4 step 4).
   Smart Club cannot see Medicoach's count: setting the switch is the operator's statement that
   both read clean. Even then, only acknowledged people go v2-only.

## Squads and `captainRef`

Squads move to v2 together with the player push (chosen over blocking step 5):

- §8 has no dual-write form: each squad player is a strict `{ ref, name }`, one ref. Sending a
  second entry with the v2 ref would turn an unaliased person into a name-only guest beside
  themselves. So a squad carries the v1 ref, and the v2 ref only on a v2-only tenant for a person
  Medicoach has acknowledged (it resolves through the alias).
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

- **Per-player refusals** (the code leads medicoach's `error` message):
  - `SYNC_KEY_SCOPE_FORBIDDEN:` (or a whole-request 403 `SYNC_KEY_SCOPE_FORBIDDEN` /
    `SYNC_KEY_TENANT_FORBIDDEN`): the key lacks that op's scope. The row is **parked**
    (`parkedReason: sync-key-forbidden`), no more of that op is sent this run, and Sentry gets
    `medicoach-player-push-sync-key-forbidden`. Fix the key, then **Retry once fixed** on the
    admin page. Any other 403 stops the run but leaves the rows queued.
  - `REF_ALIAS_REFUSED:`: Medicoach refused the alias. Parked (`ref-alias-refused`), never
    acknowledged, Sentry `medicoach-player-push-ref-alias-refused`. An operator decides; Smart
    Club does not resend the person v2-as-ref by itself. The message names the reason (contract
    §11.2): `REF_ALIAS_REFUSED: own-row: …` (the v2 ref has its own Medicoach mapping: the only
    case an operator may resend v2-only, the v2 ref as `ref`, no `refV2`);
    `REF_ALIAS_REFUSED: conflict: …` (the v2 ref is the alias of another ref: hand it to a
    Medicoach operator, who repoints or deletes the alias with `repoint-smartclub-ref-alias.ts`;
    only then **Retry** the parked row, in dual-write form); `REF_ALIAS_REFUSED: ref-not-v1: …`
    (the entry's form is wrong). A bare `REF_ALIAS_REFUSED: …` (an older Medicoach) is treated like `conflict`.
  - `REF_V2_UNALIASED:` to a v2-only entry: the acknowledgement is deleted and the entry is resent
    once, in the same run, in dual-write form (Sentry warning
    `medicoach-player-push-ref-v2-unaliased`). A second such answer is a normal failure.
  - Anything else, including `could not apply; retry later` (e.g. while Medicoach clears an
    expiring alias after a re-registration), is a normal failure: retried next run, dual-write.
  - A new change to a parked person un-parks the row.

## Rollback

Set `features.syncRefV2Only` to `false`; no deploy is needed. This is safe at any point. Every
person's canonical ref on Medicoach is v1, and an acknowledged person keeps getting `refV2` next
to it (from the stored key, even without a pepper), so no alias is lost or repointed.

Erasure is unaffected. An acknowledged person's erase goes out v2-only and Medicoach resolves it
through the alias. Once the erase is applied, the acknowledgement is deleted, so a re-registration
starts again from a dual-write.
