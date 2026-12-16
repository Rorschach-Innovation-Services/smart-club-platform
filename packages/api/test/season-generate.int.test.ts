/**
 * Integration tests for `POST /season-runs/:id/stages/:specId/generate` — the server-side
 * write of one season stage (ADR 0014, amending ADR 0004).
 *
 * What is pinned:
 * - admin-only (a rep 403s); 404 for an unknown run or stage; the run-version 409 and the
 *   awaiting-entrants 409;
 * - a 2-group round-robin stage writes two DRAFT series under the deterministic ids
 *   `s-<run>-<stage>-<group>` and updates the run (groups[].seriesId, status generated,
 *   staleSchedule cleared, version bumped);
 * - regenerate replaces in place (same ids, same content, `released: false` kept, a renamed
 *   series keeps its name) and a repeat is idempotent;
 * - a released series is never overwritten without `confirmReleasedOverwrite` (409
 *   `released_overwrite` naming it, nothing written), and with it the overwrite runs
 *   through the SAME in-season clash gate as PATCH /series (structured `venue_clash` 409);
 * - there is NO setup check: a run whose league lost its setup still generates off its own
 *   snapshots (the old `competition_unbound` 409 is gone);
 * - the format is snapshot-first: `seriesType` = the structure snapshot's name, `maxOvers`
 *   = its overs, else the live setup structure's overs (a pre-overs snapshot), else 50;
 * - the participant field is gated on the engine's `isAffiliated` (the console preview's
 *   predicate), while a side confirmed into the groups via "Include anyway" is generated.
 *
 * In-process dynalite + the REAL Hono app.
 *
 * Run with the API package's test runner (tsx --test).
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { Club, SeasonCalendar, SeasonRun, Series, StageSpec } from '../src/types.js';
import { freePort, noIdleTimeout } from './dynalite-harness.js';

// Env must be set BEFORE importing repo/app — repo reads TABLE_NAME at module load.
const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubSeasonGenerateTest';
process.env.TABLE_NAME = TABLE;
process.env.DYNAMO_ENDPOINT = `http://localhost:${DDB_PORT}`;
process.env.LOCAL_AUTH = '1';
process.env.STAGE = 'local';
process.env.USER_POOL_ID = 'test-pool';
process.env.AWS_REGION ??= 'localhost';
process.env.UPLOADS_BUCKET = 'test-uploads';
process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';
process.env.AWS_MAX_ATTEMPTS = '1';

const TENANT = 'dolphins';
const devAuth = (email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub: 'u', email, memberships })).toString('base64');
const ADMIN = devAuth('admin@test', [{ tenantId: TENANT, role: 'admin', clubIds: [] }]);
const REP = devAuth('rep@test', [{ tenantId: TENANT, role: 'rep', clubIds: ['gen-a'] }]);

const headers = (auth: string) => ({
  'x-tenant': TENANT,
  'x-dev-auth': auth,
  'content-type': 'application/json',
});

const LEAGUE_KEY = 'gen-league';

const CALENDAR: SeasonCalendar = {
  id: 'cal-gen',
  label: '2026/27',
  blocks: [
    { id: 'b1', label: 'Block 1', start: '2026-09-12', end: '2026-12-12' },
    { id: 'b2', label: 'Block 2', start: '2027-01-09', end: '2027-03-27' },
  ],
};

const POOLS: StageSpec = {
  id: 'pools',
  name: 'Pool stage',
  format: { kind: 'round-robin', legs: 1 },
  entrants: { kind: 'seeded-split', groups: { kind: 'even', count: 2 }, method: 'snake' },
  schedule: { blockIndex: 0, cadence: { kind: 'weekly' } },
};
const FINAL: StageSpec = {
  id: 'final',
  name: 'Final',
  format: { kind: 'round-robin', legs: 1 },
  entrants: { kind: 'manual' },
  schedule: { blockIndex: 1, cadence: { kind: 'weekly' } },
};

const CLUB_IDS = ['gen-a', 'gen-b', 'gen-c', 'gen-d', 'gen-e', 'gen-f'];

// Resolved in before().
let ddbServer: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');

interface GenerateResponse {
  run: SeasonRun;
  series: Series[];
  warnings?: string[];
}
interface ErrorBody {
  error: string;
  code?: string;
  seriesIds?: string[];
  written?: string[];
  clashes?: Array<{ fixtureId: string; ground: string; with: { seriesId: string } }>;
}

const generate = (runId: string, specId: string, body: unknown, auth = ADMIN) =>
  app.request(`/season-runs/${runId}/stages/${specId}/generate`, {
    method: 'POST',
    headers: headers(auth),
    body: JSON.stringify(body),
  });

/** A fresh run (version 1) on the two-stage structure. */
async function seedRun(id: string): Promise<SeasonRun> {
  const run = {
    id,
    leagueKey: LEAGUE_KEY,
    seasonLabel: `Season ${id}`,
    // No `overs` on the snapshot: a pre-overs run, so maxOvers falls back to the live
    // setup structure's.
    structureSnapshot: {
      id: 'st-gen',
      name: 'Pools then final',
      version: 1,
      stages: [POOLS, FINAL],
    },
    calendarSnapshot: CALENDAR,
    stages: [
      // A rebase's marker: generating is the catch-up it asks for, so it must be cleared.
      { specId: 'pools', status: 'ready', groups: [], staleSchedule: true },
      { specId: 'final', status: 'awaiting-entrants', groups: [] },
    ],
    version: 1,
  } as unknown as SeasonRun;
  await repo.putSeasonRun(TENANT, run);
  return run;
}

