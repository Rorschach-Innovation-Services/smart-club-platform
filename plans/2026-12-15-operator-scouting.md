# Operator Scouting & Talent ID — per-client, real data only

> **Status:** COMPLETED · repo `smart-club-platform`, new branch `feat/operator-scouting` off `main`
> (step 0: copy this file to `smart-club-platform/plans/2026-12-15-operator-scouting.md`)

## Context

`lions-scouting` is the platform's Scouting tab running on its own: four areas (Player scouting,
Schools, Professional team, Pathways), ~36k lines, all analytics computed in the browser. Its data
is baked in at build time from a git-ignored folder (`src/scouting-local/`, empty on this machine)
and otherwise it shows **invented sample data**. The same code sits on the platform's unmerged branch
`origin/feature/pathways` (byte-identical bar Prettier wrapping), wired as a **union-admin** tab with a
**platform-wide** match library (`TENANT#*#PROMATCH`) every union's admins can read.

Goal: the same scope inside the **operator portal**, one client at a time
(`/platform/tenants/:slug/scouting`), **operators only**, built from **that client's own data**, never
sample data, and every screen saying whose data it is and where it came from.

### Decisions (user)

- **Data: both.** (1) Derived from the client's platform data: synced Medicoach/CSA scorecards
  (`FIXSCORECARD#`), results (`FIXRESULT#`), series/fixtures, clubs, register, clearances.
  (2) Operator uploads per client: franchise **Scorecard + Ball-by-Ball CSVs**, union **results CSV**,
  **WebSports CSV**.
- **Left out for now:** hand-authored `ScoutPool` reports, hand-written `ScoutingEvent`s, `journeys*`.
- **Per-client switch:** `scouting` feature flag, default off.

### Not doing

Merging `origin/feature/pathways` (main has 271 commits of drift; its storage model and admin tab
contradict the requirement) — only its pure analytics/view files are taken. No `/admin/*` scouting
routes, no platform-wide library, no sample data in production code.

## Architecture

```
Operator ─► /platform/tenants/:slug/scouting        (lazy-loaded route, isOperator-gated)
              ScoutingDataProvider(slug)
                ├─ GET …/scouting/source?part=&cursor=   derived from the tenant's own items (paged)
                ├─ GET …/scouting/files                  manifest + presigned GET urls
                └─ GET/PUT …/scouting/settings           focus + tier patterns
              → parses/maps in the browser (ADR 0004) → ScoutingEvent[] / ProMatch[] / PathMatch[]
              → existing views read everything from the provider (never from ../api)
            /platform/tenants/:slug/scouting/data    upload: parse+preview → presign PUT → commit
```

**Uploads.** Raw CSV in the private **Uploads** bucket at `<slug>/scouting/<kind>/<fileId>.csv`
(local mode: `local/<slug>/scouting/…`, as doc-intake mints at `index.ts:13438-13441`). Manifest item
per file `pk TENANT#<t>#SCOUTFILE` / `sk SCOUTFILE#<kind>#<fileId>`: name, kind, bytes, sha256
(**recomputed server-side from the object on commit**), parse summary (matches/rows/date range),
uploadedAt/By. Raw files so parser fixes apply retroactively and provenance is the original export.
Size cap **12 MB/file** (matches the local sink, `index.ts:926`). Reading: manifest + 300 s presigned
GETs (local: the existing unauthenticated `/local-uploads/local/*` GET, `index.ts:963` — unchanged).

**Settings** `TENANT#<t>#SCOUTCFG`: `franchise` (single lowercase word, validated — `scouting-focus.ts:40`),
`unions[]` (names as they appear in results/WebSports exports), `tierPatterns` (replaces the
Gauteng-specific school-tier regexes in `pathways.ts:330-338`; defaults = current patterns),
`websportsMinLeagueGames`. Replaces `FOCUS_BY_TENANT` (`scouting-focus.ts:26`).

