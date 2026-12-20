/**
 * Key ids and per-kind keys for the signed public links (security plan Task 4.3): captain's
 * report (`/r/<token>`), squad selection (`/sq/<token>`) and document request (`/d/<token>`).
 *
 * Token shapes.
 *  - Legacy (v1): `<payload>.<sig>`, sig = HMAC(CaptainsReportLinkSecret, `<domain>.v1.<payload>`).
 *    Every link sent before this change looks like this, and it still verifies against that one
 *    shared secret, so nothing in anyone's inbox breaks.
 *  - Keyed (v2): `<kid>.<payload>.<sig>`, sig = HMAC(key, `<domain>.v2.<kid>.<payload>`). The key
 *    comes from this kind's own keyring, so a leaked squad key cannot sign a captain's report
 *    link, and the kid is inside the signed text, so it cannot be swapped.
 *
 * Keyrings. One SST secret per kind (see {@link LINK_KEY_SOURCES}), holding
 * `kid:secret[,kid:secret[,kid:secret]]`. The FIRST entry signs new links; every entry verifies.
 * That is the rotation path: add the next key second (both verify), then move it first (it
 * signs), then remove the old one once its last link has expired. Removing a kid revokes every
 * link signed with it at once. docs/runbooks/link-key-rotation.md has the steps.
 *
 * An empty keyring (the default until the owner sets the secret) signs legacy v1 tokens exactly
 * as before. A malformed one throws: a typo in a secret must stop sends loudly, never silently
 * fall back to the shared key.
 *
 * Other HMACs that use CaptainsReportLinkSecret (roster and forward-candidate handles, captain
 * candidate ids) are NOT link tokens and stay on that secret.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { fromSstResource } from './env.js';
import { emitMetric } from './metrics.js';

export type LinkKind = 'capreport' | 'squad' | 'docreq';

/** Where each kind's keyring comes from: the Lambda env var, else the linked SST secret. */
export const LINK_KEY_SOURCES: Record<LinkKind, { env: string; secret: string }> = {
  capreport: { env: 'CAPTAINS_REPORT_LINK_KEYS', secret: 'CaptainsReportLinkKeys' },
  squad: { env: 'SQUAD_LINK_KEYS', secret: 'SquadLinkKeys' },
  docreq: { env: 'DOC_REQUEST_LINK_KEYS', secret: 'DocRequestLinkKeys' },
};

/** Metric names this module emits (EMF, namespace SmartClub), dimension `LinkKind`. */
export const LINK_KEY_METRICS = {
  /** A legacy (no kid) link verified while the kind has a keyring: shows when they reach zero. */
  legacyAccepted: 'LinkTokenLegacyKey',
  /** A keyed link named a kid that is not in the keyring (revoked, or forged). */
  unknownKid: 'LinkTokenUnknownKid',
} as const;

export interface LinkKeyring {
  /** The key new links are signed with, or null (sign legacy v1 tokens). */
  current: { kid: string; secret: string } | null;
  /** Every key that verifies, by kid. */
  byKid: ReadonlyMap<string, string>;
}

const KID_RE = /^[A-Za-z0-9_-]{1,16}$/;
const MIN_SECRET_LENGTH = 32;
const MAX_KEYS = 3;

/** The keyring value is malformed. Thrown on use, so a bad secret fails sends loudly. */
export class LinkKeyConfigError extends Error {
  constructor(kind: LinkKind, reason: string) {
    super(`${LINK_KEY_SOURCES[kind].secret} is malformed: ${reason}`);
    this.name = 'LinkKeyConfigError';
  }
}

export const EMPTY_KEYRING: LinkKeyring = { current: null, byKid: new Map() };

