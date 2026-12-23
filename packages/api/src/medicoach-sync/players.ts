/**
 * Medicoach PLAYER sync — smart club → medicoach team rosters (ADR 0019).
 *
 * Every repo write that changes a player row notes the PERSON (natural key) on the
 * `PENDINGPLAYERSYNC#` outbox (`repo.recordPlayerSyncChange`); erasure writes an `erase`
 * tombstone. The 15-minute cron (and "Sync now") flushes the outbox AFTER the schedule push:
 * for each person it rebuilds the CURRENT desired state from all of their rows across the
 * tenant (`syncIntent`) and pushes it to `POST /integrations/smartclub/players` in batches of
 * ≤50. Desired state, not events: a replay or an out-of-order push is harmless.
 *
 * Results: created/linked/updated/unchanged/removed/erased/stale delete the row (only while
 * it still holds the change that was sent); `needs-review` moves the person to a
 * `PLAYERREVIEW#` row; `unmapped-team` PARKS the row (medicoach lacks a team — resending every
 * run would only repeat personal data); `error` or a failed request counts an attempt.
 *
 * Same-person guard: before pushing an upsert, another smart-club person with the same
 * normalised name + dob but a different natural key (a typo'd ID, a passport later swapped for
 * an SA ID) holds the push as a `smartclub-possible-duplicate` review, unless an admin
 * confirmed the pair distinct (`PLAYERDISTINCT#`).
 *
 * PERSONAL DATA: payloads carry names, dob, contact and guardian. Never log a payload, a ref
 * or a natural key — counts only.
 */
import { randomUUID } from 'node:crypto';
import { effectiveIsMinor, normaliseEmail } from '../medicoach-export-build.js';
import { refs } from '../medicoach-bundle.js';
import { recipesForTenant } from '../medicoach-recipes/index.js';
import {
  MEDICOACH_SYNC_VERSION,
  PLAYER_PUSH_MAX,
  PLAYERS_PATH,
  PlayerPushEntrySchema,
  PlayerPushResponseSchema,
  parseTeamRef,
  medicoachHttpErrorMessage,
  parseMedicoachHttpError,
  playerEntryRefusalCode,
  signRequest,
  type PlayerPushEntry,
  type PlayerPushResponse,
} from '../medicoach-sync-contract.js';
import {
  SYNC_REF_V2_KEY_PATTERN,
  personSyncRefV2Key,
  syncRefPepper,
  syncRefV2Held,
  syncRefV2HeldMessageFor,
  reportSyncRefV2Held,
  syncRefV1OffRequested,
  syncRefV2Only,
  type SyncRefPepper,
} from '../sync-ref-v2.js';
import type {
  Club,
  PendingPlayerSync,
  PlayerSyncRefV2Ack,
  PlayerSyncV2OnlyMark,
  PlayerClearance,
  PlayerParkReason,
  PlayerPushCounts,
  PlayerRegistration,
  PlayerReviewCandidate,
  TenantConfig,
} from '../types.js';
import { explainSyncError } from './explain.js';
import { canaryNaturalKeys } from '../canary.js';
import {
  buildPlacementContext,
  civilDateAt,
  distinctPair,
  nameDobKey,
  playerSyncEnabled,
  syncIntent,
  type PlacementContext,
  type SyncIntent,
} from './player-placement.js';

/** The technical text of a held push (the admin page explains it; explain.ts). */
export const SYNC_REF_V2_HELD_ERROR = 'player push held: v2-only is on but SyncRefPepper is unset';

type RepoModule = typeof import('../repo.js');

/** At most this many outbox rows per run; the rest stay queued for the next (checkpoint). */
export const PLAYER_FLUSH_MAX_PER_RUN = 500;

/**
 * The cap for an admin's "Sync now" (ONE batch): it runs inside the API Lambda behind the 30 s
 * API Gateway limit, and a single batch may take up to HTTP_TIMEOUT_MS (25 s). The rest stay
 * queued (`deferred`) and the cron continues with the full cap (10 batches × worst 25 s fits
 * its 300 s budget; steady-state batches take 1–2 s).
 */
export const PLAYER_FLUSH_MAX_MANUAL = 50;

/** The per-run row cap for a trigger: manual runs send a first slice, the cron drains. */
export function playerFlushCap(
  trigger: 'cron' | 'manual' | 'cli',
  env: NodeJS.ProcessEnv = process.env,
): number {
  // Manual stays ONE POST: a small batch size must not turn it into several under the 30 s limit.
  return trigger === 'manual'
    ? Math.min(PLAYER_FLUSH_MAX_MANUAL, playerPushBatchSize(env))
    : PLAYER_FLUSH_MAX_PER_RUN;
}

/**
 * Rows per player-push POST: `MEDICOACH_SYNC_BATCH_SIZE` (an integer), clamped to
 * 1..PLAYER_PUSH_MAX; unset or not a number ⇒ PLAYER_PUSH_MAX (the contract cap, unchanged).
 * A first-placement push measured ~3 s/player, so a tenant's first drain may need small batches
 * to stay under API Gateway's 29 s; raise it once latency is observed.
 */
export function playerPushBatchSize(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MEDICOACH_SYNC_BATCH_SIZE?.trim();
  if (!raw || !/^-?\d+$/.test(raw)) return PLAYER_PUSH_MAX;
  return Math.min(PLAYER_PUSH_MAX, Math.max(1, Number(raw)));
}

/**
 * Per player-push request. A worst-case batch of 50 NEW players (matcher + creates) measured
 * ~3–5 s with 3× spikes, so the fixture push's 10 s would cut real work short.
 */
const HTTP_TIMEOUT_MS = 25_000;

/**
 * The timeout for an admin's review decision sent at once (behind the 30 s API Gateway
 * limit): a slow medicoach leaves the row queued for the cron instead of risking a 504 that
 * would tell the admin a decision failed when it was saved.
 */
export const INTERACTIVE_PUSH_TIMEOUT_MS = 10_000;
const ROSTER_CONCURRENCY = 8;

/* ─────────────────────────── Snapshot (one read of the tenant) ─────────────────────────── */

/** Everything a flush, the backfill and the duplicate audit read about the tenant, once. */
export interface PlayerSyncSnapshot {
  config: TenantConfig | null;
  ctx: PlacementContext;
  clubsById: Map<string, Club>;
  /** Every player row of every club, by natural key. */
  rowsByNk: Map<string, PlayerRegistration[]>;
  /** Every clearance naming the person, by natural key. */
  clearancesByNk: Map<string, PlayerClearance[]>;
  /** normalised name + dob → the natural keys of non-placeholder rows carrying it. */
  byNameDob: Map<string, Set<string>>;
  /** Confirmed-distinct pairs (`${a}#${b}`, a < b). */
  distinct: Set<string>;
}

