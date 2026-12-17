/**
 * Weekend results posts (GET /admin/result-posts, plan Task 5) against dynalite with the REAL
 * app and repo:
 *
 *  - the gate: admin only (a club rep 403s), `features.resultPosts` (404 `feature_off`), the
 *    window validated (400 `rp-validation`), `Cache-Control: no-store`;
 *  - the data: only the window's fixtures, only the caller's tenant, league mapping from the
 *    series or its season run (else "Other"), unconfirmed / changed-since-confirmed warnings,
 *    scorecards read for the window only;
 *  - the config: `features.resultPosts` and `resultPosts.template` are operator-only (a tenant
 *    admin's save drops them), validated on the operator PUT and served on GET /tenant.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type {
  Series,
  SeasonRun,
  StoredFixtureResult,
  StoredFixtureScorecard,
  TenantConfig,
} from '../src/types.js';
import type { WeekendPosts } from '../../engine/src/resultPosts.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubResultPosts';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const T = 'dolphins';
const OTHER = 'titans';
const devAuth = (email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub: email, email, memberships })).toString('base64');
const ADMIN = devAuth('admin@test', [{ tenantId: T, role: 'admin', clubIds: [] }]);
const OTHER_ADMIN = devAuth('admin@titans', [{ tenantId: OTHER, role: 'admin', clubIds: [] }]);
const REP = devAuth('rep@test', [{ tenantId: T, role: 'rep', clubIds: ['c1'] }]);
const OPERATOR = devAuth('operator@platform', [{ tenantId: '*', role: 'operator', clubIds: [] }]);

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');

const call = (
  method: string,
  path: string,
  opts: { auth?: string; tenant?: string; body?: unknown } = {},
) =>
  app.request(path, {
    method,
    headers: {
      'x-tenant': opts.tenant ?? T,
      'x-dev-auth': opts.auth ?? ADMIN,
      'content-type': 'application/json',
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
const json = async <X = Record<string, unknown>>(res: Response) => (await res.json()) as X;
const posts = async (from = '2026-10-17', to = '2026-10-18', auth = ADMIN, tenant = T) => {
  const res = await call('GET', `/admin/result-posts?from=${from}&to=${to}`, { auth, tenant });
  assert.equal(res.status, 200, await res.clone().text());
  return json<WeekendPosts>(res);
};

const P = (id: string, name: string) => ({ teamId: id, clubId: id, name });
const fx = (id: string, date: string, home: string, away: string) => ({
  id,
  round: 1,
  date,
  time: '10:00',
  home,
  away,
});
const series = (id: string, over: Record<string, unknown>, fixtures: unknown[]): Series =>
  ({
    id,
    name: id,
    startDate: '2026-10-01',
    teams: ['c1', 'c2', 'c3', 'c4'],
    participants: [P('c1', 'Alpha'), P('c2', 'Bravo'), P('c3', 'Charlie'), P('c4', 'Delta')],
    fixtures,
    kind: 'series',
    maxOvers: 20,
    approved: true,
    released: true,
    releasedAt: '2026-09-01T00:00:00.000Z',
    version: 1,
    ...over,
  }) as unknown as Series;

const result = (
  tenant: string,
  s: string,
  f: string,
  at: string,
  over: Partial<StoredFixtureResult> = {},
): StoredFixtureResult => ({
  seriesId: s,
  fixtureId: f,
  ref: `smartclub:${tenant}:fixture:${s}:${f}`,
  orderAt: at,
  recordedAt: at,
  resultSource: 'live',
  noResult: false,
  storedAt: at,
  homeScore: '160/5 (20)',
  awayScore: '120/9 (20)',
  winner: 'home',
  summary: 'won by 40 runs',
  ...over,
});

const config = (tenant: string, over: Partial<TenantConfig> = {}): TenantConfig =>
  ({
    tenant,
    branding: { name: tenant, title: tenant, logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    features: { medicoachSync: true, resultPosts: true },
    resultPosts: { template: 'dolphins-pipeline' },
    leagues: [
      { key: 'premier', label: 'Premier League', district: 'D' },
      { key: 'emcu', label: 'EMCU', district: 'D' },
    ],
    ...over,
  }) as unknown as TenantConfig;

const RUN: SeasonRun = {
  id: 'run-emcu',
  leagueKey: 'emcu',
  seasonLabel: '2026/27',
  structureSnapshot: { id: 'st', name: 'Flat', version: 1, stages: [] },
  calendarSnapshot: { id: 'cal', name: 'Cal', version: 1, blocks: [] },
  stages: [],
  version: 1,
} as unknown as SeasonRun;

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  ({ app } = await import('../src/index.js'));
  repo = await import('../src/repo.js');

  await repo.putTenantConfig(config(T));
  // Premier: two in-window fixtures with results (one confirmed, one not), one changed since it
  // was confirmed, one scheduled with no result, and one the weekend after.
  await repo.putSeries(
    T,
    series('s-premier', { leagueKey: 'premier' }, [
      fx('f1', '2026-10-17', 'c1', 'c2'),
      fx('f2', '2026-10-18', 'c3', 'c4'),
      fx('f3', '2026-10-18', 'c1', 'c3'),
      fx('f4', '2026-10-25', 'c2', 'c4'),
      fx('f5', '2026-10-18', 'c2', 'c4'),
    ]),
  );
  // A season-run series: no leagueKey of its own, its run says EMCU.
  await repo.putSeries(
    T,
    series('s-emcu-g1', { seasonRunId: RUN.id }, [fx('f1', '2026-10-17', 'c1', 'c2')]),
  );
  await repo.putSeasonRun(T, RUN);
  // No league anywhere ⇒ "Other".
  await repo.putSeries(T, series('s-friendly', {}, [fx('f1', '2026-10-18', 'c3', 'c4')]));

  const at = (d: string) => `${d}T16:00:00.000Z`;
  for (const [s, f, d] of [
    ['s-premier', 'f1', '2026-10-17'],
    ['s-premier', 'f2', '2026-10-18'],
    ['s-premier', 'f4', '2026-10-25'],
    ['s-emcu-g1', 'f1', '2026-10-17'],
    ['s-friendly', 'f1', '2026-10-18'],
  ])
    await repo.putFixtureResultIfNewer(T, result(T, s, f, at(d)));
  // f3: confirmed, then a newer result arrived.
  await repo.putFixtureResultIfNewer(
    T,
    result(T, 's-premier', 'f3', '2026-10-18T19:00:00.000Z', { homeScore: '161/5 (20)' }),
  );
  await repo.putResultConfirmation(T, {
    seriesId: 's-premier',
    fixtureId: 'f1',
    recordedAt: at('2026-10-17'),
    confirmedAt: '2026-10-19T08:00:00.000Z',
    confirmedBy: 'admin@test',
  });
  await repo.putResultConfirmation(T, {
    seriesId: 's-premier',
    fixtureId: 'f3',
    recordedAt: at('2026-10-18'),
    confirmedAt: '2026-10-18T17:00:00.000Z',
    confirmedBy: 'admin@test',
  });
  const card = (f: string, available: boolean): StoredFixtureScorecard => ({
    seriesId: 's-premier',
    fixtureId: f,
    medicoachMatchId: `m-${f}`,
    medicoachTournamentId: 't-1',
    schemaVersion: 1,
    fetchedAt: '2026-10-18T18:00:00.000Z',
    available,
    ...(available
      ? {
          innings: [
            {
              battingTeamName: 'Alpha',
              totalRuns: 160,
              wickets: 5,
              overs: '20',
              extras: { byes: 0, legByes: 0, wides: 0, noBalls: 0, penalties: 0, total: 0 },
              batters: [
                {
                  order: 1,
                  name: 'Ann Opener',
                  runs: 80,
                  ballsFaced: 50,
                  fours: 8,
                  sixes: 2,
                  strikeRate: 160,
                  howOut: 'not out',
                },
              ],
              bowlers: [],
              fallOfWickets: [],
            },
            {
              battingTeamName: 'Bravo',
              totalRuns: 120,
              wickets: 9,
              overs: '20',
              extras: { byes: 0, legByes: 0, wides: 0, noBalls: 0, penalties: 0, total: 0 },
              batters: [],
              bowlers: [
                {
                  order: 1,
                  name: 'Ann Opener',
                  overs: '4',
                  maidens: 0,
                  runsConceded: 20,
                  wickets: 3,
                  economy: 5,
                  wides: 0,
                  noBalls: 0,
                },
              ],
              fallOfWickets: [],
            },
          ],
        }
      : {}),
  });
  await repo.putFixtureScorecard(T, card('f1', true));
  await repo.putFixtureScorecard(T, card('f4', true)); // outside the window: never read

  // Another tenant with a fixture in the same window.
  await repo.putTenantConfig(config(OTHER));
  await repo.putSeries(
    OTHER,
    series('s-titans', { leagueKey: 'premier' }, [fx('f1', '2026-10-17', 'c1', 'c2')]),
  );
  await repo.putFixtureResultIfNewer(OTHER, result(OTHER, 's-titans', 'f1', at('2026-10-17')));
});

after(async () => {
  await stopDynalite(ddb);
});

const cardKeys = (p: WeekendPosts) =>
  p.leagues.flatMap((l) => l.groups.flatMap((g) => g.cards.map((c) => c.key))).sort();

describe('GET /admin/result-posts — the gate', () => {
  test('a club rep is refused (403)', async () => {
    const res = await call('GET', '/admin/result-posts?from=2026-10-17&to=2026-10-18', {
      auth: REP,
    });
    assert.equal(res.status, 403);
  });

  test('the window is validated: both dates, real, in order, at most 14 days', async () => {
    for (const q of [
      '',
      'from=2026-10-17',
      'from=2026-10-17&to=18-10-2026',
      'from=2026-02-30&to=2026-03-01',
      'from=2026-10-18&to=2026-10-17',
      'from=2026-10-01&to=2026-10-16',
    ]) {
      const res = await call('GET', `/admin/result-posts?${q}`);
      assert.equal(res.status, 400, q);
      assert.equal((await json<{ code: string }>(res)).code, 'rp-validation', q);
    }
    assert.equal(
      (await call('GET', '/admin/result-posts?from=2026-10-01&to=2026-10-15')).status,
      200,
    );
  });

  test('is never cached', async () => {
    const res = await call('GET', '/admin/result-posts?from=2026-10-17&to=2026-10-18');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
});

describe('GET /admin/result-posts — the data', () => {
  test("only the window's fixtures, and only this tenant's", async () => {
    const p = await posts();
    assert.equal(p.from, '2026-10-17');
    assert.equal(p.to, '2026-10-18');
    assert.deepEqual(cardKeys(p), [
      's-emcu-g1:f1',
      's-friendly:f1',
      's-premier:f1',
      's-premier:f2',
      's-premier:f3',
      's-premier:f5',
    ]);
    assert.ok(!JSON.stringify(p).includes('s-titans'), "another tenant's series never shows");
    assert.equal(p.counts.withScorecards, 1, 'the out-of-window scorecard is not read');

    const theirs = await posts('2026-10-17', '2026-10-18', OTHER_ADMIN, OTHER);
    assert.deepEqual(cardKeys(theirs), ['s-titans:f1']);

    const next = await posts('2026-10-24', '2026-10-25');
    assert.deepEqual(cardKeys(next), ['s-premier:f4']);
  });

  test('leagues in config order, a season-run series under its run’s league, no league ⇒ Other', async () => {
    const p = await posts();
    assert.deepEqual(
      p.leagues.map((l) => [l.key, l.label]),
      [
        ['premier', 'Premier League'],
        ['emcu', 'EMCU'],
        ['_other', 'Other'],
      ],
    );
    assert.deepEqual(
      p.leagues[1].groups.flatMap((g) => g.cards.map((c) => c.key)),
      ['s-emcu-g1:f1'],
    );
    assert.ok(p.warnings.some((w) => w.code === 'unmapped-league' && w.seriesId === 's-friendly'));
    assert.ok(!p.warnings.some((w) => w.code === 'unmapped-league' && w.seriesId === 's-emcu-g1'));
  });

  test('confirmation warnings: unconfirmed and changed since confirmed; a confirmed result has none', async () => {
    const p = await posts();
    const codes = (f: string) =>
      p.warnings.filter((w) => w.seriesId === 's-premier' && w.fixtureId === f).map((w) => w.code);
    assert.ok(codes('f2').includes('not-confirmed'));
    assert.ok(codes('f3').includes('changed-since-confirmed'));
    assert.ok(!codes('f1').includes('not-confirmed'));
    assert.ok(!codes('f1').includes('changed-since-confirmed'));
    assert.ok(codes('f5').includes('no-result'));
    const card = p.leagues[0].groups[0].cards.find((c) => c.key === 's-premier:f1')!;
    assert.equal(card.confirmed, true);
    assert.equal(card.sides[0].bat?.text, 'Ann Opener 80* (50)');
  });
});

describe("GET /admin/result-posts — the tenant's template paginates the slides", () => {
  // A third tenant so the other tests' fixtures are untouched: one 14-team group.
  const BIG = 'sharks';
  const BIG_ADMIN = devAuth('admin@sharks', [{ tenantId: BIG, role: 'admin', clubIds: [] }]);
  const teams = Array.from({ length: 14 }, (_, i) => `t${i + 1}`);
  const logSlides = (p: WeekendPosts) =>
    p.slides.flatMap((s) => (s.kind === 'logs' ? [s.groups.map((g) => g.rows.length)] : []));

  before(async () => {
    await repo.putSeries(
      BIG,
      series(
        's-big',
        {
          leagueKey: 'premier',
          teams,
          participants: teams.map((t) => P(t, `Team ${t}`)),
        },
        [fx('f1', '2026-10-17', 't1', 't2')],
      ),
    );
    await repo.putFixtureResultIfNewer(BIG, result(BIG, 's-big', 'f1', '2026-10-17T16:00:00.000Z'));
  });

  test('dolphins-pipeline fits 16 log rows to a slide (one 14-row slide)', async () => {
    await repo.putTenantConfig(config(BIG));
    const p = await posts('2026-10-17', '2026-10-18', BIG_ADMIN, BIG);
    assert.deepEqual(logSlides(p), [[14]]);
  });

  test('no template ⇒ the engine default of 12 rows (14 rows split 12 + 2)', async () => {
    await repo.putTenantConfig(config(BIG, { resultPosts: undefined }));
    const p = await posts('2026-10-17', '2026-10-18', BIG_ADMIN, BIG);
    assert.deepEqual(logSlides(p), [[12], [2]]);
  });
});

describe('config: features.resultPosts and resultPosts.template are operator-only', () => {
  test('flag off ⇒ 404 feature_off', async () => {
    await repo.putTenantConfig(config(T, { features: { medicoachSync: true } }));
    const res = await call('GET', '/admin/result-posts?from=2026-10-17&to=2026-10-18');
    assert.equal(res.status, 404);
    assert.equal((await json<{ code: string }>(res)).code, 'feature_off');
  });

  test("a tenant admin's save can't set the flag or the template", async () => {
    const res = await call('PUT', '/tenant/config', {
      body: {
        features: { medicoachSync: true, resultPosts: true },
        resultPosts: { template: 'my-own' },
        submissionDeadline: '2026-12-02',
      },
    });
    assert.equal(res.status, 200, await res.clone().text());
    const stored = (await repo.getTenantConfig(T))!;
    assert.equal(stored.submissionDeadline, '2026-12-02');
    assert.equal(stored.features?.resultPosts, undefined);
    assert.deepEqual(stored.resultPosts, { template: 'dolphins-pipeline' });
    assert.equal(
      (await call('GET', '/admin/result-posts?from=2026-10-17&to=2026-10-18')).status,
      404,
    );
  });

  test('the operator sets, validates and clears them; GET /tenant serves the template', async () => {
    const op = (body: unknown) => call('PUT', `/platform/tenants/${T}`, { auth: OPERATOR, body });
    for (const body of [
      { features: { resultPosts: 'yes' } },
      { resultPosts: 'dolphins-pipeline' },
      { resultPosts: { template: '' } },
      { resultPosts: { template: 'Dolphins Pipeline' } },
      { resultPosts: { template: 'dolphins-pipeline', extra: 1 } },
    ]) {
      const r = await op(body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    let r = await op({
      features: { medicoachSync: true, resultPosts: true },
      resultPosts: { template: 'titans-blue' },
    });
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal((await posts()).from, '2026-10-17');
    const pub = await json<{ resultPosts?: { template: string } }>(
      await app.request(`/tenant?tenant=${T}`),
    );
    assert.deepEqual(pub.resultPosts, { template: 'titans-blue' });

    r = await op({ resultPosts: null });
    assert.equal(r.status, 200);
    assert.equal((await repo.getTenantConfig(T))!.resultPosts, undefined);
    const after = await json<Record<string, unknown>>(await app.request(`/tenant?tenant=${T}`));
    assert.equal('resultPosts' in after, false);
  });
});
