/**
 * The stored legacy-link cutoff (security plan Task 4.3, review follow-up). One platform row,
 * `PLATFORM#SECURITY` / `LINK_LEGACY`, holding per kind the ISO time after which a legacy
 * (no kid) link of that kind is refused:
 *
 *   { refuseLegacyAfter: { capreport?: ISO, squad?: ISO, docreq?: ISO } }
 *
 * Absent row, absent kind or an unparseable value = off: legacy links keep verifying, exactly as
 * before. The cutoff applies only once the kind has a keyring (link-keys.ts), so it can never
 * refuse the links a keyless stage is still signing. Set it with
 * scripts/set-legacy-link-cutoff.ts. A link's own expiry already bounds a legitimate legacy link,
 * so the safe date is the last legacy send plus that kind's longest link life.
 *
 * Read on every link open (one GetItem; link opens are low volume, and no cache means a change
 * applies at once). A failed read is logged and counted (`LinkLegacyConfigUnreadable`) and treated
 * as off: the page's own reads would fail on the same fault, and failing closed here would turn a
 * DynamoDB blip into refusing links that are still valid.
 */
import type { LinkKind } from './link-keys.js';
import { emitMetric } from './metrics.js';

export const LINK_LEGACY_METRICS = { unreadable: 'LinkLegacyConfigUnreadable' } as const;

const KINDS: readonly LinkKind[] = ['capreport', 'squad', 'docreq'];

/** Parse the stored row into per-kind epoch ms. Bad values are dropped (and logged). Pure. */
export function parseLegacyCutoffs(
  row: Record<string, unknown> | null | undefined,
): Partial<Record<LinkKind, number>> {
  const raw = (row?.refuseLegacyAfter ?? {}) as Record<string, unknown>;
  const out: Partial<Record<LinkKind, number>> = {};
  for (const kind of KINDS) {
    const v = raw[kind];
    if (v === undefined || v === null || v === '') continue;
    const ms = typeof v === 'string' ? Date.parse(v) : NaN;
    if (Number.isFinite(ms)) out[kind] = ms;
    else console.error(`link legacy cutoff for ${kind} is not an ISO time; ignored`);
  }
  return out;
}

export type LinkLegacyReader = () => Promise<Record<string, unknown> | null>;

/** This kind's cutoff in epoch ms, or undefined (off). Never throws; see the module comment. */
export async function legacyRefusedAfterMs(
  kind: LinkKind,
  read: LinkLegacyReader | undefined,
): Promise<number | undefined> {
  if (!read) return undefined;
  try {
    return parseLegacyCutoffs(await read())[kind];
  } catch (err) {
    console.error('link legacy cutoff unreadable; treating as off', err);
    emitMetric(LINK_LEGACY_METRICS.unreadable, { LinkKind: kind });
    return undefined;
  }
}

// ───────────── Unexpiring registration and signup links (owner decision, Dec 2026) ─────────────
//
// The same row also holds, per UUID-token link kind, the time after which a link that carries
// NO expiry of its own stops working:
//
//   { refuseUnexpiringAfter: { registration?: ISO, 'official-signup'?: ISO, 'club-signup'?: ISO } }
//
// "Unexpiring" means a token minted before its kind stored an `expiresAt`: a registration token
// with no `expiresAt` (minted before Task 4.3, reg-links.ts), or a signup token with no
// `expiresAt` (Task 1.2, signup-links.ts; for those the cutoff replaces the derived
// `createdAt` + 30 days). Tokens that carry an `expiresAt` keep their own and ignore this.
//
// The owner's decision: legacy registration and official-signup links stop working 30 days after
// the deploy. The default to set is therefore deploy time + 30 days
// (`scripts/set-legacy-link-cutoff.ts --kind=registration --in-days=30 --apply` right after the
// deploy, and the same for `official-signup`); the owner picks the actual date. Absent row, kind
// or value = off (the links keep working and are counted), exactly as before. A failed read is
// counted (`LinkLegacyConfigUnreadable`) and read as off, for the reason the module comment gives.

/** The UUID-token link kinds whose pre-expiry links the row can retire. */
export type UnexpiringLinkKind = 'registration' | 'official-signup' | 'club-signup';
export const UNEXPIRING_LINK_KINDS: readonly UnexpiringLinkKind[] = [
  'registration',
  'official-signup',
  'club-signup',
];

/** Parse the stored row's `refuseUnexpiringAfter` into per-kind epoch ms. Bad values dropped. */
export function parseUnexpiringCutoffs(
  row: Record<string, unknown> | null | undefined,
): Partial<Record<UnexpiringLinkKind, number>> {
  const raw = (row?.refuseUnexpiringAfter ?? {}) as Record<string, unknown>;
  const out: Partial<Record<UnexpiringLinkKind, number>> = {};
  for (const kind of UNEXPIRING_LINK_KINDS) {
    const v = raw[kind];
    if (v === undefined || v === null || v === '') continue;
    const ms = typeof v === 'string' ? Date.parse(v) : NaN;
    if (Number.isFinite(ms)) out[kind] = ms;
    else console.error(`unexpiring link cutoff for ${kind} is not an ISO time; ignored`);
  }
  return out;
}

/** This kind's unexpiring-link cutoff in epoch ms, or undefined (off). Never throws. */
export async function unexpiringRefusedAfterMs(
  kind: UnexpiringLinkKind,
  read: LinkLegacyReader | undefined,
): Promise<number | undefined> {
  if (!read) return undefined;
  try {
    return parseUnexpiringCutoffs(await read())[kind];
  } catch (err) {
    console.error('unexpiring link cutoff unreadable; treating as off', err);
    emitMetric(LINK_LEGACY_METRICS.unreadable, { LinkKind: kind });
    return undefined;
  }
}
