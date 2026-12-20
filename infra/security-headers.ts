/**
 * Browser security headers for the SPA (CloudFront response-headers policy) and the API
 * Gateway's CORS config — security plan Task 6.2, ADR 0029.
 *
 * Loaded by sst.config.ts via `await import('./infra/security-headers')` (SST forbids top-level
 * imports there), like infra/tenants.ts. Everything here is pure so it can be unit-tested
 * (src/securityHeaders.test.ts) without SST.
 *
 * ── The CSP ships REPORT-ONLY ──
 * The origin list below was built by reading the SPA's code, not by watching real traffic, so it
 * cannot be proven complete. Two known gaps make an enforcing policy unsafe today:
 *  - tenant branding takes free-form URLs (a web-font stylesheet, logo, favicon and hero image
 *    set in the platform portal), so a tenant may load from a host this list does not name;
 *  - index.html carries one inline <script> (the /r/ no-referrer meta). It is allowed by hash
 *    here, but Vite may rewrite it, and a changed hash would block it.
 * Report-only costs nothing and breaks nothing. Switch to enforcing (CSP_ENFORCE) only after a
 * clean report window — see docs/runbooks/spa-security-headers.md.
 *
 * `frame-ancestors` is ignored by browsers inside a report-only policy, so framing is enforced
 * separately, today, with X-Frame-Options SAMEORIGIN. SAMEORIGIN, not DENY: demo mode previews
 * the bundled /sample-document.pdf in a same-origin <iframe> (src/DocPreviewModal.tsx), and DENY
 * would blank it. No other site may frame the SPA.
 */
import { createHash } from 'node:crypto';

/** Flip to true (and redeploy) once the report-only window is clean. */
export const CSP_ENFORCE = false;

/** One year. No includeSubDomains and no preload yet: an owner decision (ADR 0029). */
export const HSTS_MAX_AGE_SECONDS = 31_536_000;

const REGION = 'af-south-1';

/** The inline script in index.html, verbatim between its <script> tags. */
export function inlineScriptHashes(indexHtml: string): string[] {
  const out: string[] = [];
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of indexHtml.matchAll(re)) {
    const body = m[1];
    if (!body.trim()) continue;
    out.push(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
  }
  return out;
}

export interface SpaCspInput {
  /** Every API origin the SPA may call (https://host). */
  apiOrigins: string[];
  /** `'sha256-…'` sources for index.html's inline scripts. */
  inlineScriptHashes: string[];
  /** Sentry's CSP report endpoint for the web project, or '' for none. */
  reportUri?: string;
  /**
   * The S3 buckets the SPA talks to (Uploads and TutorialAssets), by bucket name. Each becomes its
   * exact virtual-hosted host, never a region wildcard: `*.s3.<region>` would let an injected
   * script send data to any attacker-owned bucket in the region, which is what connect-src is
   * there to stop. SST names have no dots, so the SDK always presigns virtual-hosted URLs.
   */
  s3Buckets: string[];
}

/**
 * The SPA's Content-Security-Policy. Each source is here because the SPA's code uses it:
 *  - API: the tenant API hosts (src/api.ts apiBase()).
 *  - Cognito: Amplify's passwordless sign-in and token refresh (src/auth.tsx).
 *  - S3 (af-south-1): presigned PUT/POST/GET to Uploads, presigned POST and the tutorial MP4s
 *    and tenant logos on TutorialAssets, PDF/ID previews in <iframe>/<img>: the two buckets'
 *    own virtual-hosted hosts only (`s3Buckets`).
 *  - Sentry (EU ingest, de.sentry.io): browser error events (src/sentry.ts).
 *  - Cloudflare Turnstile: script and its challenge frame (src/TurnstileWidget.tsx).
 *  - Google Fonts: Montserrat in index.html.
 *  - OpenStreetMap: Nominatim venue geocoding and the Leaflet map tiles on the club page
 *    (src/club.tsx; the tile host is templated, `{s}.tile.openstreetmap.org`).
 *  - data:/blob:: html-to-image exports, object URLs for downloads and previews.
 * 'unsafe-inline' stays on style-src only: React `style={…}` props and applyTheme's runtime CSS
 * variables need it, and inline styles cannot run script.
 */
