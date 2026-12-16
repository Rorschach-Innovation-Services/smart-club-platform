/**
 * Integration tests for the operator's reminder-fixtures upload:
 *   POST /platform/tenants/:slug/fixture-amendments/preview
 *   POST /platform/tenants/:slug/fixture-amendments/confirm
 *
 * In-process dynalite + the REAL Hono app via app.request(), operator auth through the
 * LOCAL_AUTH x-dev-auth bypass (same harness as platform.int.test.ts / umpires.int.test.ts).
 * The workbook is built per test with exceljs in the KZNCU reminder layout. S3 is the only
 * stub (aws-sdk-client-mock): the pre-write backup is a PutObject we inspect.
 *
 * Each test seeds its own tenant slug, so tests never share series state.
 */
import { test, before, after, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import ExcelJS from 'exceljs';
import { mockClient } from 'aws-sdk-client-mock';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';
import type { Club, Series, TenantConfig, Venue } from '../src/types.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubFixtureAmendmentsTest';
dynaliteEnv(DDB_PORT, TABLE);

const devAuthAs = (sub: string, email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub, email, memberships })).toString('base64');
const OPERATOR = devAuthAs('op-1', 'operator@platform', [
  { tenantId: '*', role: 'operator', clubIds: [] },
]);
const ADMIN = devAuthAs('adm-1', 'admin@test', [
  { tenantId: 'fa-auth', role: 'admin', clubIds: [] },
]);
const headers = (auth = OPERATOR) => ({ 'x-dev-auth': auth, 'content-type': 'application/json' });

const SUN = '2026-10-11';

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let s3Mock: ReturnType<typeof mockClient>;

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  app = (await import('../src/index.js')).app;
  repo = await import('../src/repo.js');
});
after(() => stopDynalite(ddb));
beforeEach(() => {
  s3Mock = mockClient(S3Client);
  s3Mock.on(PutObjectCommand).resolves({});
});
afterEach(() => s3Mock.restore());

// ─────────────────────────────── world ───────────────────────────────

const CLUBS = [
  ['alpha', 'Alpha CC', 'Alpha Oval'],
  ['beta', 'Beta CC', 'Beta Park'],
  ['gamma', 'Gamma CC', 'Gamma Field'],
  ['delta', 'Delta CC', 'Delta Fields'],
] as const;
const VENUES: Venue[] = [
  { id: 'v-alpha', name: 'Alpha Oval', homeClubIds: ['alpha'] },
  { id: 'v-beta', name: 'Beta Park', homeClubIds: ['beta'] },
  { id: 'v-gamma', name: 'Gamma Field', homeClubIds: ['gamma'] },
  { id: 'v-delta', name: 'Delta Fields', homeClubIds: ['delta'] },
  { id: 'v-neutral', name: 'Neutral Ground', homeClubIds: [] },
];
const SERIES_ID = 's-prem';

