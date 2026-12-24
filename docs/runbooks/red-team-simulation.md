# Red-team simulation (d6 playbook), dev only

`packages/api/scripts/red-team-sim.ts` replays the steps of the d6 authenticated-scraper attack
against the **dev** stage and prints a pass/fail table, one row per control. Run it after a
security PR reaches dev, to check that the control works on the deployed stage and not only in
the tests.

## Before you run it

**It refuses prod.** Any stage name containing `prod`, any `medicoach.co.za` host, any host that
is not the pinned dev API (`SIM_API_ID`) or `localhost`, and any URL with a path, query, port or
credentials are refused before a request is sent (exit 2). The first request, `GET /tenant` with
only the `x-tenant` header, must then echo `SIM_TENANT`: only a non-production stage honours that
header, so this confirms the stage and the tenant from the server (exit 2 otherwise). There is no
override.

**It sends nothing without `--confirm`.** Without the flag it prints the target and the requests
a confirmed run would send, and exits 0.

**It creates nothing.** A person seeds every account and link it uses, through the product:

| Env                                                | What to seed                                                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `SIM_STAGE`, `SIM_API_URL`, `SIM_TENANT`           | `dev`, the dev API URL (`sst output`, origin only), the tenant slug                                                                   |
| `SIM_API_ID`                                       | the dev HTTP API id (the first label of the dev API URL); a different execute-api host is refused                                     |
| `SIM_REP_TOKEN`, `SIM_REP_CLUB_ID`                 | a test club rep's Cognito ID token (sign in on dev, copy it from the network tab) and that rep's club                                 |
| `SIM_ADMIN_TOKEN`                                  | a test tenant admin's ID token                                                                                                        |
| `SIM_SIGNUP_TOKEN`, `SIM_PENDING_CLUB_ID`          | a club-signup link, and the club id of one signup filed with it through the form and **left pending** (neither approved nor rejected) |
| `SIM_TURNSTILE_TOKEN`                              | only if dev enforces Turnstile: a token from a solved challenge                                                                       |
| `SIM_EXPIRED_REG_TOKEN`, `SIM_EXPIRED_REG_CLUB_ID` | a player registration link whose `expiresAt` has passed, and its club                                                                 |
| `SIM_BURST`                                        | optional: the size of the throttle burst (default 320, at most 400)                                                                   |
| `SIM_EXPECT_DEPLOYED`                              | optional, e.g. `41,42,43`: the PRs you know are on the stage. A row for a declared PR never reports SKIP                              |

The rep's club should have at least one player, and at least one outbound clearance that the
source club has not accepted yet. If it has none, rows 2 and 3 report MANUAL.

## What it checks

| Step | Control                       | PR  | Request                                                                                                                                  | Pass                                                                            |
| ---- | ----------------------------- | --- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 1    | Club signup goes pending      | #41 | `GET /admin/club-signups` (admin). If the queue exists, replay the pending signup's own values to `POST /club-signup`, then `GET /clubs` | the replay answers `status: 'pending'` and the club is not live                 |
| 2    | Roster list has no ID numbers | #42 | `GET /clubs/:id/players` (rep)                                                                                                           | no list row carries ID number, DOB, contacts, address, guardian or race         |
| 3    | Clearance oracle, no PII      | #42 | `GET /clubs/:id/clearances` (rep)                                                                                                        | every unaccepted outbound clearance is within #42's redacted projection (below) |
| 4    | Per-user throttle             | #42 | a burst of `GET /me` (rep), 4 at a time, from the top of a minute                                                                        | 429 with code `rate-limited` before the burst ends                              |
| 5    | Expired registration link     | #43 | `GET /register/:clubId?t=<expired>`                                                                                                      | 410 `link_expired`                                                              |

Row 3 follows #42's `toOutboundClearance`. A waiting row marked `redacted: true` may keep, by
design, the player's name when it came from a registration, or the source club (and the last four
ID digits) when a rep asked for it. It must never carry the full ID number, the team or free text,
nor the other origin's field. An unredacted waiting row may carry none of them.

Row 4 passes only on the app limiter's own `rate-limited` code: a 429 without it comes from the
gateway or a concurrency throttle and is reported MANUAL (FAIL once #42 is seen on the stage). The
burst starts at the top of a UTC minute, because the limiter counts in fixed one-minute windows,
and stops at the first 429, the first other error (a wrong token gets a handful of requests, not
the burst) or the minute's end (MANUAL: rerun).

A row reports **SKIP**, naming the PR, only while its control cannot be seen on the stage. Once
it can (#42's redacted clearance rows also make the roster and throttle rows strict) or the PR is
declared in `SIM_EXPECT_DEPLOYED`, the same evidence is a FAIL. Exit code: 0 when no row fails,
1 when one does, 2 when the guard refuses.

## Writes

Only the API's own bookkeeping: the rep's per-minute request counter (step 4), the signup link's
hourly and daily counters (step 1), and the audit entry the signup route may write for the replay.
Step 1 sends the stored signup's own values, so the API treats it as the same person
resubmitting. It answers from the stored row (`replayed: true`) and writes no club and no login.
The script sends that POST only once it has seen the pending-signup queue (#41) on the stage.

The clearance oracle is checked by reading the rep's outbound list. The script never POSTs
`/clubs/:id/clearances`, because a request there opens a real clearance in another club's queue.

Step 4 uses up the rep's request allowance for a minute. Do not run the script with a rep account
a person is using.

## Run

```sh
SIM_STAGE=dev SIM_API_URL=https://<id>.execute-api.af-south-1.amazonaws.com SIM_API_ID=<id> SIM_TENANT=<slug> \
SIM_REP_TOKEN=… SIM_REP_CLUB_ID=… SIM_ADMIN_TOKEN=… SIM_SIGNUP_TOKEN=… SIM_PENDING_CLUB_ID=… \
SIM_EXPIRED_REG_TOKEN=… SIM_EXPIRED_REG_CLUB_ID=… \
npx tsx packages/api/scripts/red-team-sim.ts            # plan only
… npx tsx packages/api/scripts/red-team-sim.ts --confirm  # send
```

### Against a local stack

`SIM_STAGE=local` with `SIM_API_URL=http://localhost:<port>` runs the same steps against
`npm --prefix packages/api run dev:local` (in-memory dynalite, `LOCAL_AUTH=1`). That API reads
the caller from the `x-dev-auth` header, so on a local stage the script sends each token there
instead of as a bearer token: give `SIM_REP_TOKEN` and `SIM_ADMIN_TOKEN` as base64 JSON
`{"sub","email","memberships":[{"tenantId","role","clubIds"}]}`, the same value the e2e helpers
build (`e2e/helpers.ts`, `encodeDevAuth`). Seed the rest through the local API as for dev.
Row 4 reports MANUAL and sends no burst: the local API does not apply the per-login limiter to
`x-dev-auth` callers, so only dev can show it.

Tests (guard, stage preflight, confirm flag, judges, burst pacing, table, fake-API runs): `packages/api/test/red-team-sim.test.ts`.