export async function loadPlayerSyncSnapshot(
  repo: Pick<
    RepoModule,
    | 'getTenantConfig'
    | 'listClubs'
    | 'listSeries'
    | 'listSeasonRuns'
    | 'listPlayers'
    | 'listAllClearances'
    | 'listPlayerDistinctPairs'
  >,
  tenant: string,
  opts: { config?: TenantConfig | null; now?: Date } = {},
): Promise<PlayerSyncSnapshot> {
  const [config, clubs, series, seasonRuns, clearances, distinct] = await Promise.all([
    opts.config !== undefined ? Promise.resolve(opts.config) : repo.getTenantConfig(tenant),
    repo.listClubs(tenant),
    repo.listSeries(tenant),
    repo.listSeasonRuns(tenant),
    repo.listAllClearances(tenant),
    repo.listPlayerDistinctPairs(tenant),
  ]);
  const recipes = recipesForTenant(tenant);
  const ctx = buildPlacementContext({
    tenant,
    config,
    clubs,
    series,
    seasonRuns,
    recipes,
    // Fan-out ages are taken once per run, on the tenant's civil date.
    evalDate: civilDateAt(opts.now ?? new Date(), recipes.utcOffset || '+02:00'),
  });
  const rowsByNk = new Map<string, PlayerRegistration[]>();
  const byNameDob = new Map<string, Set<string>>();
  // One paginated query per club in bounded parallel slices (buildCrossClubIndex's pattern).
  for (let i = 0; i < clubs.length; i += ROSTER_CONCURRENCY) {
    const slice = clubs.slice(i, i + ROSTER_CONCURRENCY);
    // eslint-disable-next-line no-await-in-loop -- sequential slices, each internally parallel
    const rosters = await Promise.all(slice.map((c) => repo.listPlayers(tenant, c.id)));
    for (const roster of rosters)
      for (const p of roster) {
        rowsByNk.set(p.naturalKey, [...(rowsByNk.get(p.naturalKey) ?? []), p]);
        if (p.placeholder === true) continue;
        const key = nameDobKey(p);
        if (!key) continue;
        const set = byNameDob.get(key) ?? new Set<string>();
        set.add(p.naturalKey);
        byNameDob.set(key, set);
      }
  }
  const clearancesByNk = new Map<string, PlayerClearance[]>();
  for (const c of clearances)
    clearancesByNk.set(c.playerNaturalKey, [...(clearancesByNk.get(c.playerNaturalKey) ?? []), c]);
  return {
    config,
    ctx,
    clubsById: new Map(clubs.map((c) => [c.id, c])),
    rowsByNk,
    clearancesByNk,
    byNameDob,
    distinct,
  };
}

/** The person's intent from the snapshot. */
export function intentOf(snap: PlayerSyncSnapshot, naturalKey: string): SyncIntent {
  return syncIntent(
    snap.rowsByNk.get(naturalKey) ?? [],
    snap.clearancesByNk.get(naturalKey) ?? [],
    snap.ctx,
  );
}

/**
 * Other smart-club persons with this person's normalised name + dob, minus pairs an admin
 * confirmed distinct. Empty when the guard has nothing to say.
 */
export function possibleDuplicates(
  snap: PlayerSyncSnapshot,
  naturalKey: string,
  person: Pick<PlayerRegistration, 'firstName' | 'lastName' | 'dob'>,
): string[] {
  const key = nameDobKey(person);
  if (!key) return [];
  return [...(snap.byNameDob.get(key) ?? [])].filter(
    (nk) => nk !== naturalKey && !snap.distinct.has(distinctPair(naturalKey, nk).join('#')),
  );
}

/** A candidate as the review shows it: another smart-club person (their newest row). */
function smartClubCandidate(snap: PlayerSyncSnapshot, nk: string): PlayerReviewCandidate {
  const rows = [...(snap.rowsByNk.get(nk) ?? [])].sort((a, b) =>
    String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')),
  );
  const r = rows.find((x) => (x.status ?? 'active') === 'active') ?? rows[0];
  return {
    naturalKey: nk,
    name: r ? `${r.firstName} ${r.lastName}`.trim() : '',
    dob: r?.dob ?? null,
    institutionName: r ? (snap.clubsById.get(r.clubId)?.name ?? null) : null,
  };
}

/* ─────────────────────────── Payload ─────────────────────────── */

/**
 * The person's v2 key (contract §11) and whether the tenant emits v2 only. `key` null ⇒ the
 * entry carries the v1 `ref` alone, whatever `v2Only` says.
 */
export interface PlayerRefV2 {
  key: string | null;
  v2Only: boolean;
}

const NO_REF_V2: PlayerRefV2 = { key: null, v2Only: false };

/**
 * The v2 key to send for one outbox row: the tombstone's (an erased person has no rows left),
 * else the first the person's rows yield (stored, else derived from a row whose identity still
 * hashes to the natural key). Null without a pepper.
 */
export function rowSyncRefV2Key(
  snap: Pick<PlayerSyncSnapshot, 'rowsByNk'>,
  row: Pick<PendingPlayerSync, 'naturalKey' | 'syncRefV2Key'>,
  pepper: SyncRefPepper | null,
): string | null {
  if (!pepper) return null;
  if (row.syncRefV2Key && SYNC_REF_V2_KEY_PATTERN.test(row.syncRefV2Key)) return row.syncRefV2Key;
  return personSyncRefV2Key(snap.rowsByNk.get(row.naturalKey) ?? [], pepper);
}

/**
 * The v2 ref for one entry (contract §11), gated on medicoach's acknowledgement:
 * - key: the row's / person's key ({@link rowSyncRefV2Key}); without a pepper, the key medicoach
 *   acknowledged, so an acknowledged person keeps getting `refV2` whatever the pepper does (a
 *   switch back to dual-write never drops it);
 * - v2-only ONLY when the tenant is v2-only AND medicoach acknowledged a dual-write under this
 *   very key (any answer other than `error` to a dual-write acknowledges it, contract §11.2).
 *   Anyone else (never acknowledged, only ever answered `error`, or a key that changed since)
 *   gets both refs, so medicoach never meets a v2 ref it
 *   holds no alias for, and no person is ever known to medicoach by the v2 ref alone.
 */
export function entryRefV2(
  snap: Pick<PlayerSyncSnapshot, 'rowsByNk'>,
  row: Pick<PendingPlayerSync, 'naturalKey' | 'syncRefV2Key'>,
  pepper: SyncRefPepper | null,
  acks: ReadonlyMap<string, Pick<PlayerSyncRefV2Ack, 'syncRefV2Key'>>,
  tenantV2Only: boolean,
): PlayerRefV2 {
  const ack = acks.get(row.naturalKey);
  const acked = ack && SYNC_REF_V2_KEY_PATTERN.test(ack.syncRefV2Key) ? ack.syncRefV2Key : null;
  const key = rowSyncRefV2Key(snap, row, pepper) ?? acked;
  return { key, v2Only: tenantV2Only && key !== null && key === acked };
}

/**
 * An admin's "Send with v2 ref only" (contract §11.2 `own-row`) applied to one entry: v2-only
 * under the marked key while the person's key is still that key (or none can be derived here,
 * e.g. no pepper). A key that changed since (a pepper rotation) leaves the mark unused, and the
 * entry goes out as it otherwise would.
 */