async function seedTenant(slug: string) {
  await repo.putTenantConfig({
    tenant: slug,
    branding: { name: slug, title: slug, logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
  } as unknown as TenantConfig);
  for (const [id, name, ground] of CLUBS)
    await repo.putClub(slug, {
      id,
      name,
      district: 'Test',
      sub: '',
      chair: '',
      affiliation: 'not_started',
      cqi: 0,
      docs: {},
      players: 0,
      teams: 1,
      women: 0,
      juniors: 0,
      color: '#0E7C6B',
      ground: { venue: ground },
      leagues: [],
      version: 1,
    } as unknown as Club);
  for (const v of VENUES) await repo.putVenue(slug, v);
  await repo.putSeries(slug, {
    id: SERIES_ID,
    name: 'Premier League · T20 · Group 1',
    leagueKey: 'premier',
    startDate: '2026-10-04',
    teams: CLUBS.map(([id]) => id),
    participants: CLUBS.map(([id, name]) => ({ teamId: id, clubId: id, name })),
    fixtures: [
      {
        id: 'f1',
        round: 2,
        date: SUN,
        time: '09:00',
        home: 'alpha',
        away: 'beta',
        venueId: 'v-beta',
        venueName: 'Beta Park',
      },
      {
        id: 'f2',
        round: 2,
        date: SUN,
        time: '13:30',
        home: 'gamma',
        away: 'delta',
        venueId: 'v-gamma',
        venueName: 'Gamma Field',
      },
      {
        id: 'f3',
        round: 2,
        date: SUN,
        time: '13:30',
        home: 'beta',
        away: 'gamma',
        venueId: 'v-beta',
        venueName: 'Beta Park',
      },
    ],
    kind: 'series',
    approved: true,
    approvedAt: '2026-09-01T00:00:00.000Z',
    released: true,
    releasedAt: '2026-09-01T00:00:00.000Z',
    version: 5,
  } as unknown as Series);
}

type SheetRow = [string, string, string, string?];
/** A KZNCU-layout reminder workbook: a 09:00 block, then a 13:30 restatement block. */
async function workbook(early: SheetRow[], late: SheetRow[]): Promise<string> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Premier Men Reminder Fixtures');
  const t = (h: number, m: number) => new Date(Date.UTC(1899, 11, 30, h, m));
  const rows: unknown[][] = [
    ['Reminder Fixtures: 10th & 11th October 2026'],
    [],
    ['Premier Men: T20'],
    [],
    ['Group A:'],
    ['Week 2 Fixtures', '', '', t(9, 0), new Date(`${SUN}T00:00:00Z`), 'Venue:'],
    ...early.map(([h, a, v]) => [h, '', 'v', '', a, v]),
    ['', '', '', t(13, 30)],
    ...late.map(([h, a, v]) => [h, '', 'v', '', a, v]),
  ];
  rows.forEach((r, i) => {
    if (r.length) ws.getRow(i + 1).values = r as ExcelJS.CellValue[];
  });
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf).toString('base64');
}

/** The baseline sheet: f1 unchanged, f2 retimed 13:30 → 09:00, f3 moved to Neutral Ground. */
const baseline = () =>
  workbook(
    [
      ['Alpha', 'Beta', 'Beta Park'],
      ['Gamma ', 'Delta', 'Gamma Field'],
    ],
    [['Beta', 'Gamma', 'Neutral Ground']],
  );

const post = (slug: string, op: 'preview' | 'confirm', body: unknown, auth = OPERATOR) =>
  app.request(`/platform/tenants/${slug}/fixture-amendments/${op}`, {
    method: 'POST',
    headers: headers(auth),
    body: JSON.stringify(body),
  });

interface Preview {
  planHash: string;
  counts: Record<string, number>;
  sheets: Array<{
    sheet: string;
    status: string;
    alreadyCorrect: number;
    rows: Array<{ rowId: string; outcome: string; changes?: Array<{ field: string }> }>;
  }>;
  gate: {
    ok: boolean;
    errors: string[];
    introduced: Array<{ key: string; fixture: string; with: string }>;
    preExisting: unknown[];
  };
  officials?: Array<{ seriesId: string; fixtureId: string; umpires: string[] }>;
  touchedSeries: Array<{ id: string; version: number }>;
}

const fixtureOf = async (slug: string, id: string) =>
  ((await repo.getSeries(slug, SERIES_ID))!.fixtures as Array<Record<string, unknown>>).find(
    (f) => f.id === id,
  )!;

// ─────────────────────────────── tests ───────────────────────────────

