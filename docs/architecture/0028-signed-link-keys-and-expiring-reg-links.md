# ADR 0028 — Key ids for signed links, expiring registration links, bounded ID uploads

**Status:** Proposed (December 2026). Built on `feat/security-phase4-links` (security plan
Task 4.3), stacked on the Phase 1 and Phase 2 security branches. Not yet reviewed or deployed.

## Context

The Polarsteps exposure (September 2026) showed what happens when share links outlive their
purpose: links kept working after the owner changed visibility, and nothing could revoke one
class of link without revoking all of them. Smart Club had three versions of that problem.

- **Player registration links** (`/register/:clubId?t=<uuid>`) never expired. A link pasted into
  a WhatsApp group in 2025 still opened the form and the presign route today. The token also
  rode in `?t=` on every POST, so it landed in browser history and any URL log.
- **Captain's-report, squad-selection and document-request links** (`/r/`, `/sq/`, `/d/`) are
  HMAC-signed and expire, but all three kinds were signed with ONE secret
  (`CaptainsReportLinkSecret`) and carried no key id. Rotating that secret would have killed
  every link of every kind at once, and also changed the opaque roster and candidate handles
  derived from the same secret. In practice it could never be rotated.
- **Public ID uploads** used a presigned PUT, which carries no size limit, and the submit
  trusted the `size` and `contentType` the form sent. A leaked link could park a large object of
  any type under a club's prefix and register it as an "ID document".

Club and official signup links already gained a 30-day expiry and a POST-body token in Task 1.2
(`signup-links.ts`, `docs/api/signup.md`).

## Decision

### Registration links expire after 30 days

- New links store `expiresAt` (epoch seconds, also the table TTL) on the `TOKEN#` item and the
  ISO time on `club.playerRegLink`. The public routes answer an expired link with
  `410 link_expired` (`reg-links.ts`).
- **Links minted before this change keep working until a stored cutoff.** Unlike the signup
  links, which expire 30 days after `createdAt`, a legacy registration link has no derived
  expiry: chairs shared these with whole squads, and expiring every one on deploy day would lock
  players out mid-season. Each use is counted (`RegLinkWithoutExpiry`). **Owner decision (Dec
  2026):** legacy registration and official-signup links stop 30 days after the deploy. The
  cutoff is a stored row, not code: `refuseUnexpiringAfter.<kind>` on `PLATFORM#SECURITY` /
  `LINK_LEGACY` (`link-legacy.ts`), default deploy + 30 days, the actual date set by the owner
  with `scripts/set-legacy-link-cutoff.ts` (runbook §6). After it a legacy link answers `410
link_expired` (`reason: 'retired'`), counted as `RegLinkRetired` / `SignupLinkRetired`; for a
  legacy signup link the cutoff replaces its `createdAt` + 30 days. No row = no change.
- Renewal is automatic: the portal mints a fresh link when a chair or admin opens an expired
  one, and the onboarding send mints instead of re-sending a dead link. The old token is
  deleted in both cases, as manual regeneration always did.
- A token is accepted only while it equals the club's `playerRegLink.token` (the check the
  signup links already made). Deleting the old token is then tidying, not the revocation: a
  token left behind by racing renewals, a failed pointer write or a failed delete is dead too.
- The registration submit accepts only an `objectKey` of the exact shape its presign mints
  (`<tenant>/<clubId>/reg-<uuid>-id.<ext>`), not anything under the club prefix: other routes
  write under that prefix with no size bound, and the HEAD check only holds for an object
  nobody can rewrite afterwards.
- The page reads `?t=` once, removes it from the address bar (`useLinkToken`, as Task 1.2 did for
  the signup pages) and sends the token in the POST bodies. The POSTs still accept `?t=` for a
  page loaded before the release.

### Signed links carry a key id, one keyring per kind

- New SST secrets `CaptainsReportLinkKeys`, `SquadLinkKeys`, `DocRequestLinkKeys`, each
  `kid:secret[,kid:secret[,kid:secret]]` (`link-keys.ts`). The first entry signs; every entry
  verifies. That is the rotation path: add the next key second, then move it first, then remove
  the old one after its last link has expired. Removing a kid revokes its links at once.
- A keyed token is `<kid>.<payload>.<sig>`, sig = HMAC(key, `<domain>.v2.<kid>.<payload>`). The
  kid is inside the signed text, so it cannot be swapped, and the domain keeps one kind's token
  from verifying as another's even if two keyrings held the same material.
- **Legacy tokens** (`<payload>.<sig>`, no kid) still verify against `CaptainsReportLinkSecret`,
  so every link already in an inbox keeps working. Each one accepted while a keyring is set is
  counted (`LinkTokenLegacyKey`); rotating `CaptainsReportLinkSecret` revokes them all.
- **Legacy cutoff (stored, off by default).** The row `PLATFORM#SECURITY` / `LINK_LEGACY` holds,
  per kind, a time after which legacy links of that kind stop verifying (`link-legacy.ts`, set
  with `scripts/set-legacy-link-cutoff.ts`). It ends the shared secret's role as a master
  signing key for that kind without rotating it. It applies only while the kind has a keyring,
  since with none every new link is still legacy. Refusals are counted
  (`LinkTokenLegacyRefused`); a failed read of the row is counted and treated as off.
  **The owner decides** the dates, once `LinkTokenLegacyKey` shows legacy links have stopped.