export function applyV2OnlyMark(
  v2: PlayerRefV2,
  mark:
    | (Pick<PlayerSyncV2OnlyMark, 'syncRefV2Key'> & Partial<Pick<PlayerSyncV2OnlyMark, 'by'>>)
    | undefined,
): PlayerRefV2 & { byAdmin: boolean } {
  if (!mark || !SYNC_REF_V2_KEY_PATTERN.test(mark.syncRefV2Key)) return { ...v2, byAdmin: false };
  if (v2.key !== null && v2.key !== mark.syncRefV2Key) return { ...v2, byAdmin: false };
  return { key: mark.syncRefV2Key, v2Only: true, byAdmin: !isSystemV2OnlyMark(mark) };
}

/**
 * `PlayerSyncV2OnlyMark.by` of a mark the flush wrote itself (contract §11.6): a person first sent
 * v2-only while `features.syncRefV1Off` was on, whom medicoach may hold under the v2 ref alone.
 */
export const PHASE_B_V2_ONLY_MARK_BY = 'system:sync-ref-v1-off';

/** A mark the flush wrote (Phase B), not an admin's "Send with v2 ref only". */
export function isSystemV2OnlyMark(mark: Partial<Pick<PlayerSyncV2OnlyMark, 'by'>>): boolean {
  return typeof mark.by === 'string' && mark.by.startsWith('system:');
}

/**
 * The v2 ref for one entry on a tenant with `features.syncRefV1Off` (contract §11.6): ALWAYS
 * v2-only, never a v1 ref. The key, in order: the key medicoach acknowledged (whatever its kid:
 * the alias medicoach holds), else a v2-only mark's key, else the person's current key (a person
 * medicoach has never acknowledged: a new registrant, whose first push creates or links them
 * under the v2 ref).
 *
 * Held (key null, with the reason) instead of ever guessing a key medicoach may not hold:
 * - `needs-dual-write`: the row waits for a dual-write resend (an alias Retry: the current key's
 *   alias was refused, so medicoach holds no alias for it, or one of another person);
 * - `erase-unaliased`: an erase (or an owed erase first) for a person with no acknowledgement
 *   and no mark. The current key is NEVER used for an erase: it may be unaliased, or the alias
 *   of someone else, and an erase must never reach the wrong person;
 * - `no-key`: no key at all (no pepper and nothing stored).
 */
export type PhaseBHold = 'needs-dual-write' | 'erase-unaliased' | 'no-key';
export function phaseBRefV2(
  snap: Pick<PlayerSyncSnapshot, 'rowsByNk'>,
  row: Pick<PendingPlayerSync, 'naturalKey' | 'syncRefV2Key'> &
    Partial<Pick<PendingPlayerSync, 'op' | 'eraseFirst' | 'resendDualWrite'>>,
  pepper: SyncRefPepper | null,
  acks: ReadonlyMap<string, Pick<PlayerSyncRefV2Ack, 'syncRefV2Key'>>,
  marks: ReadonlyMap<string, Pick<PlayerSyncV2OnlyMark, 'syncRefV2Key'>>,
): { key: string | null; v2Only: true; firstV2: boolean; hold?: PhaseBHold } {
  const valid = (k: string | undefined) => (k && SYNC_REF_V2_KEY_PATTERN.test(k) ? k : null);
  if (row.resendDualWrite)
    return { key: null, v2Only: true, firstV2: false, hold: 'needs-dual-write' };
  const known =
    valid(acks.get(row.naturalKey)?.syncRefV2Key) ?? valid(marks.get(row.naturalKey)?.syncRefV2Key);
  if (known) return { key: known, v2Only: true, firstV2: false };
  if (row.op === 'erase' || row.eraseFirst === true)
    return { key: null, v2Only: true, firstV2: false, hold: 'erase-unaliased' };
  const key = rowSyncRefV2Key(snap, row, pepper);
  return key
    ? { key, v2Only: true, firstV2: true }
    : { key: null, v2Only: true, firstV2: false, hold: 'no-key' };
}

/** `lastError` / park message of a Phase B hold (§11.6). Plain words, no ref or key. */
export function phaseBHoldMessage(hold: PhaseBHold): string {
  switch (hold) {
    case 'needs-dual-write':
      return (
        `${V1_OFF_HELD_ERROR}: held, not sent: this change needs a dual-write (the v1 ref) after an ` +
        'alias refusal, and features.syncRefV1Off is on. Resolve the alias with medicoach first.'
      );
    case 'erase-unaliased':
      return (
        `${V1_OFF_HELD_ERROR}: erase held, not sent: medicoach has never acknowledged a v2 ref ` +
        'for this person and features.syncRefV1Off is on, so the erase could not reach them ' +
        'safely. To send it with the v1 ref, accept v1 again for this tenant (medicoach first, then ' +
        'features.syncRefV1Off off) and Retry.'
      );
    default:
      return `${V1_OFF_HELD_ERROR}: held, not sent: this person has no v2 ref key and features.syncRefV1Off is on.`;
  }
}

/** The stable prefix of a Phase B hold's message (§11.6). */
export const V1_OFF_HELD_ERROR = 'V1_OFF_HELD';

/** Alert names (stable; counts, tenant and op only — never a ref). */
export const SYNC_KEY_FORBIDDEN_EVENT = 'medicoach-player-push-sync-key-forbidden';
export const REF_ALIAS_REFUSED_EVENT = 'medicoach-player-push-ref-alias-refused';
export const REF_V2_UNALIASED_EVENT = 'medicoach-player-push-ref-v2-unaliased';
/** An admin chose "Send with v2 ref only" for a person (§11.2 `own-row`). */
export const V2_ONLY_BY_ADMIN_EVENT = 'medicoach-player-push-v2-only-by-admin';
/** Medicoach refused a v1 ref (contract §11.6: its v1 switch is on while ours is off). */
export const REF_V1_REFUSED_EVENT = 'medicoach-player-push-ref-v1-refused';
/** Phase B: a row not sent because it needs a dual-write (or has no v2 key) while v1 is off. */
export const V1_OFF_HELD_EVENT = 'medicoach-player-push-v1-off-held';

type RefusalReporter = (
  level: 'warn' | 'error',
  event: string,
  tenant: string,
  line: string,
) => void;

let reportPlayerPushRefusal: RefusalReporter = (level, event, tenant, line) => {
  if (level === 'error') console.error(`[medicoach-sync] ${tenant}: ${line}`);
  else console.warn(`[medicoach-sync] ${tenant}: ${line}`);
  // Lazy and fire-and-forget, like sync-ref-v2's reporter: never fails the flush.
  void import('../instrument.js')
    .then(({ Sentry }) =>
      Sentry.captureMessage(event, {
        level: level === 'error' ? 'error' : 'warning',
        tags: { job: 'medicoach-player-push', tenant },
        extra: { line },
      }),
    )
    .catch(() => undefined);
};

/**
 * Loud record of an admin's "Send with v2 ref only" (log + Sentry warning). Tenant and a count
 * only: never the person, their natural key or a ref.
 */