describe('fixture amendments upload — preview', () => {
  test('operators only', async () => {
    await seedTenant('fa-auth');
    const res = await post('fa-auth', 'preview', { dataBase64: await baseline() }, ADMIN);
    assert.equal(res.status, 403);
  });

  test('unknown tenant 404; bad files refused before reading', async () => {
    assert.equal((await post('fa-nope', 'preview', { dataBase64: await baseline() })).status, 404);
    await seedTenant('fa-bad');
    assert.equal((await post('fa-bad', 'preview', {})).status, 400);
    const notZip = await post('fa-bad', 'preview', {
      filename: 'x.xlsx',
      dataBase64: Buffer.from('a,b,c').toString('base64'),
    });
    assert.equal(notZip.status, 400);
    assert.match(((await notZip.json()) as { error: string }).error, /not an Excel .xlsx/);
    const csv = await post('fa-bad', 'preview', { filename: 'x.csv', dataBase64: 'UEsDBA==' });
    assert.equal(csv.status, 400);
    const huge = await post('fa-bad', 'preview', { dataBase64: 'A'.repeat(2_900_000) });
    assert.equal(huge.status, 413);
    const badSkip = await post('fa-bad', 'preview', {
      dataBase64: await baseline(),
      skipRowIds: [1, 2],
    });
    assert.equal(badSkip.status, 400);
  });

  test('a slim preview with changes, collapsed no-ops and the officials report; writes nothing', async () => {
    await seedTenant('fa-prev');
    await repo.putFixtureOfficials('fa-prev', SERIES_ID, 'f2', {
      umpires: [{ umpireId: 'u1', name: 'J. Umpire' }],
    });
    const res = await post('fa-prev', 'preview', {
      filename: 'reminder.xlsx',
      dataBase64: await baseline(),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('"fixtures"'), 'never the series bodies');
    const pv = JSON.parse(text) as Preview;
    assert.match(pv.planHash, /^[0-9a-f]{64}$/);
    assert.equal(pv.counts['matched-change'], 2);
    assert.equal(pv.counts['matched-no-change'], 1);
    assert.equal(pv.sheets[0].alreadyCorrect, 1);
    assert.deepEqual(
      pv.sheets[0].rows.map((r) => [r.rowId, r.outcome, r.changes?.map((c) => c.field)]),
      [
        ['Premier Men Reminder Fixtures:8', 'matched-change', ['time']],
        ['Premier Men Reminder Fixtures:10', 'matched-change', ['venue']],
      ],
    );
    assert.equal(pv.gate.ok, true);
    assert.deepEqual(pv.officials, [
      { seriesId: SERIES_ID, fixtureId: 'f2', umpires: ['J. Umpire'] },
    ]);
    assert.deepEqual(pv.touchedSeries, [
      { id: SERIES_ID, name: 'Premier League · T20 · Group 1', version: 5 },
    ]);
    assert.equal((await repo.getSeries('fa-prev', SERIES_ID))!.version, 5, 'nothing written');
    assert.equal(s3Mock.commandCalls(PutObjectCommand).length, 0);
  });
});

describe('fixture amendments upload — confirm', () => {
  test('writes the changes after an S3 backup; re-upload is all no-op', async () => {
    await seedTenant('fa-ok');
    const dataBase64 = await baseline();
    const pv = (await (await post('fa-ok', 'preview', { dataBase64 })).json()) as Preview;
    const res = await post('fa-ok', 'confirm', { dataBase64, planHash: pv.planHash });
    assert.equal(res.status, 200);
    const out = (await res.json()) as {
      backupKey: string;
      fixturesAmended: number;
      series: Array<{ seriesId: string; status: string; version: number }>;
      splitSlotRisks: unknown[];
      clubsNotified: boolean;
    };
    assert.equal(out.fixturesAmended, 2);
    assert.deepEqual(
      out.series.map((s) => [s.seriesId, s.status, s.version]),
      [[SERIES_ID, 'written', 6]],
    );
    assert.deepEqual(out.splitSlotRisks, []);
    assert.equal(out.clubsNotified, false);

    // Backup: one PutObject under the unreachable prefix, holding the series as read.
    const puts = s3Mock.commandCalls(PutObjectCommand);
    assert.equal(puts.length, 1);
    const input = puts[0].args[0].input;
    assert.equal(input.Bucket, 'test-uploads');
    assert.match(input.Key!, /^_backups\/fixture-amendments\/fa-ok\/.+\.json$/);
    assert.equal(input.Key, out.backupKey);
    const backup = JSON.parse(String(input.Body)) as { series: Series[]; by: string };
    assert.equal(backup.by, 'operator@platform');
    assert.equal(backup.series[0].version, 5);

    const f2 = await fixtureOf('fa-ok', 'f2');
    assert.equal(f2.time, '09:00');
    const f3 = await fixtureOf('fa-ok', 'f3');
    assert.equal(f3.venueId, 'v-neutral');
    assert.equal(f3.venueName, 'Neutral Ground');
    assert.equal(f3.venueReason, 'Union reminder fixtures upload');

    const again = (await (await post('fa-ok', 'preview', { dataBase64 })).json()) as Preview;
    assert.equal(again.counts['matched-change'], 0);
    assert.equal(again.counts['matched-no-change'], 3);
    const noop = await post('fa-ok', 'confirm', { dataBase64, planHash: again.planHash });
    assert.equal(noop.status, 400);
    assert.equal(((await noop.json()) as { code: string }).code, 'nothing_to_apply');
  });

  test('a manual Set team marker (slots + slotsManual) survives an amendments rewrite', async () => {
    // ADR 0022 §7: if the upload dropped the marker, the medicoach puller would resume
    // overwriting the admin's choice.
    await seedTenant('fa-manual');
    const s = (await repo.getSeries('fa-manual', SERIES_ID))!;
    await repo.updateSeries('fa-manual', SERIES_ID, {
      fixtures: (s.fixtures as Array<Record<string, unknown>>).map((f) =>
        f.id === 'f2'
          ? { ...f, slots: { home: 'tbd:Pool%20winner' }, slotsManual: { home: true } }
          : f,
      ),
      version: s.version,
    });
    const dataBase64 = await baseline(); // retimes f2 13:30 → 09:00
    const pv = (await (await post('fa-manual', 'preview', { dataBase64 })).json()) as Preview;
    const res = await post('fa-manual', 'confirm', { dataBase64, planHash: pv.planHash });
    assert.equal(res.status, 200, await res.clone().text());
    const f2 = await fixtureOf('fa-manual', 'f2');
    assert.equal(f2.time, '09:00', 'the amendment was written');
    assert.equal(f2.home, 'gamma');
    assert.deepEqual(f2.slots, { home: 'tbd:Pool%20winner' });
    assert.deepEqual(f2.slotsManual, { home: true });
  });

  test('fixturesAmended counts only sheet amendments; draft relocations are draftMoves', async () => {
    await seedTenant('fa-moves');
    // A DRAFT fixture on Neutral Ground at 13:30 — the slot f3 takes from the sheet.
    await repo.putSeries('fa-moves', {
      id: 's-draft',
      name: 'Women League · T20',
      leagueKey: 'women',
      startDate: '2026-10-04',
      teams: CLUBS.map(([id]) => id),
      participants: CLUBS.map(([id, name]) => ({ teamId: id, clubId: id, name })),
      fixtures: [
        {
          id: 'd1',
          round: 1,
          date: SUN,
          time: '13:30',
          home: 'delta',
          away: 'alpha',
          venueName: 'Neutral Ground',
        },
      ],
      kind: 'series',
      approved: true,
      approvedAt: '2026-09-01T00:00:00.000Z',
      released: false,
      releasedAt: null,
      version: 1,
    } as unknown as Series);
    const dataBase64 = await baseline();
    const body = { dataBase64, relocateDraftClashes: true };
    const pv = (await (await post('fa-moves', 'preview', body)).json()) as Preview & {
      moves: unknown[];
    };
    assert.equal(pv.moves.length, 1);
    const res = await post('fa-moves', 'confirm', { ...body, planHash: pv.planHash });
    assert.equal(res.status, 200);
    const out = (await res.json()) as { fixturesAmended: number; draftMoves: number };
    assert.equal(out.fixturesAmended, 2, 'the two sheet rows, not the relocated draft');
    assert.equal(out.draftMoves, 1);
  });

  test('a stale or missing planHash is refused with the fresh preview', async () => {
    await seedTenant('fa-stale');
    const dataBase64 = await baseline();
    const pv = (await (await post('fa-stale', 'preview', { dataBase64 })).json()) as Preview;
    // Someone edits the series between preview and confirm.
    const s = (await repo.getSeries('fa-stale', SERIES_ID))!;
    await repo.putSeries('fa-stale', { ...s, version: s.version + 1 });
    const res = await post('fa-stale', 'confirm', { dataBase64, planHash: pv.planHash });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { code: string; preview: Preview };
    assert.equal(body.code, 'plan_changed');
    assert.notEqual(body.preview.planHash, pv.planHash);
    assert.equal((await fixtureOf('fa-stale', 'f2')).time, '13:30', 'nothing written');
    assert.equal(s3Mock.commandCalls(PutObjectCommand).length, 0);
    const missing = await post('fa-stale', 'confirm', { dataBase64 });
    assert.equal(missing.status, 409);
  });

  test('skip toggles: the hash covers them and only ticked rows are written', async () => {
    await seedTenant('fa-skip');
    const dataBase64 = await baseline();
    const full = (await (await post('fa-skip', 'preview', { dataBase64 })).json()) as Preview;
    const skipRowIds = ['Premier Men Reminder Fixtures:10'];
    const pv = (await (
      await post('fa-skip', 'preview', { dataBase64, skipRowIds })
    ).json()) as Preview;
    assert.notEqual(pv.planHash, full.planHash);
    // The un-skipped hash does not confirm a skipped plan.
    const wrong = await post('fa-skip', 'confirm', {
      dataBase64,
      skipRowIds,
      planHash: full.planHash,
    });
    assert.equal(wrong.status, 409);
    const res = await post('fa-skip', 'confirm', { dataBase64, skipRowIds, planHash: pv.planHash });
    assert.equal(res.status, 200);
    assert.equal((await fixtureOf('fa-skip', 'f2')).time, '09:00');
    assert.equal((await fixtureOf('fa-skip', 'f3')).venueId, 'v-beta', 'skipped row untouched');
  });

  test('an introduced clash blocks confirm until overridden by its key, then applies', async () => {
    await seedTenant('fa-clash');
    // Gamma v Delta onto Beta Park at 09:00, which f1 holds.
    const dataBase64 = await workbook(
      [
        ['Alpha', 'Beta', 'Beta Park'],
        ['Gamma', 'Delta', 'Beta Park'],
      ],
      [],
    );
    const pv = (await (await post('fa-clash', 'preview', { dataBase64 })).json()) as Preview;
    // `ok` is plan errors only now; the clash blocks through `introduced`.
    assert.equal(pv.gate.ok, true);
    assert.deepEqual(pv.gate.errors, []);
    assert.equal(pv.gate.introduced.length, 1);
    const [key] = pv.gate.introduced.map((c) => c.key);
    assert.equal(key, `${SERIES_ID}/f1~${SERIES_ID}/f2|betapark`);

    // No keys, or only a stale/foreign one: refused, nothing written or backed up.
    for (const overriddenClashKeys of [undefined, [], ['s-x/f9~s-y/f9|elsewhere']]) {
      const res = await post('fa-clash', 'confirm', {
        dataBase64,
        planHash: pv.planHash,
        ...(overriddenClashKeys ? { overriddenClashKeys } : {}),
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as {
        code: string;
        details: { introduced: Array<{ key: string }> };
      };
      assert.equal(body.code, 'clash_gate');
      assert.deepEqual(
        body.details.introduced.map((c) => c.key),
        [key],
      );
    }
    assert.equal((await fixtureOf('fa-clash', 'f2')).venueId, 'v-gamma');
    assert.equal(s3Mock.commandCalls(PutObjectCommand).length, 0);

    // The key acknowledged (plus an extra, ignored one): applied, and the backup audits it.
    const res = await post('fa-clash', 'confirm', {
      dataBase64,
      planHash: pv.planHash,
      overriddenClashKeys: [key, 'extra~key|ignored'],
    });
    assert.equal(res.status, 200, await res.clone().text());
    const out = (await res.json()) as { fixturesAmended: number; clashesOverridden: number };
    assert.equal(out.fixturesAmended, 1);
    assert.equal(out.clashesOverridden, 1);
    assert.equal((await fixtureOf('fa-clash', 'f2')).venueId, 'v-beta');
    const puts = s3Mock.commandCalls(PutObjectCommand);
    assert.equal(puts.length, 1);
    const backup = JSON.parse(String(puts[0].args[0].input.Body)) as {
      by: string;
      overriddenClashes: Array<{ key: string; line: string }>;
    };
    assert.equal(backup.by, 'operator@platform');
    assert.deepEqual(
      backup.overriddenClashes.map((c) => c.key),
      [key],
    );
    assert.match(backup.overriddenClashes[0].line, /^2026-10-11 09:00 Beta Park: .+ — with .+/);
  });

  test('a clean apply records no overrides', async () => {
    await seedTenant('fa-clean');
    const dataBase64 = await baseline();
    const pv = (await (await post('fa-clean', 'preview', { dataBase64 })).json()) as Preview;
    const res = await post('fa-clean', 'confirm', { dataBase64, planHash: pv.planHash });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { clashesOverridden: number }).clashesOverridden, 0);
    const backup = JSON.parse(String(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input.Body));
    assert.equal('overriddenClashes' in backup, false);
  });

  test('overrides never carry across a changed plan: plan_changed comes first', async () => {
    await seedTenant('fa-clash-stale');
    const dataBase64 = await workbook([['Gamma', 'Delta', 'Beta Park']], []);
    const pv = (await (await post('fa-clash-stale', 'preview', { dataBase64 })).json()) as Preview;
    const s = (await repo.getSeries('fa-clash-stale', SERIES_ID))!;
    await repo.putSeries('fa-clash-stale', { ...s, version: s.version + 1 });
    const res = await post('fa-clash-stale', 'confirm', {
      dataBase64,
      planHash: pv.planHash,
      overriddenClashKeys: pv.gate.introduced.map((c) => c.key),
    });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code: string }).code, 'plan_changed');
    assert.equal((await fixtureOf('fa-clash-stale', 'f2')).venueId, 'v-gamma');
  });

  test('malformed overriddenClashKeys are refused on preview and confirm', async () => {
    await seedTenant('fa-badkeys');
    const dataBase64 = await baseline();
    for (const overriddenClashKeys of [
      'all',
      true,
      [1],
      ['x'.repeat(401)],
      Array.from({ length: 201 }, (_, i) => `k${i}`),
    ])
      for (const op of ['preview', 'confirm'] as const) {
        const res = await post('fa-badkeys', op, {
          dataBase64,
          planHash: 'x',
          overriddenClashKeys,
        });
        assert.equal(res.status, 400, `${op} ${JSON.stringify(overriddenClashKeys).slice(0, 40)}`);
      }
  });

  test('a non-clash plan error still refuses even with every clash overridden', async () => {
    await seedTenant('fa-planerr');
    // A DRAFT on Neutral Ground 13:30 that f3 takes from the sheet; its relocation
    // candidates (Delta Fields, Alpha Oval) are each booked that day by another draft ⇒ no
    // free ground, a real plan error. The sheet also introduces Gamma v Delta onto Beta Park.
    await repo.putSeries('fa-planerr', {
      id: 's-draft',
      name: 'Women League · T20',
      leagueKey: 'women',
      startDate: '2026-10-04',
      teams: CLUBS.map(([id]) => id),
      participants: CLUBS.map(([id, name]) => ({ teamId: id, clubId: id, name })),
      fixtures: [
        {
          id: 'd1',
          round: 1,
          date: SUN,
          time: '13:30',
          home: 'delta',
          away: 'alpha',
          venueName: 'Neutral Ground',
        },
        {
          id: 'd2',
          round: 1,
          date: SUN,
          time: '09:00',
          home: 'gamma',
          away: 'beta',
          venueName: 'Alpha Oval',
        },
        {
          id: 'd3',
          round: 1,
          date: SUN,
          time: '09:00',
          home: 'beta',
          away: 'alpha',
          venueName: 'Delta Fields',
        },
      ],
      kind: 'series',
      approved: true,
      approvedAt: '2026-09-01T00:00:00.000Z',
      released: false,
      releasedAt: null,
      version: 1,
    } as unknown as Series);
    const dataBase64 = await workbook(
      [
        ['Alpha', 'Beta', 'Beta Park'],
        ['Gamma', 'Delta', 'Beta Park'],
      ],
      [['Beta', 'Gamma', 'Neutral Ground']],
    );
    const body = { dataBase64, relocateDraftClashes: true };
    const pv = (await (await post('fa-planerr', 'preview', body)).json()) as Preview;
    assert.equal(pv.gate.ok, false);
    assert.ok(pv.gate.errors.some((e) => /no free all-day ground/.test(e)));
    assert.ok(!pv.gate.errors.some((e) => /would introduce/.test(e)));
    assert.ok(pv.gate.introduced.length > 0);
    const res = await post('fa-planerr', 'confirm', {
      ...body,
      planHash: pv.planHash,
      overriddenClashKeys: pv.gate.introduced.map((c) => c.key),
    });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code: string }).code, 'plan_errors');
    assert.equal(s3Mock.commandCalls(PutObjectCommand).length, 0);
  });

  test('two series introducing clashes, one pair amended on both sides: one key per pair', async () => {
    await seedTenant('fa-multi');
    // A second group of the same competition: the sheet scopes to both.
    await repo.putSeries('fa-multi', {
      id: 's-prem2',
      name: 'Premier League · T20 · Group 2',
      leagueKey: 'premier',
      startDate: '2026-10-04',
      teams: CLUBS.map(([id]) => id),
      participants: CLUBS.map(([id, name]) => ({ teamId: id, clubId: id, name })),
      fixtures: [
        {
          id: 'g1',
          round: 2,
          date: SUN,
          time: '09:00',
          home: 'alpha',
          away: 'gamma',
          venueId: 'v-alpha',
          venueName: 'Alpha Oval',
        },
        {
          id: 'g2',
          round: 2,
          date: SUN,
          time: '13:30',
          home: 'beta',
          away: 'delta',
          venueId: 'v-delta',
          venueName: 'Delta Fields',
        },
      ],
      kind: 'series',
      approved: true,
      approvedAt: '2026-09-01T00:00:00.000Z',
      released: true,
      releasedAt: '2026-09-01T00:00:00.000Z',
      version: 3,
    } as unknown as Series);
    // f2 onto Alpha Oval 09:00 (g1 holds it); f3 AND g2 both onto Neutral Ground 13:30.
    const dataBase64 = await workbook(
      [['Gamma', 'Delta', 'Alpha Oval']],
      [
        ['Beta', 'Gamma', 'Neutral Ground'],
        ['Beta', 'Delta', 'Neutral Ground'],
      ],
    );
    const pv = (await (await post('fa-multi', 'preview', { dataBase64 })).json()) as Preview;
    assert.equal(pv.gate.ok, true);
    const keys = pv.gate.introduced.map((c) => c.key).sort();
    assert.deepEqual(keys, [
      `${SERIES_ID}/f2~s-prem2/g1|alphaoval`,
      `${SERIES_ID}/f3~s-prem2/g2|neutralground`,
    ]);
    // One key short still blocks.
    const partial = await post('fa-multi', 'confirm', {
      dataBase64,
      planHash: pv.planHash,
      overriddenClashKeys: keys.slice(0, 1),
    });
    assert.equal(partial.status, 409);
    assert.equal(((await partial.json()) as { code: string }).code, 'clash_gate');

    const res = await post('fa-multi', 'confirm', {
      dataBase64,
      planHash: pv.planHash,
      overriddenClashKeys: keys,
    });
    assert.equal(res.status, 200, await res.clone().text());
    const out = (await res.json()) as { fixturesAmended: number; clashesOverridden: number };
    assert.equal(out.fixturesAmended, 3);
    assert.equal(out.clashesOverridden, 2);
    assert.equal((await fixtureOf('fa-multi', 'f2')).venueId, 'v-alpha');
    assert.equal((await fixtureOf('fa-multi', 'f3')).venueId, 'v-neutral');
    const g2 = (
      (await repo.getSeries('fa-multi', 's-prem2'))!.fixtures as Array<Record<string, unknown>>
    ).find((f) => f.id === 'g2')!;
    assert.equal(g2.venueId, 'v-neutral');
    const backup = JSON.parse(String(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input.Body));
    assert.deepEqual(
      (backup.overriddenClashes as Array<{ key: string }>).map((c) => c.key).sort(),
      keys,
    );
  });

  test('a 2-surface ground with a third booking: the reported pairs are what confirm needs', async () => {
    await seedTenant('fa-surfaces');
    await repo.putVenue('fa-surfaces', {
      id: 'v-neutral',
      name: 'Neutral Ground',
      homeClubIds: [],
      surfaces: 2,
    } as Venue);
    await repo.putSeries('fa-surfaces', {
      id: 's-other',
      name: 'Women League · T20',
      leagueKey: 'women',
      startDate: '2026-10-04',
      teams: CLUBS.map(([id]) => id),
      participants: CLUBS.map(([id, name]) => ({ teamId: id, clubId: id, name })),
      fixtures: [
        {
          id: 'w1',
          round: 1,
          date: SUN,
          time: '13:30',
          home: 'alpha',
          away: 'delta',
          venueId: 'v-neutral',
          venueName: 'Neutral Ground',
        },
        {
          id: 'w2',
          round: 1,
          date: SUN,
          time: '13:30',
          home: 'gamma',
          away: 'beta',
          venueId: 'v-neutral',
          venueName: 'Neutral Ground',
        },
      ],
      kind: 'series',
      approved: true,
      approvedAt: '2026-09-01T00:00:00.000Z',
      released: true,
      releasedAt: '2026-09-01T00:00:00.000Z',
      version: 1,
    } as unknown as Series);
    // Two bookings fill both surfaces; f3 moving in is the third.
    const dataBase64 = await workbook([], [['Beta', 'Gamma', 'Neutral Ground']]);
    const pv = (await (await post('fa-surfaces', 'preview', { dataBase64 })).json()) as Preview;
    const keys = pv.gate.introduced.map((c) => c.key).sort();
    // The gate names one holder per direction: from f3's side the first booking (w1), from
    // the other series' side w2 (the booking that overflows once f3 is in). Two pairs, both
    // with the amended fixture — never w1~w2, which fit before — and confirm needs both.
    assert.deepEqual(keys, [
      `s-other/w1~${SERIES_ID}/f3|neutralground`,
      `s-other/w2~${SERIES_ID}/f3|neutralground`,
    ]);
    const short = await post('fa-surfaces', 'confirm', {
      dataBase64,
      planHash: pv.planHash,
      overriddenClashKeys: keys.slice(1),
    });
    assert.equal(short.status, 409);
    const res = await post('fa-surfaces', 'confirm', {
      dataBase64,
      planHash: pv.planHash,
      overriddenClashKeys: keys,
    });
    assert.equal(res.status, 200, await res.clone().text());
    const backup = JSON.parse(String(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input.Body));
    assert.deepEqual(
      (backup.overriddenClashes as Array<{ key: string }>).map((c) => c.key).sort(),
      keys,
    );
  });

  test('a failed backup aborts before any write', async () => {
    await seedTenant('fa-nobackup');
    s3Mock.on(PutObjectCommand).rejects(new Error('s3 down'));
    const dataBase64 = await baseline();
    const pv = (await (await post('fa-nobackup', 'preview', { dataBase64 })).json()) as Preview;
    const res = await post('fa-nobackup', 'confirm', { dataBase64, planHash: pv.planHash });
    assert.equal(res.status, 500);
    assert.equal((await repo.getSeries('fa-nobackup', SERIES_ID))!.version, 5);
  });
});

