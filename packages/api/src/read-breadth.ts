/**
 * Read-breadth meter (security plan Task 2.2, ported from the Medicoach Task 0.1 design).
 *
 * The d6 attack was an ordinary account reading far more people than any real user does. Request
 * rate alone does not catch a slow sweep, so this counts BREADTH: how many players one signed-in
 * person has been shown, per tenant, over 1 hour, 24 hours and 7 days.
 *
 * Two tiers, so the meter adds almost nothing to the DynamoDB bill:
 *  - OUT-OF-SCOPE reads (a player at a club the caller does not represent; admins have the whole
 *    tenant in scope) are metered EXACTLY: one conditional-Put marker per (person, window bucket,
 *    player), so re-reading the same player never counts twice. These should be near zero for a
 *    rep, so they cost near nothing and make a high-precision signal.
 *  - IN-SCOPE reads are only COUNTED, in memory per container per person, and flushed at most once
 *    a minute with ONE UpdateItem ADD. No marker per player and nothing on the hot path.
 *
 * Thresholds are relative: a multiple of the caller's own roster size (their clubs' player counts;
 * the whole tenant's for an admin), with a floor, so one full roster read never trips them.
 *
 * Mode comes from a STORED config row (`PLATFORM#SECURITY` / `READ_BREADTH`), never an env flag:
 *  - `shadow` (the default, and what an absent row means): an exceeded threshold emits the EMF
 *    metric `ReadBreadthExceeded{scope,window}` and a `read-breadth-exceeded` log line, nothing more;
 *  - `enforce`: the same, and the request is refused with 429 `read-breadth-exceeded`. A person
 *    found over a threshold stays refused in that container until the window ends; other
 *    containers find out at their next flush (within a minute).
 *
 * Fails OPEN: a config read or counter write error lets the request through and emits
 * `ReadBreadthError`, which `SecurityAlarms` watches.
 *
 * Attribution: every metered response logs one `read-breadth` line (requestId, sub, tenant, role,
 * route, counts; never a player id or name), joinable to the gateway access log on `requestId`.
 */
import type { Context } from 'hono';
import { matchedRoutes } from 'hono/route';
import { HttpError, type HonoEnv } from './auth.js';
import * as repo from './repo.js';
import { Sentry } from './instrument.js';
import { METRICS, emitMetric } from './metrics.js';

export type BreadthWindow = 'h' | 'd' | 'w';
export type BreadthScope = 'in' | 'out';
export type BreadthMode = 'shadow' | 'enforce';

/** One threshold: max(floor, multiple × the caller's roster size). */
export interface BreadthThreshold {
  multiple: number;
  floor: number;
}

export interface BreadthConfig {
  mode: BreadthMode;
  thresholds: Record<BreadthScope, Record<BreadthWindow, BreadthThreshold>>;
}

/**
 * Defaults, used when no config row is stored (and for any field a stored row leaves out).
 * In scope: an admin register load counts the whole tenant, and pages refetch on focus, so the
 * multiples are generous; they bound a sweep, not a busy day. Out of scope: a rep has no reason to
 * see many players at other clubs (the veterans finder is the main legitimate path), so the floor
 * is small.
 */
