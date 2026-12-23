/**
 * READ-ONLY post-deploy smoke check: does medicoach accept this stage's signed requests?
 *
 *   npx sst shell --stage <stage> -- npx tsx packages/api/scripts/smoke-medicoach-signing.ts \
 *     --stage <stage> --tenant <tenant> [--ref <externalRef>] [--expect-key <kid>]
 *
 * Makes ONE signed GET with the API's own client code and the stage's linked
 * `MedicoachSyncUrl` / `MedicoachSyncSecret` (env.ts: MEDICOACH_SYNC_URL / _SECRET first, then
 * the sst shell resources):
 *  - with `--ref` (a fixture's `smartclub:<tenant>:fixture:<seriesId>:<fixtureId>`, of the same
 *    tenant): the §9 prefill, `getCorrectionPrefill` — the call the "Correct result" dialog makes;
 *  - without: one §1 `/changes` page (limit 1) from a cursor an hour back — the puller's call,
 *    signed and checked as the puller does (the page must pass the §1 schema and echo the
 *    tenant). The puller's fetch is inline in its run loop, so it is mirrored here, not shared.
 * Neither changes anything in medicoach or smart club.
 *
 * `--expect-key <kid>`: the tenant must sign v2 with that key (contract §10). If this stage
 * would sign with another key, or legacy v1 (no `MedicoachSyncKeys` entry), it exits 1 before
 * any request, so a legacy fallback can never pass as a working tenant key.
 *
 * What it does NOT prove: both calls are GETs, so they need only the key's `read-live` scope.
 * A key without `push` passes here and is still refused for a correction submission and every
 * schedule / squad / player push. `signed-ok` is read connectivity, not readiness to correct a
 * result: check the key's scopes with medicoach (docs/runbooks/medicoach-sync-keys.md).
 *
 * Verdicts (exit status):
 *  - `signed-ok` (0): a 2xx that passes the contract, or one of §9's own business refusals
 *    (409 `NO_MC_TEAM`, `CORRECTION_WINDOW_CLOSED` …, an allowlist): medicoach verified the
 *    signature before it refused. Any other coded answer is inconclusive;
 *  - `auth-failed` (1): 401/403 (or `medicoach_auth_failed`): the secret or the signing is wrong;
 *  - `sync-disabled` (1): 503 `SYNC_DISABLED`: medicoach has no Smart Club secret on this stage;
 *  - `not-configured` (1): this stage has no medicoach URL or secret (every call is a dry run);
 *  - `inconclusive` (2): unreachable, a timeout, a 5xx or an answer outside the contract;
 *  - a bad flag, a ref of another tenant, or a stage mismatch exits 1.
 *
 * Prints the verdict, the HTTP status, medicoach's error code, and WHERE the URL and secret came
 * from (env override or linked resource) only: never the secret, the URL, a body, the ref, or any
 * name (the prefill carries players' names).
 */
import { pathToFileURL } from 'node:url';
import { medicoachSyncSecret, medicoachSyncUrl, sstStage } from '../src/env.js';
import { syncKeyForTenant } from '../src/medicoach-sync-contract.js';
import type { MedicoachCorrectionErrorCode } from '../src/result-correction-types.js';

const USAGE =
  'usage: smoke-medicoach-signing --stage <stage> --tenant <tenant> [--ref <externalRef>] [--expect-key <kid>]';

export interface SmokeArgs {
  stage: string;
  tenant: string;
  ref: string | null;
  /** The kid this tenant must sign v2 with; null = whatever the keyring says. */
  expectKey?: string | null;
}