export function reportV2OnlyByAdmin(tenant: string): void {
  reportPlayerPushRefusal(
    'warn',
    V2_ONLY_BY_ADMIN_EVENT,
    tenant,
    `${V2_ONLY_BY_ADMIN_EVENT}: 1 person marked to send with the v2 ref only (reason own-row)`,
  );
}

/** Replace the refusal reporter (tests); returns the previous one. */
export function setPlayerPushRefusalReporter(next: RefusalReporter): RefusalReporter {
  const prev = reportPlayerPushRefusal;
  reportPlayerPushRefusal = next;
  return prev;
}

/**
 * A row parked for an operator (contract §10 sync key, §11.2 ref alias, §11.6 erase with no
 * v2 alias), as opposed to one
 * waiting for a team (`unmapped-team`, or no reason on rows parked before the field existed).
 */
export function isPlayerRowBlocked(r: Pick<PendingPlayerSync, 'parked' | 'parkedReason'>): boolean {
  return (
    r.parked === true &&
    (r.parkedReason === 'sync-key-forbidden' ||
      r.parkedReason === 'ref-alias-refused' ||
      // §11.6: an erase that cannot be delivered with v1 off waits for an operator too.
      r.parkedReason === 'erase-unaliased')
  );
}

/** True for a whole-request 403 refusing this union's sync key (contract §10.3). */
export function isSyncKeyForbidden(message: string): boolean {
  const http = parseMedicoachHttpError(message);
  return (
    http?.status === 403 &&
    (http.code === 'SYNC_KEY_SCOPE_FORBIDDEN' || http.code === 'SYNC_KEY_TENANT_FORBIDDEN')
  );
}

/** The v2 key of a v2 player ref of this tenant (`v2.<kid>.<hex>`), else null. */
export function refV2KeyOf(tenant: string, ref: string): string | null {
  const prefix = `smartclub:${tenant}:player:`;
  if (!ref.startsWith(prefix)) return null;
  const key = ref.slice(prefix.length);
  return SYNC_REF_V2_KEY_PATTERN.test(key) ? key : null;
}

const optStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

/**
 * The wire entry for one outbox row, or why it cannot be sent. `erase` (a tombstone, or the
 * erase owed before a re-registration) never reads the snapshot.
 */
export function buildPlayerEntry(
  tenant: string,
  row: Pick<PendingPlayerSync, 'naturalKey' | 'changedAt' | 'op' | 'eraseFirst' | 'resolution'>,
  intent: SyncIntent | null,
  v2: PlayerRefV2 = NO_REF_V2,
): PlayerPushEntry {
  const v1Ref = refs.player(tenant, row.naturalKey);
  const v2Ref = v2.key ? refs.player(tenant, v2.key) : null;
  // Contract §11: dual-write sends `refV2` next to the v1 `ref`; v2-only sends the v2 `ref` alone.
  const ids =
    v2Ref && v2.v2Only ? { ref: v2Ref } : v2Ref ? { ref: v1Ref, refV2: v2Ref } : { ref: v1Ref };
  if (row.op === 'erase' || row.eraseFirst || !intent)
    return { ...ids, op: 'erase', changedAt: row.changedAt };
  if (intent.op === 'remove') return { ...ids, op: 'remove', changedAt: row.changedAt };
  const p = intent.primary;
  const dob = optStr(p.dob);
  return {
    ...ids,
    op: 'upsert',
    changedAt: row.changedAt,
    institutionRef: refs.institution(tenant, p.clubId),
    firstName: String(p.firstName ?? '').trim(),
    lastName: String(p.lastName ?? '').trim(),
    ...(dob ? { dob } : {}),
    ...(optStr(p.gender) ? { gender: optStr(p.gender) } : {}),
    ...(normaliseEmail(p.email) ? { email: normaliseEmail(p.email) } : {}),
    ...(optStr(p.cell) ? { cell: optStr(p.cell) } : {}),
    isMinor: effectiveIsMinor(dob, p.isMinor),
    ...(optStr(p.guardianName) ? { guardianName: optStr(p.guardianName) } : {}),
    teamRefs: intent.teamRefs,
    // Fan-out tenants only (absent otherwise, so the entry is byte-identical): ADD-ONLY sides.
    ...(intent.fanOutTeamRefs ? { fanOutTeamRefs: intent.fanOutTeamRefs } : {}),
    ...(intent.veteransClubId
      ? { veteransInstitutionRef: refs.institution(tenant, intent.veteransClubId) }
      : {}),
    ...(row.resolution ? { resolution: row.resolution } : {}),
  };
}

/* ─────────────────────────── Transport ─────────────────────────── */

export interface PlayerPushDeps {
  url: string;
  secret: string;
  fetch?: typeof fetch;
  /** Per-request timeout; default HTTP_TIMEOUT_MS (25 s). Interactive callers pass less. */
  timeoutMs?: number;
}

/**
 * POST one batch (≤50). Throws a technical message (statuses and field paths only) on a
 * whole-request failure; per-player answers come back in `results`.
 */
export async function postPlayerBatch(
  tenant: string,
  players: PlayerPushEntry[],
  deps: PlayerPushDeps,
  opts: { dryRun?: boolean } = {},
): Promise<PlayerPushResponse> {
  const body = JSON.stringify({
    version: MEDICOACH_SYNC_VERSION,
    tenant,
    ...(opts.dryRun ? { dryRun: true } : {}),
    players,
  });
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(`${deps.url}${PLAYERS_PATH}`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...signRequest({
          secret: deps.secret,
          tenant,
          method: 'POST',
          pathAndQuery: PLAYERS_PATH,
          body,
        }),
      },
      body,
      signal: AbortSignal.timeout(deps.timeoutMs ?? HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`medicoach unreachable: ${err instanceof Error ? err.name : 'request failed'}`);
  }
  if (!res.ok) throw new Error(await medicoachHttpErrorMessage(res, tenant));
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new Error('medicoach answered with a body that is not JSON');
  }
  const ok = PlayerPushResponseSchema.safeParse(parsed);
  if (!ok.success) throw new Error('medicoach response failed the v1 contract');
  return ok.data;
}

/* ─────────────────────────── Flush ─────────────────────────── */

export interface PlayerFlushDeps extends PlayerPushDeps {
  repo: RepoModule;
  now?: () => Date;
  log?: (line: string) => void;
  /** Rows per run (default PLAYER_FLUSH_MAX_PER_RUN). */
  maxRows?: number;
  /**
   * Flush ONLY these people (natural keys) — an admin's review resolution sends the affected
   * rows at once. Parked rows are still skipped; everything else is the normal flush.
   */
  only?: string[];
  config?: TenantConfig | null;
  /**
   * The canary natural keys (default: canary.ts, cached). Canary rows are never pushed; an
   * unreadable canary config fails the flush before anything is sent (fail closed).
   */
  canaryKeys?: () => Promise<ReadonlySet<string>>;
  /** The sync ref v2 pepper (contract §11); default the deployed `SyncRefPepper`. Tests. */
  pepper?: SyncRefPepper | null;
}