/** Parse `kid:secret[,kid:secret...]`. Empty or blank means no keyring. */
export function parseLinkKeys(raw: string | undefined, kind: LinkKind): LinkKeyring {
  const value = (raw ?? '').trim();
  if (!value) return EMPTY_KEYRING;
  const entries = value.split(',').map((e) => e.trim());
  if (entries.length > MAX_KEYS) throw new LinkKeyConfigError(kind, `more than ${MAX_KEYS} keys`);
  const byKid = new Map<string, string>();
  let current: LinkKeyring['current'] = null;
  for (const entry of entries) {
    const at = entry.indexOf(':');
    if (at <= 0) throw new LinkKeyConfigError(kind, 'each entry must be kid:secret');
    const kid = entry.slice(0, at);
    const secret = entry.slice(at + 1);
    if (!KID_RE.test(kid))
      throw new LinkKeyConfigError(kind, 'a kid is 1-16 letters, digits, - or _');
    if (secret.length < MIN_SECRET_LENGTH)
      throw new LinkKeyConfigError(kind, `kid ${kid}: secret shorter than ${MIN_SECRET_LENGTH}`);
    if (byKid.has(kid)) throw new LinkKeyConfigError(kind, `kid ${kid} listed twice`);
    byKid.set(kid, secret);
    current ??= { kid, secret };
  }
  return { current, byKid };
}

const cache = new Map<LinkKind, { raw: string; ring: LinkKeyring }>();

/** This kind's keyring from the environment (parsed once per distinct value). */
export function linkKeyring(kind: LinkKind, env: NodeJS.ProcessEnv = process.env): LinkKeyring {
  const src = LINK_KEY_SOURCES[kind];
  const raw = env[src.env] ?? fromSstResource(src.secret, 'value', env) ?? '';
  const hit = cache.get(kind);
  if (hit && hit.raw === raw) return hit.ring;
  const ring = parseLinkKeys(raw, kind);
  cache.set(kind, { raw, ring });
  return ring;
}

const b64url = (b: Buffer) => b.toString('base64url');

function macV1(domain: string, secret: string, payload: string): Buffer {
  return createHmac('sha256', secret).update(`${domain}.v1.${payload}`).digest();
}

function macV2(domain: string, secret: string, kid: string, payload: string): Buffer {
  return createHmac('sha256', secret).update(`${domain}.v2.${kid}.${payload}`).digest();
}

function sigMatches(sig: string, expected: Buffer): boolean {
  let given: Buffer;
  try {
    given = Buffer.from(sig, 'base64url');
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Sign an encoded payload for `domain` (e.g. `squad-link`): keyed v2 when the kind has a
 * keyring, legacy v1 with `legacySecret` otherwise.
 */
export function signLinkPayload(
  domain: string,
  payload: string,
  legacySecret: string,
  ring: LinkKeyring,
): string {
  if (!ring.current) return `${payload}.${b64url(macV1(domain, legacySecret, payload))}`;
  const { kid, secret } = ring.current;
  return `${kid}.${payload}.${b64url(macV2(domain, secret, kid, payload))}`;
}

/**
 * Check a token's signature. Returns the encoded payload when it verifies, else null. A legacy
 * two-part token verifies against `legacySecret`; a three-part one against its kid's key.
 * Expiry and payload shape are the caller's checks.
 */
export function verifyLinkSignature(
  kind: LinkKind,
  domain: string,
  token: string,
  legacySecret: string,
  ring: LinkKeyring,
): string | null {
  if (typeof token !== 'string' || token.length > 600) return null;
  const parts = token.split('.');
  if (parts.length === 2) {
    const [payload, sig] = parts;
    if (!payload || !sig || !legacySecret) return null;
    if (!sigMatches(sig, macV1(domain, legacySecret, payload))) return null;
    if (ring.current) emitMetric(LINK_KEY_METRICS.legacyAccepted, { LinkKind: kind });
    return payload;
  }
  if (parts.length === 3) {
    const [kid, payload, sig] = parts;
    if (!KID_RE.test(kid) || !payload || !sig) return null;
    const secret = ring.byKid.get(kid);
    if (!secret) {
      emitMetric(LINK_KEY_METRICS.unknownKid, { LinkKind: kind });
      return null;
    }
    return sigMatches(sig, macV2(domain, secret, kid, payload)) ? payload : null;
  }
  return null;
}
