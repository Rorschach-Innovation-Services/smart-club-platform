/**
 * PATCH /competitions/:id with `points: null` — the competition drops its own points and its
 * tables follow the league's rule (bonus included) again. Real Hono app on in-process dynalite.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { TenantConfig } from '../src/types.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubCompetitionsPointsClear';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const T = 'dolphins';
const ADMIN = Buffer.from(
  JSON.stringify({
    sub: 'u',
    email: 'admin@test',
    memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
  }),
).toString('base64');
const BONUS_POINTS = {
  win: 4,
  tie: 2,
  noResult: 2,
  loss: 0,
  bonus: { minRunRateRatio: 1.25, points: 1 },
};

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');

const call = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { 'x-tenant': T, 'x-dev-auth': ADMIN, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

type Meta = { points: Record<string, unknown>; pointsExplicit?: boolean };
const metaOf = async (id: string) =>
  ((await repo.getSeries(T, id)) as unknown as { competition: Meta }).competition;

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
    leagues: [{ key: 'premier', label: 'Premier', district: 'D', points: BONUS_POINTS }],
  } as unknown as TenantConfig);
  for (let i = 1; i <= 4; i++)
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

describe('PATCH /competitions/:id { points: null }', () => {
  test("drops the competition's own points, so the league's apply again", async () => {
    const id = 'c-premier-clear';
    const created = await call('POST', '/competitions', {
      id,
      type: 'league',
      name: 'Premier T20',
      leagueKey: 'premier',
      overs: 20,
      teams: [1, 2, 3, 4].map((i) => ({
        teamId: `c${i}`,
        clubId: `c${i}`,
        name: `Club ${i}`,
        venue: `Ground ${i}`,
      })),
      format: { kind: 'round-robin', legs: 1 },
      schedule: { startDate: '2026-10-10', everyDays: 7, times: ['10:00'] },
      seed: 3,
    });
    assert.equal(created.status, 201, await created.clone().text());

    const own = { win: 2, tie: 1, noResult: 1, loss: 0 };
    assert.equal((await call('PATCH', `/competitions/${id}`, { points: own })).status, 200);
    const chosen = await metaOf(id);
    assert.deepEqual(chosen.points, own);
    assert.equal(chosen.pointsExplicit, true);

    const res = await call('PATCH', `/competitions/${id}`, { points: null });
    assert.equal(res.status, 200, await res.clone().text());
    const meta = await metaOf(id);
    assert.deepEqual(meta.points, { win: 4, tie: 2, noResult: 2, loss: 0 });
    assert.equal('pointsExplicit' in meta, false);

    // The standings now use the league's rule: a bonus is configured, so rows carry BP.
    const t = (await (await call('GET', `/competitions/${id}/standings`)).json()) as {
      tables: Array<{ rows: Array<{ bonusPoints?: number }> }>;
    };
    assert.equal(t.tables[0].rows[0].bonusPoints, 0);

    // A rename alone leaves the points alone.
    assert.equal((await call('PATCH', `/competitions/${id}`, { name: 'Premier' })).status, 200);
    assert.equal('pointsExplicit' in (await metaOf(id)), false);
  });
});