export interface PlayerFlushSummary {
  /** `held`: v2-only is on with no usable SyncRefPepper; nothing was sent (contract §11). */
  status: 'disabled' | 'empty' | 'ok' | 'dry-run' | 'held';
  /** Rows waiting (not parked) when the flush started. */
  pending: number;
  parked: number;
  /** Rows left for the next run by the per-run cap. */
  deferred: number;
  counts: PlayerPushCounts;
}

export const zeroPlayerPush = (): PlayerPushCounts => ({
  sent: 0,
  created: 0,
  linked: 0,
  updated: 0,
  unchanged: 0,
  removed: 0,
  erased: 0,
  stale: 0,
  needsReview: 0,
  possibleDuplicates: 0,
  parked: 0,
  errors: 0,
});

/** The person's display name/dob/club for a review row (their primary or newest row). */
function reviewSubject(snap: PlayerSyncSnapshot, nk: string, intent: SyncIntent | null) {
  const p =
    intent?.op === 'upsert'
      ? intent.primary
      : [...(snap.rowsByNk.get(nk) ?? [])].sort((a, b) =>
          String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')),
        )[0];
  return {
    playerName: p ? `${p.firstName} ${p.lastName}`.trim() : '',
    dob: p?.dob ?? null,
    clubName: p ? (snap.clubsById.get(p.clubId)?.name ?? null) : null,
  };
}

/** Batch order: an owed erasure first (POPIA), then removals, then upserts. */
const PUSH_OP_ORDER: ReadonlyArray<PlayerPushEntry['op']> = ['erase', 'remove', 'upsert'];

/**
 * Whether a failed player batch means later batches would fail the same way, so the flush must
 * not send them (each would carry personal data to a request medicoach will refuse):
 * - `all`: a 401 (our signature or this tenant's key), `SYNC_KEY_TENANT_FORBIDDEN`, or any
 *   other 403 (contract §10.3: a 403 is a configuration error, never hot-retried);
 * - `op`: `SYNC_KEY_SCOPE_FORBIDDEN`, which refuses only this batch's operation;
 * - null: anything else (a timeout, a 5xx), where the next batch may well get through.
 */
export function flushStopFor(message: string): 'all' | 'op' | null {
  const http = parseMedicoachHttpError(message);
  if (!http) return null;
  if (http.code === 'SYNC_KEY_SCOPE_FORBIDDEN') return 'op';
  if (http.status === 401 || http.status === 403) return 'all';
  return null;
}

/**
 * Push the tenant's player outbox (ADR 0019). Never throws for a medicoach failure: failed
 * rows keep their attempt count for the next run. Parked rows are skipped. Dry run (URL or
 * secret empty): logs a count, sends nothing, writes nothing.
 */
