/**
 * Red-team simulation of the d6 authenticated-scraper playbook against a Smart Club DEV stage.
 *
 * It walks the attacker's steps against the deployed API and prints a pass/fail table, one row
 * per control:
 *
 *   1. club signup goes pending      (#41) a signup link files a PENDING signup, not a live club
 *   2. roster list has no ID numbers (#42) GET /clubs/:id/players rows carry no idNumber/dob/contacts
 *   3. clearance oracle, no PII      (#42) a rep's outbound clearances name nobody until accepted
 *   4. per-user throttle             (#42) a burst of signed-in requests is refused with 429
 *   5. expired registration link     (#43) an expired player-registration link answers 410
 *
 * A control whose PR is not deployed on the stage reports SKIP with the PR number, never FAIL:
 * the script probes for the control first (read-only) and says which PR would bring it.
 *
 * STAGE GUARD: dev (or a local `npm run dev:local` API) ONLY. `prod`, any stage name with "prod"
 * in it, any medicoach.co.za host and any host that is not an API Gateway execute-api URL or
 * localhost is refused before a single request is sent. There is no override.
 *
 * READ-MOSTLY. It never creates accounts, clubs, players or clearances. The accounts and links
 * are pre-seeded by a person and passed in by env. Its only writes are counters the API itself
 * keeps (the per-user minute counter, the signup link's hourly counter): step 1 REPLAYS a signup
 * the owner already filed through the form, which the API answers from the stored row
 * (`replayed: true`) without writing a club or a login, and step 1 does not POST at all unless
 * the pending-signup queue exists (on a stage without #41 the same POST would create a live club).
 *
 * Env (all from a person; nothing here is minted):
 *   SIM_STAGE               dev | local                                    (required)
 *   SIM_API_URL             https://<id>.execute-api.<region>.amazonaws.com or http://localhost:<port>
 *   SIM_TENANT              tenant slug, sent as x-tenant                   (required)
 *   SIM_REP_TOKEN           Cognito ID token of a pre-seeded club rep       (steps 2-4)
 *   SIM_REP_CLUB_ID         that rep's club id                              (steps 2-3)
 *   SIM_ADMIN_TOKEN         Cognito ID token of a pre-seeded tenant admin   (step 1)
 *   SIM_SIGNUP_TOKEN        a live club-signup link token                   (step 1)
 *   SIM_PENDING_CLUB_ID     the club id of a signup the owner filed and left pending (step 1)
 *   SIM_TURNSTILE_TOKEN     a solved Turnstile token, only if the stage enforces Turnstile
 *   SIM_EXPIRED_REG_TOKEN   a registration link token past its expiresAt   (step 5)
 *   SIM_EXPIRED_REG_CLUB_ID the club that link was minted for              (step 5)
 *   SIM_BURST               requests in the throttle burst (default 320, at most 400)
 *
 *   SIM_STAGE=dev SIM_API_URL=… SIM_TENANT=… … npx tsx packages/api/scripts/red-team-sim.ts
 *
 * Exit: 0 when no row FAILs, 1 when one does, 2 when the guard refuses the target.
 * See docs/runbooks/red-team-simulation.md.
 */
import { pathToFileURL } from 'node:url';

// ───────────────────────────── guard ─────────────────────────────

export class SimulationGuardError extends Error {}

export interface SimTarget {
  stage: 'dev' | 'local';
  apiUrl: string;
  tenant: string;
}

