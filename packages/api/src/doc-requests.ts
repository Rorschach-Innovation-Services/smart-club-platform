/**
 * Player document requests (admin console "Request ID document").
 *
 * An admin selects players; each reachable adult gets an email + WhatsApp carrying a personal
 * signed link (`/d/<token>`) to a public page where they upload the document, which lands on
 * their row exactly as a console upload would (`idDocMeta`). ID document only for now, but the
 * request and the message are parameterised by `docKey` + display name.
 *
 * Records: `DOCREQ#<naturalKey>#<docKey>` (one per player + doc) and the token pointer
 * `DOCREQLINK#<requestId>` in the tenant's DOCREQ partition (keys.ts). The token carries only
 * the random `requestId` — never the natural key (it is derived from the ID number).
 *
 * Link lifecycle: a resend to a PENDING request extends its expiry and re-signs (the old token
 * keeps verifying until its own `e`); a COMPLETED request gets a fresh one. A request dies when
 * the document arrives by ANY path (this link, or the console's PATCH id-doc), and a link whose
 * player is no longer at the stored club (deleted, erased, moved) is terminally invalid — a
 * request does not follow a moved player.
 *
 * PII: the natural key never leaves the server (not in links, S3 keys, logs or responses); the
 * public page gets the first name and branding only. Stored send results drop addresses.
 */
import { randomUUID } from 'node:crypto';
import {
  linkKeyring,
  verifyingKeyring,
  signLinkPayload,
  verifyLinkSignature,
  type LinkKeyring,
} from './link-keys.js';
import { HttpError } from './auth.js';
import { legacyRefusedAfterMs } from './link-legacy.js';
import { orgCopy } from './branding.js';
import type * as RepoNs from './repo.js';
import type {
  DocRequest,
  DocRequestLink,
  PlayerRegistration,
  SendResult,
  TenantConfig,
} from './types.js';

type RepoModule = typeof RepoNs;

// ───────────────────────── Catalogue ─────────────────────────

/** Documents a request can ask for. Adding one needs no new Meta template (docName is {{3}}). */
export const DOC_REQUEST_DOCS: Record<string, { name: string }> = {
  idDoc: { name: 'ID document' },
};

/** How long a freshly signed link works. */
export const DOC_REQUEST_LINK_DAYS = 14;

/** Public presigns per link per hour (a player retrying a few photos, never a flood). */
export const DOC_REQUEST_UPLOADS_PER_HOUR = 10;

export const MAX_ID_DOC_BYTES = 5 * 1024 * 1024; // 5 MB — same cap as the console route
export const ID_DOC_TYPES = new Set(['image/jpeg', 'image/png', 'application/pdf']);

// ───────────────────────── Link tokens (domain-separated) ─────────────────────────

