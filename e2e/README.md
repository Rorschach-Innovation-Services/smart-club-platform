# Browser E2E (Playwright)

The specs in this folder (`*.e2e.ts`) drive the real vite app against the real local API
(dynalite in-memory DB, demo seed). No mocks. They share one database, so they run serially.

## Running

| Command                                     | What it does                                                                                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run test:e2e`                          | Whole suite on the default ports (web :3201, API :3333). Reuses a demo stack already running from this checkout, otherwise boots `npm run dev:local:demo`.                            |
| `npm run test:e2e -- e2e/<name>.e2e.ts`     | One spec on the default ports.                                                                                                                                                        |
| `npm run test:e2e:scouting`                 | The two operator-scouting specs (`operator-scouting.e2e.ts`, `operator-scouting-edge.e2e.ts`) by explicit path.                                                                       |
| `npm run test:e2e:alt`                      | Whole suite on an isolated stack (web :3301, API :3433, dynalite :4767, stub medicoach :4899), so it can run while another stack holds the default ports. Always boots its own stack. |
| `npm run test:e2e:alt -- e2e/<name>.e2e.ts` | One spec on the isolated stack.                                                                                                                                                       |

`test:e2e:alt` sets `NODE_OPTIONS="--import <repo>/e2e/support/port-remap.mjs"`, a test-only
preload that remaps the fixed ports in every Node process (runner, workers, API, vite).
`playwright.altports.config.ts` refuses to run without it, so don't call
`playwright test -c playwright.altports.config.ts` directly.

## Local-auth env

The specs sign in through the dev "sign in as" flow, so the web server must run with
`VITE_LOCAL_AUTH=1`, `VITE_API_URL` pointing at the local API and `VITE_DEFAULT_TENANT=dolphins`.
Those normally live in the gitignored `.env.development.local`, which a fresh checkout or
worktree doesn't have. Both Playwright configs fill them in as defaults for the web server they
start: anything you set in your shell or a `.env*` file still wins. The one exception is the
isolated stack, which always forces `VITE_API_URL=http://localhost:3433` because the browser
isn't remapped by the preload.

These defaults only apply to a stack Playwright starts. A stack you started yourself (and the
default config reuses) keeps whatever env it was started with.

## Gotcha: spec filters match the full path

Playwright treats each positional argument as a regular expression matched against the spec's
absolute path, not just its file name. If the checkout path contains the filter text, every spec
matches. For example, in a worktree at `.claude/worktrees/operator-scouting/`,
`npm run test:e2e -- operator-scouting` runs the whole suite.

Pass a path that includes the folder instead (`e2e/operator-scouting.e2e.ts`), or use a named
script such as `npm run test:e2e:scouting`.
