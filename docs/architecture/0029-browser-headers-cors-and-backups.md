# ADR 0029 — Browser security headers, explicit API CORS, dev-path refusals, backups

**Status:** Proposed (December 2026). Built on `feat/security-phase6-headers` (security plan
Tasks 6.2 and 7.2), stacked on `feat/security-phase4-links` (ADR 0028). Not yet reviewed or
deployed.

## Context

Canvas-class attacks (a stolen session, an injected script, a framed page) and extortion-style
attacks (a wiped table, a deleted bucket) both found gaps here:

- The SPA's CloudFront distribution sent no security headers at all: no HSTS, no CSP, no
  `nosniff`, and any site could frame it.
- The API Gateway ran SST's default CORS: every origin, every header, every method. Because API
  Gateway replaces the Lambda's CORS headers when it has a CORS config, the careful origin list in
  `packages/api/src/origins.ts` never reached a browser in AWS.
- Two dev-only trust paths depended on configuration being right: `LOCAL_AUTH=1` (an unsigned
  `x-dev-auth` identity, plus fixed public link secrets in `env.ts`) and the `x-tenant` header
  (ignored only when `STAGE === 'prod'`, so a Lambda that lost its STAGE would trust it).
- The table had PITR but no deletion protection; the Uploads bucket (ID documents, compliance
  documents) had no versioning, so an overwrite or delete was final; there was no backup outside
  the table itself.
- Prod data snapshots written by import scripts sat in `packages/api/` on a laptop, and some
  file names escaped the per-script gitignore patterns.

## Decision

### SPA headers: one CloudFront response-headers policy (`infra/security-headers.ts`)

- **HSTS** `max-age=31536000`, no `includeSubDomains`, no `preload` (owner decision below).
- **`X-Content-Type-Options: nosniff`**, **`Referrer-Policy: strict-origin-when-cross-origin`**
  (the `/r/` page still sets `no-referrer` itself).
- **Framing: `X-Frame-Options: SAMEORIGIN`, enforced now**, and `frame-ancestors 'self'` in the
  CSP. Not `DENY`/`'none'` as first planned: demo mode previews the bundled
  `/sample-document.pdf` in a same-origin `<iframe>`, which `DENY` would blank. No other site can
  frame the SPA.
- **CSP, REPORT-ONLY** (`Content-Security-Policy-Report-Only`, `CSP_ENFORCE = false`). The list
  was built from the code, not from traffic, so it cannot be proven complete: tenant branding takes
  free-form URLs (web-font stylesheet, logo, favicon, hero image), and index.html's one inline
  script is allowed by hash, which a Vite change could alter. Reports go to the web Sentry project
  (`report-uri` derived from `SentryDsnWeb`; none while the DSN is empty).

  Origins: `'self'`; the API hosts (prod: each enabled vanity `apiHost` + `api.club.medicoach.co.za`;
  other stages: `*.execute-api.af-south-1.amazonaws.com`); `cognito-idp.af-south-1.amazonaws.com`;
  the `Uploads` and `TutorialAssets` buckets' own hosts, `<bucket>.s3.af-south-1.amazonaws.com`,
  resolved from the bucket names at deploy (presigned PUT/POST/GET, previews, tutorial videos,
  logos; never a region wildcard, which would let an injected script send data to any bucket in
  the region); `*.ingest.de.sentry.io`; `challenges.cloudflare.com` (Turnstile script, frame and
  calls); `fonts.googleapis.com` / `fonts.gstatic.com`; `nominatim.openstreetmap.org` and the
  map tiles `*.tile.openstreetmap.org` (the club page's Leaflet map; the host is templated as
  `{s}.tile…`, which is how the first list missed it); `data:` and `blob:` where exports and
  previews need them.
  `script-src` has no `'unsafe-inline'` or `'unsafe-eval'`; `style-src` keeps `'unsafe-inline'`
  (React style props, runtime theme variables). `object-src 'none'`, `base-uri 'self'`,
  `form-action 'self'`.

### API CORS: gateway CORS off, the Lambda is the single source

- **Owner decision (Dec 2026, decision 3 below): gateway CORS is OFF** (`cors: API_GATEWAY_CORS`,
  i.e. `false`, in `sst.config.ts`; `infra/security-headers.ts`). The first version of this ADR
  set an explicit gateway config (`https://*` on prod, because HTTP API CORS accepts exact
  origins, `*`, `https://*` or `http://*` and nothing in between, so it cannot express
  `https://*.club.medicoach.co.za`). With it off, every request, preflights included, reaches the
  Lambda, and the Hono CORS middleware (`origins.ts`) answers alone: the enumerated vanity
  origins and the exact wildcard club suffix.