export interface DocRequestLinkPayload {
  /** tenant */
  t: string;
  /** request id (random uuid) */
  q: string;
  /** expiry, epoch seconds */
  e: number;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/**
 * Domain `docreq-link`, so a squad or captain's-report token never verifies here. Legacy v1
 * with `secret` until the DocRequestLinkKeys keyring is set, then keyed (link-keys.ts).
 */
export function signDocRequestLinkToken(
  p: DocRequestLinkPayload,
  secret: string,
  ring: LinkKeyring = linkKeyring('docreq'),
): string {
  return signLinkPayload('docreq-link', b64url(JSON.stringify(p)), secret, ring);
}

/** Valid up to and including `e`, expired after. */
export function docRequestLinkExpired(nowMs: number, e: number): boolean {
  return nowMs / 1000 > e;
}

export type DocRequestTokenCheck =
  | { ok: true; payload: DocRequestLinkPayload }
  | { ok: false; reason: 'invalid' | 'expired' };

/** Legacy tokens check against `secret`, keyed ones against their kid (link-keys.ts). */
export function verifyDocRequestLinkToken(
  token: string,
  secret: string,
  nowMs: number,
  ring: LinkKeyring = verifyingKeyring('docreq'),
  legacyRefusedAfterMs?: number,
): DocRequestTokenCheck {
  const payload = verifyLinkSignature('docreq', 'docreq-link', token, secret, ring, {
    nowMs,
    refusedAfterMs: legacyRefusedAfterMs,
  });
  if (payload === null) return { ok: false, reason: 'invalid' };
  let p: DocRequestLinkPayload;
  try {
    p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!p || typeof p.t !== 'string' || typeof p.q !== 'string' || typeof p.e !== 'number')
    return { ok: false, reason: 'invalid' };
  if (docRequestLinkExpired(nowMs, p.e)) return { ok: false, reason: 'expired' };
  return { ok: true, payload: p };
}

// ───────────────────────── Send-side rules ─────────────────────────

const EMAIL_RE = /^[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}$/;

export type DocRequestSendStatus =
  | 'sent'
  | 'failed'
  | 'skipped_minor'
  | 'skipped_no_contact'
  | 'skipped_whatsapp_unavailable'
  | 'skipped_not_found';

/**
 * Pre-send reachability (no DOCREQ is created for a skip). Minors are never contacted directly;
 * a player with neither email nor cell has no channel; a cell-only player has none while
 * WhatsApp is off for the tenant or its template is not approved.
 */
export function docRequestSkipReason(
  player: Pick<PlayerRegistration, 'isMinor' | 'email' | 'cell'>,
  whatsappUsable: boolean,
  hasCell: (cell: string | undefined) => boolean,
): DocRequestSendStatus | null {
  if (player.isMinor) return 'skipped_minor';
  const email = EMAIL_RE.test((player.email ?? '').trim());
  const cell = hasCell(player.cell);
  if (!email && !cell) return 'skipped_no_contact';
  if (!email && !whatsappUsable) return 'skipped_whatsapp_unavailable';
  return null;
}

/**
 * Aggregate one player's channel results: any channel sent ⇒ `sent`; every channel skipped ⇒
 * `skipped_whatsapp_unavailable` when the WhatsApp leg was the template gate, else
 * `skipped_no_contact`; otherwise `failed`.
 */
export function aggregateDocRequestStatus(
  results: SendResult[],
  templatePendingError: string,
): DocRequestSendStatus {
  if (results.some((r) => r.status === 'sent')) return 'sent';
  if (results.length && results.every((r) => r.status === 'skipped')) {
    return results.some((r) => r.channel === 'whatsapp' && r.error === templatePendingError)
      ? 'skipped_whatsapp_unavailable'
      : 'skipped_no_contact';
  }
  return 'failed';
}

/** "Thu 19 Nov 2026" in SAST (every tenant is South African — ADR 0008). */
export function fmtDocRequestExpiry(iso: string): string {
  return new Date(Date.parse(iso)).toLocaleDateString('en-ZA', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Africa/Johannesburg',
  });
}

// ───────────────────────── Public link: resolve ─────────────────────────

export type LinkedDocRequest = {
  tenant: string;
  request: DocRequest;
  link: DocRequestLink;
  player: PlayerRegistration;
};

/**
 * Resolve a token to its live request + player. Throws HttpError with a machine-readable
 * `kind`: 404 `invalid` (bad signature, unknown/re-minted request, cancelled, or the player is
 * no longer at the stored club), 410 `expired`. A COMPLETED request resolves (state
 * `completed`) so the page can say so; callers that write must check `request.status`.
 */
export async function loadLinkedDocRequest(
  repo: Pick<RepoModule, 'getDocRequestLink' | 'getDocRequest' | 'getPlayer'> &
    Partial<Pick<RepoModule, 'getLinkLegacyConfig'>>,
  token: string,
  nowMs: number,
  secret: string,
): Promise<LinkedDocRequest> {
  const invalid = () => new HttpError(404, 'this link is not valid', { kind: 'invalid' });
  const check = verifyDocRequestLinkToken(
    token,
    secret,
    nowMs,
    verifyingKeyring('docreq'),
    await legacyRefusedAfterMs('docreq', repo.getLinkLegacyConfig),
  );
  if (!check.ok) {
    if (check.reason === 'expired')
      throw new HttpError(410, 'this link has expired', { kind: 'expired' });
    throw invalid();
  }
  const { t: tenant, q: requestId } = check.payload;
  const link = await repo.getDocRequestLink(tenant, requestId);
  if (!link) throw invalid();
  const request = await repo.getDocRequest(tenant, link.naturalKey, link.docKey);
  // A re-minted request (a completed one re-requested) has a new id: the old link is dead.
  if (!request || request.requestId !== requestId || request.status === 'cancelled')
    throw invalid();
  // Moved / deleted / erased: the request dies with the club row; it never follows the player.
  const player = await repo.getPlayer(tenant, request.clubId, request.naturalKey);
  if (!player) throw invalid();
  return { tenant, request, link, player };
}

