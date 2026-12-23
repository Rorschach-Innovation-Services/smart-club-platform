/**
 * Canary players (security plan Task 0.2, item 3).
 *
 * A canary is an ordinary-looking player row in a DECOY tenant (owner decision, Dec 2026: no
 * decoys in a real tenant's club, ever). The platform-wide canary config row (`PLATFORM#CANARY` /
 * `CONFIG`, written only by `scripts/seed-canaries.ts`) lists:
 *
 * - `decoyTenants`: the tenants canaries may live in;
 * - `keyTags`: `HMAC-SHA256(CanaryKeySecret, naturalKey)` of each canary. Never a natural key or an
 *   ID number: a natural key is a plain sha256 of the ID number, and RSA ID numbers are few enough
 *   to brute-force, so a leaked config row must not name the decoys. Without the secret a tag
 *   matches nothing.
 *
 * Two duties:
 *
 * - **Detection.** No legitimate flow ever looks a canary up, so a registration or clearance
 *   lookup, or a chair roster parse, in ANY tenant that resolves a canary natural key means
 *   someone is working from stolen data (an export, a backup) or probing ID numbers. A roster READ
 *   of a decoy tenant's club is reported too (before the canary is filtered out): nobody real
 *   works in a decoy tenant. {@link reportCanaryTouch} raises `CanaryTouched`: an EMF metric
 *   (alarmed), a Sentry `fatal` event and one error log line. Detection fails OPEN: if the config
 *   cannot be read, the lookup carries on and the failure is reported.
 * - **Exclusion**, in a decoy tenant only. Canaries never surface in a legitimate flow: roster
 *   screens (and the SPA exports built from them), the export CLIs, the Medicoach player push and
 *   message sends. Exclusion fails CLOSED: if the config cannot be read, or the decoy tenant's
 *   tags cannot be matched (no secret), {@link canaryClassifierFor} throws
 *   {@link CanaryConfigUnavailableError} and a send is refused. In a real tenant nothing is ever
 *   excluded: no decoy is seeded there, so a row in a real tenant that shares a decoy's natural
 *   key is a real person (or someone who registered a stolen decoy identity, which the
 *   registration lookup already reported) and is treated as one.
 *
 * Secret (`CanaryKeySecret`, env.ts): absent ⇒ canaries are DARK (the seeding CLI refuses, nothing
 * matches), and the stage still deploys. A config row with tags while the secret is missing is
 * never silent: every config load emits `CanaryConfigUnusable` (alarmed), a Sentry `fatal` and a
 * log line, and the decoy tenant's reads fail closed.
 *
 * Cache: the config row is read at most once per {@link CANARY_CACHE_MS} per container (each read
 * bounded by {@link CANARY_CONFIG_READ_TIMEOUT_MS}). A failed refresh serves the last copy only
 * until {@link CANARY_MAX_STALE_MS} after it was read, then fails closed. So
 * {@link CANARY_ACTIVATION_MS} after a config write, every container either knows the new tags or
 * refuses to serve a decoy tenant: the seeding CLI writes the player rows only after that wait.
 */
import { createHmac } from 'node:crypto';
import { canaryKeySecret } from './env.js';
import { Sentry } from './instrument.js';
import { METRICS, emitMetric } from './metrics.js';

export const CANARY_CACHE_MS = 5 * 60 * 1000;
/** How long after its read a cached config may still be served when a refresh fails. */
export const CANARY_MAX_STALE_MS = 10 * 60 * 1000;
/** The seeding CLI's wait between publishing new tags and writing their player rows. */
export const CANARY_ACTIVATION_MS = CANARY_MAX_STALE_MS + 60 * 1000;
/** A config read that has not answered by then is abandoned (and its request aborted). */
export const CANARY_CONFIG_READ_TIMEOUT_MS = 2000;

/** The canary config could not be read (or matched): exclusion cannot run. */
export class CanaryConfigUnavailableError extends Error {
  constructor(cause: unknown) {
    super('canary config unavailable');
    this.name = 'CanaryConfigUnavailableError';
    this.cause = cause;
  }
}

/** The domain-separated HMAC tag of a natural key. Hex, 64 chars. */
export function canaryKeyTag(secret: string, naturalKey: string): string {
  return createHmac('sha256', secret)
    .update(`smart-club-canary-v1\u0000${naturalKey}`)
    .digest('hex');
}

const TAG = /^[0-9a-f]{64}$/;

/**
 * The short reference that names one canary in logs and on the seeding CLI (`--list`,
 * `--retire`): the first 12 hex digits of its tag. It cannot be turned back into a natural key
 * or an ID number without the secret.
 */
export const canaryTagRef = (tag: string): string => tag.slice(0, 12);

export interface CanaryState {
  tags: ReadonlySet<string>;
  decoyTenants: ReadonlySet<string>;
  /** The HMAC key, or null when unset (dark). */
  secret: string | null;
  /** Tags are listed but there is no secret: nothing can be matched (reported loudly). */
  unusable: boolean;
}