- Before removing the gateway config, the Lambda's preflight answer was checked for EVERY route:
  `packages/api/test/cors-preflight.int.test.ts` sends an OPTIONS for each registered route and
  method and requires 204, the trusted origin echoed, the method and the three SPA headers
  allowed, an untrusted origin never echoed, and no auth middleware reached. The CORS middleware
  is the first `app.use`, so a preflight never meets `authenticate`.
- Trade-offs accepted: each preflight is a Lambda run (the browser caches it an hour), and an
  error API Gateway makes itself (429 throttle, 503, 504) carries no CORS header, so the SPA sees
  a network error instead of the status for those.
- `originAllowed()` in `origins.ts` drops localhost and `*.cloudfront.net` when `STAGE=prod`, and
  the Hono CORS middleware stops advertising `x-dev-auth` there. That is the Lambda's own answer
  for any path the gateway does not intercept, and the ground truth if the owner turns gateway CORS
  off (below).
- The API takes a bearer token, never a cookie. CORS is not what protects its data.

### Dev-only paths refuse to start on prod (`packages/api/src/runtime-guard.ts`)

- Any non-empty `LOCAL_AUTH` throws at module load when `STAGE=prod`, or the SST stage is prod
  (`sstStage()`: `SST_STAGE`, else the stage inside `SST_RESOURCE_App`, which is what
  `sst shell --stage prod` hands a child that does not export `SST_STAGE`), or on any Lambda. It runs in `env.ts` (every API, cron and script process) and in `index.ts`.
- The API Lambda also throws at load when `STAGE` is empty, and `x-tenant` is honoured only when
  STAGE names a non-prod stage (or, off Lambda, is unset — tests and the offline stack).