/** The public page payload: first name, the doc, branding and the state. Never a key. */
export function docRequestLinkPayload(
  found: LinkedDocRequest,
  cfg: TenantConfig | null,
  clubName: string,
) {
  const { tenant, request, player } = found;
  return {
    state: request.status === 'completed' ? ('completed' as const) : ('pending' as const),
    firstName: player.firstName,
    docName: request.docName,
    clubName,
    linkExpiresAt: request.linkExpiresAt,
    maxBytes: MAX_ID_DOC_BYTES,
    tenantBranding: {
      name: cfg ? orgCopy(cfg).name : tenant,
      logoUrl: cfg?.branding?.logoUrl ?? '',
      colors: cfg?.branding?.colors ?? {},
    },
  };
}

// ───────────────────────── Public link: complete ─────────────────────────

export interface DocRequestUploadDeps {
  repo: Pick<
    RepoModule,
    | 'getPlayer'
    | 'updatePlayer'
    | 'completeDocRequest'
    | 'getDocRequest'
    | 'claimDocRequestUpload'
    | 'releaseDocRequestUploadClaim'
  >;
  /** The stored object's REAL size + content type (S3 HEAD / local stat), or null if absent. */
  headObject: (
    objectKey: string,
  ) => Promise<{ size: number; contentType: string; etag?: string } | null>;
  /**
   * Copy the staged upload to its final key (pinned to `etag` where S3 gives one) and delete the
   * staged object. Throws an HttpError 400 when the staged bytes changed or vanished.
   */
  promoteObject: (stagedKey: string, finalKey: string, etag?: string) => Promise<void>;
  /** Best-effort object delete (S3 / local sink). */
  deleteObject: (objectKey: string) => Promise<void>;
  now: () => string;
  isVersionConflict: (err: unknown) => boolean;
}

/** The typed code of a second upload to a request that already has its document (409). */
export const DOC_REQUEST_ALREADY_COMPLETED = 'DOC_REQUEST_ALREADY_COMPLETED';

/** A claim older than this belongs to a complete that died: the next upload may take it over. */
export const DOC_REQUEST_CLAIM_STALE_MS = 2 * 60 * 1000;

/**
 * Public (link) uploads land under `staging/` and are copied to the final key on complete
 * (owner decision, Dec 2026; the registration upload does the same). The bucket's lifecycle
 * rule expires `staging/` after 2 days, so an upload nobody completes never lingers.
 */
export const DOC_REQUEST_STAGING_PREFIX = 'staging/';

/** The only object keys a link may complete: this tenant + club's STAGED `player-id-` key. */
export function docRequestObjectKeyOk(tenant: string, clubId: string, objectKey: string): boolean {
  const re = /^player-id-[0-9a-f-]{36}\.(jpg|png|pdf)$/;
  for (const prefix of [
    `${DOC_REQUEST_STAGING_PREFIX}${tenant}/${clubId}/`,
    `local/${DOC_REQUEST_STAGING_PREFIX}${tenant}/${clubId}/`,
  ]) {
    if (objectKey.startsWith(prefix) && re.test(objectKey.slice(prefix.length))) return true;
  }
  return false;
}

/**
 * A NEW final key for one complete of a staged link upload:
 * `<tenant>/<clubId>/player-id-<fresh uuid>.<ext>` (keeping a `local/` marker). Never derived
 * from the staged name: two completes of one upload both hold its claim, and sharing a final
 * object would let the refused one delete the document the player's row names. Call only with
 * a key docRequestObjectKeyOk accepts.
 */
export function docRequestFinalKey(stagedKey: string): string {
  const local = stagedKey.startsWith('local/') ? 'local/' : '';
  const key = stagedKey.slice(local.length + DOC_REQUEST_STAGING_PREFIX.length);
  return `${local}${key.slice(0, key.lastIndexOf('/'))}/player-id-${randomUUID()}${key.slice(key.lastIndexOf('.'))}`;
}

const alreadyCompleted = () =>
  new HttpError(409, 'a document was already uploaded for this request', {
    kind: 'completed',
    code: DOC_REQUEST_ALREADY_COMPLETED,
  });

/**
 * Record an uploaded document on the player through a link. Anonymous route, so nothing the
 * client asserts is trusted: the key must be this club's STAGED `player-id-` key, and size +
 * type come from the stored object itself.
 *
 * First upload wins (owner decision, Dec 2026): before anything is written, the request row is
 * CLAIMED for this object key by a conditional write. A second complete (a double tap, a second
 * device, a replayed request) finds the claim held or the request completed and is refused with
 * 409 `DOC_REQUEST_ALREADY_COMPLETED`; its upload is deleted and the first document is kept. A
 * retry of the SAME key keeps the claim, and a claim older than {@link DOC_REQUEST_CLAIM_STALE_MS}
 * (a complete that died) can be taken over.
 *
 * Then: the staged object is promoted to its final key, and the player write is
 * version-conditioned and retried once on a conflict (an anonymous page cannot ask the player
 * to refetch); the REPLACED object is deleted only AFTER the write succeeds. Refuses (409
 * `on_file`) when a document arrived by another path after the request was made — a live link
 * never overwrites it — and completes the request. Any failure after the claim releases it and
 * deletes the promoted copy.
 */
