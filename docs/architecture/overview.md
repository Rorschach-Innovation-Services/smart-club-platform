# Architecture overview

The Smart Club Platform is a multi-tenant SaaS for cricket unions (tenants) to run club
affiliation, compliance, the Club Quality Index (CQI), and fixtures for a season. Each union
gets its own branded site on its own subdomain; all unions share one backend.

It started as a per-union front-end prototype (Dolphins, then a Lions fork). The forks were
identical apart from branding and seed data, so the platform converges them into **one
codebase with per-tenant configuration** rather than maintaining N copies.

## System shape

```mermaid
flowchart TB
    subgraph Browser
        SPA["React SPA (Vite, JSX)<br/>TanStack Query + aws-amplify"]
    end

    subgraph Edge["CloudFront (global edge)"]
        CF["Static assets (S3 origin)<br/>neutral default theme"]
    end

    subgraph AWS["AWS · af-south-1"]
        APIGW["API Gateway (HTTP API)<br/>one $default route, no authorizer,<br/>default-route throttle"]
        L["Lambda · Hono router<br/>JWT verify (aws-jwt-verify)<br/>tenant-isolation middleware"]
        DDB[("DynamoDB<br/>single table, tenant-scoped keys")]
        S3[("S3 · compliance PDFs + logos")]
        COG["Cognito User Pool<br/>passwordless email OTP<br/>PreTokenGeneration → memberships claim"]
    end

    SPA -->|"static load"| CF
    SPA -->|"authed API calls (JWT)"| APIGW
    APIGW --> L
    L --> DDB
    L -->|"presigned PUT"| S3
    SPA -->|"OTP sign-in"| COG
    L -.->|"verify JWT (JWKS)"| COG
```

API Gateway does **not** authenticate requests. It forwards every request on one `$default`
route to the API Lambda, which verifies the Cognito ID token itself (`aws-jwt-verify` in
`packages/api/src/auth.ts`) so public routes (`/tenant`, `/register`, the link pages) and
signed-in routes share one catch-all route. There is no API Gateway JWT authorizer.

Requests are limited in three layers (security plan Phase 2, Task 2.2):

- **Gateway.** A default-route throttle of 50 requests a second with a burst of 100 covers every
  request. Over it, API Gateway answers 429 without running the Lambda. The API Lambda also has
  reserved concurrency (50 on prod, 10 on other stages), so a flood cannot take the AWS account's
  shared pool. The numbers are constants at the top of the API section of `sst.config.ts`.
- **Per user.** Every signed-in request counts against its Cognito `sub`: at most 300 a minute
  (`packages/api/src/user-rate-limit.ts`, one conditional DynamoDB write per request). Clearance
  requests and admin roster exports also have a per-person daily cap.
- **Per route.** The public registration, signup and upload routes keep their own counters (429).

The read-breadth meter (`packages/api/src/read-breadth.ts`) counts how many players each
signed-in person has been shown over 1 hour, 24 hours and 7 days. It runs in shadow mode (metric
and log line only) unless its stored config row says `enforce`. See
[security-read-breadth.md](../guides/security-read-breadth.md).

The access log records `$context.routeKey` (always `$default`), never the raw path, so link
tokens in paths and `?t=` stay out of CloudWatch. The API Lambda writes its own `request` line
per request instead (`packages/api/src/request-log.ts`): the Hono route pattern, the path params
that are plain record ids (never a token or a natural key), the status and the caller's Cognito
sub, joined to the gateway line by `requestId`.

## Key properties

- **Tenant isolation** is logical: one DynamoDB table, every item keyed under `TENANT#<t>#…`.
  Middleware derives the tenant from the authenticated request host (locked to custom domains)
  and the user's `memberships` claim, and rejects any cross-tenant access. See
  [data-model.md](data-model.md).
- **Branding is runtime configuration.** The SPA ships a neutral default theme
  (`index.html`) and applies the tenant's colors, copy, logo, favicon and hero image from
  the public `GET /tenant` payload at load. Tenants live in a DynamoDB registry managed
  from the operator portal (`/platform`) — see
  [ADR 0006](0006-platform-operator-and-tenant-registry.md). (ADR 0002's edge-resolved
  branding was never built.)
- **The API is a thin, tenant-scoped CRUD layer.** All dashboards, leaderboards, travel-cost,
  round-robin scheduling, and CQI scoring are computed in the browser from the full per-tenant
  `clubs[]`/`series[]` payloads. See [ADR 0004](0004-thin-crud-client-side-compute.md).
- **Region:** everything runs in `af-south-1` (Cape Town) for South African data residency
  (POPIA). CloudFront is the only global component (static assets).

## Decision records

| ADR                                                        | Decision                                                |
| ---------------------------------------------------------- | ------------------------------------------------------- |
| [0001](0001-aws-native-dynamodb.md)                        | AWS-native backend on DynamoDB (not Supabase/Firebase)  |
| [0002](0002-single-tenant-saas-vs-isolated-stacks.md)      | One shared multi-tenant stack (not per-union stacks)    |
| [0003](0003-cognito-passwordless-memberships.md)           | Cognito passwordless OTP + `memberships[]` claim        |
| [0004](0004-thin-crud-client-side-compute.md)              | Thin CRUD API, computation stays client-side            |
| [0005](0005-frozen-catalogues-v1.md)                       | Districts/leagues/CQI frozen shared defaults in v1      |
| [0006](0006-platform-operator-and-tenant-registry.md)      | Platform operator role, tenant registry, `/platform`    |
| [0007](0007-wildcard-subdomains-shared-api-host.md)        | Wildcard subdomains on one shared API host              |
| [0008](0008-configurable-league-structures.md)             | Configurable league structures as stage pipelines       |
| [0009](0009-per-tenant-required-docs.md)                   | Per-tenant compliance-doc catalogue                     |
| [0010](0010-self-serve-onboarding.md)                      | Self-serve client onboarding suite (operator portal)    |
| [0011](0011-progressive-fixture-release.md)                | Progressive fixture release (withhold venues/times)     |
| [0012](0012-clearance-reject-cancels-the-move.md)          | Clearance reject cancels the move, reversible reopen    |
| [0013](0013-veterans-squad-selection.md)                   | Veterans squad selection by request and confirm         |
| [0014](0014-seasons-one-vocabulary-one-path-one-engine.md) | Seasons: one vocabulary, one path, one engine           |
| [0015](0015-fixture-postponement-negotiation.md)           | Fixture postponement by negotiation between clubs       |
| [0016](0016-medicoach-fixture-sync.md)                     | Medicoach fixture sync: pull, each side owns its fields |
| [0017](0017-transfer-windows-and-auto-reject.md)           | Transfer windows; registrations outside auto-reject     |
| [0018](0018-named-knockout-placeholders.md)                | Named knockout placeholders (`tbd:`) and Set team       |
| [0019](0019-medicoach-player-sync.md)                      | Medicoach player sync: push desired roster per person   |
| [0020](0020-match-centre-connection-console.md)            | Match Centre connection console                         |
| [0021](0021-match-week-office.md)                          | Match-week office: officials, confirmation, ground use  |
| [0022](0022-leagues-and-tournaments.md)                    | Leagues & tournaments: create, draw, table, knockout    |

For the data layout and access patterns, see [data-model.md](data-model.md).
