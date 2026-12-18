/**
 * READ-ONLY post-deploy smoke check: does medicoach accept this stage's signed requests?
 *
 *   npx sst shell --stage <stage> -- npx tsx packages/api/scripts/smoke-medicoach-signing.ts \
 *     --stage <stage> --tenant <tenant> [--ref <externalRef>]
 *
 * Makes ONE signed GET with the API's own client code and the stage's linked
 * `MedicoachSyncUrl` / `MedicoachSyncSecret` (env.ts: MEDICOACH_SYNC_URL / _SECRET first, then
 * the sst shell resources):
 *  - with `--ref` (a fixture's `smartclub:<tenant>:fixture:<seriesId>:<fixtureId>`): the §9
 *    prefill, `getCorrectionPrefill` — the call the "Correct result" dialog makes;
 *  - without: one §1 `/changes` page (limit 1) from a cursor an hour back — the puller's call.
 * Neither changes anything in medicoach or smart club.
 *
 * Verdicts (exit status):
 *  - `signed-ok` (0): a 2xx, or a coded business refusal (§9 409 `NO_MC_TEAM`,
 *    `CORRECTION_WINDOW_CLOSED` …): medicoach verified the signature before it refused;
 *  - `auth-failed` (1): 401/403 (or `medicoach_auth_failed`): the secret or the signing is wrong;
 *  - `not-configured` (1): the stage has no medicoach URL or secret (every call is a dry run);
 *  - `inconclusive` (2): unreachable, a timeout, a 5xx or an answer outside the contract;
 *  - a bad flag or a stage mismatch exits 1.
 *
 * Prints the verdict, the HTTP status and medicoach's error code only: never the secret, the
 * URL's credentials, a body, or any name (the prefill carries players' names).
 */
import { pathToFileURL } from 'node:url';
import { medicoachSyncSecret, medicoachSyncUrl, sstStage } from '../src/env.js';

const USAGE =
  'usage: smoke-medicoach-signing --stage <stage> --tenant <tenant> [--ref <externalRef>]';

export interface SmokeArgs {
  stage: string;
  tenant: string;
  ref: string | null;
}

/** `--flag value` or `--flag=value`; throws (message = the reason) on anything else. Pure. */
export function parseSmokeArgs(argv: string[]): SmokeArgs {
  const out: Partial<SmokeArgs> = { ref: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const value = (eq >= 0 ? arg.slice(eq + 1) : (argv[++i] ?? '')).trim();
    if (!value || value.startsWith('--')) throw new Error(`"${flag}" needs a value`);
    if (flag === '--stage') out.stage = value;
    else if (flag === '--tenant') out.tenant = value;
    else if (flag === '--ref') out.ref = value;
    else throw new Error(`unknown flag "${flag}"`);
  }
  if (!out.stage) throw new Error('--stage is required');
  if (!out.tenant) throw new Error('--tenant is required');
  return out as SmokeArgs;
}

export type SmokeVerdict = 'signed-ok' | 'auth-failed' | 'not-configured' | 'inconclusive';

export interface SmokeOutcome {
  verdict: SmokeVerdict;
  /** What was seen: an HTTP status and code, or the failure's kind. Never a body. */
  detail: string;
}

export const SMOKE_EXIT: Record<SmokeVerdict, number> = {
  'signed-ok': 0,
  'auth-failed': 1,
  'not-configured': 1,
  inconclusive: 2,
};

/** Smart club's own code for a refused signature or secret (summary-correction.ts → the route). */
const AUTH_CODES = new Set(['medicoach_auth_failed']);

/**
 * One answer from medicoach, judged. `code` is medicoach's error code when its body had one.
 * Pure: the unit under test.
 */
export function classifyAnswer(status: number, code: string | null): SmokeOutcome {
  const detail = `HTTP ${status}${code ? ` ${code}` : ''}`;
  if (status === 401 || status === 403 || (code !== null && AUTH_CODES.has(code)))
    return { verdict: 'auth-failed', detail };
  if (status >= 200 && status < 300) return { verdict: 'signed-ok', detail };
  // A coded refusal is medicoach judging the request itself: the signature passed to get there.
  if (status >= 400 && status < 500 && code) return { verdict: 'signed-ok', detail };
  return { verdict: 'inconclusive', detail };
}

/** A thrown error from the §9 client (`summary-correction.ts`), judged. Pure. */
export function classifyCorrectionError(err: unknown): SmokeOutcome {
  const e = err as { name?: string; status?: number; code?: string; message?: string };
  switch (e?.name) {
    case 'MedicoachCorrectionAuthError':
      return { verdict: 'auth-failed', detail: `HTTP ${e.status ?? '401/403'}` };
    case 'MedicoachCorrectionError':
      return classifyAnswer(e.status ?? 0, e.code ?? null);
    case 'MedicoachCorrectionUnreachableError':
      return { verdict: 'inconclusive', detail: 'medicoach unreachable or timed out' };
    case 'MedicoachCorrectionUnavailableError':
      // Technical text only (no body): "answered HTTP 502", "failed the §9 contract" …
      return { verdict: 'inconclusive', detail: e.message ?? 'unavailable' };
    case 'UnsafePathSegmentError':
      return { verdict: 'inconclusive', detail: 'the ref cannot travel in a medicoach path' };
    default:
      return { verdict: 'inconclusive', detail: e?.name ?? 'unexpected error' };
  }
}

/** Medicoach's error code from a body, if it has one (the body itself is never printed). */
function codeOf(body: unknown): string | null {
  const c = (body as { code?: unknown } | null)?.code;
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
  const { changesPathAndQuery, signRequest } = await import('../src/medicoach-sync-contract.js');
  const since = new Date((deps.now ?? (() => new Date()))().getTime() - 3600_000).toISOString();
  const pq = changesPathAndQuery(args.tenant, since, 1);
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(`${deps.url}${pq}`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...signRequest({ secret: deps.secret, method: 'GET', pathAndQuery: pq }),
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { verdict: 'inconclusive', detail: 'medicoach unreachable or timed out' };
  }
  const body: unknown = await res.json().catch(() => null);
  const out = classifyAnswer(res.status, res.ok ? null : codeOf(body));
  return res.ok ? { ...out, detail: `${out.detail} §1 /changes` } : out;
}

export async function main(argv: string[]): Promise<number> {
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
  const out = await runSmoke(args, { url: medicoachSyncUrl(), secret: medicoachSyncSecret() });
  const what = args.ref ? '§9 prefill' : '§1 /changes';
  console.log(`medicoach signing smoke (${args.stage}, ${args.tenant}, ${what}): ${out.verdict}`);
  console.log(`  ${out.detail}`);
  if (out.verdict === 'auth-failed')
    console.log('  Medicoach refused the signature: check MedicoachSyncSecret on both sides.');
  return SMOKE_EXIT[out.verdict];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((status) => process.exit(status))
    .catch((err) => {
      console.error(err instanceof Error ? err.name : 'error');
      process.exit(2);
    });
}
