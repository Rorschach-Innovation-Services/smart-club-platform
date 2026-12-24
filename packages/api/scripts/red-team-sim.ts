/**
 * Red-team simulation of the d6 authenticated-scraper playbook against a Smart Club DEV stage.
 *
 * It walks the attacker's steps against the deployed API and prints a pass/fail table, one row
 * per control:
 *
 *   1. club signup goes pending      (#41) a signup link files a PENDING signup, not a live club
 *   2. roster list has no ID numbers (#42) GET /clubs/:id/players rows carry no idNumber/dob/contacts
 *   3. clearance oracle, no PII      (#42) a rep's outbound clearances follow the redacted projection
 *   4. per-user throttle             (#42) a burst of signed-in requests gets 429 `rate-limited`
 *   5. expired registration link     (#43) an expired player-registration link answers 410
 *
 * A row whose control cannot be seen on the stage reports SKIP and names the PR that carries it.
 * Once the control is detectable (the stage shows another part of the same PR) or the operator
 * declares the PR deployed (SIM_EXPECT_DEPLOYED), the same evidence is a FAIL, so a regression
 * cannot hide behind a SKIP.
 *
 * STAGE GUARD: dev (or a local `npm run dev:local` API) ONLY. `prod`, any stage name with "prod"
 * in it, any medicoach.co.za host, any host that is not the pinned dev execute-api id
 * (SIM_API_ID) or localhost, and any URL with a path, query, port or credentials is refused
 * before a single request is sent. The first request then confirms the stage from the server:
 * `GET /tenant` must honour the dev-only `x-tenant` header and echo SIM_TENANT (production
 * ignores that header). There is no override.
 *
 * Nothing is sent without `--confirm`: without it the script prints the plan and exits 0.
 *
 * READ-MOSTLY. It never creates accounts, clubs, players or clearances. The accounts and links
 * are pre-seeded by a person and passed in by env. Its writes are the API's own bookkeeping: the
 * per-user minute counter, the signup link's hourly counter, and the audit entry the signup route
 * may write for the replay. Step 1 REPLAYS a signup the owner already filed through the form,
 * which the API answers from the stored row (`replayed: true`) without writing a club or a login.
 * It is sent only once the pending-signup queue (#41) is seen on the stage.
 *
 * Env (all from a person; nothing here is minted):
 *   SIM_STAGE               dev | local                                    (required)
 *   SIM_API_URL             https://<SIM_API_ID>.execute-api.<region>.amazonaws.com or http://localhost:<port>
 *   SIM_API_ID              the dev HTTP API id (`sst output` on the dev stage)  (required for dev)
 *   SIM_TENANT              tenant slug, sent as x-tenant; confirmed by GET /tenant (required)
 *   SIM_REP_TOKEN           Cognito ID token of a pre-seeded club rep       (steps 2-4);
 *                           local: the x-dev-auth value (base64 JSON {sub, email, memberships})
 *   SIM_REP_CLUB_ID         that rep's club id                              (steps 2-3)
 *   SIM_ADMIN_TOKEN         Cognito ID token of a pre-seeded tenant admin   (step 1)
 *   SIM_SIGNUP_TOKEN        a live club-signup link token                   (step 1)
 *   SIM_PENDING_CLUB_ID     the club id of a signup the owner filed and left pending (step 1)
 *   SIM_TURNSTILE_TOKEN     a solved Turnstile token, only if the stage enforces Turnstile
 *   SIM_EXPIRED_REG_TOKEN   a registration link token past its expiresAt   (step 5)
 *   SIM_EXPIRED_REG_CLUB_ID the club that link was minted for              (step 5)
 *   SIM_BURST               requests in the throttle burst (default 320, at most 400)
 *   SIM_EXPECT_DEPLOYED     optional, e.g. "41,42,43": PRs the operator knows are on the stage;
 *                           a row for a declared PR never SKIPs
 *
 *   SIM_STAGE=dev SIM_API_URL=… SIM_API_ID=… SIM_TENANT=… … npx tsx packages/api/scripts/red-team-sim.ts [--confirm]
 *
 * Exit: 0 when no row FAILs (or without --confirm), 1 when one does, 2 when the guard refuses.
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

const EXECUTE_API_HOST = /^([a-z0-9]{10})\.execute-api\.[a-z0-9-]+\.amazonaws\.com$/;
const API_ID = /^[a-z0-9]{10}$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * Refuse anything that is not a dev (or local) Smart Club API. Checked before any request, and
 * deliberately without an override: prod hosts are refused by name AND by not being the pinned
 * dev API id, so a typo, another person's stage or production's default endpoint cannot be
 * reached. `apiUrl` is the parsed origin, never the raw string.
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
  if (url.username || url.password)
    throw new SimulationGuardError('refusing SIM_API_URL with credentials in it');
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash)
    throw new SimulationGuardError(
      'refusing SIM_API_URL with a path, query or fragment: give the origin only',
    );
  const local = LOCAL_HOSTS.has(host);
  if (local) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      throw new SimulationGuardError(`refusing ${host}: http(s) only`);
  } else {
    const match = EXECUTE_API_HOST.exec(host);
    if (url.protocol !== 'https:' || !match || url.port)
      throw new SimulationGuardError(
        `refusing ${host}: only the dev execute-api URL or localhost (a custom domain is a real stage)`,
      );
    const pinned = (env.SIM_API_ID ?? '').trim().toLowerCase();
    if (!API_ID.test(pinned))
      throw new SimulationGuardError(
        'SIM_API_ID is required: the dev HTTP API id from `sst output`',
      );
    if (match[1] !== pinned)
      throw new SimulationGuardError(`refusing ${host}: not the pinned dev API ${pinned}`);
  }
  if (stage === 'local' && !local)
    throw new SimulationGuardError('SIM_STAGE=local must point at localhost');
  if (stage === 'dev' && local)
    throw new SimulationGuardError('SIM_STAGE=dev must point at the dev execute-api URL');
  const tenant = (env.SIM_TENANT ?? '').trim();
  if (!tenant) throw new SimulationGuardError('SIM_TENANT is required');
  return { stage, apiUrl: url.origin, tenant };
}

/**
 * Confirm the stage from the server before anything else is sent. Outside production the API
 * honours the `x-tenant` header (auth.ts resolveTenant); production ignores it and resolves the
 * tenant from the host, which a raw execute-api host never maps to. So a 200 that echoes
 * SIM_TENANT proves a non-prod stage AND that the tenant exists. No query fallback is sent.
 */
