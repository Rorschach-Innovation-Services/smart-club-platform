/**
 * Canary players (security plan Task 0.2, item 3).
 *
 * A canary is an ordinary-looking player row whose natural key sits in the platform-wide canary
 * config row (`PLATFORM#CANARY` / `CONFIG`, seeded by `scripts/seed-canaries.ts`). Its ID number
 * passes every check the platform makes (a real date, a valid Luhn digit) but comes from a range
 * the Department of Home Affairs never issues, so no real person carries it.
 *
 * Two duties:
 *
 * - **Detection.** No legitimate flow ever looks a canary up, so a registration or clearance
 *   lookup, or a chair roster parse, that resolves a canary natural key means someone is working
 *   from stolen data (an export, a backup) or probing ID numbers. A roster READ of a club holding
 *   a canary is reported too (before the canary is filtered out): canaries live in a DECOY
 *   tenant ONLY (owner decision, Dec 2026; no in-tenant decoys in real tenants, enforced by
 *   the seeding CLI through the config row's `decoyTenants`), so any such read is someone
 *   inside the decoy. {@link detectCanaryLookup} then raises
 *   `CanaryTouched`: an EMF metric (alarmed in `sst.config.ts`), a Sentry `fatal` event and one
 *   error log line. Detection fails OPEN: if the config cannot be read, the lookup carries on
 *   and the failure is reported.
 * - **Exclusion.** Canaries must never surface in a legitimate flow: roster screens (and the
 *   exports the SPA builds from them), the export CLIs, the Medicoach player push and message
 *   sends. Exclusion fails CLOSED: if the config cannot be read (and no earlier copy is cached),
 *   {@link excludeCanaries} throws {@link CanaryConfigUnavailableError} and a send is refused.
 *
 * The config row is read at most once per {@link CANARY_CACHE_MS} per Lambda container; a failed
 * refresh keeps serving the last copy it read.
 */
import { Sentry } from './instrument.js';
import { METRICS, emitMetric } from './metrics.js';

export const CANARY_CACHE_MS = 5 * 60 * 1000;

/** The canary config could not be read and no earlier copy is cached: exclusion cannot run. */
export class CanaryConfigUnavailableError extends Error {
  constructor(cause: unknown) {
    super('canary config unavailable');
    this.name = 'CanaryConfigUnavailableError';
    this.cause = cause;
  }
}

type Loader = () => Promise<{ naturalKeys?: string[] } | null>;
// repo.ts reads TABLE_NAME at import, so it is loaded on first use: modules that only
// filter rows (the sync flush, the CLI scripts) stay importable without a table.
const defaultLoader: Loader = async () => (await import('./repo.js')).getCanaryConfig();
let loader: Loader = defaultLoader;
let cache: { keys: ReadonlySet<string>; at: number } | undefined;

/** Replace the config reader (tests only). Pass null to restore the repo reader. */
export function setCanaryLoaderForTests(fn: Loader | null): void {
  loader = fn ?? defaultLoader;
  cache = undefined;
}

/** Forget the cached config (tests, and the seeding CLI after it writes). */
export function resetCanaryCache(): void {
  cache = undefined;
}

/**
 * The canary natural keys. Cached per container; a failed refresh serves the last copy. Throws
 * {@link CanaryConfigUnavailableError} only when nothing was ever read.
 */
export async function canaryNaturalKeys(now = Date.now()): Promise<ReadonlySet<string>> {
  if (cache && now - cache.at < CANARY_CACHE_MS) return cache.keys;
  try {
    const row = await loader();
    const keys = new Set(
      (row?.naturalKeys ?? []).filter((k): k is string => typeof k === 'string' && !!k),
    );
    cache = { keys, at: now };
    return keys;
  } catch (err) {
    report(err, 'canary-config-read-failed');
    if (cache) return cache.keys;
    throw new CanaryConfigUnavailableError(err);
  }
}

/**
 * Drop canary rows. FAILS CLOSED: throws {@link CanaryConfigUnavailableError} when the config
 * cannot be read, so a caller never returns or sends a list that might hold a canary.
 */
export async function excludeCanaries<T>(
  rows: readonly T[],
  keyOf: (row: T) => string | undefined,
): Promise<T[]> {
  const keys = await canaryNaturalKeys();
  if (!keys.size) return [...rows];
  return rows.filter((r) => {
    const k = keyOf(r);
    return !(k && keys.has(k));
  });
}

/** {@link excludeCanaries} for player rows (`naturalKey`). */
export const excludeCanaryPlayers = <T extends { naturalKey?: string }>(rows: readonly T[]) =>
  excludeCanaries(rows, (r) => r.naturalKey);

/**
 * Whether a message about (or to) this person must NOT be sent. True for a canary, and — failing
 * closed — when the config cannot be read. Never throws.
 */
