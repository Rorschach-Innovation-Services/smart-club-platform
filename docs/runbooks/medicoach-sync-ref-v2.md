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

   The switch changes only through the guarded script. It runs the `--verify` gate itself, and
   writes only with `APPLY=1` and `CONFIRM_TABLE` set to the table name. It reads the row back
   and records an audit entry in the tenant's feed. The operator portal shows both switches read
   only, and every config save keeps their stored values (a save that changes one is refused):

   ```sh
   sst shell --stage <stage> -- npx tsx packages/api/scripts/set-sync-ref-flags.ts \
     --stage <stage> --tenant <t> --flag syncRefV2Only --on --by <you>       # dry run + gate
   APPLY=1 CONFIRM_TABLE=<table> sst shell --stage <stage> -- npx tsx \
     packages/api/scripts/set-sync-ref-flags.ts --stage <stage> --tenant <t> \
     --flag syncRefV2Only --on --by <you>
   ```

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
  - A new change to a parked person un-parks the row, except a row parked `ref-alias-refused`
    (below).

## A player on hold for their ID reference (`REF_ALIAS_REFUSED`, contract §11.2)

The admin page lists each player parked `ref-alias-refused` in the Players panel, under the
on-hold notice, with the reason read from Medicoach's message
(`GET /integrations/medicoach/players/alias-refused`; admins of the tenant only). A refusal with no known reason is shown as `conflict`. The one exception is
Medicoach's own-row message from before the reasons existed, matched byte for byte
(`LEGACY_REF_ALIAS_OWN_ROW_MESSAGE` in `medicoach-sync-contract.ts`): older Medicoach builds wrote
that text in the own-row case only.

