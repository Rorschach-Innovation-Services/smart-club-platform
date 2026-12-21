# Rotating the signed-link keys (ADR 0028)

The captain's-report (`/r/`), squad-selection (`/sq/`) and document-request (`/d/`) links are
signed with a per-kind keyring. This runbook sets the first keys, rotates them, and revokes a
leaked one. Background: [ADR 0028](../architecture/0028-signed-link-keys-and-expiring-reg-links.md),
code: `packages/api/src/link-keys.ts`.

| Kind             | Secret                   | Longest link life                                |
| ---------------- | ------------------------ | ------------------------------------------------ |
| Captain's report | `CaptainsReportLinkKeys` | match day + `LINK_VALID_DAYS`, or result + grace |
| Squad selection  | `SquadLinkKeys`          | the end of match day (SAST)                      |
| Document request | `DocRequestLinkKeys`     | `DOC_REQUEST_LINK_DAYS` (14 days)                |

Each value is `kid:secret[,kid:secret[,kid:secret]]`. The **first** entry signs new links;
**every** entry verifies. A kid is 1 to 16 letters, digits, `-` or `_`; a secret is at least 32
characters. At most three entries. A malformed value makes sends fail with a 500 and makes
keyed links of that kind answer "not valid" (legacy links still open; `LinkKeyringInvalid`
counts each open), so check the value before deploying.

Secrets are read at deploy: every `sst secret set` below needs an `sst deploy --stage <stage>`
before it takes effect. Do testing (`--stage dev`) first, then prod. Never paste a secret value
into a ticket, chat or commit.

## 1. First keys

```
sst secret set CaptainsReportLinkKeys "k1:$(openssl rand -hex 32)" --stage <stage>
sst secret set SquadLinkKeys "k1:$(openssl rand -hex 32)" --stage <stage>
sst secret set DocRequestLinkKeys "k1:$(openssl rand -hex 32)" --stage <stage>
sst deploy --stage <stage>
```

New links now look like `k1.<payload>.<sig>`. Links sent earlier (no kid) still verify against
`CaptainsReportLinkSecret`. The `LinkTokenLegacyKey` metric (namespace `SmartClub`, dimension
`LinkKind`) counts each one accepted. Once a kind's longest link life has passed, it should read
zero for that kind.

## 2. Planned rotation (one kind at a time)

Read the current value first (`sst secret list --stage <stage>`), and keep the old entry.

1. **Add the next key second.** `k1` still signs; both verify.
   `sst secret set SquadLinkKeys "k1:<old secret>,k2:$(openssl rand -hex 32)" --stage <stage>`,
   then deploy.
2. **Move it first.** New links carry `k2`; links signed with `k1` still verify.
   `sst secret set SquadLinkKeys "k2:<new secret>,k1:<old secret>" --stage <stage>`, then deploy.
3. **Remove the old key** once the kind's longest link life (table above) has passed since step 2.
   `sst secret set SquadLinkKeys "k2:<new secret>" --stage <stage>`, then deploy. Any link still
   carrying `k1` now answers 404; `LinkTokenUnknownKid` counts them.

Steps 1 and 2 can be one deploy if no other Lambda signs links with the old order; doing them as
two deploys is the safe default.

## 3. A leaked key (emergency revocation)

1. Set the keyring to a fresh key only, dropping the leaked kid:
   `sst secret set CaptainsReportLinkKeys "k3:$(openssl rand -hex 32)" --stage prod`, then deploy.
   Every link signed with the leaked kid stops at once.
2. Re-send the links people still need: the captain's-report and squad pages have a resend, and
   the document-request console sends a new link per player.
3. If **legacy** links (no kid) must die too, either store a legacy cutoff for that kind
   (§5, no deploy, leaves the other kinds and the roster handles alone) or rotate
   `CaptainsReportLinkSecret` as well:
   `sst secret set CaptainsReportLinkSecret $(openssl rand -hex 32) --stage prod`, then deploy.
   This also changes the roster and candidate handles derived from it, so a squad or forward
   form that is open at that moment must be reloaded.

## 4. Checking

- `LinkTokenUnknownKid` above zero after step 3 of a planned rotation: someone opened an old link.
  Normal for a few days; investigate a sustained count.
- A send failing with `CaptainsReportLinkKeys is malformed: …` (or the squad or document name),
  or `LinkKeyringInvalid` above zero: fix the value and redeploy. The error names the rule that
  failed, never the value.
- `LinkTokenLegacyRefused` above zero after a cutoff (§5): someone opened a legacy link past the
  date. Expected for a few stragglers; a sustained count means the date was too early.

## 5. Ending legacy links for one kind (stored cutoff)

Once `LinkTokenLegacyKey` for a kind has been zero for longer than that kind's link life (the
table above), store a cutoff. It takes effect on the next link open; no deploy.

```
sst shell --stage <stage> -- npx tsx packages/api/scripts/set-legacy-link-cutoff.ts --list
sst shell --stage <stage> -- npx tsx packages/api/scripts/set-legacy-link-cutoff.ts \
  --kind=<capreport|squad|docreq> --after=<ISO time>            # dry run
… add --apply to write; --kind=<kind> --clear --apply undoes it
```

The cutoff does nothing for a kind with no keyring, because its new links are still legacy.

## 6. Retiring registration and signup links with no expiry (stored cutoff)

The same row holds a second family of cutoffs, for the UUID-token links: `registration`,
`official-signup` and `club-signup` (`refuseUnexpiringAfter.<kind>`, `link-legacy.ts`). After the
cutoff, a link of that kind minted before link expiry existed (no `expiresAt`) is refused with
`410 link_expired` and counted (`RegLinkRetired` / `SignupLinkRetired`); for the signup kinds
the cutoff replaces the derived `createdAt` + 30 days. Links minted with an `expiresAt` ignore it.

**Owner decision (Dec 2026): legacy registration and official-signup links stop 30 days after
the deploy.** The default is deploy + 30 days; run straight after the deploy, per stage:

```
sst shell --stage <stage> -- npx tsx packages/api/scripts/set-legacy-link-cutoff.ts \
  --kind=registration --in-days=30            # dry run: prints the date it would store
… --kind=registration --in-days=30 --apply
… --kind=official-signup --in-days=30 --apply
```

The owner may pick another date with `--after=<ISO time>`, or undo with `--clear --apply`.
`club-signup` is supported the same way but was not part of the decision. With no cutoff stored
nothing changes. Watch `RegLinkWithoutExpiry` / `SignupLinkWithoutExpiry` before the date to see
how many such links are still in use; the portal and the onboarding send mint a fresh link once
a legacy one is retired.
