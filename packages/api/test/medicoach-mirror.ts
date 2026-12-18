/**
 * Test support shared by `packages/api/test/` and `e2e/`: how a stub medicoach should verify
 * smart club's signatures. Not production code (smart club never receives these requests).
 */

/**
 * The `pathAndQuery` a receiver verifies the way DEPLOYED medicoach does: API Gateway hands the
 * Lambda an already-decoded `rawPath`, so medicoach's `signedPathAndQuery(c.req.path, c.req.url)`
 * signs the percent-decoded path (Hono's own `decodeURI` alone would keep `%3A`) plus the raw
 * query string. `rawPathAndQuery` is the request line's target (`req.url` on a node server).
 */
export function medicoachVerifiedPathAndQuery(rawPathAndQuery: string): string {
  const q = rawPathAndQuery.indexOf('?');
  const path = q === -1 ? rawPathAndQuery : rawPathAndQuery.slice(0, q);
  const query = q === -1 ? '' : rawPathAndQuery.slice(q);
  const decoded = path
    .split('/')
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    })
    .join('/');
  return `${decoded}${query}`;
}