**Derived data — honest about what it lacks.** The scorecard wire
(`medicoach-sync-contract.ts:211-252`) has batting/bowling/FoW but **no fielding team name, no dot
balls, no per-over, no balls**. So:

- Derived matches carry `detail: 'scorecard'` (uploads: `'balls'`); `fld` from the fixture's other side.
- Dot-ball metrics become nullable through `scouting-build.ts:201,303,321` and render "n/a — scorecard
  only"; per-over/ball charts (worm, Manhattan, wagon, phases) hidden for scorecard-only matches with
  that reason shown. Never zero-filled.
- Identity: `union = client slug` (always "ours" in `focusEvents`, `scouting-focus.ts:61`, alongside
  `settings.unions`); `ourTeams` = hub codes of sides mapped from fixture home/away via club ids; innings
  `bat` matched to the fixture side, not trusted from `battingTeamName` (may differ from the club name).
- `PathMatch` from fixtures+results: gender/age/format via existing `genderOf`/`ageOf`-style parsing of
  series/league names, `maxOvers` where present; unknown stays "unknown" and the provenance bar says so.
  `site` = `club` for the client's leagues unless the tier patterns say school.

**Provenance bar** on every area header: "**<Client>** · 214 synced scorecards (Sep–Dec 2026,
scorecard detail) · 3 uploaded files (ball-by-ball) · loaded <time>". Partial load errors shown, never
silently rendered as complete.

## Tasks

### Group A — API (packages/api) ‹parallel with B›

#### Task A1: Storage, routes, flag gate, erasure, audit

**Context:** `keys.ts` (`fixtureScorecardKey` :565 pattern), `repo.ts` (`eraseTenantData` ~:9703,
`deleteUploadPrefixes` :271-330), `index.ts` (doc-intake presign :13401-13457, local uploads
:915-963, `/platform/*` guard :2421), `features.ts`, `audit-routes.ts`, `test/audit-coverage.test.ts`,
`test/doc-intake.int.test.ts`, `sst.config.ts:134-147` (Uploads CORS).

1. Keys + repo for manifest and settings.
2. Routes `/platform/tenants/:slug/scouting/…`: `POST files/presign` (kind ∈ pro|results|websports,
   `.csv`, ≤ 12 MB), `POST files` (commit: object exists, server sha256, duplicate → 409),
   `GET files`, `DELETE files/:fileId` (object + item), `GET|PUT settings` (validated). All: 404 unknown
   slug, 403 `scouting not enabled` unless `hasFeature(cfg,'scouting',false)`; `Sentry.setTag('tenant')`.
3. `eraseTenantData`: `#SCOUTFILE`, `#SCOUTCFG` partitions + prefix `<slug>/scouting/` (and local prefix).
4. Audit entries (`...platform`; presign `{skip: PRESIGN}`).
5. Confirm Uploads CORS GET/PUT covers the operator portal origin in prod; add if not.
6. `test/scouting.int.test.ts`: round-trip; tenant admin 403; flag off 403; other tenant's fileId 404;
   duplicate 409; client-sent sha ignored; erase removes items + objects.
   **Verify:** `npm --prefix packages/api test && npm --prefix packages/api run typecheck`

#### Task A2: Derived source endpoint

**Context:** series/result join behind `GET /series`, `fixtureScorecardsListKey`, `toInsightsClub`
allowlist (index.ts:12323-12359), fields read by `pro-exits-view.tsx:56-92` / `pro-exits.ts`.

1. `GET /platform/tenants/:slug/scouting/source?part=clubs|fixtures|scorecards|register|clearances&cursor=`
   — each part paged with a byte budget (< 4 MB/page), `next` cursor; flag-gated; explicit allowlist
   projection (no refs, ID numbers, contacts, DOBs). Export response types to `src/types.ts`.
2. Int tests: seeded fixture+result+scorecard returned; multi-page cursor; erased player absent;
   forbidden fields absent.
   **Verify:** `npm --prefix packages/api test`