describe('fixture amendments upload — audit trail', () => {
  test('the confirm entry is operator-only: invisible through /admin/audit*', async () => {
    const slug = 'fa-audit';
    await seedTenant(slug);
    const dataBase64 = await baseline();
    const pv = (await (await post(slug, 'preview', { dataBase64 })).json()) as Preview;
    assert.equal((await post(slug, 'confirm', { dataBase64, planHash: pv.planHash })).status, 200);

    type Page = { items: Array<{ id: string; at: string; action: string; visibility: string }> };
    const opPage = (await (
      await app.request(`/platform/tenants/${slug}/audit/entity/series/${SERIES_ID}?limit=200`, {
        headers: headers(),
      })
    ).json()) as Page;
    const entry = opPage.items.find((e) => e.action === 'fixture-amendments.confirm');
    assert.ok(entry, JSON.stringify(opPage.items.map((e) => e.action)));
    assert.equal(entry.visibility, 'operator');

    const tenantAdmin = devAuthAs('adm-audit', 'admin@audit', [
      { tenantId: slug, role: 'admin', clubIds: [] },
    ]);
    const asAdmin = (p: string) =>
      app.request(p, { headers: { ...headers(tenantAdmin), 'x-tenant': slug } });
    const feed = (await (await asAdmin('/admin/audit?limit=200')).json()) as Page;
    assert.ok(!feed.items.some((e) => e.id === entry.id), 'in the tenant feed');
    const hist = (await (
      await asAdmin(`/admin/audit/entity/series/${SERIES_ID}?limit=200`)
    ).json()) as Page;
    assert.ok(!hist.items.some((e) => e.id === entry.id), 'in the series history');
    const read = await asAdmin(`/admin/audit/entry/${encodeURIComponent(entry.at)}/${entry.id}`);
    assert.equal(read.status, 404);
  });
});
