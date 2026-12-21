# SPA security headers and API CORS (ADR 0029)

Background: [ADR 0029](../architecture/0029-browser-headers-cors-and-backups.md). The values live
in `infra/security-headers.ts`; `sst.config.ts` attaches them.

## Before the first deploy

1. **CloudFront quota.** This account shares CloudFront with Medicoach. Count the custom
   response-headers policies (default quota 20):

   ```
   aws cloudfront list-response-headers-policies --type custom --profile medicoach \
     --query 'length(ResponseHeadersPolicyList.Items)'
   ```

   At 20, ask for a quota increase or free one before deploying; the deploy fails otherwise.

2. `sst diff --stage prod` shows a new `WebSecurityHeaders` policy, the distribution's default
   behaviour gaining `responseHeadersPolicyId`, and the API's `corsConfiguration` changing.

## After the deploy

```
curl -sI https://dolphinspipeline.medicoach.co.za/ | grep -iE 'strict-transport|x-content-type|x-frame|referrer-policy|content-security'
curl -sI https://demo.club.medicoach.co.za/ | grep -i content-security-policy-report-only
# A deep link is served by the 403/404 → /index.html fallback: it must carry the headers too.
curl -sI https://dolphinspipeline.medicoach.co.za/register/some-club | grep -iE 'strict-transport|x-frame|content-security'
# A refused API start (runtime-guard.ts) shows here as a 5xx: expect a 4xx (no token), never a 5xx.
curl -s -o /dev/null -w '%{http_code}\n' https://api.club.medicoach.co.za/tenant/config
# CORS (gateway CORS is OFF, the Lambda answers): a trusted tenant origin is echoed,
# http localhost is not (prod), and neither is an unknown https origin.
curl -si -X OPTIONS https://api.club.medicoach.co.za/tenant \
  -H 'Origin: https://demo.club.medicoach.co.za' -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: authorization,x-tenant' | grep -i access-control
curl -si -X OPTIONS https://api.club.medicoach.co.za/tenant \
  -H 'Origin: http://localhost:3201' -H 'Access-Control-Request-Method: GET' | grep -i access-control
curl -si -X OPTIONS https://api.club.medicoach.co.za/tenant \
  -H 'Origin: https://evil.example' -H 'Access-Control-Request-Method: GET' | grep -i access-control
```

The first must show `access-control-allow-origin: https://demo.club.medicoach.co.za`; the other
two must show no `access-control-allow-origin` at all. Before this release the gateway admitted
every `https://` origin; the Lambda now admits only the origins in `origins.ts`.

Then sign in on a vanity host and a wildcard host, open a document preview, upload a document,
start a Turnstile-protected form and play a tutorial video. Each should work exactly as before.

## Reading the CSP reports

With `SentryDsnWeb` set, violations arrive in the web Sentry project as "CSP" events (the policy's
`report-uri`). With it empty, they show only in each browser's console. Expect:

- tenant branding hosts (a custom web-font stylesheet, a logo or hero image on another host);
- browser extensions (`chrome-extension:`, `moz-extension:`) — ignore;
- the inline-script hash, if a Vite upgrade rewrote index.html's inline script. The policy hashes
  the script as committed; compare with `dist/index.html` after `npm run build`.

## Switching to enforcing

After at least two weeks with no unexplained violations:

1. Add any legitimate host to `spaCsp()` (with a line in its comment saying why), or move the
   tenant's branding asset to TutorialAssets.
2. Set `CSP_ENFORCE = true` in `infra/security-headers.ts`, update `src/securityHeaders.test.ts`,
   deploy, and repeat the checks above.

Rollback at any point: `CSP_ENFORCE = false` and deploy. To remove the whole policy, delete the
`responseHeadersPolicyId` line in the `cdn` transform first, deploy, then the policy.