/** `--flag value` or `--flag=value`; throws (message = the reason) on anything else. Pure. */
export function parseSmokeArgs(argv: string[]): SmokeArgs {
  const out: Partial<SmokeArgs> = { ref: null, expectKey: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // Never echoed: a stray positional may be a pasted secret or URL.
    if (!arg.startsWith('--'))
      throw new Error('unexpected argument (flags only: --stage, --tenant, --ref, --expect-key)');
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const value = (eq >= 0 ? arg.slice(eq + 1) : (argv[++i] ?? '')).trim();
    if (!value || value.startsWith('--')) throw new Error(`"${flag}" needs a value`);
    if (flag === '--stage') out.stage = value;
    else if (flag === '--tenant') out.tenant = value;
    else if (flag === '--ref') out.ref = value;
    else if (flag === '--expect-key') out.expectKey = value;
    else throw new Error(`unknown flag "${flag}"`);
  }
  if (!out.stage) throw new Error('--stage is required');
  if (!out.tenant) throw new Error('--tenant is required');
  // A ref of another tenant would be signed for this tenant's path and judged on its answer.
  if (out.ref && !out.ref.startsWith(`smartclub:${out.tenant}:`))
    throw new Error(`--ref must be one of this tenant's refs (smartclub:${out.tenant}:…)`);
  return out as SmokeArgs;
}

export type SmokeVerdict =
  | 'signed-ok'
  | 'auth-failed'
  | 'sync-disabled'
  | 'not-configured'
  | 'inconclusive';

export interface SmokeOutcome {
  verdict: SmokeVerdict;
  /** What was seen: an HTTP status and code, or the failure's kind. Never a body. */
  detail: string;
}

export const SMOKE_EXIT: Record<SmokeVerdict, number> = {
  'signed-ok': 0,
  'auth-failed': 1,
  'sync-disabled': 1,
  'not-configured': 1,
  inconclusive: 2,
};

/** Smart club's own code for a refused signature or secret (summary-correction.ts → the route). */
const AUTH_CODES = new Set(['medicoach_auth_failed']);

/**
 * §9's business refusals of a prefill GET: medicoach reaches these only past its signature check.
 * Any other code (a proxy's, a generic BAD_REQUEST, a 5xx's) proves nothing.
 */
const SIGNED_BUSINESS_CODES = new Set<MedicoachCorrectionErrorCode>([
  'FIXTURE_NOT_FOUND',
  'CORRECTION_WINDOW_CLOSED',
  'NO_MC_TEAM',
  'SCORER_DRAFT_OPEN',
  'LIVE_BOOK_IN_PROGRESS',
  'LIVE_BOOK_UNFINISHED',
  'PLAYOFF_NO_SUPER_OVER',
  'FIXTURE_RESULT_OVERRIDDEN',
  'FIXTURE_SCORED_BY_OTHER_TEAM',
  'CRICKET_SCORING_MODE_CONFLICT',
  'CANNOT_LINK_SHADOW_MATCH',
  'CRICKET_SUMMARY_DOWNSTREAM_PLAYED',
]);

/**
 * One answer from medicoach, judged. `code` is medicoach's error code when its body had one.
 * Pure: the unit under test.
 */
export function classifyAnswer(status: number, code: string | null): SmokeOutcome {
  const detail = `HTTP ${status}${code ? ` ${code}` : ''}`;
  if (status === 401 || status === 403 || (code !== null && AUTH_CODES.has(code)))
    return { verdict: 'auth-failed', detail };
  if (status === 503 && code === 'SYNC_DISABLED') return { verdict: 'sync-disabled', detail };
  if (status >= 200 && status < 300) return { verdict: 'signed-ok', detail };
  // One of §9's own refusals is medicoach judging the request itself: the signature passed.
  if (
    status >= 400 &&
    status < 500 &&
    code &&
    SIGNED_BUSINESS_CODES.has(code as MedicoachCorrectionErrorCode)
  )
    return { verdict: 'signed-ok', detail };
  return { verdict: 'inconclusive', detail };
}

