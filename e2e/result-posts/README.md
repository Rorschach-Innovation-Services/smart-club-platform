# Results posts e2e suite

```bash
npm run test:e2e:result-posts                      # every spec, chromium + webkit + mobile-390
npm run test:e2e:result-posts -- --project=webkit  # one browser
npm run test:e2e:result-posts -- c-failures        # one spec file
```

You need Playwright's browsers once: `npx playwright install chromium webkit`.

The command starts its own local stack (`npm run dev:local:demo`) on uncommon ports, so it can
run while another checkout's `npm run dev:local` holds the defaults (API :3333, vite :3201,
dynalite :4567):

| What           | Port | Move it with       |
| -------------- | ---- | ------------------ |
| API            | 3453 | `RP_E2E_API_PORT`  |
| vite (the SPA) | 3253 | `RP_E2E_WEB_PORT`  |
| dynalite       | 4597 | `RP_E2E_DDB_PORT`  |
| stub medicoach | 4859 | `RP_E2E_STUB_PORT` |

It starts the stack with the harness environment, plus the stub medicoach, and stops both when
it finishes. A stack already listening on those ports is reused, but only if it runs from this
checkout and was started with the same environment. Otherwise global setup stops with what to
do. To start one by hand (then the suite reuses it):

```bash
LOCAL_API_PORT=3453 LOCAL_DDB_PORT=4597 VITE_PORT=3253 \
WEB_ORIGIN_MAP='{"dolphins":"http://localhost:3253"}' \
MEDICOACH_SYNC_URL=http://127.0.0.1:4859 \
MEDICOACH_SYNC_SECRET=e2e-medicoach-sync-secret \
NOTIFY_CAPTURE_FILE=$PWD/test-results/rp-harness/notify.jsonl \
npm run dev:local:demo
```

`LOCAL_API_PORT`, `LOCAL_DDB_PORT` and `VITE_PORT` work for any local stack: the API and dynalite
read the first two (`packages/api/src/local/server.ts`), vite reads `VITE_PORT`, and when
`LOCAL_API_PORT` is set without `VITE_API_URL` the SPA is pointed at that API. The root suite
(`npm run test:e2e`) reads the same three (`e2e/helpers.ts`), plus `E2E_STUB_PORT` for its stub
medicoach (default 4799), so it too can run beside another stack:

```bash
LOCAL_API_PORT=3463 LOCAL_DDB_PORT=4607 VITE_PORT=3263 E2E_STUB_PORT=4809 npm run test:e2e
```

The API server has no watch mode, so restart it after changing anything under `packages/api`.

## Specs

| File                          | Area                                                                                                                                                                                                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `a-alert-loop.spec.ts`        | Download, then a medicoach correction, then the alert: in-app, email and WhatsApp; quiet hours, throttle, the cron's re-check, "Final"                                                                                                                                |
| `b-confirmation.spec.ts`      | Review result, then Confirm, then back; a confirmation alerts a downloaded weekend                                                                                                                                                                                    |
| `c-failures.spec.ts`          | API 500 or timeout, medicoach 502 or 409, broken image, download record failing, feature off, club rep, no template, bad cell                                                                                                                                         |
| `d-data-edges.spec.ts`        | Empty weekend, no result, abandoned, awaiting, TBC, name mismatch, knockout, "Other", BP column, hidden slides, edits kept, long names                                                                                                                                |
| `e-csa-import.spec.ts`        | The real CSA import script: dry run, `--confirm`, re-run, a correction after a download, `--overwrite-results`                                                                                                                                                        |
| `f-shared-edits.spec.ts`      | Two admins sharing slide edits ("Last edited by"), a 409 when both edit one slide, the display name in the banner and the "Hi Alex" greeting, an operator who downloaded being alerted, a confirmation whose inline check runs out of time (the cron sends the alert) |
| `g-page-tools.spec.ts`        | The grouped checklist, a hidden slide that changed (note, Show) and the gold alert dot, the caption (copy, length, no union name twice), the feed preview, a request timeout, Refresh from Medicoach, a full ZIP on a phone (Chromium 390 px and WebKit as an iPhone) |
| `h-operator.spec.ts`          | The operator card: switch on with a template, a league's points (comma ratio) and category, the save body, then the admin page                                                                                                                                        |
| `i-result-correction.spec.ts` | A result correction (contract §9) after a download: the Correct result dialog, the sync bringing it back, the posts marked changed and the alert sent (Chromium only)                                                                                                 |

Tests tagged `@api` only drive the API (they never open a page), so they run once, on
`chromium`: the `webkit` and `mobile-390` projects skip them. Each spec
resets its own state, and files run one at a time (`workers: 1`) because they share one
stack.

## The harness

Nothing below can run in a deployed stage. Every override (the capture, the clock, the
template status and the confirmation wait) is held in `packages/api/src/local-harness.ts`,
which refuses to switch anything on unless `STAGE=local` and `LOCAL_AUTH=1` are set and the
process is not a Lambda. In the API's source, only `packages/api/src/local/server.ts` and its
`local/e2e-hooks.ts` routes call those setters (the integration tests call them too, passing a
local environment), and `packages/api/test/local-harness.test.ts` checks both of those things.

- **Stub medicoach** (`e2e/support/medicoach-stub.ts`): serves the real sync contract (the
  changes feed, the scorecard for each match, live), checks every request's HMAC signature,
  and answers 401 when a signature is bad. Tests drive it through `/__stub/*`: publish or
  clear a result, set or remove a scorecard, answer with an HTTP status, add a delay, or set
  the page size. The API reaches it through the real `MEDICOACH_SYNC_URL` and
  `MEDICOACH_SYNC_SECRET` and the real puller.
- **Notification capture**: with `NOTIFY_CAPTURE_FILE` set, `local/server.ts` turns on capture.
  The SES email path (`sendSesEmail`) and the WhatsApp template path (`sendTemplate`) then
  write JSON lines to that file instead of sending. Other emails that call SES inline are not
  captured, and the results-posts notices don't use them.
- **API hooks** (`/__e2e/*`, in `packages/api/src/local/e2e-hooks.ts`):
  - `clock`: pins the time used by the results-posts page and watch;
  - `template-status`: pretends the WhatsApp template is registered;
  - `result-posts/reset`: re-seeds the demo weekend (`?premier=pending` leaves out the
    CSA-imported Premier rows);
  - `result-posts/watch`: reads the download watch;
  - `medicoach-cron`: runs the real 15-minute cron once;
  - `result-posts/confirm-wait`: how long a result confirmation waits for its inline change
    check (`{ "ms": 0 }` hands every check to the next cron run; `null` puts back the 3 s).

  The reset also clears every weekend's shared slide edits and the dev admin's display name,
  and gives the dev operator a profile with only the platform membership, as a deployed
  operator has.

## What is not tested here

- Real SES, Meta WhatsApp and medicoach. The stub follows the contract in
  `packages/api/src/medicoach-sync-contract.ts`, not medicoach's own server. Run
  `docs/runbooks/result-posts-dev-stage-check.md` on the dev stage.
- EventBridge firing the cron. The suite calls the same `runAllTenants` directly.
- Cognito sign-in. The suite uses the local dev identities.
- The CSA import's own clock. The script holds a Premier result with no captain's report until
  18:00 SAST on the Monday after the weekend, and reads the real clock to decide. The import
  spec runs it under a test-only preload (`e2e/support/clock-offset.mjs`) that moves its clock
  to the API's pinned results-posts clock (the Tuesday after the weekend, 10:00 SAST), so the
  spec runs the same on any day. The hold itself is covered by the script's unit tests.