type ConfigRow = { keyTags?: unknown; decoyTenants?: unknown } | null;
type Loader = (signal: AbortSignal) => Promise<ConfigRow>;
// repo.ts reads TABLE_NAME at import, so it is loaded on first use: modules that only
// filter rows (the sync flush, the CLI scripts) stay importable without a table.
const defaultLoader: Loader = async (signal) =>
  (await import('./repo.js')).getCanaryConfig({ abortSignal: signal });
let loader: Loader = defaultLoader;
let secretSource: () => string | null = canaryKeySecret;
let cache: { state: CanaryState; at: number } | undefined;

/** Replace the config reader (tests only). Pass null to restore the repo reader. */
export function setCanaryLoaderForTests(fn: Loader | null): void {
  loader = fn ?? defaultLoader;
  cache = undefined;
}

/** Replace the secret source (tests only). Pass null to restore env.ts. */
export function setCanarySecretForTests(fn: (() => string | null) | null): void {
  secretSource = fn ?? canaryKeySecret;
  cache = undefined;
}

/** Forget the cached config (tests, and the seeding CLI after it writes). */
export function resetCanaryCache(): void {
  cache = undefined;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : [];

/** Build the state from a stored row (pure). */
export function canaryStateOf(row: ConfigRow, secret: string | null): CanaryState {
  const tags = new Set(strings(row?.keyTags).filter((t) => TAG.test(t)));
  return {
    tags,
    decoyTenants: new Set(strings(row?.decoyTenants)),
    secret: secret || null,
    unusable: tags.size > 0 && !secret,
  };
}

async function readWithDeadline(): Promise<ConfigRow> {
  const ctl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      loader(ctl.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ctl.abort();
          reject(new Error('canary config read timed out'));
        }, CANARY_CONFIG_READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The canary state. Cached per container; a failed refresh serves the last copy up to
 * {@link CANARY_MAX_STALE_MS} after it was read. Throws {@link CanaryConfigUnavailableError} when
 * there is no usable copy.
 */
export async function canaryState(now = Date.now()): Promise<CanaryState> {
  if (cache && now - cache.at < CANARY_CACHE_MS) return cache.state;
  try {
    const state = canaryStateOf(await readWithDeadline(), secretSource());
    if (state.unusable) reportUnusable();
    cache = { state, at: now };
    return state;
  } catch (err) {
    report(err, 'canary-config-read-failed');
    if (cache && now - cache.at < CANARY_MAX_STALE_MS) return cache.state;
    throw new CanaryConfigUnavailableError(err);
  }
}

const NEVER = () => false;

const matcherOf =
  (state: CanaryState) =>
  (naturalKey: string | undefined): boolean =>
    !!naturalKey && !!state.secret && state.tags.has(canaryKeyTag(state.secret, naturalKey));

/**
 * Whether a natural key in THIS tenant is a canary. A real (non-decoy) tenant holds none, so its
 * classifier always answers false. FAILS CLOSED: throws {@link CanaryConfigUnavailableError} when
 * the config cannot be read, or when the tenant is a decoy whose tags cannot be matched.
 */
export async function canaryClassifierFor(
  tenant: string,
): Promise<(naturalKey: string | undefined) => boolean> {
  const state = await canaryState();
  if (!state.decoyTenants.has(tenant)) return NEVER;
  if (state.unusable)
    throw new CanaryConfigUnavailableError(new Error('CanaryKeySecret is not set'));
  return matcherOf(state);
}

/** Drop canary rows of `tenant`. FAILS CLOSED (see {@link canaryClassifierFor}). */
export async function excludeCanaries<T>(
  tenant: string,
  rows: readonly T[],
  keyOf: (row: T) => string | undefined,
): Promise<T[]> {
  const isCanary = await canaryClassifierFor(tenant);
  return rows.filter((r) => !isCanary(keyOf(r)));
}

/** {@link excludeCanaries} for player rows (`naturalKey`). */
export const excludeCanaryPlayers = <T extends { naturalKey?: string }>(
  tenant: string,
  rows: readonly T[],
) => excludeCanaries(tenant, rows, (r) => r.naturalKey);

/**
 * Whether a message about (or to) this person may be sent: `send`, `canary` (never), or
 * `unavailable` (the config could not be read, so it is not known: refuse, and count it as an
 * error, not as a canary or a missing player).
 */
export type CanarySendDecision = 'send' | 'canary' | 'unavailable';

/** See {@link CanarySendDecision}. Never throws. */
export async function canarySendDecision(
  tenant: string,
  naturalKey: string | undefined,
): Promise<CanarySendDecision> {
  if (!naturalKey) return 'send';
  try {
    return (await canaryClassifierFor(tenant))(naturalKey) ? 'canary' : 'send';
  } catch {
    return 'unavailable'; // already reported
  }
}

/** True unless {@link canarySendDecision} is `send` (fails closed). Never throws. */
export async function canarySendRefused(
  tenant: string,
  naturalKey: string | undefined,
): Promise<boolean> {
  return (await canarySendDecision(tenant, naturalKey)) !== 'send';
}

export interface CanaryTouchContext {
  tenant?: string;
  /**
   * The signed-in caller's Cognito sub, or a link actor key. Written to the (in-region) log line
   * only, never sent to Sentry (a cross-border processor). Never an email.
   */
  actor?: string;
  /** {@link canaryTagRef} of the canary a lookup matched (log line only), so it can be retired. */
  ref?: string;
}

/**
 * Raise `CanaryTouched`: EMF metric (dimension `Where`), Sentry `fatal` (tags: where and tenant
 * only), one error log line (where, tenant, actor). The natural key itself is never logged or
 * sent. Never throws.
 */
export function reportCanaryTouch(where: string, ctx: CanaryTouchContext = {}): void {
  try {
    emitMetric(METRICS.canaryTouched, { Where: where });
    Sentry.captureMessage('CanaryTouched', {
      level: 'fatal',
      tags: { canary: where, ...(ctx.tenant ? { tenant: ctx.tenant } : {}) },
    });
    console.error(
      JSON.stringify({
        msg: 'canary-touched',
        where,
        tenant: ctx.tenant ?? null,
        actor: ctx.actor ?? null,
        ...(ctx.ref ? { canary: ctx.ref } : {}),
      }),
    );
  } catch {
    /* detection must never fail the request */
  }
}

/**
 * A lookup (registration, clearance, roster parse) resolved these natural keys, in any tenant:
 * raise `CanaryTouched` once if any is a canary. Returns whether one was. Fails OPEN (a config
 * read failure, or tags without a secret, is reported and the lookup carries on, returning
 * false). Never throws.
 */
export async function detectCanaryLookup(
  where: string,
  naturalKeys: ReadonlyArray<string | undefined>,
  ctx: CanaryTouchContext = {},
): Promise<boolean> {
  try {
    const wanted = naturalKeys.filter((k): k is string => !!k);
    if (!wanted.length) return false;
    const state = await canaryState();
    const secret = state.secret;
    if (!state.tags.size || !secret) return false; // unusable: reported on load
    const hit = wanted.find(matcherOf(state));
    if (!hit) return false;
    reportCanaryTouch(where, { ...ctx, ref: canaryTagRef(canaryKeyTag(secret, hit)) });
    return true;
  } catch {
    return false; // config unavailable: already reported; detection fails open
  }
}

/**
 * THE roster read that reaches a caller (a screen, a link page, a picker). In a decoy tenant the
 * RAW rows are checked first (a touch is reported before the filter can hide it), then the
 * canaries are dropped. In a real tenant the rows are returned as they are. Fails closed like
 * {@link canaryClassifierFor}. Every listPlayers / listPlayerFinderRows consumer that returns
 * rows to a caller goes through here, so no sibling path can serve a canary or miss the alarm.
 */
export async function rosterForCaller<T extends { naturalKey?: string }>(
  where: string,
  rows: readonly T[],
  ctx: CanaryTouchContext & { tenant: string },
): Promise<T[]> {
  const isCanary = await canaryClassifierFor(ctx.tenant);
  if (rows.some((r) => isCanary(r.naturalKey))) reportCanaryTouch(where, ctx);
  return rows.filter((r) => !isCanary(r.naturalKey));
}

function reportUnusable(): void {
  try {
    emitMetric(METRICS.canaryConfigUnusable);
    Sentry.captureMessage('CanaryConfigUnusable', {
      level: 'fatal',
      tags: { canary: 'config-unusable' },
    });
    console.error(
      JSON.stringify({
        msg: 'canary-config-unusable',
        reason: 'key tags are configured but CanaryKeySecret is not set',
      }),
    );
  } catch {
    /* never throw from reporting */
  }
}

function report(err: unknown, msg: string): void {
  try {
    Sentry.captureException(err);
    console.error(JSON.stringify({ msg, error: err instanceof Error ? err.name : typeof err }));
  } catch {
    /* never throw from reporting */
  }
}

// ── Decoy ID numbers ──

/** Luhn check digit for the first 12 digits of an RSA ID. */
export function saIdCheckDigit(first12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    let d = Number(first12[11 - i]);
    // Doubling applies to every second digit counting from the check digit's left neighbour.
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return String((10 - (sum % 10)) % 10);
}

/**
 * A decoy RSA ID for a date of birth, shaped exactly like a junior citizen's: YYMMDD + 4 sequence
 * digits drawn uniformly (the gender block follows from them) + citizenship 0 + 8 + the Luhn
 * digit. No digit carries a pattern a validator or a reader could spot. Because such a number
 * CAN be one Home Affairs has issued, the seeding CLI refuses any number already held by a row on
 * the stage, and the decoy's effects are confined to the decoy tenant (see the file header and
 * docs/runbooks/canary-players.md). `rand` returns an integer in [0, n).
 */
export function makeCanarySaId(
  dob: { year: number; month: number; day: number },
  rand: (n: number) => number,
): string {
  const yy = String(dob.year % 100).padStart(2, '0');
  const mm = String(dob.month).padStart(2, '0');
  const dd = String(dob.day).padStart(2, '0');
  const seq = String(rand(10000)).padStart(4, '0');
  const first12 = `${yy}${mm}${dd}${seq}08`;
  return first12 + saIdCheckDigit(first12);
}
