/**
 * One access line per API request, written by the Lambda (review of #40, item 4).
 *
 * The gateway access log (`sst.config.ts`) leaves the request path out, because link routes carry
 * bearer tokens in it (`/r/<token>`, `/sq/<token>`, `/d/<token>`). That also lost which paths a
 * refused caller probed. This line puts the route back in a safe form: the Hono route PATTERN
 * (`/clubs/:id/players`), never the raw path, plus the path params that are plain record ids.
 * Query strings are never read. Joined to the gateway line on `requestId`.
 *
 * Params are ALLOWLISTED, never denylisted: only a name in LOGGED_PARAMS is written, so a new
 * route's token or natural key stays out without anyone remembering to list it. On top of that:
 *  - a route in UNLOGGED_PARAMS_BY_ROUTE drops the named params: `/audit/entity/:type/:id`, whose
 *    `id` is the audited entity's id (a player natural key, which is derived from an ID number),
 *    and every `/umpires/:id…` and `/scorers/:id…` route, whose `id` is built from the official's
 *    name (`u-jane-smith`);
 *  - any value that looks like a sha256 hex digest (64 hex chars) is dropped whatever its name,
 *    because natural keys and content hashes take that shape;
 *  - any param the audit registry redacts (`redactParams`) is dropped.
 *
 * Fire-and-forget: never throws. Outside Lambda (tests, dev:local, CLIs) nothing is printed unless
 * a test installed a sink.
 */

/**
 * The only path params ever logged: plain record ids and route selectors. Never `token`, `nk`,
 * `serial` or anything else not listed here.
 */
export const LOGGED_PARAMS: ReadonlySet<string> = new Set([
  'id',
  'slug',
  'clubId',
  'teamId',
  'fixtureId',
  'specId',
  'fileId',
  'reqId',
  'rid',
  'cid',
  'key',
  'index',
  'list',
  'role',
  'type',
  'at',
  'sub',
]);

/**
 * Allowlisted params a route still leaves out, keyed by a pattern segment that the route pattern
 * CONTAINS (so `/umpires/:id/approve` matches `/umpires/:id` too). The audit entity routes take
 * the audited record's own id, which for a player is its ID-derived natural key; an umpire's or
 * scorer's id is a slug of their name.
 */
export const UNLOGGED_PARAMS_BY_ROUTE: ReadonlyArray<{
  segment: string;
  params: readonly string[];
}> = [
  { segment: '/audit/entity/:type/:id', params: ['id'] },
  { segment: '/umpires/:id', params: ['id'] },
  { segment: '/scorers/:id', params: ['id'] },
];

/** Whether `pattern` holds `segment` as whole path segments (`/umpires/:id` not `/umpires/:idx`). */
const holdsSegment = (pattern: string, segment: string): boolean => {
  const at = pattern.indexOf(segment);
  if (at < 0) return false;
  const next = pattern[at + segment.length];
  return next === undefined || next === '/';
};

/** A sha256 hex digest: the shape of a natural key or content hash. Never logged. */
const HEX_DIGEST = /^[0-9a-f]{64}$/i;

export interface RequestLogInput {
  method: string;
  /** The matched Hono route pattern; undefined when no route matched (a 404 walk). */
  pattern?: string;
  /** Path params as Hono decoded them. */
  params: Record<string, string>;
  /** Extra params to leave out (the audit registry's `redactParams`). */
  redact?: readonly string[];
  status: number;
  requestId: string;
  /** The verified Cognito sub. Never an email. */
  sub?: string;
  tenant?: string;
}

/** The JSON line for one request. Pure. */
export function requestLogLine(input: RequestLogInput): string {
  const skip = new Set(input.redact ?? []);
  if (input.pattern) {
    for (const r of UNLOGGED_PARAMS_BY_ROUTE) {
      if (holdsSegment(input.pattern, r.segment)) r.params.forEach((p) => skip.add(p));
    }
  }
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.params)) {
    if (!LOGGED_PARAMS.has(k) || skip.has(k) || HEX_DIGEST.test(v)) continue;
    params[k] = v.slice(0, 120);
  }
  return JSON.stringify({
    msg: 'request',
    requestId: input.requestId,
    method: input.method,
    route: input.pattern ?? null,
    ...(Object.keys(params).length ? { params } : {}),
    status: input.status,
    sub: input.sub ?? null,
    tenant: input.tenant ?? null,
  });
}

type Sink = (line: string) => void;
let sink: Sink | null = null;

/** Capture request lines (tests only). Pass null to restore the default (stdout inside Lambda). */
export function setRequestLogSinkForTests(s: Sink | null): void {
  sink = s;
}

/** Write one request line. Never throws. */
export function logRequest(input: RequestLogInput): void {
  try {
    const out = sink ?? (process.env.AWS_LAMBDA_FUNCTION_NAME ? console.log : null);
    if (out) out(requestLogLine(input));
  } catch {
    /* logging must never fail a request */
  }
}