- **`own-row`**: Medicoach holds the person under their v2 ref alone, so a dual-write is refused
  every time. An admin may press **Send with v2 ref only** and confirm
  (`POST /integrations/medicoach/players/:nk/send-v2-only`). It:
  - records a per-person mark (`PLAYERSYNCV2ONLY#<naturalKey>` in the SYNC partition: the v2 key,
    who (`by`, the admin's email) and when (`at`)), audits it on the player
    (`medicoach.refMode`: `dual-write` → `v2-only`), and sends a Sentry warning
    `medicoach-player-push-v2-only-by-admin` (tenant and a count only, never a natural key, ref or
    ID number);
  - un-parks the row and sends it at once (like a review resolution; a failure leaves it queued
    for the next sync, still marked).

  From then on every op of that person (upsert, remove, erase) goes out with the v2 ref as `ref`
  and no `refV2`, whatever `syncRefV2Only` says and with no acknowledgement needed. This only
  holds while the person's v2 key is still the marked one: after a pepper rotation the mark is not
  used and the person goes dual-write again (and is refused again if Medicoach still holds the old
  v2 ref alone). An applied erase deletes the mark, as it deletes the acknowledgement. A
  `REF_V2_UNALIASED` answer to a marked entry is a normal failure, never resent dual-write (that
  would only be refused own-row again). Run logs count these sends as `v2OnlyByAdmin`.
  This is the way out for a POPIA erase that was refused own-row.

- **`conflict`**: the v2 ref is the alias of ANOTHER person. A v2-only send would reach that
  person, so the page has no send button and the route refuses with 409. Hand it to a Medicoach
  operator (`repoint-smartclub-ref-alias.ts`, above). Only after they confirm the fix, press
  **Retry once fixed**: the latest change is resent in dual-write form.
- **`ref-not-v1`**: the entry's form was wrong (`ref` was itself a v2 ref next to `refV2`). Smart
  Club never sends that form, so treat it as a Smart Club bug. The row is held until the fix is
  deployed; then press **Retry once fixed**: the latest change is resent in dual-write form (the
  v1 ref as `ref`, `refV2`), the correct form.

**Retry once fixed** skips own-row rows only. Every other row it releases from an alias refusal is
stamped `resendDualWrite`: its next send is dual-write even for an acknowledged person on a v2-only
tenant (never v2-only, which would go through the alias just repointed or never written). The
stamp stays through a newer change and is cleared when the row parks again or the send succeeds.

A new change to a person parked `ref-alias-refused`, of any reason, never releases the row (it
would only be refused again, or, for a conflict, sent before Medicoach's fix). The row stays
parked, takes the newer change's `changedAt` and records `changedWhileParkedAt`; the page shows
"A newer change is waiting". An erase (POPIA) is recorded the same way: the tombstone keeps the
park, and goes out when the admin releases the row (Send with v2 ref only for own-row; Retry once
Medicoach has fixed a conflict, or once Smart Club has fixed a ref-not-v1). A re-registration
over a held erase keeps the erase first. The admin's release sends the latest state, then clears
`changedWhileParkedAt`.

Nothing marks a person by itself: the mark is written only by the admin route.

## Rollback

Rolling back step 5 (`syncRefV2Only` off) is safe only while Medicoach holds nobody under a v2
ref alone. Before Phase B, every person's canonical ref on Medicoach is v1. An acknowledged person
keeps getting `refV2` next to it (from the stored key, even without a pepper), so no alias is lost
or repointed.

Once anyone is held under a v2 ref alone (Medicoach reports `smartclub-sync-ref-v2-unaliased`;
this is always true after Phase B has run), the rollback is UNSAFE. Their dual-write entries
answer `REF_ALIAS_REFUSED: own-row` (contract §11, "Rolling back step 4"). Fix forward instead.
If the rollback has already happened, Smart Club sends each such person's v2 ref as `ref`, with
no `refV2`, for every op.

The script refuses `syncRefV2Only` off while `syncRefV1Off` is on. Otherwise it asks for
`--i-know-v2-rollback-is-unsafe`, so the rollback is a decision, not a slip:

```sh
APPLY=1 CONFIRM_TABLE=<table> sst shell --stage <stage> -- npx tsx \
  packages/api/scripts/set-sync-ref-flags.ts --stage <stage> --tenant <t> \
  --flag syncRefV2Only --off --by <you> --i-know-v2-rollback-is-unsafe
```

Erasure is unaffected. An acknowledged person's erase goes out v2-only and Medicoach resolves it
through the alias. Once the erase is applied, the acknowledgement is deleted, so a re-registration
starts again from a dual-write.

## Phase B: v1 off the wire (contract §11.6, v1.12)

**Do not switch anything here until the gates below read zero. The owner runs every step.**

Two per-tenant stored switches, both off by default (off = today's behaviour, no deploy to flip):

- Smart Club: `features.syncRefV1Off` (operator only, absent = off). With it on, no v1 player
  ref leaves Smart Club for that tenant:
  - every player entry goes out v2-only, never with `refV2`. The key is the one Medicoach
    acknowledged, else a v2-only mark's key, else the person's current key (a new registrant:
    Medicoach creates or links them under the v2 ref);
  - the first non-error answer to such a push for a person with no acknowledgement or mark
    writes a system mark (`by: system:sync-ref-v1-off`). That keeps them v2-only should the
    switch go back off, so a rollback never sends a dual-write Medicoach would refuse;
  - a row waiting for a dual-write resend (an alias Retry) or with no v2 key stays queued and
    unsent, loud (`medicoach-player-push-v1-off-held`, counts only), with a `V1_OFF_HELD: …`
    reason on the row (admin page). The resend stamp survives an erasure of the person. No
    pepper holds the whole push, as for v2-only;
  - an erase never uses the person's current key, only the acknowledged or marked one. Without
    one (or answered `REF_V2_UNALIASED`) the erase is parked `erase-unaliased`: it could reach no
    one, or the wrong person. To deliver it, accept v1 again for the tenant (Medicoach first,
    then this switch off) and Retry;
  - `REF_V2_UNALIASED` is otherwise a plain failure (retried), never a dual-write resend;
  - squads carry the acknowledged or marked v2 ref; anyone else is sent as a name-only guest and
    is never the `captainRef` (loud, counts only);
  - the `enqueue-players` prediction sends v2-only entries and leaves out (and counts) anyone
    with no v2 key.
- Medicoach: SystemConfig `smartclub-sync-ref-v1` (`{"refuseTenants":["<t>"]}`). With the
  tenant listed, Medicoach refuses any entry carrying a v1 ref with `REF_V1_REFUSED` (an entry
  error, skipped as success, never a 500). Smart Club treats it as a retried failure with an
  error alert (`medicoach-player-push-ref-v1-refused`): it means the two switches disagree.

Order (each only after the previous one reads clean):

1. Step 5 above is live and stable (the tenant is v2-only).
2. Gate: `backfill-sync-ref-v2.ts --stage <stage> --tenant <t> --verify --phase-b` exits 0 here
   (everyone acknowledged or marked, opted-out people included; no outbox row parked for an
   alias refusal or waiting for a dual-write resend; no owed erase for a person neither
   acknowledged nor marked), AND Medicoach's `backfill-smartclub-ref-v2-aliases.ts --verify` reads 0.
3. Switch `features.syncRefV1Off: true` for the tenant:
   `set-sync-ref-flags.ts --stage <stage> --tenant <t> --flag syncRefV1Off --on --by <you>`,
   first as a dry run, then with `APPLY=1 CONFIRM_TABLE=<table>`. It refuses unless
   `syncRefV2Only` is already on and the `--verify --phase-b` gate passes when it runs. It cannot
   check Medicoach's `--verify`, so that one stays yours.
4. Wait at least 48 hours, then Medicoach's `verify-smartclub-ref-v1-off.ts` must exit 0 (no v1
   ref seen from the tenant in the window, alias coverage complete).
5. Medicoach adds the tenant to `smartclub-sync-ref-v1` `refuseTenants`.

Rollback: Medicoach FIRST (remove the tenant from `refuseTenants`; v1 is accepted again at
once), then switch `features.syncRefV1Off` off here (`set-sync-ref-flags.ts … --flag
syncRefV1Off --off`). This rollback does NOT undo Phase B: marked people stay v2-only, and that
includes everyone the switch first sent v2-only (their system marks remain); everyone else
returns to the step 5 behaviour. Never switch Smart Club back alone while Medicoach refuses v1:
every unacknowledged person would be refused (`REF_V1_REFUSED`, retried, loud) until it is
switched back on.

Known gaps (stay on the stored canonical ref, contract §11.6): Medicoach's §6 `captainRef`, the
§7 live refs, the migration bundle `externalRef`, the captains report and `check-refs`.