- An empty keyring (the default) signs legacy tokens exactly as before, so deploying this changes
  nothing until the owner sets a secret. A malformed keyring throws on send, so a typo stops
  sends loudly instead of falling back to the shared secret. Opening a link degrades instead
  (`verifyingKeyring`): legacy links still open, keyed links of that kind answer "not valid"
  until the value is fixed, and each open is counted (`LinkKeyringInvalid`), so a typo does not
  turn every public page of that kind into a 500.
- The roster, forward-candidate and captain-candidate handles stay on `CaptainsReportLinkSecret`.
  They are request-scoped ids, not bearer links, and moving them would change ids mid-request.

### Public ID uploads are bounded at S3 and checked again on submit

- `POST /register/:clubId/id-doc/upload-url` returns a presigned **POST** whose policy pins
  `content-length-range` 1 byte to 5 MB and the Content-Type. The presigned PUT is removed.
- The submit HEADs the object and stores the size and type S3 reports; a missing object is a 400,
  and an empty, oversized or non-image/PDF object is deleted and refused. This mirrors the
  document-request link's `completeDocRequestUpload`.
- **Public uploads are staged (owner decision, Dec 2026).** The grant writes only under the
  bucket's top-level `staging/` prefix (`staging/<tenant>/<clubId>/reg-<uuid>-id.<ext>`); the
  submit accepts only that shape, HEADs it, then copies it to the final key
  (`<tenant>/<clubId>/reg-<uuid>-id.<ext>`, CopyObject pinned to the HEAD's ETag) and deletes the
  staged object. The final uuid is fresh for every submit, so a refused double submit deletes only
  its own copy. A lifecycle rule expires `staging/` after 2 days (`infra/uploads.ts`), so an
  upload never submitted does not outlive the attempt, and a browser grant can never write a key
  a row references. `staging` is a reserved tenant slug and tenant erasure clears
  `staging/<tenant>/`. The bucket's CORS is bucket-wide, so the existing POST rule covers the new
  prefix. The document-request link's upload moves to `staging/` on its own branch
  (`feat/security-doc-request-post`).

## Consequences

- **Old links:** every captain's-report, squad and document-request link already sent keeps
  working. Legacy registration links keep working. New registration links stop after 30 days and
  the portal renews them on open; a chair who pasted a link into a group must share the new one.
- **Old SPAs:** a register page loaded before the release still works for the page and the
  submit (both accept `?t=`), but its ID upload fails, because it PUTs to an `uploadUrl` the API no
  longer returns. Reloading the page loads the new bundle. The SPA and the API deploy together.
- The document-request link's own upload (`/doc-request-link/:token/upload-url`) now mints the
  same presigned POST (`content-length-range` 1 byte to 5 MB plus the Content-Type), answering
  `{ objectKey, contentType, post: { url, fields } }`; the old `uploadUrl` PUT is gone and its
  completion still HEAD-verifies the stored object. As with the register page, a `/d/<token>` page
  loaded before that release fails its upload until it is reloaded; the SPA and API deploy together.
- **Doc-request uploads are staged, and the first one wins (owner decisions, Dec 2026).** The
  presign key is `staging/<tenant>/<clubId>/player-id-<uuid>.<ext>`. `complete` accepts only that
  shape. It HEADs the object and claims the request row for that key with a conditional write.
  It then copies the object to the final key (`<tenant>/<clubId>/…`, pinned to the HEAD's ETag),
  deletes the staged copy and records the final key. The final uuid is fresh for every complete,
  so two completes of one upload never share an object. A second complete is refused with
  `409 { code: 'DOC_REQUEST_ALREADY_COMPLETED', kind: 'completed' }` and its upload is deleted:
  a double tap, a second device or a replay. The first document is kept. A retry of the same key
  keeps the claim. A claim older than 2 minutes (a complete that died) can be taken over. Any
  failure after the claim releases it. The `staging/` lifecycle rule (2 days, from the phase 4
  branch) expires what nobody completes. **Deploy order:** this branch must carry the phase 4
  `staging/` lifecycle rule before it deploys, so merge phase 4 → phase 6 → this branch first. A
  `/d/` page loaded before the release posts to the old key shape. Its complete then answers 400
  ("does not belong to this request") until the page is reloaded.
- Three more secrets join the API and puller Lambda environments (about 250 bytes).

## Owner steps

Before or after the deploy, per stage (nothing breaks while they are unset):

```
sst secret set CaptainsReportLinkKeys "k1:$(openssl rand -hex 32)" --stage <stage>
sst secret set SquadLinkKeys "k1:$(openssl rand -hex 32)" --stage <stage>
sst secret set DocRequestLinkKeys "k1:$(openssl rand -hex 32)" --stage <stage>
```

Then deploy (secrets are read at deploy). Rotation: `docs/runbooks/link-key-rotation.md`.
