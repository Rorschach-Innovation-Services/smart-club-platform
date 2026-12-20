/**
 * Player ref v2 (sync contract §11): a peppered player ref.
 *
 * A v1 player ref `smartclub:<t>:player:<naturalKey>` carries the natural key, an UNSALTED
 * sha256 of the identity string (`player-identity.ts`), so a 13-digit SA ID behind it can be
 * brute-forced. The v2 ref replaces the natural key with
 *
 *   `v2.<pepperKid>.<lowercase hex HMAC-SHA256(pepperSecret, identity)>`
 *
 * where `identity` is EXACTLY the lowercased string `playerNaturalKey` hashes. The pepper is the
 * SST secret `SyncRefPepper` (env `SYNC_REF_PEPPER`), `<pepperKid>:<secret>`; medicoach holds the
 * same pepper(s).
 *
 * Rollout: the v2 key is stored on each player row (`syncRefV2Key`, stamped on write and by
 * `scripts/backfill-sync-ref-v2.ts`) and pushed as `refV2` next to `ref` (dual-write). The
 * per-tenant switch `features.syncRefV2Only` (operator-only, absent = off) then makes `ref` the
 * v2 form and drops `refV2`; it never takes effect while the pepper is unset.
 *
 * PERSONAL DATA: an identity string holds the raw ID number and a v2 key is still a hash of it.
 * Never log either; counts only.
 */
import { createHash, createHmac } from 'node:crypto';
import { syncRefPepperRaw } from './env.js';
import { hasFeature } from './features.js';
import { playerIdentity } from './player-identity.js';
import type { PlayerRegistration, TenantConfig } from './types.js';

/** A pepper id as medicoach accepts it. */
export const SYNC_REF_PEPPER_KID_PATTERN = /^[a-z0-9-]{1,32}$/;
/** The shape of a stored / sent v2 key (the part after `smartclub:<t>:player:`). */
export const SYNC_REF_V2_KEY_PATTERN = /^v2\.[a-z0-9-]{1,32}\.[0-9a-f]{64}$/;
/** The per-tenant "emit v2 only" switch (deploy step 4): `TenantConfig.features.syncRefV2Only`. */
export const SYNC_REF_V2_ONLY_FEATURE = 'syncRefV2Only';

export interface SyncRefPepper {
  kid: string;
  secret: string;
}

/**
 * Parse `<pepperKid>:<secret>` (split on the first `:`). Empty ⇒ no pepper and no problem;
 * malformed ⇒ no pepper plus a problem (which never echoes the value). Never throws.
 */
export function parseSyncRefPepper(raw: string | null | undefined): {
  pepper: SyncRefPepper | null;
  problem: string | null;
} {
  const text = (raw ?? '').trim();
  if (!text) return { pepper: null, problem: null };
  const at = text.indexOf(':');
  const kid = at > 0 ? text.slice(0, at) : '';
  const secret = at > 0 ? text.slice(at + 1) : '';
  if (!SYNC_REF_PEPPER_KID_PATTERN.test(kid) || !secret)
    return {
      pepper: null,
      problem:
        'SyncRefPepper is malformed (expected <pepperKid>:<secret>, pepperKid [a-z0-9-]{1,32}): ' +
        'player pushes carry no refV2',
    };
  return { pepper: { kid, secret }, problem: null };
}

type Reporter = (level: 'warn' | 'error', problem: string) => void;

let report: Reporter = (level, problem) => {
  if (level === 'warn') {
    console.warn(`[medicoach-sync] ${problem}`);
    return;
  }
  console.error(`[medicoach-sync] ${problem}`);
  // Lazy and fire-and-forget, like the sync keyring's report: never fails the caller.
  void import('./instrument.js')
    .then(({ Sentry }) =>
      Sentry.captureException(new Error(problem), { tags: { job: 'sync-ref-v2' } }),
    )
    .catch(() => undefined);
};

/** Replace the problem reporter (tests); returns the previous one. */
export function setSyncRefProblemReporter(next: Reporter): Reporter {
  const prev = report;
  report = next;
  return prev;
}

let pepperCache: { raw: string; pepper: SyncRefPepper | null } | null = null;