/** A thrown error from the §9 client (`summary-correction.ts`), judged. Pure. */
export function classifyCorrectionError(err: unknown): SmokeOutcome {
  const e = err as { name?: string; status?: number; code?: string; message?: string };
  switch (e?.name) {
    case 'MedicoachCorrectionAuthError':
      return {
        verdict: 'auth-failed',
        detail: `HTTP ${e.status ?? '401/403'}${
          (e as { syncKeyCode?: string | null }).syncKeyCode
            ? ` ${(e as { syncKeyCode?: string | null }).syncKeyCode}`
            : ''
        }`,
      };
    case 'MedicoachCorrectionError':
      return classifyAnswer(e.status ?? 0, e.code ?? null);
    case 'MedicoachCorrectionUnreachableError':
      return { verdict: 'inconclusive', detail: 'medicoach unreachable or timed out' };
    case 'MedicoachCorrectionUnavailableError':
      // Medicoach's 503 SYNC_DISABLED comes in its generic envelope (`{ error: { code } }`), not
      // a §9 body, so the client reports it as "answered HTTP 503" with no code: inconclusive
      // here. Run without --ref (the /changes check reads the envelope) to tell it apart.
      // Technical text only (no body): "answered HTTP 502", "failed the §9 contract" …
      return { verdict: 'inconclusive', detail: e.message ?? 'unavailable' };
    case 'UnsafePathSegmentError':
      return { verdict: 'inconclusive', detail: 'the ref cannot travel in a medicoach path' };
    default:
      return { verdict: 'inconclusive', detail: e?.name ?? 'unexpected error' };
  }
}

/**
 * Medicoach's error code from a body, if it has one (the body itself is never printed): a §9
 * body's top-level `code`, or medicoach's generic envelope `{ error: { code } }` (its signature
 * middleware's 503 SYNC_DISABLED). Pure.
 */
export function codeOf(body: unknown): string | null {
  const b = body as { code?: unknown; error?: { code?: unknown } } | null;
  const c = b?.code ?? (b?.error && typeof b.error === 'object' ? b.error.code : undefined);
  return typeof c === 'string' && c ? c : null;
}

export async function runSmoke(
  args: SmokeArgs,
  deps: { url: string; secret: string; fetch?: typeof fetch; now?: () => Date },
): Promise<SmokeOutcome> {
  if (!deps.url || !deps.secret)
    return { verdict: 'not-configured', detail: 'no MedicoachSyncUrl / MedicoachSyncSecret' };
  if (args.ref) {
    const { getCorrectionPrefill } = await import('../src/medicoach-sync/summary-correction.js');
    try {
      const res = await getCorrectionPrefill(args.tenant, args.ref, {
        url: deps.url,
        secret: deps.secret,
        fetch: deps.fetch,
      });
      if (res.status === 'dry-run')
        return { verdict: 'not-configured', detail: 'the client reported a dry run' };
      return { verdict: 'signed-ok', detail: 'HTTP 200 §9 prefill' };
    } catch (err) {
      return classifyCorrectionError(err);
    }
  }
  const { ChangesResponseSchema, changesPathAndQuery, signRequest } =
    await import('../src/medicoach-sync-contract.js');
  const since = new Date((deps.now ?? (() => new Date()))().getTime() - 3600_000).toISOString();
  const pq = changesPathAndQuery(args.tenant, since, 1);
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(`${deps.url}${pq}`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...signRequest({
          secret: deps.secret,
          tenant: args.tenant,
          method: 'GET',
          pathAndQuery: pq,
        }),
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { verdict: 'inconclusive', detail: 'medicoach unreachable or timed out' };
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) return classifyAnswer(res.status, codeOf(body));
  // A 2xx counts only if it is medicoach's §1 page for this tenant (as the puller checks it):
  // anything else (a captive portal, a proxy's 200) proves nothing about the signature.
  const parsed = ChangesResponseSchema.safeParse(body);
  if (!parsed.success)
    return { verdict: 'inconclusive', detail: `HTTP ${res.status}, not a §1 /changes page` };
  if (parsed.data.tenant !== args.tenant)
    return { verdict: 'inconclusive', detail: `HTTP ${res.status}, answered for another tenant` };
  return { verdict: 'signed-ok', detail: `HTTP ${res.status} §1 /changes` };
}

