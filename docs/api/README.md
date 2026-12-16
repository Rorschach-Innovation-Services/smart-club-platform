# API reference

The API is one Hono app on Lambda behind the API Gateway `$default` route. Source:
`packages/api/src/index.ts`. All computation stays client-side; this layer is thin,
tenant-scoped CRUD (see [ADR 0004](../architecture/0004-thin-crud-client-side-compute.md)).

## Conventions

- **Base URL:** the `api` output from `sst deploy` (`VITE_API_URL` in the SPA).
- **Auth:** protected routes require `Authorization: Bearer <Cognito ID token>`. The token
  carries a `memberships` claim (`[{ tenantId, role, clubIds }]`) stamped by the
  PreTokenGeneration Lambda.
- **Tenant resolution:** the request tenant comes from the host (prod custom domains) or an
  `x-tenant` header (dev). The caller must have a membership for that tenant or the request
  is `403`. This is the tenant-isolation boundary.
- **Roles:** `admin` (whole tenant) or `rep` (only their `clubIds`). A third role,
  `operator`, gates the cross-tenant `/platform/*` routes (tenant registry, branding,
  flags, first admins) via the platform membership `{tenantId: '*'}` — see
  [ADR 0006](../architecture/0006-platform-operator-and-tenant-registry.md). Those routes
  are tenant-independent (`:slug` in the path, not the host) and outside the matrix below.
- **Concurrency:** club and series writes use optimistic concurrency on a `version` field.
  A stale write returns **`409`** with `{ "error": "… changed; refetch" }`; the client should
  refetch and retry.
- **Errors:** JSON `{ "error": "<message>" }` with status `400` / `401` / `403` / `404` /
  `409` / `500`.

## Resources

| File                               | Routes                                                                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [tenant.md](tenant.md)             | `GET /tenant`, `PUT /tenant/config`, `GET/PATCH /me`, `PUT /me/cell`                                                                                                                                    |
| [clubs.md](clubs.md)               | `GET /clubs`, `/clubs/:id` and sub-resources (incl. veterans squad selection)                                                                                                                           |
| [signup.md](signup.md)             | public `GET/POST /club-signup`, `/admin/club-signup-link`                                                                                                                                               |
| [series.md](series.md)             | `GET/POST /series`, `/series/:id`, duplicate                                                                                                                                                            |
| [registration.md](registration.md) | public `GET/POST /register/:clubId`; chair `POST /clubs/:id/players`, `/players/batch`, `/roster/parse`, `/roster/commit`                                                                               |
| [clearances.md](clearances.md)     | `/clubs/:id/clearances`, `/admin/clearances/*` (reject, reopen, override, reassign, remind), `DELETE /admin/players/:nk` (player erasure)                                                               |
| [users.md](users.md)               | `POST /admin/users` (invite)                                                                                                                                                                            |
| [result-posts.md](result-posts.md) | `GET /admin/result-posts` (weekend results posts), `POST …/downloads`, `GET …/alerts`, `POST …/handled`, `PUT …/edits`, `PUT /me/name`; `features.resultPosts`, `resultPosts.template`, league `points` |

## Authorization matrix

| Route group                                                                        | Public | Rep (own club) | Admin |
| ---------------------------------------------------------------------------------- | :----: | :------------: | :---: |
| `GET /tenant`, `/register/*`, `/club-signup`                                       |   ✓    |       ✓        |   ✓   |
| `GET/PATCH /me`, `PUT /me/cell`, `PUT /me/name` (own profile only)                 |   —    |       ✓        |   ✓   |
| `GET/PATCH /clubs/:id`, exco, docs, reg-link                                       |   —    |    own only    |   ✓   |
| `POST/GET/PATCH /clubs/:id/clearances`                                             |   —    |    own only    |   ✓   |
| `GET/POST /clubs/:id/players`, `/players/batch`, `/roster/parse`, `/roster/commit` |   —    |    own only    |   ✓   |
| `GET /clubs`, `/admin/club-signup-link`                                            |   —    |       —        |   ✓   |
| `GET /admin/clearances`, override, reassign, reject, reopen, remind                |   —    |       —        |   ✓   |
| `DELETE /admin/players/:nk` (tenant-wide player erasure)                           |   —    |       —        |   ✓   |
| `/clubs/:id/veterans-affiliates`, `/veterans-candidates`, `/veterans-requests/*`   |   —    |    own only    |   ✓   |
| `GET /admin/veterans-requests`, accept, decline                                    |   —    |       —        |   ✓   |
| all `/series` writes, `/tenant/config`, `/admin/users`                             |   —    |       —        |   ✓   |
| `/admin/result-posts*` (posts, downloads, alerts, handled, edits)                  |   —    |       —        |   ✓   |
