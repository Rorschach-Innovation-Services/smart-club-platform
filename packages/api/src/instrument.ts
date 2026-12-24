/**
 * Sentry initialisation for the API Lambda.
 *
 * Imported FIRST (before Hono / AWS SDK) by index.ts so init runs at module load,
 * before any client is constructed. Errors-only: no performance tracing, no OTEL
 * auto-instrumentation, so the `--import` preload AWS-Lambda needs for tracing is
 * not required here.
 *
 * Guarded on SENTRY_DSN presence, so local dev / tests (no DSN) are a complete
 * no-op — nothing is sent. `STAGE !== 'local'` is a second belt: the local dev
 * server sets STAGE=local.
 */
import * as Sentry from '@sentry/aws-serverless';

/**
 * A captain's-report link token is a bearer capability (ADR 0016): it must never reach Sentry.
 * Replaces the token in `/captains-report-link/<token>` and `/r/<token>` paths — and a squad-selection link's
 * `/squad-link/<token>` and `/sq/<token>` paths, and a document-request link's
 * `/doc-request-link/<token>` and `/d/<token>` paths, and `t=` query values — with `[token]`.
 * Exported for tests.
 */
export function scrubReportTokens(value: string): string {
  return (
    value
      .replace(
        /(\/(?:captains-report-link|r|squad-link|sq|doc-request-link|d)\/)[^/?#\s"']+/g,
        '$1[token]',
      )
      // Link tokens carried as `?t=` (club signup, player /register, official signup): in a
      // URL (`?t=` / `&t=`), at the start of a bare `query_string` ("t=…"), and in Sentry's
      // pair form (["t","…"]).
      .replace(/(["?&]t=)[^&#\s"']+/g, '$1[token]')
      .replace(/(\["t",\s*")[^"]*/g, '$1[token]')
  );
}

/** Scrub every place an event carries a URL or message (request, transaction, tags, extra). */
export function scrubEvent<T extends Record<string, unknown>>(event: T): T {
  const json = JSON.stringify(event);
  const scrubbed = scrubReportTokens(json);
  return scrubbed === json ? event : (JSON.parse(scrubbed) as T);
}

/**
 * What leaves for Sentry (EU region, a cross-border processor: POPIA s72). `sendDefaultPii: false`
 * does not strip a user set with `Sentry.setUser`, so the API sets none (auth.ts tags only the
 * tenant and role) and this drops any `user` an event still carries, the dev identity header, and
 * every link token. Exported for tests.
 */
export function minimiseApiEvent<T extends { user?: unknown; request?: { headers?: unknown } }>(
  event: T,
): T {
  const headers = event.request?.headers as Record<string, unknown> | undefined;
  if (headers) {
    delete headers['x-dev-auth'];
    delete headers['X-Dev-Auth'];
  }
  delete event.user;
  return scrubEvent(event as unknown as Record<string, unknown>) as unknown as T;
}

if (process.env.SENTRY_DSN && process.env.STAGE !== 'local') {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.STAGE ?? 'unknown',
    release: process.env.SENTRY_RELEASE,
    // POPIA data minimisation: no IP addresses, cookies or user identity on events (no user id
    // either: see minimiseApiEvent). Errors still carry the stack, request method/URL
    // (token-scrubbed) and the tenant and role tags.
    sendDefaultPii: false,
    tracesSampleRate: 0, // errors only — no transactions
    // Sentry redacts the Authorization header but NOT custom ones: minimiseApiEvent drops the
    // dev identity header too. Request bodies are not captured by default — keep it that way.
    beforeSend(event) {
      return minimiseApiEvent(event);
    },
    // Breadcrumbs (outgoing/incoming HTTP) carry URLs — scrub the report token there too.
    beforeBreadcrumb(crumb) {
      return scrubEvent(crumb as unknown as Record<string, unknown>) as unknown as typeof crumb;
    },
  });
}

export { Sentry };
