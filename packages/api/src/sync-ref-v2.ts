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
 * SST secret `SyncRefPepper` (env `SYNC_REF_PEPPER`), the ring `kid:secret[,kid:secret]` (current
 * first, each secret ≥ 32 characters; the §11.1 grammar, and any malformed entry rejects the whole
 * value); medicoach holds the same ring. Smart club derives with the current (first) entry; a
 * stored key keeps the kid it was derived under.
 *
 * Rollout: the v2 key is stored on each player row (`syncRefV2Key`, stamped on write and by
 * `scripts/backfill-sync-ref-v2.ts`) and pushed as `refV2` next to `ref` (dual-write). The
 * per-tenant switch `features.syncRefV2Only` (operator-only, absent = off) then sends the v2 form
 * ALONE, but only for a person whose dual-write medicoach acknowledged (so medicoach is known to
 * hold the alias); everyone else keeps getting both refs. Switched on without a pepper, the player
 * push is held (never a silent fall back to v1).
 *
 * Phase B (contract §11.6): the per-tenant switch `features.syncRefV1Off` (operator-only, absent
 * = off) sends NO v1 ref at all: every entry is v2-only (see `phaseBRefV2` in
 * medicoach-sync/players.ts). Switched on without a pepper, the player push is held too.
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
/** The per-tenant "emit no v1 ref" switch (contract §11.6, Phase B): `features.syncRefV1Off`. */
export const SYNC_REF_V1_OFF_FEATURE = 'syncRefV1Off';

export interface SyncRefPepper {
  kid: string;
  secret: string;
}

/** A pepper secret must be at least this long (as medicoach requires: `MIN_PEPPER_LENGTH`). */
export const MIN_SYNC_REF_PEPPER_LENGTH = 32;

/**
 * Parse the pepper ring with the contract's §11.1 grammar, the one medicoach's
 * `parsePepperRing` uses:
 *
 *   ring = entry *("," entry)
 *
 * each entry trimmed of surrounding whitespace and split on its FIRST `:` into `kid` and
 * `secret`; `kid` matches {@link SYNC_REF_PEPPER_KID_PATTERN}; `secret` is at least
 * {@link MIN_SYNC_REF_PEPPER_LENGTH} characters (it may contain `:`, never `,`); a repeated kid
 * is invalid. The FIRST entry is the current pepper, the one smart club derives with.
 *
 * Smart club is stricter than "drop the bad entry": ANY malformed entry (an empty one between
 * commas included) rejects the WHOLE value. Dropping a malformed first entry would silently
 * promote the next pepper to current, and every key derived from then on would be under a kid
 * the operator did not mean to be current. So a bad value is never partly used: the pepper is
 * null, and the problem is reported loudly (it names entry positions, never a kid or a secret).
 *
 * Empty (or whitespace) ⇒ no pepper and no problem. Never throws.
 */
export function parseSyncRefPepper(raw: string | null | undefined): {
  pepper: SyncRefPepper | null;
  /** Every entry, current first; empty unless the whole value is valid. */
  ring: SyncRefPepper[];
  problem: string | null;
} {
  const text = (raw ?? '').trim();
  if (!text) return { pepper: null, ring: [], problem: null };
  const ring: SyncRefPepper[] = [];
  const bad: number[] = [];
  text.split(',').forEach((rawPart, i) => {
    const part = rawPart.trim();
    const at = part.indexOf(':');
    const kid = at > 0 ? part.slice(0, at) : '';
    const secret = at > 0 ? part.slice(at + 1) : '';
    if (
      !SYNC_REF_PEPPER_KID_PATTERN.test(kid) ||
      secret.length < MIN_SYNC_REF_PEPPER_LENGTH ||
      ring.some((r) => r.kid === kid)
    ) {
      bad.push(i + 1);
      return;
    }
    ring.push({ kid, secret });
  });
  if (bad.length) {
    const shape =
      'expected <pepperKid>:<secret>[,<pepperKid>:<secret>], pepperKid [a-z0-9-]{1,32}, ' +
      `secret at least ${MIN_SYNC_REF_PEPPER_LENGTH} characters, no repeated pepperKid`;
    return {
      pepper: null,
      ring: [],
      problem:
        `SyncRefPepper is rejected: entr${bad.length === 1 ? 'y' : 'ies'} ${bad.join(', ')} ` +
        `malformed (${shape}); the whole value is unused, so player pushes carry no refV2`,
    };
  }
  return { pepper: ring[0], ring, problem: null };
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

/** Whether the tenant's operator switched it to v2-only (`features.syncRefV2Only`, absent = off). */
export function syncRefV2OnlyRequested(config: TenantConfig | null | undefined): boolean {
  return hasFeature(config, SYNC_REF_V2_ONLY_FEATURE);
}

/**
 * Whether the tenant may emit v2-only entries now: switched on AND a pepper is set. Switched on
 * WITHOUT a pepper is never silently v1: it is reported loudly here, and the player flush HOLDS
 * the whole push ({@link syncRefV2Held}) until the pepper is back.
 *
 * Even when this is true, an entry goes out v2-only only for a person whose dual-write medicoach
 * acknowledged (`PlayerSyncRefV2Ack`, see `entryRefV2` in medicoach-sync/players.ts); everyone
 * else still gets both refs.
 */
export function syncRefV2Only(
  config: TenantConfig | null | undefined,
  pepper: SyncRefPepper | null = syncRefPepper(),
): boolean {
  if (!syncRefV2OnlyRequested(config)) return false;
  if (pepper) return true;
  report('error', syncRefV2HeldMessage(config?.tenant));
  return false;
}

/**
 * Whether the tenant's operator switched v1 refs off (`features.syncRefV1Off`, absent = off;
 * contract §11.6). On, no entry, squad or captain ref carries a v1 player ref.
 */
export function syncRefV1OffRequested(config: TenantConfig | null | undefined): boolean {
  return hasFeature(config, SYNC_REF_V1_OFF_FEATURE);
}

/**
 * The loud message for "a v2 switch is on but there is no usable pepper". Names the switch that
 * is on (`syncRefV1Off` when only that one is). Slugs only.
 */
export function syncRefV2HeldMessage(
  tenant: string | undefined,
  feature: string = SYNC_REF_V2_ONLY_FEATURE,
): string {
  return (
    `features.${feature} is on for ${tenant ?? '(unknown tenant)'} but ` +
    'SyncRefPepper is unset or malformed: the player push is held until it is set'
  );
}

/** Which held-push switch is on (v2-only first): for the message. */
function heldFeature(config: TenantConfig | null | undefined): string {
  return syncRefV2OnlyRequested(config) ? SYNC_REF_V2_ONLY_FEATURE : SYNC_REF_V1_OFF_FEATURE;
}

/** Report a held push loudly (Sentry, `job: sync-ref-v2`). Slugs only. */
export function reportSyncRefV2Held(config: TenantConfig | null | undefined): void {
  report('error', syncRefV2HeldMessage(config?.tenant, heldFeature(config)));
}

/** The held-push message for this tenant's config (names the switch that is on). */
export function syncRefV2HeldMessageFor(config: TenantConfig | null | undefined): string {
  return syncRefV2HeldMessage(config?.tenant, heldFeature(config));
}

/** True when the player push must be held: v2-only or v1-off switched on and no usable pepper. */
export function syncRefV2Held(
  config: TenantConfig | null | undefined,
  pepper: SyncRefPepper | null,
): boolean {
  return (syncRefV2OnlyRequested(config) || syncRefV1OffRequested(config)) && !pepper;
}
