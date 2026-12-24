/**
 * Authentication + tenant authorization for the Hono API.
 *
 * - JWT is verified in-app (aws-jwt-verify) rather than by an API Gateway
 *   authorizer, so public routes (/tenant, /register) and protected routes share
 *   one $default route.
 * - The request's tenant is resolved from the host (locked to custom domains in
 *   prod) or an explicit `x-tenant` header for dev. The caller's membership for
 *   that tenant is selected from the token's `memberships` claim; if there is no
 *   matching membership, access is denied. This is the tenant-isolation boundary.
 *
 * See docs/architecture/0002 and 0003.
 */
import type { Context, MiddlewareHandler } from 'hono';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { Sentry } from './instrument.js';
import { PLATFORM_TENANT } from './types.js';
import { resolvePublicLabel } from './public-address.js';
import { enforceUserRateLimit } from './user-rate-limit.js';
import { devTenantHeaderAllowed } from './runtime-guard.js';
import type { Membership, Role, TenantConfig } from './types.js';

export interface AuthContext {
  sub: string;
  email: string;
  memberships: Membership[];
}

export interface RequestAuth {
  tenant: string;
  membership: Membership;
  sub: string;
  email: string;
}

export type HonoEnv = {
  Variables: {
    auth?: AuthContext;
    requestAuth?: RequestAuth;
    /** Per-request tenant-config memo — see getTenantConfigCached in index.ts. */
    tenantCfg?: { tenant: string; cfg: TenantConfig | null };
    /** Set once the per-user limiter has counted this request (user-rate-limit.ts). */
    rateCounted?: boolean;
  };
};