export async function completeDocRequestUpload(
  deps: DocRequestUploadDeps,
  found: LinkedDocRequest,
  objectKey: unknown,
): Promise<PlayerRegistration> {
  const { tenant, request } = found;
  if (request.status !== 'pending') throw alreadyCompleted();
  if (typeof objectKey !== 'string' || !docRequestObjectKeyOk(tenant, request.clubId, objectKey))
    throw new HttpError(400, 'objectKey does not belong to this request');
  const head = await deps.headObject(objectKey);
  if (!head) throw new HttpError(400, 'upload not found — please try again');
  if (head.size <= 0 || head.size > MAX_ID_DOC_BYTES || !ID_DOC_TYPES.has(head.contentType)) {
    await deps.deleteObject(objectKey);
    throw new HttpError(400, 'file must be a non-empty image (JPG/PNG) or PDF under 5 MB');
  }

  const claimedAt = deps.now();
  const claimed = await deps.repo.claimDocRequestUpload(
    tenant,
    request.naturalKey,
    request.docKey,
    {
      requestId: request.requestId,
      objectKey,
      at: claimedAt,
      staleBefore: new Date(Date.parse(claimedAt) - DOC_REQUEST_CLAIM_STALE_MS).toISOString(),
    },
  );
  if (!claimed) {
    // Delete the refused upload, never the winner's: re-read who holds the claim first.
    const current = await deps.repo.getDocRequest(tenant, request.naturalKey, request.docKey);
    if (current?.uploadClaimKey !== objectKey) await deps.deleteObject(objectKey);
    console.warn(
      JSON.stringify({ msg: 'doc-request-second-upload-refused', requestId: request.requestId }),
    );
    throw alreadyCompleted();
  }

  const finalKey = docRequestFinalKey(objectKey);
  const release = () =>
    deps.repo
      .releaseDocRequestUploadClaim(tenant, request.naturalKey, request.docKey, objectKey)
      .catch((err) => console.warn('doc-request: failed to release the upload claim', err));
  try {
    await deps.promoteObject(objectKey, finalKey, head.etag);
  } catch (err) {
    await release();
    throw err;
  }

  let written = false;
  try {
    for (let attempt = 0; ; attempt++) {
      const player = await deps.repo.getPlayer(tenant, request.clubId, request.naturalKey);
      if (!player) throw new HttpError(404, 'this link is not valid', { kind: 'invalid' });
      const current = player.idDocMeta;
      // Staleness guard: a document that arrived (any path) after the request was made wins.
      if (current?.uploadedAt && current.uploadedAt > request.createdAt) {
        await deps.repo.completeDocRequest(tenant, request.naturalKey, request.docKey, {
          at: deps.now(),
          via: 'console',
          requestId: request.requestId,
        });
        throw new HttpError(409, 'your document is already on file', { kind: 'on_file' });
      }
      let updated: PlayerRegistration;
      try {
        updated = await deps.repo.updatePlayer(tenant, request.clubId, request.naturalKey, {
          idDocMeta: {
            objectKey: finalKey,
            size: head.size,
            contentType: head.contentType,
            uploadedAt: deps.now(),
          },
          version: player.version,
        });
      } catch (err) {
        if (deps.isVersionConflict(err) && attempt === 0) continue;
        if (deps.isVersionConflict(err))
          throw new HttpError(409, 'your registration changed — please try again');
        throw err;
      }
      written = true;
      // Delete the replaced object only now the new pointer is durable (POPIA minimisation).
      const prevKey = current?.objectKey;
      if (prevKey && prevKey !== finalKey) {
        try {
          await deps.deleteObject(prevKey);
        } catch (err) {
          console.warn('doc-request: failed to delete the replaced ID document', err);
        }
      }
      await deps.repo.completeDocRequest(tenant, request.naturalKey, request.docKey, {
        at: deps.now(),
        via: 'link',
        requestId: request.requestId,
      });
      return updated;
    }
  } catch (err) {
    if (!written) {
      await deps.deleteObject(finalKey);
      await release();
    }
    throw err;
  }
}