export async function canarySendRefused(naturalKey: string | undefined): Promise<boolean> {
  if (!naturalKey) return false;
  try {
    return (await canaryNaturalKeys()).has(naturalKey);
  } catch {
    return true; // already reported by canaryNaturalKeys
  }
}

export interface CanaryTouchContext {
  tenant?: string;
  /** The signed-in caller's Cognito sub, or a link actor key. Never an email. */
  actor?: string;
}

/**
 * Raise `CanaryTouched`: EMF metric (dimension `Where`), Sentry `fatal`, one error log line. The
 * natural key itself is never logged or sent (only `where`, the tenant and the actor). Never
 * throws.
 */
export function reportCanaryTouch(where: string, ctx: CanaryTouchContext = {}): void {
  try {
    emitMetric(METRICS.canaryTouched, { Where: where });
    Sentry.captureMessage('CanaryTouched', {
      level: 'fatal',
      tags: {
        canary: where,
        ...(ctx.tenant ? { tenant: ctx.tenant } : {}),
        ...(ctx.actor ? { actor: ctx.actor } : {}),
      },
    });
    console.error(
      JSON.stringify({
        msg: 'canary-touched',
        where,
        tenant: ctx.tenant ?? null,
        actor: ctx.actor ?? null,
      }),
    );
  } catch {
    /* detection must never fail the request */
  }
}

/**
 * A lookup (registration, clearance, roster parse) or a roster read resolved these natural keys: raise `CanaryTouched` once if
 * any is a canary. Returns whether one was. Fails OPEN (a config read failure is reported and the
 * lookup carries on, returning false). Never throws.
 */
export async function detectCanaryLookup(
  where: string,
  naturalKeys: ReadonlyArray<string | undefined>,
  ctx: CanaryTouchContext = {},
): Promise<boolean> {
  try {
    const wanted = naturalKeys.filter((k): k is string => !!k);
    if (!wanted.length) return false;
    const keys = await canaryNaturalKeys();
    if (!wanted.some((k) => keys.has(k))) return false;
    reportCanaryTouch(where, ctx);
    return true;
  } catch {
    return false; // config unavailable: already reported; detection fails open
  }
}

/**
 * THE roster read that reaches a caller (a screen, a link page, a picker): detection runs on the
 * RAW rows first (fails open, so a touch is never hidden by the filter), then the canaries are
 * dropped (fails closed). Every listPlayers / listPlayerFinderRows consumer that returns rows to
 * a caller goes through here, so no sibling path can serve a canary or miss the alarm.
 */
export async function rosterForCaller<T extends { naturalKey?: string }>(
  where: string,
  rows: readonly T[],
  ctx: CanaryTouchContext = {},
): Promise<T[]> {
  await detectCanaryLookup(
    where,
    rows.map((r) => r.naturalKey),
    ctx,
  );
  return excludeCanaryPlayers(rows);
}

function report(err: unknown, msg: string): void {
  try {
    Sentry.captureException(err);
    console.error(JSON.stringify({ msg, error: err instanceof Error ? err.name : typeof err }));
  } catch {
    /* never throw from reporting */
  }
}

// ── Canary ID numbers ──

/**
 * The RSA ID citizenship digit (position 11) is 0 (citizen), 1 (permanent resident) or 2
 * (refugee). Canary IDs use one of 3–9, which Home Affairs does not issue, so a canary can never
 * be a real person's ID. The platform's own checks (date + Luhn) accept them.
 */
export const CANARY_CITIZENSHIP_DIGITS = ['3', '4', '5', '6', '7', '8', '9'] as const;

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

/** True when a 13-digit RSA ID uses an unissued citizenship digit (a canary-range number). */
export const isCanaryRangeSaId = (id: string): boolean =>
  /^\d{13}$/.test(id) && (CANARY_CITIZENSHIP_DIGITS as readonly string[]).includes(id[10]);

/**
 * A canary RSA ID for a date of birth: YYMMDD + 4 sequence digits + an unissued citizenship
 * digit + 8 + the Luhn digit. `rand` returns an integer in [0, n).
 */
export function makeCanarySaId(
  dob: { year: number; month: number; day: number },
  rand: (n: number) => number,
): string {
  const yy = String(dob.year % 100).padStart(2, '0');
  const mm = String(dob.month).padStart(2, '0');
  const dd = String(dob.day).padStart(2, '0');
  // Gender digits: 0000–4999 female, 5000–9999 male (either is fine for a canary).
  const seq = String(rand(10000)).padStart(4, '0');
  const c = CANARY_CITIZENSHIP_DIGITS[rand(CANARY_CITIZENSHIP_DIGITS.length)];
  const first12 = `${yy}${mm}${dd}${seq}${c}8`;
  return first12 + saIdCheckDigit(first12);
}
