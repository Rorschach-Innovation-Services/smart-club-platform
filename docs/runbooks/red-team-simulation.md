# Red-team simulation (d6 playbook), dev only

`packages/api/scripts/red-team-sim.ts` replays the steps of the d6 authenticated-scraper attack
against the **dev** stage and prints a pass/fail table, one row per control. Run it after a
security PR reaches dev, to check that the control works on the deployed stage and not only in
the tests.

## Before you run it

**It refuses prod.** Any stage name containing `prod`, any `medicoach.co.za` host, and any host
that is not an `execute-api` URL or `localhost` are refused before a request is sent (exit 2).
There is no override.

**It creates nothing.** A person seeds every account and link it uses, through the product:

| Env                                                | What to seed                                                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `SIM_STAGE`, `SIM_API_URL`, `SIM_TENANT`           | `dev`, the dev API URL (`sst output`), the tenant slug                                                                                |
| `SIM_REP_TOKEN`, `SIM_REP_CLUB_ID`                 | a test club rep's Cognito ID token (sign in on dev, copy it from the network tab) and that rep's club                                 |
| `SIM_ADMIN_TOKEN`                                  | a test tenant admin's ID token                                                                                                        |
| `SIM_SIGNUP_TOKEN`, `SIM_PENDING_CLUB_ID`          | a club-signup link, and the club id of one signup filed with it through the form and **left pending** (neither approved nor rejected) |
| `SIM_TURNSTILE_TOKEN`                              | only if dev enforces Turnstile: a token from a solved challenge                                                                       |
| `SIM_EXPIRED_REG_TOKEN`, `SIM_EXPIRED_REG_CLUB_ID` | a player registration link whose `expiresAt` has passed, and its club                                                                 |
| `SIM_BURST`                                        | optional: the size of the throttle burst (default 320, at most 400)                                                                   |

The rep's club should have at least one player, and at least one outbound clearance that the
source club has not accepted yet. If it has none, rows 2 and 3 report MANUAL.

## What it checks

| Step | Control                       | PR  | Request                                                                                                                                  | Pass                                                                             |
| ---- | ----------------------------- | --- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 1    | Club signup goes pending      | #41 | `GET /admin/club-signups` (admin). If the queue exists, replay the pending signup's own values to `POST /club-signup`, then `GET /clubs` | the replay answers `status: 'pending'` and the club is not live                  |
| 2    | Roster list has no ID numbers | #42 | `GET /clubs/:id/players` (rep)                                                                                                           | no list row carries ID number, DOB, contacts, address, guardian or race          |
| 3    | Clearance oracle, no PII      | #42 | `GET /clubs/:id/clearances` (rep)                                                                                                        | no unaccepted outbound clearance names the player, their ID, team or source club |
| 4    | Per-user throttle             | #42 | a burst of `GET /me` (rep), in batches of 20                                                                                             | a 429 before the burst ends                                                      |
| 5    | Expired registration link     | #43 | `GET /register/:clubId?t=<expired>`                                                                                                      | 410 `link_expired`                                                               |

When a control's PR is not deployed, its row reports **SKIP** and names the PR. It does not
report FAIL. Exit code: 0 when no row fails, 1 when one does.

## Writes

Only counters the API keeps itself: the rep's per-minute request counter (step 4) and the signup
link's hourly and daily counters (step 1). Step 1 sends the stored signup's own values, so the API
treats it as the same person resubmitting. It answers from the stored row (`replayed: true`) and
writes no club and no login. On a stage without #41 that same POST would create a live club. So
the script POSTs only after it has seen the pending-signup queue.

The clearance oracle is checked by reading the rep's outbound list. The script never POSTs
`/clubs/:id/clearances`: a match there opens a real clearance in another club's queue.

Step 4 uses up the rep's request allowance for a minute. Do not run the script with a rep account
a person is using.

## Run

```sh
SIM_STAGE=dev SIM_API_URL=https://<id>.execute-api.af-south-1.amazonaws.com SIM_TENANT=<slug> \
SIM_REP_TOKEN=… SIM_REP_CLUB_ID=… SIM_ADMIN_TOKEN=… SIM_SIGNUP_TOKEN=… SIM_PENDING_CLUB_ID=… \
SIM_EXPIRED_REG_TOKEN=… SIM_EXPIRED_REG_CLUB_ID=… \
npx tsx packages/api/scripts/red-team-sim.ts
```

Tests (guard, judges, table, fake-API runs): `packages/api/test/red-team-sim.test.ts`.