- `authenticate` repeats the prod check per request as a second lock.
- A refused start is a Lambda init error: every request to that function fails, which is the
  point. It is not automatically caught at deploy: there is no deploy smoke check, so check by hand
  after every deploy (`curl` any API route and expect a non-5xx; the header runbook's checks do
  this). The alarms are partial: `ApiLambdaErrorRate` fires only above 20 invocations in 5
  minutes, a gateway 5xx alarm comes with the phase 0 review fixes (#40), the cron Lambdas have no
  error alarm, and no alarm email is sent unless `ALARM_EMAIL` was set at deploy. So a guard trip
  on a quiet night or on a cron can go unnoticed until someone reports it. Nothing deployed today
  sets `LOCAL_AUTH`, and every API Lambda sets STAGE.

### Backups and deletion (Task 7.2)

- `Data` table: `deletionProtection` on prod (off elsewhere so `deploy:remove` works). PITR was
  already on.
- `Uploads` bucket: versioning on every stage. The single lifecycle configuration now also
  expires noncurrent versions after 30 days (1 day under `scouting-pending/`) and removes expired
  delete markers.
- **AWS Backup, prod only:** a vault `smart-club-prod`, a daily plan at 01:00 UTC kept 35 days,
  covering the table and the Uploads bucket. **Owner decision (Dec 2026, decision 4):** a Vault
  Lock in **governance** mode, min = max = 35 days (`BACKUP_VAULT_LOCK`, `infra/backups.ts`;
  `changeableForDays` never set, pinned by `src/backups.test.ts`), and a **cross-account copy**
  of each recovery point to the dedicated backup account Medicoach shares (vault
  `smartclub-prod-copy`, 35 days). `BACKUP_ACCOUNT_ID` is a code constant holding the
  placeholder `SET-ME-BACKUP-ACCOUNT-ID` until the owner creates the account: until then the
  copy is a no-op and every prod synth warns. Owner steps: `docs/runbooks/backups-and-recovery.md`.
- `.gitignore` now ignores every `packages/api/*.json` except the package and tsconfig files,
  every spreadsheet there, and root `*-backup-*.json` / `*.xlsx`. Three prod snapshots on the
  owner's laptop had escaped the per-script patterns.

## Consequences

- **Users on prod:** no visible change is intended. HSTS pins browsers to HTTPS for a year (the
  site is already HTTPS-only). Report-only CSP blocks nothing; violations land in Sentry. Framing by
  another site stops working (nothing legitimate does it). A browser calling the API from a plain
  `http://` origin now fails preflight at the gateway; no prod page is served over http.
- **Erasure (POPIA):** a deleted ID or compliance document now survives as a noncurrent version
  for up to 30 days. AWS Backup for S3 copies the bucket's versions, noncurrent ones included
  (not verified on this account; assume it does), so the daily recovery point taken on day 29
  still holds the erased document and keeps it 35 more days: the real bound is **about 65 days**
  after erasure, not 35. **Owner decision (Dec 2026, decision 5):** person erasure
  (`erasePlayerData`) now also lists every version of the person's document keys and certificate
  prefixes (`ListObjectVersions`) and deletes each version and delete marker by version id
  (`packages/api/src/upload-versions.ts`), so the bucket no longer holds the erased person's
  documents for 30 days; a failure is counted (`UploadVersionPurgeFailed`, alarmed) and the
  30-day rule remains the backstop. Tenant erasure (`eraseTenantData`) does the same for every
  prefix it purges (`<tenant>/`, `staging/<tenant>/`, the Scouting prefixes and the
  fixture-amendment backups), strictly: a failed purge keeps the rows and the erasure fence, and
  the final leftovers check counts old versions and delete markers too, so the fence lifts only
  once none remain. The AWS Backup recovery points (and their cross-account
  copies) taken before the erasure still hold them for up to 35 days: under the governance lock
  they are deleted early only by removing the lock (break-glass, pages).
- **Cost:** a few cents a month for noncurrent versions; AWS Backup charges for DynamoDB and S3
  backup storage (small data set) and per-object S3 backup requests.
- **Quota:** the policy uses one of the account's custom CloudFront response-headers policies
  (default quota 20, shared with Medicoach).

## Owner decisions

1. **CSP enforce date.** After at least two weeks of reports with no unexplained violations,
   flip `CSP_ENFORCE`. Before that, decide whether tenant branding URLs are restricted to
   TutorialAssets (and Google Fonts), or each tenant's hosts get added.
2. **HSTS `includeSubDomains` / `preload`.** Safe for today's hosts (all under medicoach.co.za),
   but a future vanity host on a client's own apex would push HSTS onto the client's other
   subdomains.
3. **Gateway CORS off: DECIDED (Dec 2026), applied.** `cors: false`; the Lambda's `origins.ts`
   answers alone (see "API CORS" above for the per-route preflight check and the trade-offs).
4. **Backups: DECIDED (Dec 2026), applied.** Retention 35 days; Vault Lock in **governance** mode,
   35/35 days (a compliance-mode lock cannot be undone even by root and would hold erased
   people's data for the full retention; governance can be lifted by a privileged role, which
   pages); a cross-account copy to the **same** dedicated backup account as Medicoach (account id
   a placeholder until the owner creates it); re-erase-on-restore stays the restore procedure.
   A move to compliance mode needs an erasure-ledger replay first.
5. **Versions on erasure: DECIDED (Dec 2026), applied.** Person erasure deletes every old
   version and delete marker of the erased person's documents (`upload-versions.ts`); tenant
   erasure deletes every old version and delete marker under the tenant's prefixes, and does not
   report done until none remain. Only the locked AWS Backup recovery points outlive an erasure,
   for their 35-day retention.
6. **Turnstile when Cloudflare is unreachable: DECIDED (Dec 2026), applied.** Fail OPEN with an
   alarm (`TurnstileFailedOpen`, 1 in 5 minutes) on a network error, the 5 s timeout or an HTTP
   5xx; a token Cloudflare failed is still refused (`packages/api/src/turnstile.ts`).
7. **Admin and operator MFA:** see `docs/architecture/admin-mfa-design-note.md`.

## Deploy order

API and SPA deploy together (one `sst deploy`). Before it: check the CloudFront response-headers
policy count, the AWS Backup S3/DynamoDB opt-in for af-south-1, and run `sst diff --stage prod`
(it should show the policy, the distribution's behaviour, the gateway CORS removal, the table
setting, the bucket versioning + lifecycle, the Backup vault, its governance lock (35/35), role
(four policy attachments), plan (no copy action while `BACKUP_ACCOUNT_ID` is the placeholder) and
selection, and the new alarms (`TurnstileFailedOpen`, `UploadVersionPurgeFailed`), nothing else). After it: the
checks in `docs/runbooks/spa-security-headers.md` and `docs/runbooks/backups-and-recovery.md`.