/**
 * The deployed pepper, parsed once per distinct value; an unset pepper is logged once (warn), a
 * malformed one loudly (error + Sentry). Never throws.
 */
export function syncRefPepper(): SyncRefPepper | null {
  try {
    const raw = syncRefPepperRaw();
    if (pepperCache?.raw === raw) return pepperCache.pepper;
    const { pepper, problem } = parseSyncRefPepper(raw);
    pepperCache = { raw, pepper };
    if (problem) report('error', problem);
    else if (!pepper) report('warn', 'SyncRefPepper is unset: player pushes carry no refV2');
    return pepper;
  } catch {
    return null;
  }
}

/** The v2 key for an identity string: `v2.<pepperKid>.<hex HMAC-SHA256(secret, identity)>`. */
export function syncRefV2Key(identity: string, pepper: SyncRefPepper): string {
  return `v2.${pepper.kid}.${createHmac('sha256', pepper.secret).update(identity, 'utf8').digest('hex')}`;
}

type IdentityRow = Partial<PlayerRegistration> & { naturalKey?: string };

/**
 * The v2 key derived from a player row, or null: no pepper, or the row's identity fields no
 * longer hash to its natural key (a name-dob person renamed since, a hand-edited row) — a key
 * derived from them would name someone else, so none is derived.
 */
export function deriveSyncRefV2Key(
  player: IdentityRow,
  pepper: SyncRefPepper | null,
): string | null {
  if (!pepper || !player.naturalKey) return null;
  const identity = playerIdentity(player);
  if (createHash('sha256').update(identity).digest('hex') !== player.naturalKey) return null;
  return syncRefV2Key(identity, pepper);
}

/** The row's stored v2 key when well-formed, else one derived from the row (or null). */
export function playerSyncRefV2Key(
  player: IdentityRow & { syncRefV2Key?: unknown },
  pepper: SyncRefPepper | null = syncRefPepper(),
): string | null {
  const stored = player.syncRefV2Key;
  if (typeof stored === 'string' && SYNC_REF_V2_KEY_PATTERN.test(stored)) return stored;
  return deriveSyncRefV2Key(player, pepper);
}

/** The first v2 key any of a person's rows yields (stored first, then derived), or null. */
export function personSyncRefV2Key(
  rows: ReadonlyArray<IdentityRow & { syncRefV2Key?: unknown }>,
  pepper: SyncRefPepper | null = syncRefPepper(),
): string | null {
  for (const r of rows)
    if (typeof r.syncRefV2Key === 'string' && SYNC_REF_V2_KEY_PATTERN.test(r.syncRefV2Key))
      return r.syncRefV2Key;
  for (const r of rows) {
    const k = deriveSyncRefV2Key(r, pepper);
    if (k) return k;
  }
  return null;
}

/**
 * The row as it is written: with `syncRefV2Key` stamped when it has none and one can be derived
 * (dual-write). Every repo put of a whole player item goes through this, so routes and import
 * CLIs store byte-identical keys. Unchanged when there is no pepper.
 */
export function withSyncRefV2Key<T extends IdentityRow & { syncRefV2Key?: string }>(
  player: T,
  pepper: SyncRefPepper | null = syncRefPepper(),
): T {
  if (player.syncRefV2Key) return player;
  const key = deriveSyncRefV2Key(player, pepper);
  return key ? { ...player, syncRefV2Key: key } : player;
}

/**
 * Whether the tenant emits v2 refs only (`features.syncRefV2Only`, absent = off). Never on
 * without a pepper: then refs stay v1 and the mismatch is reported loudly.
 */
export function syncRefV2Only(
  config: TenantConfig | null | undefined,
  pepper: SyncRefPepper | null = syncRefPepper(),
): boolean {
  if (!hasFeature(config, SYNC_REF_V2_ONLY_FEATURE)) return false;
  if (pepper) return true;
  report(
    'error',
    `features.${SYNC_REF_V2_ONLY_FEATURE} is on for ${config?.tenant ?? '(unknown tenant)'} but ` +
      'SyncRefPepper is unset: player refs stay v1',
  );
  return false;
}