before(async () => {
  const dynalite = (await import('dynalite')).default as (opts?: unknown) => Server;
  ddbServer = noIdleTimeout(dynalite({ createTableMs: 0 }));
  await new Promise<void>((resolve) => ddbServer.listen(DDB_PORT, resolve));

  const { DynamoDBClient, CreateTableCommand } = await import('@aws-sdk/client-dynamodb');
  const admin = new DynamoDBClient({
    endpoint: process.env.DYNAMO_ENDPOINT,
    region: 'localhost',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  await admin.send(
    new CreateTableCommand({
      TableName: TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
        { AttributeName: 'gsi1pk', AttributeType: 'S' },
        { AttributeName: 'gsi1sk', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [
            { AttributeName: 'gsi1pk', KeyType: 'HASH' },
            { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    }),
  );

  const seed = await import('../src/seed-core.js');
  await seed.seedTenantConfig(TENANT);
  ({ app } = await import('../src/index.js'));
  repo = await import('../src/repo.js');

  const cfg = await repo.getTenantConfig(TENANT);
  await repo.putTenantConfig({
    ...cfg!,
    leagues: [
      ...(cfg!.leagues ?? []),
      {
        key: LEAGUE_KEY,
        label: 'Gen League',
        group: 'Men',
        district: 'All districts',
        setup: { structureId: 'st-gen', calendarId: 'cal-gen' },
      },
    ],
    calendars: [...(cfg!.calendars ?? []), CALENDAR],
    structures: [
      ...(cfg!.structures ?? []),
      { id: 'st-gen', name: 'Pools then final', version: 2, overs: 40, stages: [POOLS, FINAL] },
    ],
  });
  // Six single-side clubs, each with its own home ground — the generated fixtures carry no
  // venue, so the clash gate reads the home side's club ground.
  for (const id of CLUB_IDS)
    await repo.putClub(TENANT, {
      id,
      name: `Club ${id.slice(4).toUpperCase()}`,
      leagues: [LEAGUE_KEY],
      ground: { venue: `${id.slice(4).toUpperCase()} Gen Oval` },
      affiliation: 'complete',
    } as unknown as Club);
});

after(() => {
  ddbServer?.close();
});

describe('POST /season-runs/:id/stages/:specId/generate — guards', () => {
  test('a club rep cannot generate', async () => {
    await seedRun('run-guard-rep');
    assert.equal((await generate('run-guard-rep', 'pools', { version: 1 }, REP)).status, 403);
  });

  test('an unknown run or stage is a 404', async () => {
    await seedRun('run-guard-404');
    const noRun = await generate('run-nope', 'pools', { version: 1 });
    assert.equal(noRun.status, 404);
    const noStage = await generate('run-guard-404', 'no-such-stage', { version: 1 });
    assert.equal(noStage.status, 404);
  });

  test('a missing version is a 400; a stale version is the PATCH 409', async () => {
    await seedRun('run-guard-version');
    assert.equal((await generate('run-guard-version', 'pools', {})).status, 400);
    const stale = await generate('run-guard-version', 'pools', { version: 7 });
    assert.equal(stale.status, 409);
    assert.equal(((await stale.json()) as ErrorBody).error, 'season run changed; refetch');
    assert.equal(await repo.getSeries(TENANT, 's-run-guard-version-pools-g1'), null);
  });

  test('a run whose league has no setup still generates off its own snapshots', async () => {
    const run = await seedRun('run-guard-unbound');
    // A stored deprecated competitionId is inert.
    await repo.putSeasonRun(TENANT, { ...run, competitionId: 'cmp-gone' });
    const cfg = (await repo.getTenantConfig(TENANT))!;
    await repo.putTenantConfig({
      ...cfg,
      leagues: (cfg.leagues ?? []).map((l) => {
        if (l.key !== LEAGUE_KEY) return l;
        const { setup: _setup, ...rest } = l;
        return rest;
      }),
    });
    try {
      const res = await generate('run-guard-unbound', 'pools', { version: 1 });
      assert.equal(res.status, 200);
      const out = (await res.json()) as GenerateResponse;
      // No live setup to read overs from and none on the snapshot ⇒ the builder's 50.
      assert.equal(out.series[0].seriesType, 'Pools then final');
      assert.equal(out.series[0].maxOvers, 50);
      for (const s of out.series) await repo.deleteSeries(TENANT, s.id);
    } finally {
      await repo.putTenantConfig(cfg);
    }
  });

  test('a stage with no confirmed or derivable entrants is a 409', async () => {
    await seedRun('run-guard-awaiting');
    const res = await generate('run-guard-awaiting', 'final', { version: 1 });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as ErrorBody).error, 'stage is awaiting entrants');
    const run = await repo.getSeasonRun(TENANT, 'run-guard-awaiting');
    assert.equal(run!.version, 1, 'the run is untouched');
  });
});

describe('POST /season-runs/:id/stages/:specId/generate — writes', () => {
  const RUN = 'run-gen';
  const g1 = `s-${RUN}-pools-g1`;
  const g2 = `s-${RUN}-pools-g2`;
  let first: GenerateResponse;

  test('a 2-group round-robin stage writes two draft series and updates the run', async () => {
    await seedRun(RUN);
    const res = await generate(RUN, 'pools', { version: 1 });
    assert.equal(res.status, 200);
    first = (await res.json()) as GenerateResponse;

    assert.deepEqual(
      first.series.map((s) => s.id),
      [g1, g2],
    );
    for (const s of first.series) {
      assert.equal(s.released, false);
      assert.equal(s.approved, false);
      assert.equal(s.seasonRunId, RUN);
      assert.equal(s.stageSpecId, 'pools');
      assert.equal(s.teams.length, 3);
      assert.equal(s.fixtures.length, 3, 'a 3-team single round robin is 3 fixtures');
    }
    assert.equal(first.series[0].name, 'Gen League · Pool stage · Group A');
    // Snapshot-first format: the structure snapshot's name; its overs are absent (a
    // pre-overs snapshot), so the live setup structure's overs.
    assert.equal(first.series[0].seriesType, 'Pools then final');
    assert.equal(first.series[0].maxOvers, 40);
    assert.equal(first.series[0].schedule?.blockId, 'b1');
    assert.deepEqual((await repo.getSeries(TENANT, g1))?.fixtures, first.series[0].fixtures);

    const pools = first.run.stages.find((s) => s.specId === 'pools')!;
    assert.equal(pools.status, 'generated');
    assert.equal(pools.staleSchedule, undefined);
    assert.deepEqual(
      pools.groups.map((g) => g.seriesId),
      [g1, g2],
    );
    assert.equal(first.run.version, 2);
    const stored = await repo.getSeasonRun(TENANT, RUN);
    assert.equal(stored!.version, 2);
    assert.equal(stored!.stages.find((s) => s.specId === 'pools')!.staleSchedule, undefined);
    // The other stage keeps its StageRun as it was.
    assert.equal(stored!.stages.find((s) => s.specId === 'final')!.status, 'awaiting-entrants');
    // Frozen after generate: the calendar it generated against is stored, and GET serves
    // the stored run with no live-calendar overlay.
    assert.deepEqual(stored!.calendarSnapshot, CALENDAR);
    assert.equal(first.run.calendarLive, undefined);
    const got = (await (
      await app.request(`/season-runs/${RUN}`, { headers: headers(ADMIN) })
    ).json()) as SeasonRun;
    assert.equal(got.calendarLive, undefined);
    assert.deepEqual(got.calendarSnapshot, CALENDAR);
  });

  test('regenerate replaces in place and keeps released:false and an admin-chosen name', async () => {
    // The admin renamed one series after generating it.
    const renamed = await app.request(`/series/${g1}`, {
      method: 'PATCH',
      headers: headers(ADMIN),
      body: JSON.stringify({ name: 'Pool A (renamed)', version: 1 }),
    });
    assert.equal(renamed.status, 200);

    const res = await generate(RUN, 'pools', { version: 2 });
    assert.equal(res.status, 200);
    const again = (await res.json()) as GenerateResponse;
    assert.deepEqual(
      again.series.map((s) => s.id),
      [g1, g2],
    );
    assert.equal(again.series[0].name, 'Pool A (renamed)');
    assert.equal(again.series[0].released, false);
    assert.equal(again.series[0].version, 3);
    assert.equal(again.series[1].version, 2);
    assert.equal(again.run.version, 3);
    assert.equal((await repo.listSeries(TENANT)).filter((s) => s.seasonRunId === RUN).length, 2);
  });

  test('a repeated call with the same inputs is idempotent — same ids, same content', async () => {
    const before = await repo.listSeries(TENANT);
    const res = await generate(RUN, 'pools', { version: 3 });
    assert.equal(res.status, 200);
    const again = (await res.json()) as GenerateResponse;
    for (const s of again.series) {
      const prev = before.find((p) => p.id === s.id)!;
      assert.deepEqual(s.fixtures, prev.fixtures);
      assert.deepEqual(s.teams, prev.teams);
      assert.deepEqual(s.participants, prev.participants);
      assert.equal(s.startDate, prev.startDate);
    }
    assert.deepEqual(
      again.run.stages.find((s) => s.specId === 'pools')!.groups,
      first.run.stages.find((s) => s.specId === 'pools')!.groups,
    );
    assert.equal(again.run.version, 4);
  });

  test('a released series is not overwritten without confirmation — 409 naming it, nothing written', async () => {
    const stored = (await repo.getSeries(TENANT, g1))!;
    await repo.putSeries(TENANT, {
      ...stored,
      released: true,
      releasedAt: '2026-09-01T00:00:00.000Z',
      approved: true,
    });
    const seriesBefore = await repo.listSeries(TENANT);
    const res = await generate(RUN, 'pools', { version: 4 });
    assert.equal(res.status, 409);
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.code, 'released_overwrite');
    assert.deepEqual(body.seriesIds, [g1]);
    // Nothing written: neither series (the draft g2 included) nor the run.
    const seriesAfter = await repo.listSeries(TENANT);
    for (const id of [g1, g2])
      assert.equal(
        seriesAfter.find((s) => s.id === id)!.version,
        seriesBefore.find((s) => s.id === id)!.version,
      );
    assert.equal((await repo.getSeasonRun(TENANT, RUN))!.version, 4);
  });

  test('with confirmation the overwrite runs through the in-season clash gate', async () => {
    // The released schedule was moved off home grounds after release — so regenerating
    // (which puts every fixture back on its home side's ground) changes where games are.
    const stored = (await repo.getSeries(TENANT, g1))!;
    const moved = (stored.fixtures as Array<{ id: string }>).map((f) => ({
      ...f,
      venueOverride: `Elsewhere ${f.id}`,
    }));
    await repo.putSeries(TENANT, { ...stored, fixtures: moved });
    // Meanwhile another competition booked the ground the first regenerated fixture needs.
    const target = first.series[0].fixtures[0] as { date: string; home: string };
    const homeClub = CLUB_IDS.find((id) => id === target.home)!;
    const ground = `${homeClub.slice(4).toUpperCase()} Gen Oval`;
    await repo.putSeries(TENANT, {
      id: 'ext-clash',
      name: 'Another competition',
      startDate: target.date,
      teams: ['x', 'y'],
      fixtures: [
        { id: 'x1', round: 1, date: target.date, home: 'x', away: 'y', venueName: ground },
      ],
      released: false,
      releasedAt: null,
      version: 1,
    } as unknown as Series);

    const res = await generate(RUN, 'pools', { version: 4, confirmReleasedOverwrite: true });
    assert.equal(res.status, 409);
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.code, 'venue_clash');
    assert.match(body.error, /^Change blocked — 1 venue clash/);
    assert.equal(body.clashes?.length, 1);
    assert.equal(body.clashes![0].with.seriesId, 'ext-clash');
    assert.equal(body.clashes![0].ground, ground);
    // The released series is untouched.
    const after = (await repo.getSeries(TENANT, g1))!;
    assert.equal(after.released, true);
    assert.deepEqual(after.fixtures, moved);
  });

  test('with confirmation and no clash, the released series is regenerated and stays released', async () => {
    await repo.deleteSeries(TENANT, 'ext-clash');
    const res = await generate(RUN, 'pools', { version: 4, confirmReleasedOverwrite: true });
    assert.equal(res.status, 200);
    const out = (await res.json()) as GenerateResponse;
    const s1 = out.series.find((s) => s.id === g1)!;
    assert.equal(s1.released, true);
    assert.equal(s1.releasedAt, '2026-09-01T00:00:00.000Z', 'releasedAt is not re-stamped');
    assert.deepEqual(s1.fixtures, first.series[0].fixtures);
    assert.equal(out.run.version, 5);
  });
});

describe('POST /season-runs/:id/stages/:specId/generate — clash dry pass', () => {
  const RUN = 'run-dry';
  const g1 = `s-${RUN}-pools-g1`;
  const g2 = `s-${RUN}-pools-g2`;

  test('a clash on the SECOND released group 409s before the first is written', async () => {
    // The previous suite's series play the same sides on the same dates; clear them so the
    // only clash is the one this test plants.
    for (const s of await repo.listSeries(TENANT)) await repo.deleteSeries(TENANT, s.id);
    await seedRun(RUN);
    const res0 = await generate(RUN, 'pools', { version: 1 });
    assert.equal(res0.status, 200);
    const generated = (await res0.json()) as GenerateResponse;

    // Both groups released, then moved off their home grounds — so regenerating changes
    // where every game is played, and group 1's regenerate alone is clean.
    const moved: Record<string, unknown[]> = {};
    for (const id of [g1, g2]) {
      const stored = (await repo.getSeries(TENANT, id))!;
      moved[id] = (stored.fixtures as Array<{ id: string }>).map((f) => ({
        ...f,
        venueOverride: `Elsewhere ${id} ${f.id}`,
      }));
      await repo.putSeries(TENANT, {
        ...stored,
        fixtures: moved[id],
        released: true,
        releasedAt: '2026-09-01T00:00:00.000Z',
        approved: true,
      } as Series);
    }
    // Another competition holds the ground group 2's first regenerated fixture needs.
    const target = generated.series[1].fixtures[0] as { date: string; home: string };
    const ground = `${target.home.slice(4).toUpperCase()} Gen Oval`;
    await repo.putSeries(TENANT, {
      id: 'ext-dry-clash',
      name: 'Another competition',
      startDate: target.date,
      teams: ['x', 'y'],
      fixtures: [
        { id: 'x1', round: 1, date: target.date, home: 'x', away: 'y', venueName: ground },
      ],
      released: false,
      releasedAt: null,
      version: 1,
    } as unknown as Series);
    const versionsBefore = await Promise.all([g1, g2].map((id) => repo.getSeries(TENANT, id)));

    const res = await generate(RUN, 'pools', { version: 2, confirmReleasedOverwrite: true });
    assert.equal(res.status, 409);
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.code, 'venue_clash');
    assert.equal(body.clashes![0].with.seriesId, 'ext-dry-clash');
    assert.equal(body.written, undefined, 'nothing was written, so nothing is reported');
    // Neither released series changed — group 1 included.
    for (const [i, id] of [g1, g2].entries()) {
      const after = (await repo.getSeries(TENANT, id))!;
      assert.deepEqual(after.fixtures, moved[id]);
      assert.equal(after.version, versionsBefore[i]!.version);
    }
    assert.equal((await repo.getSeasonRun(TENANT, RUN))!.version, 2);
    await repo.deleteSeries(TENANT, 'ext-dry-clash');
  });
});