// Lazily created so the local dev stack (LOCAL_AUTH=1, no USER_POOL_ID) can
// import this module without constructing a Cognito verifier.
let _verifier: ReturnType<typeof CognitoJwtVerifier.create> | null = null;
function getVerifier() {
  if (!_verifier) {
    _verifier = CognitoJwtVerifier.create({
      userPoolId: process.env.USER_POOL_ID!,
      tokenUse: 'id',
      clientId: process.env.USER_POOL_CLIENT_ID!,
    });
  }
  return _verifier;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    // Extra fields merged into the JSON error body by app.onError (e.g. a structured
    // `clashes` list + `code`). Spread BEFORE `error` there so nothing can overwrite the
    // `error` string every client reads.
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

// Custom-domain host → tenant slug (JSON env, set in sst.config.ts). Custom domains
// don't follow the leftmost-label convention — the API lives at `api.<…>` and a union's
// vanity host can differ from its slug (e.g. `dolphinspipeline` → `dolphins`) — so map
// them explicitly. Parsed once at module load (matches repo.ts reading TABLE_NAME).
const HOST_TENANT_MAP: Record<string, string> = (() => {
  try {
    return JSON.parse(process.env.TENANT_HOST_MAP ?? '{}');
  } catch (e) {
    // Malformed map → empty (safe: falls back to leftmost-label). Warn so a prod
    // misconfiguration is debuggable instead of silently breaking the vanity host.
    console.warn('TENANT_HOST_MAP is not valid JSON; ignoring it', e);
    return {};
  }
})();

// Wildcard platform (scheme 1): the ONE shared API host every wildcard tenant calls,
// and the web suffix its Origin carries. WILDCARD_ENABLED gates the Origin branch so
// the resolver behaves exactly as before until the wildcard is armed. See origins.ts.
const SHARED_API_HOST = (process.env.SHARED_API_HOST ?? '').toLowerCase();
const WILDCARD_WEB_SUFFIX = (process.env.WILDCARD_WEB_SUFFIX ?? '').toLowerCase();
const WILDCARD_ENABLED = process.env.WILDCARD_ENABLED === '1';
/** A safe single DNS label. */
const LABEL_RE = /^[a-z0-9-]+$/;

/**
 * The outcome of resolving a request's tenant (ADR 0024):
 *   - `{ tenant }`        a known tenant (its internal slug)
 *   - `{ unknownLabel }`  a label WAS presented but names no tenant (never claimed, or retired)
 *   - `null`              nothing usable was presented
 * Callers tell "unknown club" (404) apart from "no tenant on this request" (400).
 */
export type TenantResolution =
  | { tenant: string; unknownLabel?: undefined }
  | { tenant?: undefined; unknownLabel: string }
  | null;

/** Resolve one presented public label through the label rule (public-address.ts). */
export async function resolveLabel(label: string): Promise<TenantResolution> {
  const tenant = await resolvePublicLabel(label);
  return tenant ? { tenant } : { unknownLabel: label };
}

/**
 * Derive the tenant from a browser Origin when the request hits the SHARED_API_HOST
 * (where the Host is `api.club.…` for everyone, so it can't identify the tenant). A
 * vanity web origin sharing the shared API resolves via the host map (static, no lookup);
 * a wildcard web origin's single leftmost label goes through the label lookup. Anything
 * else (missing/foreign Origin, a multi-label `a.b.club.…`) returns null — the shared host
 * NEVER falls through to leftmost-label (that would yield the reserved slug 'api'). Origin
 * is spoofable by non-browser clients, but that only lets a caller SELECT a tenant they
 * already hold a membership in (the JWT `memberships` claim is the isolation boundary) —
 * see auth docs / docs/architecture/0007.
 */
async function tenantFromOrigin(origin: string | undefined): Promise<TenantResolution> {
  if (!origin) return null;
  let host: string;
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (HOST_TENANT_MAP[host]) return { tenant: HOST_TENANT_MAP[host] };
  if (WILDCARD_WEB_SUFFIX && host.endsWith(WILDCARD_WEB_SUFFIX)) {
    const label = host.slice(0, -WILDCARD_WEB_SUFFIX.length);
    if (LABEL_RE.test(label)) return resolveLabel(label);
  }
  return null;
}

/**
 * Resolve the tenant for a request. Prod order: an explicit host→tenant map entry
 * (vanity web + api hosts; static, no lookup) → the shared API host's Origin-derived label →
 * the leftmost label of the Host (e.g. `dolphins.example.com` → `dolphins`). Dev: an
 * explicit `x-tenant` header. Every presented LABEL (not a host-map hit) goes through the
 * public-address lookup, so a renamed tenant answers on its new label only and a retired
 * label is unknown. Throws (500) when the lookup's DynamoDB read fails — never guesses.
 */
export async function resolveTenant(c: Context): Promise<TenantResolution> {
  // The x-tenant header is a DEV convenience only (no custom domains locally).
  // In prod the host is the authorization boundary, so the header is ignored —
  // otherwise any caller could target any tenant they hold a membership in. A Lambda with no
  // STAGE counts as prod here (and the API refuses to start that way, runtime-guard.ts).
  if (devTenantHeaderAllowed()) {
    const explicit = c.req.header('x-tenant');
    if (explicit) return resolveLabel(explicit.toLowerCase());
  }
  const host = (c.req.header('host') ?? '').split(':')[0].toLowerCase();
  // Explicit custom-domain mapping wins (covers per-tenant API hosts + vanity web hosts).
  if (HOST_TENANT_MAP[host]) return { tenant: HOST_TENANT_MAP[host] };
  // Shared API host: resolve from Origin, and never fall through to leftmost-label.
  if (WILDCARD_ENABLED && SHARED_API_HOST && host === SHARED_API_HOST) {
    return tenantFromOrigin(c.req.header('origin'));
  }
  const label = host.split('.')[0];
  // Ignore non-tenant hosts (raw execute-api/localhost) so the API-Gateway
  // default domain can't be used to bypass host-based tenant inference.
  if (!label || label === 'localhost' || host.includes('execute-api')) return null;
  return resolveLabel(label);
}

/** Parse + verify the bearer token and attach the decoded auth context. */
export const authenticate: MiddlewareHandler<HonoEnv> = async (c, next) => {
  // LOCAL-DEV ONLY: when LOCAL_AUTH=1 (offline stack, never set in AWS), trust an
  // `x-dev-auth` header carrying base64(JSON {sub,email,memberships}) instead of a
  // real Cognito JWT — Cognito passwordless OTP can't run offline. Strictly gated: the API
  // refuses to start with LOCAL_AUTH on prod or on any Lambda (runtime-guard.ts), and the prod
  // check repeats here per request as a second lock.
  if (process.env.LOCAL_AUTH === '1' && process.env.STAGE !== 'prod') {
    const raw = c.req.header('x-dev-auth');
    if (!raw) throw new HttpError(401, 'missing x-dev-auth (local dev)');
    try {
      const dev = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
      c.set('auth', {
        sub: dev.sub ?? 'dev',
        email: dev.email ?? 'dev@local',
        // Fail closed on a malformed identity rather than passing a non-array shape on.
        memberships: Array.isArray(dev.memberships) ? dev.memberships : [],
      });
    } catch {
      throw new HttpError(401, 'invalid x-dev-auth');
    }
    await enforceUserRateLimit(c, c.get('auth')!.sub, { localAuth: true });
    await next();
    return;
  }

  const header = c.req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) throw new HttpError(401, 'missing bearer token');
  let payload: Record<string, unknown>;
  try {
    payload = (await getVerifier().verify(token)) as unknown as Record<string, unknown>;
  } catch {
    throw new HttpError(401, 'invalid token');
  }
  let memberships: Membership[] = [];
  try {
    memberships = JSON.parse((payload.memberships as string) ?? '[]');
  } catch {
    memberships = [];
  }
  c.set('auth', {
    sub: payload.sub as string,
    email: (payload.email as string) ?? '',
    memberships,
  });
  // Per-user limiter (security plan Task 2.2): every signed-in route passes through here.
  await enforceUserRateLimit(c, payload.sub as string);
  await next();
};