export function spaCsp(input: SpaCspInput): string {
  const s3 = input.s3Buckets.map((b) => `https://${b}.s3.${REGION}.amazonaws.com`);
  const osmTiles = 'https://*.tile.openstreetmap.org';
  const sentry = 'https://*.ingest.de.sentry.io';
  const turnstile = 'https://challenges.cloudflare.com';
  const directives: Array<[string, string[]]> = [
    ['default-src', ["'self'"]],
    ['script-src', ["'self'", ...input.inlineScriptHashes, turnstile]],
    ['style-src', ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com']],
    ['font-src', ["'self'", 'data:', 'https://fonts.gstatic.com']],
    ['img-src', ["'self'", 'data:', 'blob:', ...s3, osmTiles]],
    ['media-src', ["'self'", 'blob:', ...s3]],
    [
      'connect-src',
      [
        "'self'",
        ...input.apiOrigins,
        `https://cognito-idp.${REGION}.amazonaws.com`,
        ...s3,
        sentry,
        turnstile,
        'https://nominatim.openstreetmap.org',
        // The PNG export inlines the page's own fonts by fetching them (result-posts/exportPng.ts).
        'https://fonts.gstatic.com',
      ],
    ],
    ['frame-src', ["'self'", 'blob:', ...s3, turnstile]],
    ['worker-src', ["'self'", 'blob:']],
    ['object-src', ["'none'"]],
    ['base-uri', ["'self'"]],
    ['form-action', ["'self'"]],
    ['frame-ancestors', ["'self'"]],
  ];
  const parts = directives.map(([name, sources]) => `${name} ${[...new Set(sources)].join(' ')}`);
  if (input.reportUri) parts.push(`report-uri ${input.reportUri}`);
  return parts.join('; ');
}

/**
 * The API origins the SPA calls on a stage. Prod: every enabled vanity tenant's own API host plus
 * the shared wildcard API host. Other stages: the raw execute-api host SST gives the gateway.
 */
export function spaApiOrigins(
  isProd: boolean,
  apiHosts: Array<string | undefined>,
  sharedApiHost: string,
): string[] {
  if (!isProd) return [`https://*.execute-api.${REGION}.amazonaws.com`];
  const hosts = [...apiHosts.filter((h): h is string => Boolean(h)), sharedApiHost];
  return [...new Set(hosts)].map((h) => `https://${h}`);
}

/**
 * Sentry's CSP report endpoint for a browser DSN (`https://<key>@<host>/<project>`), or '' when
 * the DSN is empty or not a DSN. The key is the public DSN key already baked into the SPA.
 */
export function sentryCspReportUri(dsn: string): string {
  if (!dsn) return '';
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    return '';
  }
  const key = url.username;
  const project = url.pathname.replace(/^\/+|\/+$/g, '');
  if (url.protocol !== 'https:' || !key || !/^\d+$/.test(project)) return '';
  return `https://${url.host}/api/${project}/security/?sentry_key=${key}`;
}

/** The header the policy goes out under (report-only until CSP_ENFORCE). */
export function cspHeaderName(enforce: boolean = CSP_ENFORCE): string {
  return enforce ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';
}

export interface ApiGatewayCors {
  allowOrigins: string[];
  allowHeaders: string[];
  allowMethods: Array<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'>;
  allowCredentials: false;
  maxAge: '1 hour';
}

/**
 * The API Gateway's CORS config. With a CORS config set, API Gateway answers every preflight
 * itself and REPLACES the Lambda's CORS headers (AWS docs), so this — not origins.ts — is what
 * browsers see. Until now it was SST's default: every origin, header and method.
 *
 * Why the origin rule is `https://*` on prod and not the enumerated list in origins.ts: HTTP API
 * CORS accepts exact origins, `*`, `https://*` or `http://*`, and nothing in between. It cannot
 * say `https://*.club.medicoach.co.za`, and wildcard tenants are created at runtime, so an
 * enumerated list would cut off every wildcard tenant on prod. `https://*` drops plain-http
 * origins (localhost) at the gateway; origins.ts drops `*.cloudfront.net` and localhost in the
 * Lambda. The API takes a bearer token, never a cookie (allowCredentials stays false), so CORS
 * is not what protects its data. ADR 0029 records the stricter option (gateway CORS off, the
 * Lambda's origins.ts answering alone) as an owner decision.
 */
export function apiGatewayCors(isProd: boolean): ApiGatewayCors {
  return {
    allowOrigins: isProd ? ['https://*'] : ['*'],
    // x-tenant: the SPA sends it on every stage (prod ignores it, auth.ts). x-dev-auth is the
    // offline stack's identity header, never needed on a deployed prod.
    allowHeaders: isProd
      ? ['content-type', 'authorization', 'x-tenant']
      : ['content-type', 'authorization', 'x-tenant', 'x-dev-auth'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowCredentials: false,
    maxAge: '1 hour',
  };
}