describe('POST /season-runs/:id/stages/:specId/generate — warnings', () => {
  test('a pool pairing that cannot be drawn generates a seeded bracket and says so', async () => {
    const KO: StageSpec = {
      id: 'ko',
      name: 'Knockout',
      format: { kind: 'knockout', pairing: 'cross-pool' },
      entrants: { kind: 'manual' },
      schedule: { blockIndex: 1, cadence: { kind: 'weekly' } },
    };
    // No feeding group stage, so there are no qualifying groups to pair across.
    await repo.putSeasonRun(TENANT, {
      id: 'run-warn',
      leagueKey: LEAGUE_KEY,
      seasonLabel: 'Season run-warn',
      structureSnapshot: { id: 'st-gen', name: 'Knockout only', version: 1, stages: [KO] },
      calendarSnapshot: CALENDAR,
      stages: [
        {
          specId: 'ko',
          status: 'ready',
          groups: [{ id: 'g1', label: 'Knockout', entrants: CLUB_IDS.slice(0, 4) }],
        },
      ],
      version: 1,
    } as SeasonRun);
    const res = await generate('run-warn', 'ko', { version: 1 });
    assert.equal(res.status, 200);
    const out = (await res.json()) as GenerateResponse;
    assert.ok(out.series[0].fixtures.length > 0);
    // The snapshot's own name wins over the live structure's.
    assert.equal(out.series[0].seriesType, 'Knockout only');
    assert.deepEqual(out.warnings, [
      'Paired as a seeded bracket, not cross-group; fix the confirmed positions and regenerate',
    ]);
  });

  test('a clean generate carries no warnings', async () => {
    await seedRun('run-nowarn');
    const out = (await (
      await generate('run-nowarn', 'pools', { version: 1 })
    ).json()) as GenerateResponse;
    assert.equal(out.warnings, undefined);
  });
});