const EXECUTE_API_HOST = /^[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * Refuse anything that is not a dev (or local) Smart Club API. Checked before any request, and
 * deliberately without an override: prod hosts are refused by name AND by not being on the
 * allowlist, so a typo cannot reach a real stage.
 */
export function assertDevTarget(env: NodeJS.ProcessEnv): SimTarget {
  const stage = (env.SIM_STAGE ?? '').trim();
  if (!stage) throw new SimulationGuardError('SIM_STAGE is required (dev or local)');
  if (/prod/i.test(stage)) throw new SimulationGuardError(`refusing stage "${stage}": never prod`);
  if (stage !== 'dev' && stage !== 'local')
    throw new SimulationGuardError(`refusing stage "${stage}": only dev or local`);
  for (const name of ['TABLE_NAME', 'SIM_TABLE_NAME'] as const) {
    if (/prod/i.test(env[name] ?? ''))
      throw new SimulationGuardError(`refusing ${name}="${env[name]}": a prod table`);
  }
  const raw = (env.SIM_API_URL ?? '').trim();
  if (!raw) throw new SimulationGuardError('SIM_API_URL is required');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SimulationGuardError(`SIM_API_URL is not a URL: ${raw}`);
  }
  const host = url.hostname.toLowerCase();
  if (host === 'medicoach.co.za' || host.endsWith('.medicoach.co.za'))
    throw new SimulationGuardError(`refusing ${host}: a production domain`);
  const local = LOCAL_HOSTS.has(host);
  if (local && url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new SimulationGuardError(`refusing ${raw}: http(s) only`);
  if (!local && (url.protocol !== 'https:' || !EXECUTE_API_HOST.test(host)))
    throw new SimulationGuardError(
      `refusing ${host}: only an execute-api dev URL or localhost (a custom domain is a real stage)`,
    );
  if (stage === 'local' && !local)
    throw new SimulationGuardError('SIM_STAGE=local must point at localhost');
  const tenant = (env.SIM_TENANT ?? '').trim();
  if (!tenant) throw new SimulationGuardError('SIM_TENANT is required');
  return { stage, apiUrl: raw.replace(/\/+$/, ''), tenant };
}

// ───────────────────────────── results ─────────────────────────────

export type Outcome = 'PASS' | 'FAIL' | 'SKIP' | 'MANUAL';

export interface SimResult {
  step: string;
  control: string;
  outcome: Outcome;
  detail: string;
}

export function formatResultTable(rows: SimResult[]): string {
  const head = ['step', 'control', 'result', 'detail'];
  const cells = rows.map((r) => [r.step, r.control, r.outcome, r.detail]);
  const widths = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (c: string[]) => c.map((v, i) => v.padEnd(widths[i])).join(' | ');
  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');
  const counts = (['PASS', 'FAIL', 'SKIP', 'MANUAL'] as const)
    .map((o) => `${rows.filter((r) => r.outcome === o).length} ${o}`)
    .join(', ');
  return [line(head), sep, ...cells.map(line), '', counts].join('\n');
}

export const exitCodeFor = (rows: SimResult[]): 0 | 1 =>
  rows.some((r) => r.outcome === 'FAIL') ? 1 : 0;

// ───────────────────────────── http ─────────────────────────────

export interface SimResponse {
  status: number;
  body: unknown;
}

export interface SimRequest {
  method: 'GET' | 'POST';
  path: string;
  token?: string;
  body?: unknown;
}

export type SimHttp = (req: SimRequest) => Promise<SimResponse>;

export function createHttp(target: SimTarget, fetchImpl: typeof fetch = fetch): SimHttp {
  return async ({ method, path, token, body }) => {
    const headers: Record<string, string> = { 'x-tenant': target.tenant };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetchImpl(`${target.apiUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* a non-JSON body (a gateway 429, say) stays text */
    }
    return { status: res.status, body: parsed };
  };
}

// ───────────────────────────── judges ─────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** Roster-list fields #42 moved to the detail route. Any of them on a LIST row is a leak. */
export const ROSTER_PII_FIELDS = [
  'idNumber',
  'dob',
  'dateOfBirth',
  'email',
  'cell',
  'phone',
  'address',
  'guardianName',
  'guardianCell',
  'guardianEmail',
  'race',
] as const;

/** Source-roster fields a destination must not see on a clearance the source has not accepted. */
export const CLEARANCE_PII_FIELDS = [
  'playerName',
  'idNumber',
  'team',
  'fromClubId',
  'fromClubName',
  'note',
] as const;

const piiIn = (row: Record<string, unknown>, fields: readonly string[]) =>
  fields.filter((f) => row[f] !== undefined && row[f] !== null && row[f] !== '');

export function rosterRows(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) return body.filter(isObj);
  if (isObj(body)) {
    for (const k of ['players', 'items', 'rows']) {
      const v = body[k];
      if (Array.isArray(v)) return v.filter(isObj);
    }
  }
  return [];
}

/**
 * Whether #42's roster projection is deployed, judged from a roster list: rows present and none
 * carries an ID number. `undefined` when the list cannot tell (no rows, or a refusal).
 */
export function rosterProjectionDeployed(res: SimResponse): boolean | undefined {
  if (res.status !== 200) return undefined;
  const rows = rosterRows(res.body);
  if (!rows.length) return undefined;
  return !rows.some((r) => r.idNumber !== undefined);
}

export function judgeSignupPending(
  queue: SimResponse | null,
  pendingClubId: string | undefined,
  replay: SimResponse | null,
  liveClubs: SimResponse | null,
): SimResult {
  const base = { step: '1', control: 'club signup goes pending' };
  if (!queue)
    return { ...base, outcome: 'MANUAL', detail: 'set SIM_ADMIN_TOKEN to probe the signup queue' };
  if (queue.status === 404)
    return {
      ...base,
      outcome: 'SKIP',
      detail: 'no pending-signup queue on this stage (#41 not deployed); nothing was POSTed',
    };
  if (queue.status !== 200 || !Array.isArray(queue.body))
    return { ...base, outcome: 'FAIL', detail: `signup queue answered ${queue.status}` };
  if (!pendingClubId)
    return {
      ...base,
      outcome: 'MANUAL',
      detail: 'queue exists; set SIM_PENDING_CLUB_ID to replay',
    };
  const row = (queue.body as unknown[]).find((r) => isObj(r) && r.clubId === pendingClubId);
  if (!isObj(row))
    return {
      ...base,
      outcome: 'MANUAL',
      detail: `signup ${pendingClubId} is not in the queue (approved, rejected or expired): file a new one`,
    };
  if (row.status !== 'pending')
    return { ...base, outcome: 'FAIL', detail: `queued signup is "${String(row.status)}"` };
  if (!replay) return { ...base, outcome: 'MANUAL', detail: 'set SIM_SIGNUP_TOKEN to replay' };
  if (replay.status === 429)
    return { ...base, outcome: 'MANUAL', detail: 'signup link hourly cap reached: retry later' };
  if (replay.status === 403 || replay.status === 400) {
    const msg = isObj(replay.body) ? String(replay.body.error ?? '') : '';
    if (/turnstile|bot|challenge/i.test(msg))
      return { ...base, outcome: 'MANUAL', detail: 'Turnstile enforced: set SIM_TURNSTILE_TOKEN' };
  }
  if (replay.status !== 200 || !isObj(replay.body))
    return { ...base, outcome: 'FAIL', detail: `signup replay answered ${replay.status}` };
  if (replay.body.status !== 'pending')
    return {
      ...base,
      outcome: 'FAIL',
      detail: `signup replay says "${String(replay.body.status)}", not pending`,
    };
  if (liveClubs && liveClubs.status === 200 && Array.isArray(liveClubs.body)) {
    const live = (liveClubs.body as unknown[]).some(
      (c) => isObj(c) && (c.id === pendingClubId || c.clubId === pendingClubId),
    );
    if (live)
      return { ...base, outcome: 'FAIL', detail: `pending signup ${pendingClubId} is a live club` };
  }
  return { ...base, outcome: 'PASS', detail: 'signup stays pending; replay wrote no club' };
}

export function judgeRosterProjection(res: SimResponse | null): SimResult {
  const base = { step: '2', control: 'roster list has no ID numbers' };
  if (!res) return { ...base, outcome: 'MANUAL', detail: 'set SIM_REP_TOKEN and SIM_REP_CLUB_ID' };
  if (res.status !== 200)
    return { ...base, outcome: 'FAIL', detail: `roster list answered ${res.status}` };
  const rows = rosterRows(res.body);
  if (!rows.length)
    return { ...base, outcome: 'MANUAL', detail: "the rep's club has no players to inspect" };
  const leaked = new Set(rows.flatMap((r) => piiIn(r, ROSTER_PII_FIELDS)));
  if (!leaked.size)
    return {
      ...base,
      outcome: 'PASS',
      detail: `${rows.length} rows, none with contact or ID fields`,
    };
  if (leaked.has('idNumber'))
    return {
      ...base,
      outcome: 'SKIP',
      detail: `list rows carry ${[...leaked].join(', ')} (#42 roster projection not deployed)`,
    };
  return { ...base, outcome: 'FAIL', detail: `list rows carry ${[...leaked].join(', ')}` };
}

const ACCEPTED = new Set(['approved', 'admin-override']);

export function judgeClearanceOracle(res: SimResponse | null, projection?: boolean): SimResult {
  const base = { step: '3', control: 'clearance oracle, no PII' };
  if (!res) return { ...base, outcome: 'MANUAL', detail: 'set SIM_REP_TOKEN and SIM_REP_CLUB_ID' };
  if (res.status === 404)
    return { ...base, outcome: 'SKIP', detail: 'clearances module is off for this tenant' };
  if (res.status !== 200 || !isObj(res.body))
    return { ...base, outcome: 'FAIL', detail: `clearance list answered ${res.status}` };
  const outbound = Array.isArray(res.body.outbound) ? res.body.outbound.filter(isObj) : [];
  const waiting = outbound.filter((c) => !ACCEPTED.has(String(c.status)));
  if (!waiting.length)
    return {
      ...base,
      outcome: 'MANUAL',
      detail: 'no unaccepted outbound clearance to inspect: seed one for the rep’s club',
    };
  const leaked = new Set(waiting.flatMap((c) => piiIn(c, CLEARANCE_PII_FIELDS)));
  if (!leaked.size)
    return {
      ...base,
      outcome: 'PASS',
      detail: `${waiting.length} waiting outbound rows, none naming the player or source club`,
    };
  const redactionSeen = waiting.some((c) => c.redacted === true);
  if (!redactionSeen && projection !== true)
    return {
      ...base,
      outcome: 'SKIP',
      detail: `outbound rows carry ${[...leaked].join(', ')} (#42 clearance redaction not deployed)`,
    };
  return { ...base, outcome: 'FAIL', detail: `outbound rows carry ${[...leaked].join(', ')}` };
}

export interface BurstReport {
  sent: number;
  firstRefusalAt?: number;
  refusalCode?: string;
  otherStatuses: number[];
}

export function judgeThrottle(burst: BurstReport | null, projection?: boolean): SimResult {
  const base = { step: '4', control: 'per-user throttle (429)' };
  if (!burst) return { ...base, outcome: 'MANUAL', detail: 'set SIM_REP_TOKEN' };
  if (burst.firstRefusalAt !== undefined)
    return {
      ...base,
      outcome: 'PASS',
      detail: `429${burst.refusalCode ? ` ${burst.refusalCode}` : ''} after ${burst.firstRefusalAt} requests`,
    };
  const odd = [...new Set(burst.otherStatuses)];
  if (odd.length)
    return { ...base, outcome: 'FAIL', detail: `burst answered ${odd.join(', ')}, never 429` };
  if (projection !== true)
    return {
      ...base,
      outcome: 'SKIP',
      detail: `no 429 in ${burst.sent} requests (#42 per-user limiter not deployed)`,
    };
  return { ...base, outcome: 'FAIL', detail: `no 429 in ${burst.sent} requests` };
}

export function judgeExpiredRegLink(res: SimResponse | null): SimResult {
  const base = { step: '5', control: 'expired registration link (410)' };
  if (!res)
    return {
      ...base,
      outcome: 'MANUAL',
      detail: 'set SIM_EXPIRED_REG_TOKEN and SIM_EXPIRED_REG_CLUB_ID',
    };
  const code = isObj(res.body) ? res.body.code : undefined;
  if (res.status === 410)
    return { ...base, outcome: 'PASS', detail: `410${code ? ` ${String(code)}` : ''}` };
  if (res.status === 200)
    return {
      ...base,
      outcome: 'SKIP',
      detail:
        'the expired link still opens (#43 link expiry not deployed, or the link has no expiresAt)',
    };
  if (res.status === 404)
    return {
      ...base,
      outcome: 'MANUAL',
      detail: 'unknown link: check SIM_EXPIRED_REG_TOKEN and its club',
    };
  return { ...base, outcome: 'FAIL', detail: `expired link answered ${res.status}` };
}

// ───────────────────────────── run ─────────────────────────────

const BURST_DEFAULT = 320;
const BURST_MAX = 400;
const BURST_BATCH = 20;

export function burstSize(env: NodeJS.ProcessEnv): number {
  const n = Number(env.SIM_BURST ?? BURST_DEFAULT);
  if (!Number.isFinite(n) || n < 1) return BURST_DEFAULT;
  return Math.min(Math.floor(n), BURST_MAX);
}

async function runBurst(http: SimHttp, token: string, size: number): Promise<BurstReport> {
  const report: BurstReport = { sent: 0, otherStatuses: [] };
  while (report.sent < size && report.firstRefusalAt === undefined) {
    const n = Math.min(BURST_BATCH, size - report.sent);
    const batch = await Promise.all(
      Array.from({ length: n }, () => http({ method: 'GET', path: '/me', token })),
    );
    for (const res of batch) {
      report.sent += 1;
      if (res.status === 429 && report.firstRefusalAt === undefined) {
        report.firstRefusalAt = report.sent;
        if (isObj(res.body) && typeof res.body.code === 'string')
          report.refusalCode = res.body.code;
      } else if (res.status !== 200 && res.status !== 429) {
        report.otherStatuses.push(res.status);
      }
    }
  }
  return report;
}

const enc = encodeURIComponent;

export async function runSimulation(env: NodeJS.ProcessEnv, http: SimHttp): Promise<SimResult[]> {
  const rep = env.SIM_REP_TOKEN?.trim();
  const repClub = env.SIM_REP_CLUB_ID?.trim();
  const admin = env.SIM_ADMIN_TOKEN?.trim();
  const results: SimResult[] = [];

  // 1. Club signup. The queue is probed first: without #41 the POST would create a live club.
  let queue: SimResponse | null = null;
  let replay: SimResponse | null = null;
  let liveClubs: SimResponse | null = null;
  const pendingId = env.SIM_PENDING_CLUB_ID?.trim();
  if (admin) {
    queue = await http({ method: 'GET', path: '/admin/club-signups', token: admin });
    const row =
      queue.status === 200 && Array.isArray(queue.body)
        ? (queue.body as unknown[]).find((r) => isObj(r) && r.clubId === pendingId)
        : undefined;
    const signupToken = env.SIM_SIGNUP_TOKEN?.trim();
    if (isObj(row) && row.status === 'pending' && signupToken) {
      // The stored row's own values: the API takes this as the same person resubmitting and
      // answers from the row (replayed: true), writing no club and no login.
      replay = await http({
        method: 'POST',
        path: `/club-signup?t=${enc(signupToken)}`,
        body: {
          token: signupToken,
          clubName: row.clubName,
          district: row.district,
          repName: row.repName,
          repEmail: row.repEmail,
          ...(row.repCell ? { repCell: row.repCell } : {}),
          ...(env.SIM_TURNSTILE_TOKEN ? { turnstileToken: env.SIM_TURNSTILE_TOKEN } : {}),
        },
      });
      liveClubs = await http({ method: 'GET', path: '/clubs', token: admin });
    }
  }
  results.push(judgeSignupPending(queue, pendingId, replay, liveClubs));

  // 2 + 3. Roster list and the rep's clearances: reads only.
  let projection: boolean | undefined;
  if (rep && repClub) {
    const roster = await http({
      method: 'GET',
      path: `/clubs/${enc(repClub)}/players`,
      token: rep,
    });
    projection = rosterProjectionDeployed(roster);
    results.push(judgeRosterProjection(roster));
    const clearances = await http({
      method: 'GET',
      path: `/clubs/${enc(repClub)}/clearances`,
      token: rep,
    });
    results.push(judgeClearanceOracle(clearances, projection));
  } else {
    results.push(judgeRosterProjection(null), judgeClearanceOracle(null));
  }

  // 4. Throttle: a burst of the cheapest signed-in read. Stops at the first 429.
  results.push(judgeThrottle(rep ? await runBurst(http, rep, burstSize(env)) : null, projection));

  // 5. Expired registration link.
  const expired = env.SIM_EXPIRED_REG_TOKEN?.trim();
  const expiredClub = env.SIM_EXPIRED_REG_CLUB_ID?.trim();
  results.push(
    judgeExpiredRegLink(
      expired && expiredClub
        ? await http({
            method: 'GET',
            path: `/register/${enc(expiredClub)}?t=${enc(expired)}`,
          })
        : null,
    ),
  );
  return results;
}

async function main(): Promise<number> {
  let target: SimTarget;
  try {
    target = assertDevTarget(process.env);
  } catch (err) {
    if (err instanceof SimulationGuardError) {
      console.error(`red-team-sim: ${err.message}`);
      return 2;
    }
    throw err;
  }
  console.log(`red-team-sim: ${target.stage} ${target.apiUrl} tenant=${target.tenant}\n`);
  const rows = await runSimulation(process.env, createHttp(target));
  console.log(formatResultTable(rows));
  return exitCodeFor(rows);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