export async function flushPlayerOutbox(
  tenant: string,
  trigger: 'cron' | 'manual' | 'cli',
  deps: PlayerFlushDeps,
): Promise<PlayerFlushSummary> {
  const { repo } = deps;
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? (() => new Date());
  const counts = zeroPlayerPush();
  const config = deps.config !== undefined ? deps.config : await repo.getTenantConfig(tenant);
  const all = await repo.listPendingPlayerSync(tenant);
  const parked = all.filter((r) => r.parked).length;
  if (!playerSyncEnabled(config))
    return { status: 'disabled', pending: all.length - parked, parked, deferred: 0, counts };
  // Fresh rows before rows that keep failing, then oldest first.
  const only = deps.only ? new Set(deps.only) : null;
  const live = all
    .filter((r) => !only || only.has(r.naturalKey))
    .filter((r) => !r.parked)
    .sort((a, b) => a.attempts - b.attempts || a.enqueuedAt.localeCompare(b.enqueuedAt));
  if (!live.length) return { status: 'empty', pending: 0, parked, deferred: 0, counts };
  const cap = deps.maxRows ?? PLAYER_FLUSH_MAX_PER_RUN;
  const rows = live.slice(0, cap);
  const deferred = live.length - rows.length;
  if (!deps.url || !deps.secret) {
    log(
      `[medicoach-sync dry-run] ${tenant}: would push ${rows.length} player change(s) to ` +
        `${deps.url || '<MedicoachSyncUrl unset>'}${PLAYERS_PATH}` +
        `${deps.secret ? '' : ' (MedicoachSyncSecret unset)'} — no request made`,
    );
    return { status: 'dry-run', pending: live.length, parked, deferred, counts };
  }

  const at = () => now().toISOString();
  // `unreached`: the request never reached medicoach (transport/HTTP/contract failure) — the
  // row is still queued; distinct from medicoach rejecting this player (`errors`).
  const failRow = async (row: PendingPlayerSync, error: string, unreached = false) => {
    if (unreached) counts.unreached = (counts.unreached ?? 0) + 1;
    else counts.errors++;
    await repo.markPendingPlayerSyncFailed(tenant, row.naturalKey, row.changedAt, error, at());
  };
  // Throws when the canary config is unreadable: nothing is sent, the rows wait for the next run.
  const canaries = await (deps.canaryKeys ?? canaryNaturalKeys)();
  // Contract §11: the pepper (none ⇒ no refV2) and the tenant's v2-only switch. v2-only with no
  // usable pepper HOLDS the push: never a silent fall back to v1 refs (loud, rows kept queued).
  const pepper = deps.pepper !== undefined ? deps.pepper : syncRefPepper();
  if (syncRefV2Held(config, pepper)) {
    const message = syncRefV2HeldMessageFor(config);
    log(`[medicoach-sync] ${tenant}: ${message}`);
    reportSyncRefV2Held(config); // Sentry
    await repo.putSyncLog(tenant, {
      id: randomUUID(),
      at: at(),
      trigger: trigger === 'cli' ? 'cli' : trigger,
      kind: 'player-push',
      outcome: 'error',
      pages: 0,
      fixtures: 0,
      counts: {
        resultsStored: 0,
        resultsStale: 0,
        resultsCleared: 0,
        unmapped: 0,
        slotsFilled: 0,
        scheduleDiffers: 0,
      },
      playerPush: counts,
      error: SYNC_REF_V2_HELD_ERROR,
      message: explainSyncError(SYNC_REF_V2_HELD_ERROR),
    });
    return { status: 'held', pending: live.length, parked, deferred, counts };
  }
  const v2Only = syncRefV2Only(config, pepper);
  // Contract §11.6 (Phase B): no v1 ref goes out at all for this tenant.
  const v1Off = syncRefV1OffRequested(config);
  const snap = await loadPlayerSyncSnapshot(repo, tenant, { config, now: now() });
  const optedOut = await repo.listPlayerSyncOptOuts(tenant);
  const acks = await repo.listPlayerSyncRefV2Acks(tenant);
  // §11.2 own-row: people an admin chose "Send with v2 ref only" for.
  const marks = (await repo.listPlayerSyncV2OnlyMarks(tenant)) ?? new Map();
  let v2Missing = 0;

  // Build every entry; hold possible duplicates; drop what cannot fit the contract.
  const sendable: Array<{
    row: PendingPlayerSync;
    entry: PlayerPushEntry;
    intent: SyncIntent | null;
    /** The v2 key the entry carries as `refV2` (dual-write), else null. */
    dualKey: string | null;
    /** Sent v2-only because an admin chose "Send with v2 ref only" (§11.2 own-row). */
    byAdmin: boolean;
    /** Phase B: sent v2-only to a person medicoach has never acknowledged (§11.6). */
    firstV2?: boolean;
  }> = [];
  let v1OffHeld = 0;
  for (const row of rows) {
    // A canary (security plan 0.2) never reaches Medicoach, not even as an erase: its row leaves
    // the outbox. The seeding CLI writes canaries without queueing them; this is the backstop.
    if (canaries.has(row.naturalKey)) {
      await repo.deletePendingPlayerSyncIfUnchanged(tenant, row.naturalKey, row.changedAt);
      counts.canary = (counts.canary ?? 0) + 1;
      continue;
    }
    const erasing = row.op === 'erase' || row.eraseFirst === true;
    // An opted-out person (e.g. deleted their Match Centre account) is never sent anything but
    // an erase. Their review goes too: it would only invite an admin to push them again.
    if (!erasing && optedOut.has(row.naturalKey)) {
      if (await repo.deletePendingPlayerSyncIfUnchanged(tenant, row.naturalKey, row.changedAt))
        await repo.deletePlayerReview(tenant, row.naturalKey);
      counts.optedOut = (counts.optedOut ?? 0) + 1;
      continue;
    }
    const intent = erasing ? null : intentOf(snap, row.naturalKey);
    // An admin's link/create resolution already decided who this is: the guard never discards it.
    if (intent?.op === 'upsert' && !row.resolution) {
      const dups = possibleDuplicates(snap, row.naturalKey, intent.primary);
      if (dups.length) {
        await repo.putPlayerReview(tenant, {
          naturalKey: row.naturalKey,
          reason: 'smartclub-possible-duplicate',
          message: 'another smart club registration has the same name and date of birth',
          detectedAt: at(),
          ...reviewSubject(snap, row.naturalKey, intent),
          candidates: dups.map((nk) => smartClubCandidate(snap, nk)),
        });
        await repo.deletePendingPlayerSyncIfUnchanged(tenant, row.naturalKey, row.changedAt);
        counts.possibleDuplicates++;
        continue;
      }
    }
    let v2: PlayerRefV2 & { byAdmin: boolean; firstV2?: boolean };
    if (v1Off) {
      // §11.6: v2-only for everyone. A row released for a dual-write resend, or with no v2 key,
      // cannot be sent without a v1 ref: it stays queued, unsent and loud.
      const b = phaseBRefV2(snap, row, pepper, acks, marks);
      if (!b.key) {
        v1OffHeld++;
        const message = phaseBHoldMessage(b.hold ?? 'no-key');
        // Operator-visible on the row. An erase with no known alias parks (never retried by
        // itself); the others keep their dual-write stamp and wait, noted.
        if (b.hold === 'erase-unaliased')
          await repo.parkPendingPlayerSync(tenant, row.naturalKey, row.changedAt, [], at(), {
            reason: 'erase-unaliased',
            error: message,
          });
        else
          await repo.notePendingPlayerSyncHeld(
            tenant,
            row.naturalKey,
            row.changedAt,
            message,
            at(),
          );
        continue;
      }
      v2 = { key: b.key, v2Only: true, byAdmin: false, firstV2: b.firstV2 };
    } else {
      const computed = entryRefV2(snap, row, pepper, acks, v2Only);
      // Released by the admin's Retry from a §11.2 alias refusal: dual-write, never v2-only.
      v2 = row.resendDualWrite
        ? { key: computed.key, v2Only: false, byAdmin: false }
        : applyV2OnlyMark(computed, marks.get(row.naturalKey));
    }
    if (pepper && !v2.key) v2Missing++;
    const entry = buildPlayerEntry(tenant, row, intent, v2);
    const check = PlayerPushEntrySchema.safeParse(entry);
    if (!check.success) {
      const fields = [...new Set(check.error.issues.map((i) => i.path.join('.') || 'entry'))];
      await failRow(row, `the player does not fit the sync contract (${fields.join(', ')})`);
      continue;
    }
    sendable.push({
      row,
      entry,
      intent,
      dualKey: entry.refV2 ? v2.key : null,
      byAdmin: v2.byAdmin,
      ...(v2.firstV2 && v2.key ? { firstV2: true } : {}),
    });
    if (v2.byAdmin) counts.v2OnlyByAdmin = (counts.v2OnlyByAdmin ?? 0) + 1;
  }
  // Counts only: never who.
  if (counts.v2OnlyByAdmin)
    log(
      `[medicoach-sync] ${tenant}: ${counts.v2OnlyByAdmin} player change(s) sent with the v2 ref ` +
        'only, as an admin chose (contract §11.2 own-row)',
    );

  if (v1OffHeld) {
    // Counts only: never who. Loud: these rows wait until the switch is off or a key exists.
    const line =
      `${V1_OFF_HELD_EVENT}: ${v1OffHeld} player change(s) held unsent — features.syncRefV1Off ` +
      'is on and they need a dual-write (an alias Retry), are an erase with no known v2 alias, ' +
      'or have no v2 ref key';
    log(`[medicoach-sync] ${tenant}: ${line}`);
    reportPlayerPushRefusal('error', V1_OFF_HELD_EVENT, tenant, line);
  }

  // Counts only: a person without a v2 key goes out with the v1 ref alone (in v2-only mode too:
  // medicoach knows them by v1, so that is safe; the backfill gives them a key).
  if (v2Missing)
    log(
      `[medicoach-sync] ${tenant}: ${v2Missing} player change(s) without a v2 ref key — sent ` +
        `with the v1 ref only${v2Only ? ' (v2-only is on: run backfill-sync-ref-v2)' : ''}`,
    );
  let requestError: string | undefined;
  const batchSize = playerPushBatchSize();
  // One operation per batch (contract §10): medicoach checks a key's scopes per entry, and only
  // a batch in which EVERY entry lacks its scope is a 403, so a mixed batch is the exception;
  // one op per batch keeps one undeliverable op from sinking the others, every run.
  type Item = (typeof sendable)[number];
  const batches: Array<{ op: PlayerPushEntry['op']; items: Item[]; resend?: boolean }> = [];
  for (const op of PUSH_OP_ORDER) {
    const group = sendable.filter((b) => b.entry.op === op);
    for (let i = 0; i < group.length; i += batchSize)
      batches.push({ op, items: group.slice(i, i + batchSize) });
  }
  // A refusal every later batch would meet too: `all` (the key, or our signature) or one
  // operation (a missing scope). Nothing more is sent for it this run.
  let refusedAll: { message: string; park: boolean } | null = null;
  const refusedOps = new Map<PlayerPushEntry['op'], string>();
  /**
   * Park a row for an operator (contract §10 key / §11.2 alias refusal): never resent by itself,
   * so a refusal costs one request per change, never one every 15 minutes. Loud (counts only).
   */
  const block = async (
    row: PendingPlayerSync,
    reason: PlayerParkReason,
    error: string,
    refusedRefV2Key: string | null = null,
  ) => {
    counts.blocked = (counts.blocked ?? 0) + 1;
    await repo.parkPendingPlayerSync(tenant, row.naturalKey, row.changedAt, [], at(), {
      reason,
      error,
      // §11.2: the refused key, so an admin's "Send with v2 ref only" marks exactly that key.
      ...(refusedRefV2Key ? { refusedRefV2Key } : {}),
    });
  };
  const alerts = new Map<string, { level: 'warn' | 'error'; count: number; op: string }>();
  const alert = (event: string, level: 'warn' | 'error', op: string) => {
    const key = `${event}#${level}#${op}`;
    const a = alerts.get(key) ?? { level, count: 0, op };
    a.count++;
    alerts.set(key, a);
  };
  for (let bi = 0; bi < batches.length; bi++) {
    const { op, items: batch, resend } = batches[bi];
    if (refusedAll) {
      for (const b of batch)
        if (refusedAll.park) await block(b.row, 'sync-key-forbidden', refusedAll.message);
        else await failRow(b.row, refusedAll.message, true);
      continue;
    }
    const refusedOp = refusedOps.get(op);
    if (refusedOp) {
      for (const b of batch) await block(b.row, 'sync-key-forbidden', refusedOp);
      continue;
    }
    counts.sent += batch.length;
    let results: Map<string, PlayerPushResponse['results'][number]>;
    try {
      const res = await postPlayerBatch(
        tenant,
        batch.map((b) => b.entry),
        deps,
      );
      results = new Map(res.results.map((r) => [r.ref, r]));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'push failed';
      log(`[medicoach-sync] ${tenant}: player push failed — ${message}`);
      requestError ??= message;
      const stop = flushStopFor(message);
      // A whole-request 403 is a configuration error (contract §10.3: never hot-retried): the
      // rows are parked for the operator, not retried every run.
      const forbidden = isSyncKeyForbidden(message);
      for (const b of batch)
        if (forbidden) await block(b.row, 'sync-key-forbidden', message);
        else await failRow(b.row, message, true);
      if (forbidden) alert(SYNC_KEY_FORBIDDEN_EVENT, 'error', stop === 'op' ? op : 'all');
      if (stop === 'all') {
        refusedAll = { message, park: forbidden };
        log(`[medicoach-sync] ${tenant}: player push stopped for this run — ${message}`);
      } else if (stop === 'op') refusedOps.set(op, message);
      continue;
    }
    const resendItems: Item[] = [];
    for (const item of batch) {
      const { row, entry, intent, dualKey, byAdmin, firstV2 } = item;
      const r = results.get(entry.ref);
      if (!r) {
        await failRow(row, 'medicoach returned no result for this player');
        continue;
      }
      // Contract §11.2: ANY answer other than `error` to a real-run entry carrying `refV2`
      // acknowledges its alias (`needs-review` and `unmapped-team` included). An applied erase
      // ends the person on medicoach instead: the acknowledgement goes, so a re-registration
      // starts again from dual-write.
      if (r.status !== 'error') {
        if (entry.op === 'erase') {
          if (acks.has(row.naturalKey)) {
            await repo.deletePlayerSyncRefV2Ack(tenant, row.naturalKey);
            acks.delete(row.naturalKey);
          }
          // The person is ended on medicoach: an admin's v2-only choice goes with them.
          if (marks.has(row.naturalKey)) {
            await repo.deletePlayerSyncV2OnlyMark(tenant, row.naturalKey);
            marks.delete(row.naturalKey);
          }
        } else if (dualKey && acks.get(row.naturalKey)?.syncRefV2Key !== dualKey) {
          const ack = { naturalKey: row.naturalKey, syncRefV2Key: dualKey, ackedAt: at() };
          await repo.putPlayerSyncRefV2Ack(tenant, ack);
          acks.set(row.naturalKey, ack);
        } else if (firstV2 && !marks.has(row.naturalKey)) {
          // §11.6: medicoach now knows this person by the v2 ref (it may hold them under it
          // alone). The mark keeps them v2-only should features.syncRefV1Off be switched off.
          const key = refV2KeyOf(tenant, entry.ref);
          if (key) {
            const mark = {
              naturalKey: row.naturalKey,
              syncRefV2Key: key,
              by: PHASE_B_V2_ONLY_MARK_BY,
              at: at(),
            };
            await repo.putPlayerSyncV2OnlyMark(tenant, mark);
            marks.set(row.naturalKey, mark);
          }
        }
      }
      switch (r.status) {
        case 'error': {
          const code = playerEntryRefusalCode(r.message);
          const message = r.message || 'medicoach reported an error';
          if (code === 'SYNC_KEY_SCOPE_FORBIDDEN') {
            // §10.1: permanent until the key carries the scope. Park; send no more of this op.
            await block(row, 'sync-key-forbidden', message);
            alert(SYNC_KEY_FORBIDDEN_EVENT, 'error', entry.op);
            refusedOps.set(entry.op, message);
          } else if (code === 'REF_ALIAS_REFUSED') {
            // §11.2: the alias is refused (conflict, or the v2 ref has its own mapping). An
            // operator decides; never retried by itself, never acknowledged.
            await block(row, 'ref-alias-refused', message, dualKey);
            alert(REF_ALIAS_REFUSED_EVENT, 'error', entry.op);
          } else if (code === 'REF_V1_REFUSED') {
            // §11.6: medicoach refuses v1 refs for this tenant while we still send them (our
            // features.syncRefV1Off is off). A configuration mismatch: retried, loud.
            alert(REF_V1_REFUSED_EVENT, 'error', entry.op);
            await failRow(row, message);
          } else if (
            code === 'REF_V2_UNALIASED' &&
            !v1Off &&
            !resend &&
            !byAdmin &&
            !entry.refV2 &&
            dualKey === null
          ) {
            // §11.3: medicoach holds no alias for this v2-only ref. The acknowledgement was
            // wrong (or the alias is gone): drop it, and resend this entry once, now, in
            // dual-write form (`ref` = v1, `refV2`).
            alert(REF_V2_UNALIASED_EVENT, 'warn', entry.op);
            const key = refV2KeyOf(tenant, entry.ref);
            if (acks.has(row.naturalKey)) {
              await repo.deletePlayerSyncRefV2Ack(tenant, row.naturalKey);
              acks.delete(row.naturalKey);
            }
            const dual = key ? buildPlayerEntry(tenant, row, intent, { key, v2Only: false }) : null;
            if (dual && PlayerPushEntrySchema.safeParse(dual).success)
              resendItems.push({ row, entry: dual, intent, dualKey: key, byAdmin: false });
            else await failRow(row, message);
          } else if (code === 'REF_V2_UNALIASED' && v1Off && entry.op === 'erase') {
            // §11.6: an erase medicoach holds no alias for cannot be delivered without the v1
            // ref. Parked under its own reason (never retried forever), loud. The answer
            // disproves the key it was sent under: that acknowledgement (or system mark) goes,
            // as in the dual-write branch above, so nothing counts this person as reached.
            alert(REF_V2_UNALIASED_EVENT, 'error', entry.op);
            const sentKey = refV2KeyOf(tenant, entry.ref);
            if (sentKey && acks.get(row.naturalKey)?.syncRefV2Key === sentKey) {
              await repo.deletePlayerSyncRefV2Ack(tenant, row.naturalKey);
              acks.delete(row.naturalKey);
            }
            const mark = marks.get(row.naturalKey);
            if (mark && mark.syncRefV2Key === sentKey && isSystemV2OnlyMark(mark)) {
              await repo.deletePlayerSyncV2OnlyMark(tenant, row.naturalKey);
              marks.delete(row.naturalKey);
            }
            await block(
              row,
              'erase-unaliased',
              `${message.slice(0, 160)} | ${V1_OFF_HELD_ERROR}: erase parked: medicoach holds no ` +
                'alias for this v2 ref and features.syncRefV1Off is on (see the runbook)',
            );
          } else {
            if (code === 'REF_V2_UNALIASED') alert(REF_V2_UNALIASED_EVENT, 'error', entry.op);
            await failRow(row, message);
          }
          break;
        }
        case 'unmapped-team':
          counts.parked++;
          await repo.parkPendingPlayerSync(
            tenant,
            row.naturalKey,
            row.changedAt,
            r.missingTeamRefs ?? [],
            at(),
          );
          break;
        case 'needs-review':
          counts.needsReview++;
          await repo.putPlayerReview(tenant, {
            naturalKey: row.naturalKey,
            reason: 'medicoach-needs-review',
            ...(r.message ? { message: r.message.slice(0, 300) } : {}),
            detectedAt: at(),
            ...reviewSubject(snap, row.naturalKey, intent),
            candidates: (r.candidates ?? []).map((c) => ({
              playerId: c.playerId,
              name: c.name,
              dob: c.dob,
              institutionName: c.institutionName,
            })),
          });
          await repo.deletePendingPlayerSyncIfUnchanged(tenant, row.naturalKey, row.changedAt);
          break;
        default: {
          // created | linked | updated | unchanged | removed | erased | stale: done.
          counts[r.status]++;
          if (entry.op === 'erase' && row.eraseFirst && row.op !== 'erase') {
            // The owed erase went out; the row stays for the re-registration's upsert.
            await repo.clearPendingPlayerSyncEraseFirst(tenant, row.naturalKey, row.changedAt);
            break;
          }
          if (await repo.deletePendingPlayerSyncIfUnchanged(tenant, row.naturalKey, row.changedAt))
            await repo.deletePlayerReview(tenant, row.naturalKey);
        }
      }
    }
    if (resendItems.length) {
      counts.resentDualWrite = (counts.resentDualWrite ?? 0) + resendItems.length;
      batches.splice(bi + 1, 0, { op, items: resendItems, resend: true });
    }
  }
  for (const [key, a] of alerts) {
    const event = key.slice(0, key.indexOf('#'));
    const line = `${event}: ${a.count} player entr${a.count === 1 ? 'y' : 'ies'} (op ${a.op})`;
    log(`[medicoach-sync] ${tenant}: ${line}`);
    reportPlayerPushRefusal(a.level, event, tenant, line);
  }

  if (
    counts.sent ||
    counts.errors ||
    counts.unreached ||
    counts.blocked ||
    counts.possibleDuplicates ||
    counts.optedOut
  )
    await repo.putSyncLog(tenant, {
      id: randomUUID(),
      at: at(),
      trigger: trigger === 'cli' ? 'cli' : trigger,
      kind: 'player-push',
      // A row parked for an operator (a §10 key / §11.2 alias refusal) is a failed run too.
      outcome: counts.errors || counts.unreached || counts.blocked ? 'error' : 'ok',
      pages: 0,
      fixtures: 0,
      counts: {
        resultsStored: 0,
        resultsStale: 0,
        resultsCleared: 0,
        unmapped: 0,
        slotsFilled: 0,
        scheduleDiffers: 0,
      },
      playerPush: counts,
      ...(requestError ? { error: requestError, message: explainSyncError(requestError) } : {}),
    });
  if (deferred)
    log(`[medicoach-sync] ${tenant}: ${deferred} player change(s) left for the next run`);
  return { status: 'ok', pending: live.length, parked, deferred, counts };
}

