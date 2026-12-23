/**
 * One access line per API request, written by the Lambda (review of #40, item 4).
 *
 * The gateway access log (`sst.config.ts`) leaves the request path out, because link routes carry
 * bearer tokens in it (`/r/<token>`, `/sq/<token>`, `/d/<token>`). That also lost which paths a
 * refused caller probed. This line puts the route back in a safe form: the Hono route PATTERN
 * (`/clubs/:id/players`), never the raw path, plus the path params that are plain record ids.
 * Token params, natural keys and any param the audit registry redacts are left out. Query strings
 * are never read. Joined to the gateway line on `requestId`.
 *
 * Fire-and-forget: never throws. Outside Lambda (tests, dev:local, CLIs) nothing is printed unless
 * a test installed a sink.
 */

/** Params never logged, whatever the route: bearer tokens and ID-derived natural keys. */
export const UNLOGGED_PARAMS: ReadonlySet<string> = new Set(['token', 'nk']);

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
  const skip = new Set([...UNLOGGED_PARAMS, ...(input.redact ?? [])]);
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.params)) {
    if (skip.has(k) || /token/i.test(k)) continue;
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