describe('POST /season-runs/:id/stages/:specId/generate — affiliation gate', () => {
  // A single all-registered stage: the field is every registered side, gated on the same
  // `isAffiliated` the console preview uses.
  const ALL: StageSpec = {
    id: 'all',
    name: 'League stage',
    format: { kind: 'round-robin', legs: 1 },
    entrants: { kind: 'all-registered' },
    schedule: { blockIndex: 0, cadence: { kind: 'weekly' } },
  };
  const PENDING = 'gen-pending';

  // Last describe in the file, so the extra club it seeds affects no other test.
  async function seedAllRun(id: string, groups: SeasonRun['stages'][number]['groups']) {
    const run = {
      id,
      leagueKey: LEAGUE_KEY,
      seasonLabel: `Season ${id}`,
      // Snapshot overs win over the live setup structure's 40.
      structureSnapshot: { id: 'st-gen', name: 'One stage', version: 1, overs: 20, stages: [ALL] },
      calendarSnapshot: CALENDAR,
      stages: [{ specId: 'all', status: 'ready', groups }],
      version: 1,
    } as SeasonRun;
    await repo.putSeasonRun(TENANT, run);
  }

  before(async () => {
    // Registered for the league, affiliation form still in progress.
    await repo.putClub(TENANT, {
      id: PENDING,
      name: 'Club PENDING',
      leagues: [LEAGUE_KEY],
      ground: { venue: 'PENDING Gen Oval' },
      affiliation: 'in_progress',
    } as unknown as Club);
  });

  test('an unaffiliated club is left out of an all-registered stage', async () => {
    await seedAllRun('run-aff-gated', []);
    const res = await generate('run-aff-gated', 'all', { version: 1 });
    assert.equal(res.status, 200);
    const out = (await res.json()) as GenerateResponse;
    assert.equal(out.series.length, 1);
    assert.deepEqual([...out.series[0].teams].sort(), [...CLUB_IDS].sort());
    assert.ok(!out.series[0].teams.includes(PENDING));
    assert.equal(out.series[0].maxOvers, 20, "the snapshot's overs, not the live structure's");
  });

  test('the same club confirmed into the groups (Include anyway) is generated', async () => {
    const entrants = [...CLUB_IDS, PENDING];
    await seedAllRun('run-aff-included', [{ id: 'g1', label: 'Group A', entrants }]);
    const res = await generate('run-aff-included', 'all', { version: 1 });
    assert.equal(res.status, 200);
    const out = (await res.json()) as GenerateResponse;
    assert.equal(out.series.length, 1);
    assert.ok(out.series[0].teams.includes(PENDING));
    assert.equal(out.series[0].teams.length, CLUB_IDS.length + 1);
  });
});