export const DEFAULT_BREADTH_CONFIG: BreadthConfig = {
  mode: 'shadow',
  thresholds: {
    in: {
      h: { multiple: 50, floor: 2_000 },
      d: { multiple: 200, floor: 5_000 },
      w: { multiple: 600, floor: 15_000 },
    },
    out: {
      h: { multiple: 0.5, floor: 25 },
      d: { multiple: 1, floor: 50 },
      w: { multiple: 2, floor: 100 },
    },
  },
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_DAYS = 7;
/** In-scope counts are flushed at most this often per person per container. */
export const BREADTH_FLUSH_MS = 60_000;
const CONFIG_TTL_MS = 5 * 60_000;
const ROSTER_TTL_MS = 10 * 60_000;
const WINDOWS: readonly BreadthWindow[] = ['h', 'd', 'w'];

let clock: () => number = () => Date.now();

/** Bucket numbers for an instant: epoch hour, epoch day, and the week (7-day block) holding it. */
function buckets(t: number): Record<BreadthWindow, number> {
  const d = Math.floor(t / DAY_MS);
  return { h: Math.floor(t / HOUR_MS), d, w: Math.floor(d / WEEK_DAYS) };
}

/** When a window bucket ends (ms). */
function bucketEnd(w: BreadthWindow, b: number): number {
  if (w === 'h') return (b + 1) * HOUR_MS;
  if (w === 'd') return (b + 1) * DAY_MS;
  return (b + 1) * WEEK_DAYS * DAY_MS;
}

/** The counter item holds one week: attributes per hour, per day and for the week. */
const counterSk = (week: number) => `C#w${week}`;
const attr = (scope: BreadthScope, w: BreadthWindow, b: number) => `${scope}_${w}${b}`;
/** A counter or marker lives a week past its window, then TTL removes it. */
const expiresAt = (week: number) => Math.floor(bucketEnd('w', week + 1) / 1000);

// ── Caches (per container) ──

let configCache: { at: number; config: BreadthConfig } | null = null;
const rosterCache = new Map<string, { at: number; size: number }>();
interface Pending {
  tenant: string;
  sub: string;
  role: string;
  rosterKey: { clubIds: string[] | null };
  count: number;
  lastFlushAt: number;
}
const pending = new Map<string, Pending>();
/** Person key → the time until which this container refuses them (enforce mode). */
const blockedUntil = new Map<string, number>();

type LogSink = (line: string) => void;
let logSink: LogSink | null = null;

/** The meter's storage calls, replaceable in tests to inject a failure. */
interface BreadthStore {
  getReadBreadthConfig: typeof repo.getReadBreadthConfig;
  addReadBreadthCounts: typeof repo.addReadBreadthCounts;
  admitReadBreadthMarker: typeof repo.admitReadBreadthMarker;
}
const repoStore = (): BreadthStore => ({
  getReadBreadthConfig: (...a) => repo.getReadBreadthConfig(...a),
  addReadBreadthCounts: (...a) => repo.addReadBreadthCounts(...a),
  admitReadBreadthMarker: (...a) => repo.admitReadBreadthMarker(...a),
});
let store: BreadthStore = repoStore();

/** Tests only: pin the clock, capture log lines, swap storage calls, and clear every cache. */
export function resetReadBreadthForTests(
  opts: { now?: () => number; log?: LogSink | null; store?: Partial<BreadthStore> } = {},
): void {
  clock = opts.now ?? (() => Date.now());
  logSink = opts.log ?? null;
  store = { ...repoStore(), ...opts.store };
  configCache = null;
  rosterCache.clear();
  pending.clear();
  blockedUntil.clear();
}

function log(record: Record<string, unknown>): void {
  try {
    const out = logSink ?? (process.env.AWS_LAMBDA_FUNCTION_NAME ? console.log : null);
    if (out) out(JSON.stringify(record));
  } catch {
    /* logging must never fail a request */
  }
}

function failOpen(err: unknown, stage: string): void {
  emitMetric(METRICS.readBreadthError, { stage });
  try {
    Sentry.captureException(err);
    console.error(
      JSON.stringify({
        msg: 'read-breadth-failed',
        stage,
        error: err instanceof Error ? err.name : 'Error',
      }),
    );
  } catch {
    /* never let reporting break a request */
  }
}

/** Parse the stored row over the defaults; anything malformed keeps the default. */
export function parseBreadthConfig(row: Record<string, unknown> | null): BreadthConfig {
  const out: BreadthConfig = structuredClone(DEFAULT_BREADTH_CONFIG);
  if (!row) return out;
  if (row.mode === 'enforce' || row.mode === 'shadow') out.mode = row.mode;
  const t = row.thresholds as Record<string, Record<string, Partial<BreadthThreshold>>> | undefined;
  for (const scope of ['in', 'out'] as const) {
    for (const w of WINDOWS) {
      const v = t?.[scope]?.[w];
      if (typeof v?.multiple === 'number' && v.multiple >= 0)
        out.thresholds[scope][w].multiple = v.multiple;
      if (typeof v?.floor === 'number' && v.floor >= 0) out.thresholds[scope][w].floor = v.floor;
    }
  }
  return out;
}

async function loadConfig(): Promise<BreadthConfig> {
  const now = clock();
  if (configCache && now - configCache.at < CONFIG_TTL_MS) return configCache.config;
  let config: BreadthConfig;
  try {
    config = parseBreadthConfig(await store.getReadBreadthConfig());
  } catch (err) {
    // Fail open: shadow defaults. Cached briefly so a DynamoDB outage is not hammered.
    failOpen(err, 'config');
    config = structuredClone(DEFAULT_BREADTH_CONFIG);
  }
  configCache = { at: now, config };
  return config;
}

/**
 * The caller's roster size: the summed player counts of their clubs (every club in the tenant for
 * an admin). Cached per person for 10 minutes; only read when a threshold is evaluated.
 */
async function rosterSize(tenant: string, clubIds: string[] | null): Promise<number> {
  const key = `${tenant}|${clubIds ? [...clubIds].sort().join(',') : '*'}`;
  const now = clock();
  const hit = rosterCache.get(key);
  if (hit && now - hit.at < ROSTER_TTL_MS) return hit.size;
  let size = 0;
  try {
    const clubs = clubIds
      ? await Promise.all(clubIds.map((id) => repo.getClub(tenant, id)))
      : await repo.listClubs(tenant);
    for (const c of clubs)
      size += Number((c as { playerCount?: number } | null)?.playerCount ?? 0) || 0;
  } catch (err) {
    // Fail open: the floors alone still apply.
    failOpen(err, 'roster');
  }
  rosterCache.set(key, { at: now, size });
  return size;
}

export const thresholdFor = (t: BreadthThreshold, roster: number): number =>
  Math.max(t.floor, Math.ceil(t.multiple * roster));

interface Caller {
  tenant: string;
  sub: string;
  role: string;
  /** The caller's clubs; null = the whole tenant (admin). */
  clubIds: string[] | null;
}

function callerOf(c: Context<HonoEnv>): Caller | null {
  const ra = c.get('requestAuth');
  if (!ra?.sub) return null;
  const role = ra.membership.role;
  return {
    tenant: ra.tenant,
    sub: ra.sub,
    role,
    clubIds: role === 'admin' ? null : [...(ra.membership.clubIds ?? [])],
  };
}

const personKey = (tenant: string, sub: string) => `${tenant}|${sub}`;

/**
 * Compare new totals with the thresholds. Every exceeded (scope, window) emits the metric and a
 * log line; in enforce mode the person is blocked until that window ends. Returns true when any
 * threshold is exceeded.
 */
async function evaluate(
  c: Context<HonoEnv> | null,
  caller: Caller,
  scope: BreadthScope,
  totals: Partial<Record<BreadthWindow, number>>,
  config: BreadthConfig,
  b: Record<BreadthWindow, number>,
): Promise<boolean> {
  let roster: number | null = null;
  let exceeded = false;
  for (const w of WINDOWS) {
    const count = totals[w];
    if (count === undefined) continue;
    // Cheap pre-check: below every possible floor, no roster read is needed.
    if (count <= config.thresholds[scope][w].floor) continue;
    roster ??= await rosterSize(caller.tenant, caller.clubIds);
    const threshold = thresholdFor(config.thresholds[scope][w], roster);
    if (count <= threshold) continue;
    exceeded = true;
    emitMetric(METRICS.readBreadthExceeded, { scope, window: w });
    log({
      msg: 'read-breadth-exceeded',
      mode: config.mode,
      requestId: c ? requestIdOf(c) : undefined,
      route: c ? routeOf(c) : undefined,
      tenant: caller.tenant,
      sub: caller.sub,
      role: caller.role,
      scope,
      window: w,
      count,
      threshold,
      roster,
    });
    if (config.mode === 'enforce') {
      const key = personKey(caller.tenant, caller.sub);
      blockedUntil.set(key, Math.max(blockedUntil.get(key) ?? 0, bucketEnd(w, b[w])));
    }
  }
  return exceeded;
}

/** The handler's route pattern (never the raw path, which can carry tokens). */
function routeOf(c: Context<HonoEnv>): string | undefined {
  try {
    const routes = matchedRoutes(c);
    for (let i = routes.length - 1; i >= 0; i--)
      if (routes[i].method !== 'ALL') return routes[i].path;
  } catch {
    /* no match result */
  }
  return undefined;
}

function requestIdOf(c: Context<HonoEnv>): string | undefined {
  const id = (c.env as { event?: { requestContext?: { requestId?: unknown } } } | undefined)?.event
    ?.requestContext?.requestId;
  return typeof id === 'string' ? id : undefined;
}

/** Write one person's pending in-scope count (one UpdateItem ADD) and evaluate the totals. */
async function flush(c: Context<HonoEnv> | null, p: Pending, config: BreadthConfig): Promise<void> {
  const count = p.count;
  p.count = 0;
  p.lastFlushAt = clock();
  if (count <= 0) return;
  const b = buckets(p.lastFlushAt);
  try {
    const totals = await store.addReadBreadthCounts(
      p.tenant,
      p.sub,
      counterSk(b.w),
      {
        [attr('in', 'h', b.h)]: count,
        [attr('in', 'd', b.d)]: count,
        [attr('in', 'w', b.w)]: count,
      },
      expiresAt(b.w),
    );
    await evaluate(
      c,
      { tenant: p.tenant, sub: p.sub, role: p.role, clubIds: p.rosterKey.clubIds },
      'in',
      {
        h: totals[attr('in', 'h', b.h)],
        d: totals[attr('in', 'd', b.d)],
        w: totals[attr('in', 'w', b.w)],
      },
      config,
      b,
    );
  } catch (err) {
    // The count is dropped, not retried: the meter is a signal, never a ledger.
    failOpen(err, 'flush');
  }
}

/** Meter the out-of-scope players exactly: one marker per (window bucket, player). */
async function meterOutOfScope(
  c: Context<HonoEnv>,
  caller: Caller,
  naturalKeys: string[],
  config: BreadthConfig,
): Promise<void> {
  const now = clock();
  const b = buckets(now);
  const exp = expiresAt(b.w);
  const fresh: Record<BreadthWindow, number> = { h: 0, d: 0, w: 0 };
  try {
    await Promise.all(
      naturalKeys.flatMap((nk) =>
        WINDOWS.map(async (w) => {
          if (
            await store.admitReadBreadthMarker(
              caller.tenant,
              caller.sub,
              `M#${w}${b[w]}#${nk}`,
              exp,
            )
          )
            fresh[w] += 1;
        }),
      ),
    );
    if (!fresh.h && !fresh.d && !fresh.w) return;
    const totals = await store.addReadBreadthCounts(
      caller.tenant,
      caller.sub,
      counterSk(b.w),
      {
        [attr('out', 'h', b.h)]: fresh.h,
        [attr('out', 'd', b.d)]: fresh.d,
        [attr('out', 'w', b.w)]: fresh.w,
      },
      exp,
    );
    await evaluate(
      c,
      caller,
      'out',
      {
        h: totals[attr('out', 'h', b.h)],
        d: totals[attr('out', 'd', b.d)],
        w: totals[attr('out', 'w', b.w)],
      },
      config,
      b,
    );
  } catch (err) {
    failOpen(err, 'markers');
  }
}

/** A player a response is about to show: its club and natural key. */
export interface ReadPlayer {
  clubId: string;
  naturalKey?: string;
}

/**
 * Meter the players a response is about to return. Call it right before `c.json(...)` in every
 * handler that returns player personal data. Throws 429 `read-breadth-exceeded` only in enforce
 * mode; otherwise (and on any meter failure) it returns and the response goes out unchanged.
 */
export async function notePlayersRead(
  c: Context<HonoEnv>,
  players: readonly ReadPlayer[],
): Promise<void> {
  const caller = callerOf(c);
  if (!caller) return;
  const key = personKey(caller.tenant, caller.sub);
  const now = clock();
  const config = await loadConfig();

  const inScope = caller.clubIds ? new Set(caller.clubIds) : null;
  let inCount = 0;
  const outKeys = new Set<string>();
  for (const p of players) {
    if (!inScope || inScope.has(p.clubId)) inCount += 1;
    else if (p.naturalKey) outKeys.add(p.naturalKey);
  }

  log({
    msg: 'read-breadth',
    requestId: requestIdOf(c),
    route: routeOf(c),
    tenant: caller.tenant,
    sub: caller.sub,
    role: caller.role,
    inScope: inCount,
    outOfScope: outKeys.size,
  });

  if (inCount > 0) {
    let p = pending.get(key);
    if (!p) {
      p = {
        tenant: caller.tenant,
        sub: caller.sub,
        role: caller.role,
        rosterKey: { clubIds: caller.clubIds },
        count: 0,
        lastFlushAt: 0,
      };
      pending.set(key, p);
    }
    p.count += inCount;
    if (now - p.lastFlushAt >= BREADTH_FLUSH_MS) await flush(c, p, config);
  }
  if (outKeys.size > 0) await meterOutOfScope(c, caller, [...outKeys], config);

  if (config.mode === 'enforce' && (blockedUntil.get(key) ?? 0) > clock()) {
    throw new HttpError(
      429,
      'You have opened more player records than this account normally does. Try again later, or contact the union office.',
      { code: 'read-breadth-exceeded' },
    );
  }
}

/** Tests only: flush every pending in-scope count now (as the next request after a minute would). */
export async function flushReadBreadthForTests(): Promise<void> {
  const config = await loadConfig();
  for (const p of pending.values()) await flush(null, p, config);
}
