/**
 * Leagues & tournaments (ADR 0022) — /competitions end to end against the REAL Hono app on
 * in-process dynalite: server-generated draws (preview = create), drafts through the normal
 * series path, league tables from medicoach results, the knockout filled from the group
 * tables, rename/points, regenerate and delete — with the refusals first-class:
 *   invalid spec (every problem listed), unknown club, rep, taken id, released (recall
 *   first), results already in, unknown competition, ground clashes reported on preview.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { Series, StoredFixtureResult, TenantConfig } from '../src/types.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubCompetitions';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const T = 'dolphins';
const devAuth = (email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub: 'u', email, memberships })).toString('base64');
const ADMIN = devAuth('admin@test', [{ tenantId: T, role: 'admin', clubIds: [] }]);
const REP = devAuth('rep@test', [{ tenantId: T, role: 'rep', clubIds: ['c1'] }]);

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');

const call = (method: string, path: string, body?: unknown, auth = ADMIN) =>
  app.request(path, {
    method,
    headers: { 'x-tenant': T, 'x-dev-auth': auth, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
const json = async <X = Record<string, unknown>>(res: Response) => (await res.json()) as X;

type Fx = {
  id: string;
  round: number;
  date: string;
  time?: string;
  home: string;
  away: string;
  slots?: Record<string, string>;
};
type S = Omit<Series, 'fixtures'> & {
  fixtures: Fx[];
  competition: Record<string, unknown>;
  maxOvers: number;
};

const team = (i: number) => ({
  teamId: `c${i}`,
  clubId: `c${i}`,
  name: `Club ${i}`,
  venue: `Ground ${i}`,
});
const spec = (over: Record<string, unknown> = {}) => ({
  type: 'league',
  name: 'Premier T20',
  leagueKey: 'premier',
  overs: 20,
  teams: [1, 2, 3, 4].map(team),
  format: { kind: 'round-robin', legs: 1 },
  schedule: { startDate: '2026-10-10', everyDays: 7, times: ['10:00'] },
  ...over,
});

const result = (
  s: string,
  f: string,
  at: string,
  over: Partial<StoredFixtureResult>,
): StoredFixtureResult => ({
  seriesId: s,
  fixtureId: f,
  ref: `smartclub:${T}:fixture:${s}:${f}`,
  orderAt: at,
  recordedAt: at,
  resultSource: 'live',
  noResult: false,
  storedAt: at,
  ...over,
});

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  ({ app } = await import('../src/index.js'));
  repo = await import('../src/repo.js');
  await repo.putTenantConfig({
    tenant: T,
    branding: { name: 'Dolphins', title: 'Dolphins', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    features: { medicoachSync: true },
  } as unknown as TenantConfig);
  for (let i = 1; i <= 8; i++)
    await repo.createClub(T, {
      id: `c${i}`,
      name: `Club ${i}`,
      district: 'D',
      sub: `sub-${i}`,
      chair: 'Chair',
      affiliation: 'complete',
      cqi: 0,
      docs: {},
      players: 0,
      teams: 0,
      women: 0,
      juniors: 0,
      color: '#123456',
      ground: { venue: `Ground ${i}` },
      leagues: ['premier'],
      version: 1,
    } as never);
});

after(async () => {
  await stopDynalite(ddb);
});

describe('preview', () => {
  test('generates the draw server-side and writes nothing', async () => {
    const res = await call('POST', '/competitions/preview', { ...spec(), seed: 11 });
    assert.equal(res.status, 200);
    const p = await json<{
      id: string;
      series: S[];
      summary: { fixtures: number; rounds: number };
    }>(res);
    assert.match(p.id, /^c-premier-t20-[0-9a-f]{6}$/);
    assert.equal(p.summary.fixtures, 6);
    assert.equal(p.summary.rounds, 3);
    assert.equal(p.series[0].fixtures[0].time, '10:00');
    assert.deepEqual(await repo.listSeries(T), []);
  });

  test('refuses an invalid spec listing every problem, an unknown club, and a rep', async () => {
    let res = await call('POST', '/competitions/preview', spec({ name: '', overs: 0 }));
    assert.equal(res.status, 400);
    const body = await json<{ code: string; problems: string[] }>(res);
    assert.equal(body.code, 'invalid_competition');
    assert.deepEqual(body.problems, [
      'Give it a name.',
      'Overs must be a whole number from 1 to 200.',
    ]);
    res = await call(
      'POST',
      '/competitions/preview',
      spec({ teams: [team(1), { teamId: 'x', clubId: 'nope', name: 'Ghost CC' }] }),
    );
    assert.equal(res.status, 400);
    assert.equal((await json<{ code: string }>(res)).code, 'unknown_team');
    assert.equal((await call('POST', '/competitions/preview', 'not json')).status, 400);
    assert.equal((await call('POST', '/competitions/preview', spec(), REP)).status, 403);
    assert.equal((await call('POST', '/competitions', spec(), REP)).status, 403);
  });

  test('reports ground double-bookings against what is already scheduled', async () => {
    await repo.putSeries(T, {
      id: 's-existing',
      name: 'Existing',
      startDate: '2026-10-10',
      teams: ['c1', 'c5'],
      fixtures: [{ id: 'f1', round: 1, date: '2026-10-10', time: '10:00', home: 'c1', away: 'c5' }],
      released: true,
      releasedAt: '2026-09-01T00:00:00.000Z',
      version: 1,
    } as unknown as Series);
    try {
      // Club 1 is at home on 10 October in the new draw for some seeds — find one that clashes.
      let clashes: string[] = [];
      for (let seed = 0; seed < 20 && !clashes.length; seed++)
        clashes = (
          await json<{ clashes: string[] }>(
            await call('POST', '/competitions/preview', { ...spec(), seed }),
          )
        ).clashes;
      assert.ok(clashes.length > 0);
      assert.match(clashes[0], /Ground 1/);
    } finally {
      await repo.deleteSeries(T, 's-existing');
    }
  });
});

describe('create, tables, rename, delete — a league', () => {
  let id = '';
  test('the preview draw is the draw stored, as a draft', async () => {
    const preview = await json<{ id: string; series: S[] }>(
      await call('POST', '/competitions/preview', { ...spec(), seed: 5 }),
    );
    id = preview.id;
    const res = await call('POST', '/competitions', { ...spec(), seed: 5, id });
    assert.equal(res.status, 201);
    const created = await json<{ series: S[] }>(res);
    assert.deepEqual(
      created.series[0].fixtures.map((f) => [f.home, f.away, f.date]),
      preview.series[0].fixtures.map((f) => [f.home, f.away, f.date]),
    );
    assert.equal(created.series[0].released, false);
    assert.equal(created.series[0].approved, false);
    assert.deepEqual(created.series[0].competition.points, {
      win: 4,
      tie: 2,
      noResult: 2,
      loss: 0,
    });
    assert.equal((await call('POST', '/competitions', { ...spec(), id })).status, 409);
  });

  test('the league table ranks on points then net run rate, from the stored results', async () => {
    const s = (await repo.getSeries(T, id)) as unknown as S;
    const [f1, f2] = s.fixtures;
    await repo.putFixtureResultIfNewer(
      T,
      result(id, f1.id, '2026-10-10T15:00:00.000Z', {
        homeScore: '160/5 (20)',
        awayScore: '120/9 (20)',
        winner: 'home',
      }),
    );
    await repo.putFixtureResultIfNewer(
      T,
      result(id, f2.id, '2026-10-10T15:10:00.000Z', {
        homeScore: '100/2 (10)',
        awayScore: '99/10 (18)',
        winner: 'home',
      }),
    );
    const t = await json<{
      tables: Array<{
        complete: boolean;
        played: number;
        total: number;
        rows: Array<{ teamId: string; points: number; nrr: number | null }>;
      }>;
    }>(await call('GET', `/competitions/${id}/standings`));
    assert.equal(t.tables.length, 1);
    assert.deepEqual([t.tables[0].played, t.tables[0].total, t.tables[0].complete], [2, 6, false]);
    const top = t.tables[0].rows.slice(0, 2);
    assert.deepEqual(
      top.map((r) => r.points),
      [4, 4],
    );
    // f2's winner scored 100 in 10 overs v 99 all out (charged 20 overs): +5.05 beats +2.0.
    assert.equal(top[0].teamId, f2.home);
    assert.equal(top[0].nrr, 5.05);
    assert.equal(t.tables[0].rows.at(-1)!.points, 0);
  });

  test('rename and points apply to every series; bad points are refused', async () => {
    const res = await call('PATCH', `/competitions/${id}`, {
      name: 'Premier League T20',
      points: { win: 2, tie: 1, noResult: 1, loss: 0 },
    });
    assert.equal(res.status, 200);
    const s = (await repo.getSeries(T, id)) as unknown as S;
    assert.equal(s.name, 'Premier League T20');
    assert.deepEqual(s.competition.points, { win: 2, tie: 1, noResult: 1, loss: 0 });
    assert.equal(
      (
        await call('PATCH', `/competitions/${id}`, {
          points: { win: -1, tie: 1, noResult: 1, loss: 0 },
        })
      ).status,
      400,
    );
    assert.equal((await call('PATCH', `/competitions/${id}`, {})).status, 400);
    assert.equal((await call('PATCH', '/competitions/c-nope', { name: 'X' })).status, 404);
  });

  test('regenerate is refused once results are in', async () => {
    const res = await call('POST', `/competitions/${id}/regenerate`, { ...spec(), seed: 9 });
    assert.equal(res.status, 409);
    assert.equal((await json<{ code: string }>(res)).code, 'has_results');
  });

  test('a released competition must be recalled before it is deleted', async () => {
    const s = (await repo.getSeries(T, id)) as unknown as S;
    await call('PATCH', `/series/${id}`, { approved: true, version: s.version });
    const s2 = (await repo.getSeries(T, id)) as unknown as S;
    assert.equal(
      (await call('PATCH', `/series/${id}`, { released: true, version: s2.version })).status,
      200,
    );
    const res = await call('DELETE', `/competitions/${id}`);
    assert.equal(res.status, 409);
    assert.equal((await json<{ code: string }>(res)).code, 'competition_released');
    const s3 = (await repo.getSeries(T, id)) as unknown as S;
    await call('PATCH', `/series/${id}`, { released: false, version: s3.version });
    assert.equal((await call('DELETE', `/competitions/${id}`)).status, 200);
    assert.equal(await repo.getSeries(T, id), null);
    assert.equal(await repo.getFixtureResult(T, id, 'f1'), null, 'its results go with it');
    assert.equal((await call('DELETE', `/competitions/${id}`)).status, 404);
  });
});

describe('a tournament: groups then knockout', () => {
  let id = '';
  test('creates group series and a knockout seeded from the group tables', async () => {
    const res = await call(
      'POST',
      '/competitions',
      spec({
        type: 'tournament',
        name: 'Kingsmead Cup',
        teams: [1, 2, 3, 4, 5, 6, 7, 8].map(team),
        format: { kind: 'groups-knockout', groups: 2, qualifiers: 2, legs: 1 },
      }),
    );
    assert.equal(res.status, 201);
    const body = await json<{ id: string; series: S[] }>(res);
    id = body.id;
    assert.deepEqual(
      body.series.map((s) => s.name),
      ['Kingsmead Cup · Group A', 'Kingsmead Cup · Group B', 'Kingsmead Cup · Knockout'],
    );
    assert.match(body.series[2].fixtures[0].home, /^pos:.*-g1:1$/);
  });

  test('advance waits for unfinished groups, then fills the semis keeping the placeholders', async () => {
    let res = await call('POST', `/competitions/${id}/advance`, {});
    let body = await json<{ filled: number; waiting: string[] }>(res);
    assert.equal(body.filled, 0);
    assert.ok(body.waiting.some((w) => /isn't finished/.test(w)));

    // Every group game: the home side wins.
    for (const g of ['g1', 'g2']) {
      const s = (await repo.getSeries(T, `${id}-${g}`)) as unknown as S;
      for (const f of s.fixtures)
        await repo.putFixtureResultIfNewer(
          T,
          result(s.id as string, f.id, '2026-10-20T15:00:00.000Z', {
            homeScore: '150/5 (20)',
            awayScore: '140/8 (20)',
            winner: 'home',
          }),
        );
    }
    res = await call('POST', `/competitions/${id}/advance`, {});
    body = await json<{ filled: number; waiting: string[] }>(res);
    assert.equal(body.filled, 4);
    const ko = (await repo.getSeries(T, `${id}-ko`)) as unknown as S;
    assert.ok(!/^(pos|win):/.test(ko.fixtures[0].home));
    assert.match(ko.fixtures[0].slots!.home, /^pos:/);
    assert.match(ko.fixtures[2].home, /^win:/, 'the final waits for the semis');
    const t = await json<{ tables: unknown[] }>(await call('GET', `/competitions/${id}/standings`));
    assert.equal(t.tables.length, 2, 'one table per group, none for the knockout');
  });

  test('a league has no knockout to advance', async () => {
    const c = await json<{ id: string }>(
      await call('POST', '/competitions', spec({ name: 'Solo League' })),
    );
    const res = await call('POST', `/competitions/${c.id}/advance`, {});
    assert.equal(res.status, 409);
    assert.equal((await json<{ code: string }>(res)).code, 'no_knockout');
  });
});

describe('regenerate a draft', () => {
  test('a new seed replaces the draw in place; officials on the old draw go', async () => {
    const c = await json<{ id: string; series: S[] }>(
      await call('POST', '/competitions', { ...spec({ name: 'Redraw League' }), seed: 1 }),
    );
    await call('POST', '/umpires', { displayName: 'Ump One' });
    await call('PUT', `/series/${c.id}/fixtures/f1/officials`, { umpires: ['u-ump-one'] });
    const res = await call('POST', `/competitions/${c.id}/regenerate`, {
      ...spec({ name: 'Redraw League' }),
      seed: 99,
    });
    assert.equal(res.status, 200);
    const after = (await repo.getSeries(T, c.id)) as unknown as S;
    assert.notDeepEqual(
      after.fixtures.map((f) => [f.home, f.away]),
      c.series[0].fixtures.map((f) => [f.home, f.away]),
    );
    assert.equal(await repo.getFixtureOfficials(T, c.id, 'f1'), null);
    assert.equal((await call('POST', '/competitions/c-nope/regenerate', spec())).status, 404);
  });

  test('a create that fails mid-way removes the partial new draw and restores the old one', async () => {
    const c = await json<{ id: string; series: S[] }>(
      await call('POST', '/competitions', { ...spec({ name: 'Rollback League' }), seed: 1 }),
    );
    const before = (await repo.getSeries(T, c.id)) as unknown as S;
    const redraw = {
      ...spec({
        type: 'tournament',
        name: 'Rollback League',
        teams: [1, 2, 3, 4, 5, 6, 7, 8].map(team),
        format: { kind: 'groups-knockout', groups: 2, qualifiers: 2, legs: 1 },
      }),
      id: c.id,
    };
    const preview = await json<{ series: S[] }>(
      await call('POST', '/competitions/preview', redraw),
    );
    const newIds = preview.series.map((s) => String(s.id));
    assert.equal(newIds.length, 3);
    // A stray series (not part of this competition) already holds the knockout's id, so the
    // third create 409s after the groups were written — a real mid-loop failure.
    const strayId = newIds[2];
    await repo.putSeries(T, {
      id: strayId,
      name: 'Stray',
      startDate: '2026-10-10',
      teams: [],
      fixtures: [],
      version: 1,
    } as unknown as Series);
    const res = await call('POST', `/competitions/${c.id}/regenerate`, redraw);
    assert.equal(res.status, 500);
    const body = await json<{ code: string; restored: boolean }>(res);
    assert.equal(body.code, 'regenerate_failed');
    assert.equal(body.restored, true);
    for (const sid of newIds.slice(0, 2).filter((x) => x !== c.id))
      assert.equal(await repo.getSeries(T, sid), null);
    const back = (await repo.getSeries(T, c.id)) as unknown as S;
    assert.equal(back.version, before.version);
    assert.deepEqual(back.fixtures, before.fixtures);
    assert.deepEqual(back.competition, before.competition);
    // The stray series was never the regenerate's to touch.
    assert.equal(((await repo.getSeries(T, strayId)) as Series).name, 'Stray');
    // The old draw is back, so medicoach is NOT told to delete it.
    assert.deepEqual(
      (await repo.listPendingSync(T)).filter((r) => r.seriesId === c.id && r.op === 'delete'),
      [],
    );
  });
});

describe('medicoach delete propagation (contract §2 delete ops)', () => {
  const deletesOf = async (seriesId: string) =>
    (await repo.listPendingSync(T))
      .filter((r) => r.seriesId === seriesId && r.op === 'delete')
      .map((r) => r.fixtureId)
      .sort();
  const fixtureIds = (s: S) => s.fixtures.map((f) => f.id).sort();

  test('DELETE /competitions/:id queues a delete for every fixture (a recalled draw may be carried)', async () => {
    const c = await json<{ id: string; series: S[] }>(
      await call('POST', '/competitions', { ...spec({ name: 'Gone League' }), seed: 3 }),
    );
    assert.equal((await call('DELETE', `/competitions/${c.id}`)).status, 200);
    assert.equal(await repo.getSeries(T, c.id), null);
    assert.deepEqual(await deletesOf(c.id), fixtureIds(c.series[0]));
  });

  // Named "League · Stream" so the create's competition/group is unambiguous (create-payload.ts);
  // a plainly named league competition shares the empty group label with its siblings and is
  // refused (awaiting carry).
  test('regenerate → release → upserts bounce `unmapped` → creates queued for the next run', async () => {
    const { flushScheduleOutbox } = await import('../src/medicoach-sync/schedule.js');
    const c = await json<{ id: string; series: S[] }>(
      await call('POST', '/competitions', {
        ...spec({
          name: 'Premier · Flow T20',
          schedule: { startDate: '2027-03-06', everyDays: 7, times: ['10:00'] },
        }),
        seed: 6,
      }),
    );
    const regen = await call('POST', `/competitions/${c.id}/regenerate`, {
      // One more team: a bigger draw, so it reuses the old ids f1..f6 AND adds new ones.
      ...spec({
        name: 'Premier · Flow T20',
        teams: [1, 2, 3, 4, 5].map(team),
        schedule: { startDate: '2027-03-06', everyDays: 7, times: ['10:00'] },
      }),
      seed: 7,
    });
    assert.equal(regen.status, 200);
    for (const body of [{ approved: true }, { released: true }]) {
      const cur = (await repo.getSeries(T, c.id))!;
      const r = await call('PATCH', `/series/${c.id}`, { ...body, version: cur.version });
      assert.equal(r.status, 200, await r.text());
    }
    const sent: Array<{ ref: string; op?: string }> = [];
    const out = await flushScheduleOutbox(T, 'cron', {
      repo,
      url: 'http://medicoach.test',
      secret: 's',
      log: () => {},
      fetch: (async (_u: string, init: RequestInit) => {
        const changes = JSON.parse(String(init.body)).changes as Array<{
          ref: string;
          op?: string;
        }>;
        sent.push(...changes);
        return new Response(
          JSON.stringify({
            version: 1,
            results: changes.map((ch) => ({
              ref: ch.ref,
              status: ch.op === 'delete' ? 'deleted' : ch.op === 'create' ? 'created' : 'unmapped',
            })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    const mine = (r: { ref: string }) => r.ref.includes(`:fixture:${c.id}:`);
    const oldIds = new Set(c.series[0].fixtures.map((f) => f.id));
    const now = (await repo.getSeries(T, c.id)) as unknown as S;
    const reused = fixtureIds(now).filter((id) => oldIds.has(id));
    const fresh = fixtureIds(now).filter((id) => !oldIds.has(id));
    assert.ok(reused.length && fresh.length);
    const idOf = (ref: string) => ref.split(':').pop()!;
    // The old draw's copies are deleted.
    assert.deepEqual(
      sent
        .filter((ch) => mine(ch) && ch.op === 'delete')
        .map((ch) => idOf(ch.ref))
        .sort(),
      [...oldIds].sort(),
    );
    // New ids went out as upserts, bounced `unmapped`, and are queued as creates.
    assert.deepEqual(
      sent
        .filter((ch) => mine(ch) && !ch.op)
        .map((ch) => idOf(ch.ref))
        .sort(),
      fresh,
    );
    assert.ok((out.counts.convertedToCreate ?? 0) >= fresh.length, JSON.stringify(out.counts));
    const queued = (await repo.listPendingSync(T)).filter(
      (r) => r.seriesId === c.id && r.op === 'create',
    );
    assert.deepEqual(queued.map((r) => r.fixtureId).sort(), fresh);
    // A reused id names a different match than the copy being deleted: it awaits a carry.
    const awaiting = (await repo.listMcAwait(T)).find((r) => r.seriesId === c.id)?.refs ?? [];
    assert.deepEqual(awaiting.map(idOf).sort(), reused);
  });

  test('regenerate queues deletes for the old draw once the new one landed', async () => {
    const c = await json<{ id: string; series: S[] }>(
      await call('POST', '/competitions', { ...spec({ name: 'Swap League' }), seed: 4 }),
    );
    const res = await call('POST', `/competitions/${c.id}/regenerate`, {
      ...spec({ name: 'Swap League' }),
      seed: 5,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await deletesOf(c.id), fixtureIds(c.series[0]));
  });
});

describe('advance onto a stacked finals ground (ADR 0022 §7, clash-gate asymmetry)', () => {
  // ADR 0022: advance fills a knockout side the way the medicoach puller does, so a slot fill
  // is judged like the puller's (which writes without the in-season gate): resolving a
  // placeholder on an unchanged date/time/ground never counts as an INTRODUCED clash. A
  // finals day the union stacked on one ground must not block advance; manual Set team and
  // any date/time/venue edit stay gated.
  test('a released knockout advances even when the semi lands on an already-booked ground', async () => {
    const c = await json<{ id: string }>(
      await call(
        'POST',
        '/competitions',
        spec({
          type: 'tournament',
          name: 'Stack Cup',
          teams: [1, 2, 3, 4, 5, 6, 7, 8].map(team),
          format: { kind: 'groups-knockout', groups: 2, qualifiers: 2, legs: 1 },
          schedule: { startDate: '2027-03-06', everyDays: 7, times: ['10:00'] },
        }),
      ),
    );
    for (const g of ['g1', 'g2']) {
      const s = (await repo.getSeries(T, `${c.id}-${g}`)) as unknown as S;
      for (const f of s.fixtures)
        await repo.putFixtureResultIfNewer(
          T,
          result(s.id as string, f.id, '2027-04-20T15:00:00.000Z', {
            homeScore: '150/5 (20)',
            awayScore: '140/8 (20)',
            winner: 'home',
          }),
        );
    }
    // Release the knockout in place (its placeholders resolve to no ground: no clash yet).
    const ko = (await repo.getSeries(T, `${c.id}-ko`)) as unknown as S;
    await repo.updateSeries(
      T,
      ko.id as string,
      {
        released: true,
        approved: true,
        releasedAt: '2027-03-01T00:00:00.000Z',
        version: ko.version,
      } as never,
    );
    // Another released series already books EVERY club ground at the semis' slot.
    const sf = ko.fixtures[0];
    await repo.putSeries(T, {
      id: 's-stack',
      name: 'Stacked finals day',
      leagueKey: 'other',
      startDate: sf.date,
      teams: [],
      fixtures: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({
        id: `f${i}`,
        round: 1,
        date: sf.date,
        time: sf.time,
        home: `x${i}`,
        away: `y${i}`,
        venueName: `Ground ${i}`,
      })),
      kind: 'series',
      approved: true,
      released: true,
      releasedAt: '2027-03-01T00:00:00.000Z',
      version: 1,
    } as unknown as Series);
    try {
      const res = await call('POST', `/competitions/${c.id}/advance`, {});
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal((await json<{ filled: number }>(res)).filled, 4);
      const after = (await repo.getSeries(T, `${c.id}-ko`)) as unknown as S;
      assert.ok(!/^pos:/.test(after.fixtures[0].home), 'the semi is filled');

      // A schedule change on the same write path is still gated: moving the final onto a
      // booked ground at the stacked slot is refused.
      const fin = after.fixtures[2];
      const moved = await call('PATCH', `/series/${c.id}-ko`, {
        fixtures: after.fixtures.map((f) =>
          f.id === fin.id ? { ...f, date: sf.date, time: sf.time, venueName: 'Ground 1' } : f,
        ),
        version: after.version,
      });
      assert.equal(moved.status, 409);
      assert.equal((await json<{ code: string }>(moved)).code, 'venue_clash');
    } finally {
      await repo.deleteSeries(T, 's-stack');
    }
  });
});

describe('league points (resolvePoints): bonus points in the tables and the knockout seeding', () => {
  const BONUS_POINTS = {
    win: 4,
    tie: 2,
    noResult: 2,
    loss: 0,
    bonus: { minRunRateRatio: 1.25, points: 1 },
  };
  let id = '';
  let A = '';
  let B = '';

  test('a group decided by bonus points: without them the other side tops it on NRR', async () => {
    const res = await call(
      'POST',
      '/competitions',
      spec({
        type: 'tournament',
        name: 'Bonus Cup',
        teams: [1, 2, 3, 4, 5, 6, 7, 8].map(team),
        format: { kind: 'groups-knockout', groups: 2, qualifiers: 2, legs: 1 },
        schedule: { startDate: '2027-01-09', everyDays: 7, times: ['10:00'] },
      }),
    );
    assert.equal(res.status, 201);
    id = (await json<{ id: string }>(res)).id;
    // No points were sent: the competition carries the default stamp, not a choice.
    const g1 = (await repo.getSeries(T, `${id}-g1`)) as unknown as S;
    assert.equal(g1.competition.pointsExplicit, undefined);
    const [a, b, c, d] = (g1.participants as Array<{ teamId: string }>).map((p) => p.teamId);
    [A, B] = [a, b];
    const play = async (w: string, ws: string, l: string, ls: string) => {
      const f = g1.fixtures.find((x) => [x.home, x.away].sort().join() === [w, l].sort().join())!;
      await repo.putFixtureResultIfNewer(
        T,
        result(id + '-g1', f.id, '2027-01-20T15:00:00.000Z', {
          homeScore: f.home === w ? ws : ls,
          awayScore: f.home === w ? ls : ws,
          winner: f.home === w ? 'home' : 'away',
        }),
      );
    };
    // A: two bonus wins (7.5 v 5.75 an over = 1.30×) and a narrow loss to B.
    await play(a, '150/5 (20)', c, '115/9 (20)');
    await play(a, '150/5 (20)', d, '115/9 (20)');
    await play(b, '141/5 (20)', a, '140/8 (20)');
    // B: one huge bonus win, one narrow loss — the better NRR.
    await play(b, '220/2 (20)', c, '80/10 (15.2)');
    await play(d, '141/5 (20)', b, '140/8 (20)');
    await play(c, '141/5 (20)', d, '140/8 (20)');
    // Group 2 complete too (home wins), so the knockout can be filled.
    const g2 = (await repo.getSeries(T, `${id}-g2`)) as unknown as S;
    for (const f of g2.fixtures)
      await repo.putFixtureResultIfNewer(
        T,
        result(`${id}-g2`, f.id, '2027-01-20T15:00:00.000Z', {
          homeScore: '150/5 (20)',
          awayScore: '140/8 (20)',
          winner: 'home',
        }),
      );

    type Row = { teamId: string; points: number; bonusPoints?: number };
    const table = async () =>
      (
        await json<{ tables: Array<{ rows: Row[] }> }>(
          await call('GET', `/competitions/${id}/standings`),
        )
      ).tables[0].rows;
    const before = await table();
    assert.deepEqual(
      before.slice(0, 2).map((r) => [r.teamId, r.points]),
      [
        [B, 8],
        [A, 8],
      ],
    );
    assert.equal(before[0].bonusPoints, undefined, 'no bonus configured ⇒ no BP key');
  });

  test("the league's bonus points apply to the standings and seed the knockout", async () => {
    const cfg = (await repo.getTenantConfig(T))!;
    await repo.putTenantConfig({
      ...cfg,
      leagues: [{ key: 'premier', label: 'Premier', district: 'D', points: BONUS_POINTS }],
    } as TenantConfig);
    const rows = (
      await json<{
        tables: Array<{ rows: Array<{ teamId: string; points: number; bonusPoints?: number }> }>;
      }>(await call('GET', `/competitions/${id}/standings`))
    ).tables[0].rows;
    assert.deepEqual(
      rows.slice(0, 2).map((r) => [r.teamId, r.points, r.bonusPoints]),
      [
        [A, 10, 2],
        [B, 9, 1],
      ],
    );

    const res = await call('POST', `/competitions/${id}/advance`, {});
    assert.equal(res.status, 200, await res.clone().text());
    const ko = (await repo.getSeries(T, `${id}-ko`)) as unknown as S;
    const sideOf = (slot: string) => {
      const f = ko.fixtures.find((x) => x.slots?.home === slot || x.slots?.away === slot)!;
      return f.slots!.home === slot ? f.home : f.away;
    };
    assert.equal(sideOf(`pos:${id}-g1:1`), A, 'the bonus-inclusive group winner is seeded first');
    assert.equal(sideOf(`pos:${id}-g1:2`), B);
  });

  test('points the admin sets on the competition override the league (pointsExplicit)', async () => {
    const res = await call('PATCH', `/competitions/${id}`, {
      points: { win: 4, tie: 2, noResult: 2, loss: 0 },
    });
    assert.equal(res.status, 200);
    const g1 = (await repo.getSeries(T, `${id}-g1`)) as unknown as S;
    assert.equal(g1.competition.pointsExplicit, true);
    const rows = (
      await json<{ tables: Array<{ rows: Array<{ teamId: string; points: number }> }> }>(
        await call('GET', `/competitions/${id}/standings`),
      )
    ).tables[0].rows;
    assert.deepEqual(
      rows.slice(0, 2).map((r) => [r.teamId, r.points]),
      [
        [B, 8],
        [A, 8],
      ],
    );
  });

  test('a tenant-admin leagues save (rename) keeps the operator-set points; the operator validates them', async () => {
    const OPERATOR = devAuth('operator@platform', [
      { tenantId: '*', role: 'operator', clubIds: [] },
    ]);
    const put = await call('PUT', '/tenant/config', {
      leagues: [
        {
          key: 'premier',
          label: 'Premier League',
          district: 'D',
          points: { win: 9, tie: 0, noResult: 0, loss: 0 },
        },
      ],
    });
    assert.equal(put.status, 200, await put.clone().text());
    let league = (await repo.getTenantConfig(T))!.leagues![0];
    assert.equal(league.label, 'Premier League');
    assert.deepEqual(league.points, BONUS_POINTS, 'renamed, points untouched (and not forged)');

    const opPut = (leagues: unknown) =>
      call('PUT', `/platform/tenants/${T}`, { leagues }, OPERATOR);
    for (const points of [
      { win: 4, tie: 2, noResult: 2 },
      { win: 4, tie: 2, noResult: 2, loss: 21 },
      { win: 4, tie: 2, noResult: 2, loss: 0, bonus: { minRunRateRatio: 0.9, points: 1 } },
      { win: 4, tie: 2, noResult: 2, loss: 0, bonus: { minRunRateRatio: 1.25, points: 1.5 } },
      { win: 4, tie: 2, noResult: 2, loss: 0, extra: 1 },
    ]) {
      const r = await opPut([{ key: 'premier', label: 'Premier League', district: 'D', points }]);
      assert.equal(r.status, 400, JSON.stringify(points));
    }
    // Absent keeps what is stored (an older portal tab); a valid rule replaces it; null clears.
    assert.equal(
      (await opPut([{ key: 'premier', label: 'Premier League', district: 'D' }])).status,
      200,
    );
    assert.deepEqual((await repo.getTenantConfig(T))!.leagues![0].points, BONUS_POINTS);
    const emcu = { win: 2, tie: 1, noResult: 1, loss: 0 };
    assert.equal(
      (await opPut([{ key: 'premier', label: 'Premier League', district: 'D', points: emcu }]))
        .status,
      200,
    );
    assert.deepEqual((await repo.getTenantConfig(T))!.leagues![0].points, emcu);
    assert.equal(
      (await opPut([{ key: 'premier', label: 'Premier League', district: 'D', points: null }]))
        .status,
      200,
    );
    league = (await repo.getTenantConfig(T))!.leagues![0];
    assert.equal(league.points, undefined);
  });
});