---

### Group B — Port the analytics into `src/scouting/` ‹one agent, sequential; B2 needs A2 types›

#### Task B1: Bring modules across with types split out

**Context:** `git -C smart-club-platform show origin/feature/pathways:src/<f>`.

1. Copy analytics + views + tests into `src/scouting/`: `scouting*.ts(x)`, `pro-*`, `pathways*.ts(x)`,
   `journeys*.ts(x)`, `milestones.ts`, `match-import.ts`, `websports.ts`, `scout-pool.ts`;
   `docs/scouting-*.md` → `docs/scouting/`. Skip `season*`, `platform-match-library*`, `index.html`,
   pro-matches API.
2. Extract types out of the loaders (`scouting-data.ts:11-145` `HubCode/ScoutPlayer/ScoutingEvent…`,
   plus pathways/journeys/pro data types) into `src/scouting/types.ts`; delete the glob loaders
   (`*-data.ts`, `pro-library.ts` fallback). Temporary `ScoutingDataContext` with an empty default so it
   typechecks.
3. `*-sample.ts`, `pro-csv-fixtures.ts` → `src/scouting/__fixtures__/` (tests only). ESLint
   `no-restricted-imports`: `**/__fixtures__/**` from non-test files, and `../api` / `./api` from
   `src/scouting/**`.
4. Fix imports against main's drifted `atoms.tsx`/`types.ts`/`query.ts`.
   **Verify:** `npm run typecheck && npx vitest run src/scouting && npm run lint`

#### Task B2: Per-client provider, mappers, no samples

**Context:** every former constant consumer — `pro-library.ts`, `scouting-focus.ts:10-62`,
`journeys-page.tsx:48,74,127`, `pathways-page.tsx:41,78,85,94`, `pro-exits-view.tsx:10,56-95`,
`pro-team-page.tsx:12,318-450,1109,3171`, `results-scouting.tsx:39-41,175-191,347`; A2 types.

1. `src/scouting/data.tsx` `ScoutingDataProvider({slug})`: all parts/pages + manifest + files via
   TanStack Query keyed by slug; parse; expose `{client, events, proMatches, pathMatches, register,
clearances, pools:[], journeys:[], focus, provenance, loading, errors}`. Pro Exits uses provider
   register/clearances (no `api.getClubs/getPlayers/getAllClearances`).
2. `src/scouting/from-platform.ts` mappers per Architecture + `from-platform.test.ts`: team name ≠
   club name case; no zero-filled dots/perOver; union/ourTeams survive saved settings.
3. Nullable dot metrics + `detail`-aware chart hiding (scouting-build, scouting-match, pro views).
4. Focus from settings; tier patterns from settings; WebSports union filter moves from
   `scripts/websports-for-union.ts` into the provider.
5. Remove every `'sample'` branch/banner (`pro-team-page.tsx:330,341,446`, `pathways-page.tsx:85,94`,
   `results-scouting.tsx:191,347`, `journeys-page.tsx:126-133`, `scouting-focus.ts:44,59`); add
   `ProvenanceBar`.
6. Empty states, per dependency audit (do the audit; expected): no data → "No scorecards or uploads
   for <client> yet" + link to data page. Journeys-only: Pathways → Players, Route; Schools player
   glance/leaders/roster. Pools-only: Player scouting profiles/recommendations (derived events have
   `profiles: []`, `scouting-build.ts:331`), Milestones SCOUTED stage (`milestones.ts:210-226`), Exits
   pool sources (`pro-exits.ts:165`) — show the stage/section as "needs a scouting report", keep the
   rest. **Call-ups stays** (watchlist candidates, `pro-team-page.tsx:389`).
7. Namespace localStorage keys by slug (`smartclub.pro.tracking.v1`, `smartclub.pathways.shortlist.v1`,
   watchlist).