export async function confirmDevStage(http: SimHttp, tenant: string): Promise<void> {
  const res = await http({ method: 'GET', path: '/tenant' });
  const echoed = isObj(res.body) ? res.body.tenant : undefined;
  if (res.status !== 200 || echoed !== tenant)
    throw new SimulationGuardError(
      `the server did not confirm a dev stage for tenant "${tenant}" (GET /tenant answered ${res.status}): refusing`,
    );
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
    // A local stack runs with LOCAL_AUTH=1 and reads the identity from `x-dev-auth`
    // (base64 JSON {sub, email, memberships}); it rejects a bearer token. Dev gets Cognito's.
    if (token) {
      if (target.stage === 'local') headers['x-dev-auth'] = token;
      else headers.authorization = `Bearer ${token}`;
    }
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

/**
 * Fields an unredacted (pre-#42) waiting clearance carries that name the player or the source
 * club. On a stage without the redacted projection, any of them is the leak #42 closes.
 */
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

/**
 * Fields a REDACTED (`redacted: true`) waiting row must never carry, whatever its origin
 * (#42 `toOutboundClearance`): the full ID number, the source roster's team and the free text.
 */
const REDACTED_NEVER = ['idNumber', 'team', 'note', 'rejectReason', 'overrideReason'] as const;

/**
 * What #42's projection keeps on a redacted row BY DESIGN, by origin: a registration-origin row
 * keeps the player's name (the player typed it on the destination's form) and drops the source
 * club; a rep-initiated row keeps the source club the rep chose (and `idNumberTail`) and drops the
 * name, which came from the source roster. Anything else from the per-origin list is a leak.
 */
function redactedRowLeaks(row: Record<string, unknown>): string[] {
  const originOnly =
    row.origin === 'registration' ? ['fromClubId', 'fromClubName'] : ['playerName'];
  return piiIn(row, [...REDACTED_NEVER, ...originOnly]);
}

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

/** Whether a clearance list shows #42's redacted projection on any outbound row. */
export function clearanceRedactionSeen(res: SimResponse | null): boolean {
  if (!res || res.status !== 200 || !isObj(res.body) || !Array.isArray(res.body.outbound))
    return false;
  return res.body.outbound.some((c) => isObj(c) && c.redacted === true);
}

/** PRs the operator declares are on the stage (SIM_EXPECT_DEPLOYED="41,42"). */
export function declaredDeployed(env: NodeJS.ProcessEnv): Set<string> {
  return new Set(
    (env.SIM_EXPECT_DEPLOYED ?? '')
      .split(/[\s,]+/)
      .map((v) => v.trim().replace(/^#/, ''))
      .filter(Boolean),
  );
}

const DECLARE_HINT = (pr: string) => `; set SIM_EXPECT_DEPLOYED=${pr} once it is on the stage`;

export function judgeSignupPending(
  queue: SimResponse | null,
  pendingClubId: string | undefined,
  replay: SimResponse | null,
  liveClubs: SimResponse | null,
  expected = false,
): SimResult {
  const base = { step: '1', control: 'club signup goes pending' };
  if (!queue)
    return { ...base, outcome: 'MANUAL', detail: 'set SIM_ADMIN_TOKEN to probe the signup queue' };
  if (queue.status === 404)
    return expected
      ? {
          ...base,
          outcome: 'FAIL',
          detail: 'no pending-signup queue, but #41 is declared deployed',
        }
      : {
          ...base,
          outcome: 'SKIP',
          detail: `no pending-signup queue on this stage (#41)${DECLARE_HINT('41')}; nothing was POSTed`,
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

/**
 * Roster list. `projectionKnown` is true when the stage shows #42 some other way (the redacted
 * clearance projection, or the PR is declared): an ID number on a list row is then a regression
 * and FAILs instead of SKIPping.
 */
export function judgeRosterProjection(res: SimResponse | null, projectionKnown = false): SimResult {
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
  if (leaked.has('idNumber') && !projectionKnown)
    return {
      ...base,
      outcome: 'SKIP',
      detail: `list rows carry ${[...leaked].join(', ')} (#42 roster projection)${DECLARE_HINT('42')}`,
    };
  return { ...base, outcome: 'FAIL', detail: `list rows carry ${[...leaked].join(', ')}` };
}

const ACCEPTED = new Set(['approved', 'admin-override']);

/**
 * Clearance oracle. A waiting row marked `redacted: true` is judged against #42's projection
 * (its per-origin name or source club is allowed); an unredacted waiting row is judged against
 * the full list, and SKIPs only while #42 cannot be seen on the stage at all.
 */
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
  const redacted = waiting.filter((c) => c.redacted === true);
  const plain = waiting.filter((c) => c.redacted !== true);
  const redactedLeaks = new Set(redacted.flatMap(redactedRowLeaks));
  const plainLeaks = new Set(plain.flatMap((c) => piiIn(c, CLEARANCE_PII_FIELDS)));
  if (redactedLeaks.size)
    return {
      ...base,
      outcome: 'FAIL',
      detail: `redacted outbound rows carry ${[...redactedLeaks].join(', ')}`,
    };
  if (!plainLeaks.size)
    return {
      ...base,
      outcome: 'PASS',
      detail: `${waiting.length} waiting outbound rows, each within the redacted projection`,
    };
  if (!redacted.length && projection !== true)
    return {
      ...base,
      outcome: 'SKIP',
      detail: `outbound rows carry ${[...plainLeaks].join(', ')} (#42 clearance redaction)${DECLARE_HINT('42')}`,
    };
  return {
    ...base,
    outcome: 'FAIL',
    detail: `unredacted outbound rows carry ${[...plainLeaks].join(', ')}`,
  };
}

/** The app limiter's refusal code (#42 user-rate-limit.ts). A 429 without it is another layer. */
export const RATE_LIMITED_CODE = 'rate-limited';

export interface BurstReport {
  sent: number;
  firstRefusalAt?: number;
  refusalCode?: string;
  otherStatuses: number[];
  /** The burst ran into the next minute before any refusal: the fixed window reset mid-burst. */
  crossedMinute?: boolean;
}

export function judgeThrottle(burst: BurstReport | null, projection?: boolean): SimResult {
  const base = { step: '4', control: 'per-user throttle (429)' };
  if (!burst) return { ...base, outcome: 'MANUAL', detail: 'set SIM_REP_TOKEN' };
  if (burst.firstRefusalAt !== undefined) {
    if (burst.refusalCode === RATE_LIMITED_CODE)
      return {
        ...base,
        outcome: 'PASS',
        detail: `429 ${RATE_LIMITED_CODE} after ${burst.firstRefusalAt} requests`,
      };
    const what = `429 without the "${RATE_LIMITED_CODE}" code after ${burst.firstRefusalAt} requests (a gateway or concurrency throttle, not the per-user limiter)`;
    return projection === true
      ? { ...base, outcome: 'FAIL', detail: what }
      : { ...base, outcome: 'MANUAL', detail: `${what}: rerun` };
  }
  const odd = [...new Set(burst.otherStatuses)];
  if (odd.length)
    return { ...base, outcome: 'FAIL', detail: `burst answered ${odd.join(', ')}, never 429` };
  if (burst.crossedMinute)
    return {
      ...base,
      outcome: 'MANUAL',
      detail: `the burst crossed a minute boundary after ${burst.sent} requests: rerun`,
    };
  if (projection !== true)
    return {
      ...base,
      outcome: 'SKIP',
      detail: `no 429 in ${burst.sent} requests (#42 per-user limiter)${DECLARE_HINT('42')}`,
    };
  return { ...base, outcome: 'FAIL', detail: `no 429 in ${burst.sent} requests` };
}

export function judgeExpiredRegLink(res: SimResponse | null, expected = false): SimResult {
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
    return expected
      ? { ...base, outcome: 'FAIL', detail: 'the expired link still opens, with #43 declared' }
      : {
          ...base,
          outcome: 'SKIP',
          detail: `the expired link still opens (#43 link expiry, or the link has no expiresAt)${DECLARE_HINT('43')}`,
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
/** At most this many burst requests in flight: well under #42's reserved Lambda concurrency. */
export const BURST_CONCURRENCY = 4;
const MINUTE_MS = 60_000;
/** Start the burst only this early in a minute; otherwise wait for the next one. */
const BURST_START_WINDOW_MS = 5_000;

export function burstSize(env: NodeJS.ProcessEnv): number {
  const n = Number(env.SIM_BURST ?? BURST_DEFAULT);
  if (!Number.isFinite(n) || n < 1) return BURST_DEFAULT;
  return Math.min(Math.floor(n), BURST_MAX);
}

export interface SimClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const realClock: SimClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * Milliseconds to wait so the burst starts at the top of a minute. #42's limiter counts in a
 * fixed one-minute window, so a burst that straddles two windows may never see a 429.
 */
export function msUntilBurstStart(now: number): number {
  const into = now % MINUTE_MS;
  return into <= BURST_START_WINDOW_MS ? 0 : MINUTE_MS - into + 250;
}

/**
 * Send the burst in small waves, stopping at the first 429, the first other non-200 (a wrong
 * token or a broken stage gets a handful of requests, not the whole burst) or the minute boundary.
 */
export async function runBurst(
  http: SimHttp,
  token: string,
  size: number,
  clock: SimClock = realClock,
): Promise<BurstReport> {
  const report: BurstReport = { sent: 0, otherStatuses: [] };
  const wait = msUntilBurstStart(clock.now());
  if (wait) await clock.sleep(wait);
  const minute = Math.floor(clock.now() / MINUTE_MS);
  while (report.sent < size) {
    if (Math.floor(clock.now() / MINUTE_MS) !== minute) {
      report.crossedMinute = true;
      break;
    }
    const n = Math.min(BURST_CONCURRENCY, size - report.sent);
    const wave = await Promise.all(
      Array.from({ length: n }, () => http({ method: 'GET', path: '/me', token })),
    );
    let stop = false;
    for (const res of wave) {
      report.sent += 1;
      if (res.status === 429) {
        if (report.firstRefusalAt === undefined) {
          report.firstRefusalAt = report.sent;
          if (isObj(res.body) && typeof res.body.code === 'string')
            report.refusalCode = res.body.code;
        }
        stop = true;
      } else if (res.status !== 200) {
        report.otherStatuses.push(res.status);
        stop = true;
      }
    }
    if (stop) break;
  }
  return report;
}

const enc = encodeURIComponent;

/** What a confirmed run would send, from the env alone. Printed without --confirm. */
export function describePlan(target: SimTarget, env: NodeJS.ProcessEnv): string[] {
  const has = (k: string) => !!env[k]?.trim();
  const lines = [
    `target: ${target.stage} ${target.apiUrl} tenant=${target.tenant}`,
    'preflight: GET /tenant (x-tenant only), must echo the tenant',
    has('SIM_ADMIN_TOKEN')
      ? `step 1: GET /admin/club-signups${has('SIM_SIGNUP_TOKEN') && has('SIM_PENDING_CLUB_ID') ? '; replay POST /club-signup only if the signup is pending; GET /clubs' : ''}`
      : 'step 1: MANUAL (no SIM_ADMIN_TOKEN)',
    has('SIM_REP_TOKEN') && has('SIM_REP_CLUB_ID')
      ? 'steps 2-3: GET /clubs/:id/players, GET /clubs/:id/clearances'
      : 'steps 2-3: MANUAL (no SIM_REP_TOKEN / SIM_REP_CLUB_ID)',
    has('SIM_REP_TOKEN')
      ? `step 4: up to ${burstSize(env)} GET /me, ${BURST_CONCURRENCY} at a time, from the top of a minute`
      : 'step 4: MANUAL (no SIM_REP_TOKEN)',
    has('SIM_EXPIRED_REG_TOKEN') && has('SIM_EXPIRED_REG_CLUB_ID')
      ? 'step 5: GET /register/:clubId?t=<expired>'
      : 'step 5: MANUAL (no SIM_EXPIRED_REG_TOKEN / SIM_EXPIRED_REG_CLUB_ID)',
  ];
  const declared = [...declaredDeployed(env)];
  if (declared.length) lines.push(`declared deployed: ${declared.map((d) => `#${d}`).join(', ')}`);
  return lines;
}

export async function runSimulation(
  env: NodeJS.ProcessEnv,
  http: SimHttp,
  clock: SimClock = realClock,
): Promise<SimResult[]> {
  const rep = env.SIM_REP_TOKEN?.trim();
  const repClub = env.SIM_REP_CLUB_ID?.trim();
  const admin = env.SIM_ADMIN_TOKEN?.trim();
  const declared = declaredDeployed(env);
  const results: SimResult[] = [];

  // 0. The server must confirm a dev stage before anything else is sent.
  await confirmDevStage(http, (env.SIM_TENANT ?? '').trim());

  // 1. Club signup. The POST is sent only once the pending-signup queue (#41) is seen.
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
  results.push(judgeSignupPending(queue, pendingId, replay, liveClubs, declared.has('41')));

  // 2 + 3. Roster list and the rep's clearances: reads only. Both are read before either is
  // judged, so evidence of #42 in one (the redacted clearance projection) makes the other strict.
  let projection: boolean | undefined = declared.has('42') ? true : undefined;
  if (rep && repClub) {
    const roster = await http({
      method: 'GET',
      path: `/clubs/${enc(repClub)}/players`,
      token: rep,
    });
    const clearances = await http({
      method: 'GET',
      path: `/clubs/${enc(repClub)}/clearances`,
      token: rep,
    });
    const redactionSeen = clearanceRedactionSeen(clearances);
    const rosterSays = rosterProjectionDeployed(roster);
    results.push(judgeRosterProjection(roster, projection === true || redactionSeen));
    if (projection !== true) projection = rosterSays === true || redactionSeen ? true : rosterSays;
    results.push(judgeClearanceOracle(clearances, projection));
  } else {
    results.push(judgeRosterProjection(null), judgeClearanceOracle(null));
  }

  // 4. Throttle: a paced burst of the cheapest signed-in read, inside one minute window. A local
  // stack exempts x-dev-auth callers from the per-login limiter (user-rate-limit.ts), so a
  // burst there proves nothing: no request is sent and the row says to check on dev.
  if ((env.SIM_STAGE ?? '').trim() === 'local')
    results.push({
      step: '4',
      control: 'per-user throttle (429)',
      outcome: 'MANUAL',
      detail: 'a local stack does not limit dev-auth callers: check this row on dev',
    });
  else
    results.push(
      judgeThrottle(rep ? await runBurst(http, rep, burstSize(env), clock) : null, projection),
    );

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
      declared.has('43'),
    ),
  );
  return results;
}

/**
 * Guard, then either print the plan (no `--confirm`: nothing is sent) or run. Exported with
 * injectable env, fetch and log for the tests.
 */
export async function main(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  log: (line: string) => void = console.log,
): Promise<number> {
  let target: SimTarget;
  try {
    target = assertDevTarget(env);
  } catch (err) {
    if (err instanceof SimulationGuardError) {
      log(`red-team-sim: ${err.message}`);
      return 2;
    }
    throw err;
  }
  if (!argv.includes('--confirm')) {
    log(['red-team-sim: PLAN ONLY, nothing sent', ...describePlan(target, env)].join('\n'));
    log('\nRe-run with --confirm to send these requests.');
    return 0;
  }
  log(`red-team-sim: ${target.stage} ${target.apiUrl} tenant=${target.tenant}\n`);
  let rows: SimResult[];
  try {
    rows = await runSimulation(env, createHttp(target, fetchImpl));
  } catch (err) {
    if (err instanceof SimulationGuardError) {
      log(`red-team-sim: ${err.message}`);
      return 2;
    }
    throw err;
  }
  log(formatResultTable(rows));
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