/** Where a setting came from: the env override, the stage's linked resource, or nowhere. Pure. */
export function settingSource(
  envName: string,
  resourceName: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env[envName] !== undefined) return `env ${envName}`;
  if (env[`SST_RESOURCE_${resourceName}`]) return `linked resource ${resourceName}`;
  return 'unset';
}

export async function main(argv: string[], deps: { fetch?: typeof fetch } = {}): Promise<number> {
  let args: SmokeArgs;
  try {
    args = parseSmokeArgs(argv);
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : err}\n${USAGE}`);
    return 1;
  }
  const actual = sstStage();
  if (actual !== args.stage) {
    console.error(`REFUSED: --stage=${args.stage} but sst shell stage is ${actual ?? '(none)'}`);
    return 1;
  }
  // Which signature would go out (contract §10): the key id is not secret; the key never printed.
  const key = syncKeyForTenant(args.tenant);
  if (args.expectKey && key?.kid !== args.expectKey) {
    console.error(
      `REFUSED: --expect-key=${args.expectKey} but this stage signs ` +
        (key
          ? `v2 with key ${key.kid}`
          : 'legacy v1 (no MedicoachSyncKeys entry for this tenant)') +
        `; keyring from ${settingSource('MEDICOACH_SYNC_KEYS', 'MedicoachSyncKeys')}`,
    );
    return 1;
  }
  const out = await runSmoke(args, {
    url: medicoachSyncUrl(),
    secret: medicoachSyncSecret(),
    fetch: deps.fetch,
  });
  const what = args.ref ? '§9 prefill' : '§1 /changes';
  console.log(`medicoach signing smoke (${args.stage}, ${args.tenant}, ${what}): ${out.verdict}`);
  console.log(`  ${out.detail}`);
  // Where they came from, never what they are: an env override shadowing the linked secret is
  // the usual cause of a stage that signs wrong.
  console.log(
    `  url from ${settingSource('MEDICOACH_SYNC_URL', 'MedicoachSyncUrl')}; ` +
      `secret from ${settingSource('MEDICOACH_SYNC_SECRET', 'MedicoachSyncSecret')}`,
  );
  console.log(
    key
      ? `  signed v2 with key ${key.kid} (keyring from ${settingSource('MEDICOACH_SYNC_KEYS', 'MedicoachSyncKeys')})`
      : '  signed legacy v1 (no MedicoachSyncKeys entry for this tenant)',
  );
  if (out.verdict === 'auth-failed') console.log(`  ${authFailedAdvice(key?.kid ?? null)}`);
  // A GET needs only `read-live`: say so, so a pass is never read as "corrections will work".
  if (out.verdict === 'signed-ok')
    console.log(
      '  read check only: this proves read-live, not push (corrections, schedule and player pushes)',
    );
  if (out.verdict === 'sync-disabled')
    console.log("  Medicoach has no Smart Club sync secret on this stage: set medicoach's side.");
  return SMOKE_EXIT[out.verdict];
}

/**
 * What to check after a refused signature. A keyed tenant signs v2 with its own key, so the
 * legacy MedicoachSyncSecret is not the thing to check (contract §10).
 */
export function authFailedAdvice(kid: string | null): string {
  return kid
    ? `Medicoach refused the signature of key ${kid}: check that medicoach has registered ${kid} ` +
        "for this tenant and that this tenant's MedicoachSyncKeys entry carries the same secret " +
        '(at least 32 characters). MedicoachSyncSecret is not used for this tenant.'
    : 'Medicoach refused the signature: check MedicoachSyncSecret on both sides.';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((status) => process.exit(status))
    .catch((err) => {
      console.error(err instanceof Error ? err.name : 'error');
      process.exit(2);
    });
}