/* ─────────────────────────── Enable-time coverage probe ─────────────────────────── */

export interface PlayerSyncCoverage {
  /** People the sync would push as upserts. */
  players: number;
  /** Distinct teams they would be placed on. */
  teams: number;
  /** Teams in a league the last medicoach export did not cover (players there would park). */
  uncoveredTeams: number;
  /** Club squad teams: in medicoach only if the last export placed a player there. */
  squadTeams: number;
  lastExportAt: string | null;
  /** Plain-language warnings (counts only), empty when nothing looks missing. */
  warnings: string[];
}

/**
 * Teams reach medicoach ONLY through the migration bundle, and a player whose team medicoach
 * lacks is parked. Run when the player sync is switched on: compares the teams the sync would
 * place players on with the leagues the tenant's last medicoach export covered, and warns on
 * gaps. A heuristic (smart club cannot see medicoach's teams) — it never blocks the switch.
 */
export async function playerSyncCoverageProbe(
  repo: Parameters<typeof loadPlayerSyncSnapshot>[0] & Pick<RepoModule, 'listMedicoachExportLogs'>,
  tenant: string,
  config: TenantConfig | null,
): Promise<PlayerSyncCoverage> {
  const [snap, exports] = await Promise.all([
    loadPlayerSyncSnapshot(repo, tenant, { config }),
    repo.listMedicoachExportLogs(tenant),
  ]);
  const teams = new Set<string>();
  let players = 0;
  for (const nk of snap.rowsByNk.keys()) {
    const intent = intentOf(snap, nk);
    if (intent.op !== 'upsert') continue;
    players++;
    for (const t of intent.teamRefs) teams.add(t);
  }
  const last = [...exports].sort((a, b) => a.at.localeCompare(b.at)).pop() ?? null;
  const covered = new Set(last?.leagues ?? []);
  let uncoveredTeams = 0;
  let squadTeams = 0;
  for (const t of teams) {
    const parsed = parseTeamRef(t);
    if (parsed?.teamId === 'squad') squadTeams++;
    else if (!parsed || !covered.has(parsed.leagueKey)) uncoveredTeams++;
  }
  const warnings: string[] = [];
  if (!last)
    warnings.push(
      'No medicoach bundle export is recorded for this client, so its teams are not in ' +
        'medicoach yet: every player would be parked. Run export-medicoach and the medicoach ' +
        'import first.',
    );
  else if (uncoveredTeams)
    warnings.push(
      `${uncoveredTeams} of ${teams.size} team(s) are in leagues the last medicoach export ` +
        `(${last.at.slice(0, 10)}) did not cover: their players will be parked until a ` +
        'bundle top-up adds those teams.',
    );
  if (last && squadTeams)
    warnings.push(
      `${squadTeams} club squad team(s) are only in medicoach if the last export placed a ` +
        'player there; players on a missing squad will be parked until a bundle top-up.',
    );
  return {
    players,
    teams: teams.size,
    uncoveredTeams,
    squadTeams,
    lastExportAt: last?.at ?? null,
    warnings,
  };
}