8. Ported DOM tests render through the provider with fixture data.
   **Verify:** `npx vitest run src/scouting && npm run typecheck && npm run lint`

---

### Group C — Operator UI ‹after A1, A2, B2›

#### Task C1: Flag, navigation, pages

**Context:** `platform.tsx` (`KNOWN_FLAGS` :166-214, `TenantEditPage` :846-1119, link cards
:1012-1039, routes :558-601), `platform-medicoach-console.tsx:74-96`, `platform-intake.tsx`,
`platform-fixture-amendments.tsx:149-255`, `src/api.ts` (`uploadToPresigned` :2301), `src/query.ts`,
`platform-medicoach.dom.test.tsx`.

1. `scouting` in `KNOWN_FLAGS` ("Scouting & Talent ID", default off); "Scouting" link card when on.
2. Routes `/platform/tenants/:slug/scouting` (**`React.lazy`** — the heavy ~30k-line chunk) and
   `/scouting/data`; client name in crumb + header.
3. Data page: drop CSVs → classify → parse → preview (matches, pairs, duplicates, conflicts, rejects
   from `planImport`) → upload + commit; file list with delete (confirm); settings form.
4. API client fns + slug-keyed query keys; invalidate provider after upload/delete/settings.
5. DOM tests: flag off hides card; client name shown; presign→PUT→commit flow; empty state.
   **Verify:** `npx vitest run src/platform-scouting && npm run typecheck && npm run build` (main
   chunk size unchanged vs main; scouting in its own chunk)

---

### Group D — Docs, e2e ‹last›

#### Task D1

1. ADR `docs/architecture/0025-operator-scouting.md`; `docs/guides/scouting.md` (operator guide incl.
   settings and what each upload kind feeds); POPIA guide: talent-ID profiling of juniors, operators-
   only, residuals — player erasure doesn't reach inside uploaded CSVs (operator deletes the file) and
   browser localStorage shortlists/watchlists hold names; tenant erasure covers server data. README row.
2. `e2e/operator-scouting.e2e.ts`: operator enables flag on a demo tenant, uploads fixture scorecard +
   ball-by-ball CSVs, sees client name + provenance, Pro team populated; tenant admin blocked.
   **Verify:** `npm run test:e2e -- operator-scouting`

## Verification (whole feature)

1. `npm run typecheck && npm test && npm run lint && npm run format:check && npm run build`
2. `npm --prefix packages/api run typecheck && npm --prefix packages/api test` (incl. audit-coverage)
3. `npm run test:e2e`
4. Manual (verify skill): `npm run dev:local:demo` → Platform operator → dolphins → enable Scouting →
   empty state naming Dolphins (no invented names); upload a scorecard + ball-by-ball pair → Pro team
   and Milestones fill, labelled with the files; switch to lions → nothing of dolphins' (shortlist too);
   Administrator → `/platform/tenants/dolphins/scouting` blocked; admin `curl` → 403.
5. `grep -rn "Highveld\|SAMPLE_\|__fixtures__" src --include=*.ts* | grep -v "\.test\."` → empty.

## Risks / open details

- Demo seed has no `FIXSCORECARD#` items; derived path proven by int + mapper tests; a manual check of
  it needs a dev tenant with synced scorecards (operator read-only).
- `atoms.tsx` drift may need small view adjustments — behaviour identical, no redesign.

<!-- Review notes (ce:devils-advocate): caught zero-filled dots/perOver from thin scorecard wire;
focusEvents/ourTeams identity dropping derived events; Pro Exits calling tenant-host api (cross-tenant);
B1 un-typecheckable without type extraction; local GET already exists/12 MB cap/local key prefix;
tier regex ≠ site; PathMatch fields not typed on series; wider pools/journeys dependency set and
Call-ups still works; lazy-load the right route; /source paging; server-side sha; CORS origin;
localStorage POPIA residual; franchise validation. All folded in above. -->