/**
 * Require an authenticated caller with a membership in the request's tenant.
 * Attaches `requestAuth` (tenant + that membership). Use after `authenticate`.
 */
export const requireTenantMembership: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const auth = c.get('auth');
  if (!auth) throw new HttpError(401, 'unauthenticated');
  const resolved = await resolveTenant(c);
  if (!resolved) throw new HttpError(400, 'tenant could not be resolved');
  // A presented label that names no tenant (never claimed, or a retired address).
  if (!resolved.tenant) throw new HttpError(404, 'tenant not found');
  const tenant = resolved.tenant;
  const membership = auth.memberships.find((m) => m.tenantId === tenant);
  if (!membership) throw new HttpError(403, 'no membership for this tenant');
  await refuseWriteWhileErasing(c, tenant);
  c.set('requestAuth', {
    tenant,
    membership,
    sub: auth.sub,
    email: auth.email,
  });
  // Tag every error from here on with where it happened, for per-club triage. No user id: Sentry
  // is a cross-border processor and the sub identifies a person (POPIA minimisation; the request
  // log line carries the sub in-region). No-op when Sentry isn't initialised (no DSN).
  // wrapHandler gives each Lambda invocation its own isolation scope, so this doesn't leak.
  Sentry.setTag('tenant', tenant);
  Sentry.setTag('role', membership.role);
  await next();
};

/** What a member or a link holder is told when a write reaches a tenant being erased. */
export const TENANT_ERASING_MESSAGE =
  'This union is closing its Smart Club account, so changes can no longer be saved.';

/** Reads go on during an erasure, and so do removals; anything else could create data. */
const ERASURE_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'DELETE']);

/**
 * Refuse a write to a tenant that is being erased (repo.markTenantErasing): one strongly
 * consistent GetItem of the fence row per write. A member's token keeps its memberships for up
 * to an hour after the erasure removed them, and a registration, doc-request or captains-report
 * link names its tenant itself, so this runs on every tenant write path, not only on grants.
 * Requests already past this check when the fence goes up finish inside the erasure's drain
 * (tenant-erasure.ts ERASURE_FENCE_DRAIN_MS). repo is loaded lazily, so importing auth.ts stays
 * free of DynamoDB.
 */
export async function refuseWriteWhileErasing(c: Context, tenant: string): Promise<void> {
  if (ERASURE_SAFE_METHODS.has(c.req.method.toUpperCase())) return;
  const { isTenantErasing } = await import('./repo.js');
  if (await isTenantErasing(tenant))
    throw new HttpError(409, TENANT_ERASING_MESSAGE, { code: 'tenant_erasing' });
}

/** Require the caller to be an admin of the request's tenant. */
export const requireAdmin: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const ra = c.get('requestAuth');
  if (!ra || ra.membership.role !== 'admin') throw new HttpError(403, 'admin only');
  await next();
};

/**
 * Require the caller to hold the PLATFORM membership `{tenantId: '*', role: 'operator'}`.
 * Tenant-independent (no host resolution): the /platform/* portal manages every tenant,
 * so it never runs through requireTenantMembership. Use after `authenticate`.
 */
export const requirePlatformOperator: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const auth = c.get('auth');
  if (!auth) throw new HttpError(401, 'unauthenticated');
  const membership = auth.memberships.find(
    (m) => m.tenantId === PLATFORM_TENANT && m.role === 'operator',
  );
  if (!membership) throw new HttpError(403, 'platform operator only');
  // Same triage tag requireTenantMembership applies (no tenant tag — platform routes are
  // tenant-independent; no user id, as there).
  Sentry.setTag('role', membership.role);
  await next();
};

/** Assert a rep may act on a given club (admins may act on any club in tenant). */
export function assertClubAccess(ra: RequestAuth, clubId: string): void {
  if (ra.membership.role === 'admin') return;
  if (!ra.membership.clubIds.includes(clubId)) {
    throw new HttpError(403, 'not authorized for this club');
  }
}

export type { Role };
