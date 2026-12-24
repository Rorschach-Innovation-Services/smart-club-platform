/**
 * import-promotion-women-t20: workbook parsing (exceljs, built in memory), the pure import
 * plan, the whole-tenant clash gate, the same-ground overlap report, the release plan and the
 * sync-mapped refusal. No repo.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import {
  parseWorkbook,
  planImport,
  planRelease,
  clashGate,
  findGroundOverlaps,
  syncMappedRefusals,
  validateRows,
  GROUPS,
  SERIES_IDS,
  VENUE_REASON,
  type SheetRow,
} from '../src/import-promotion-women-t20.js';
import { venueAliasesFor } from '../src/venue-clash.js';
import type { Club, Series, TenantConfig, Venue } from '../src/types.js';

// ── A valid three-round workbook: per group, each Sunday is one Hamiltonian 5-cycle of K5. ──

const SUNDAYS = [
  '2026-11-15',
  '2026-11-22',
  '2026-11-29',
  '2026-12-06',
  '2027-01-24',
  '2027-01-31',
];
const GROUNDS_BY_GROUP: Record<string, [string, string]> = {
  'Group A': ['Highbury 1', 'Highbury 2'],
  'Group B': ['K2 Manor 1', 'K2 Manor 2'],
  'Group C': ['Newlands', 'Varsity 4'],
};
// Slots: [time, ground index]; same-time games never share a team.
const SLOTS: Array<[string, 0 | 1]> = [
  ['08:00', 0],
  ['08:00', 1],
  ['11:30', 0],
  ['15:00', 0],
  ['15:00', 1],
];
const CYCLES: Array<Array<[number, number]>> = [
  [
    [0, 1],
    [2, 3],
    [4, 0],
    [1, 2],
    [3, 4],
  ],
  [
    [0, 2],
    [1, 3],
    [2, 4],
    [4, 1],
    [3, 0],
  ],
];

function sheetRows(): SheetRow[] {
  const rows: SheetRow[] = [];
  SUNDAYS.forEach((date, s) => {
    GROUPS.forEach((g, gi) => {
      const names = Object.keys(g.teams);
      CYCLES[s % 2].forEach(([a, b], k) => {
        const [time, gr] = SLOTS[k];
        rows.push({
          matchId: `PW${String(s * 15 + gi * 5 + k + 1).padStart(3, '0')}`,
          round: Math.floor(s / 2) + 1,
          date,
          time,
          group: g.label,
          ground: GROUNDS_BY_GROUP[g.label][gr],
          team1: names[a],
          team2: names[b],
          row: 0,
        });
      });
    });
  });
  return rows;
}

const utcDate = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/** The union workbook's layout: title rows, header on row 5, "All Fixtures" + group tabs. */
async function workbook(
  rows: SheetRow[],
  tabEdit: (r: SheetRow) => SheetRow = (r) => r,
): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  const main = wb.addWorksheet('All Fixtures');
  main.getRow(1).getCell(1).value = 'PROMOTION WOMEN • T20 FIXTURES';
  main.getRow(5).values = [
    'Match ID',
    'Round',
    'Sunday',
    'Date',
    'Start',
    'Group',
    'Ground',
    'Team 1',
    'Team 2',
  ];
  rows.forEach((r, i) => {
    main.getRow(6 + i).values = [
      r.matchId,
      r.round,
      1,
      utcDate(r.date),
      r.time,
      r.group,
      r.ground,
      r.team1,
      r.team2,
    ];
  });
  for (const g of GROUPS) {
    const ws = wb.addWorksheet(g.label);
    ws.getRow(5).values = ['Match ID', 'Round', 'Date', 'Start', 'Ground', 'Team 1', 'Team 2'];
    rows
      .filter((r) => r.group === g.label)
      .map(tabEdit)
      .forEach((r, i) => {
        // A time-formatted cell reads back as a 1899-epoch Date.
        const start = r.time === '08:30' ? new Date(Date.UTC(1899, 11, 30, 8, 30)) : r.time;
        ws.getRow(6 + i).values = [
          r.matchId,
          r.round,
          utcDate(r.date),
          start,
          r.ground,
          r.team1,
          r.team2,
        ];
      });
  }
  // Round-trip through bytes, like reading the real file.
  const out = new ExcelJS.Workbook();
  await out.xlsx.load(await wb.xlsx.writeBuffer());
  return out;
}

// ── Stored tenant ──

const venues: Venue[] = [
  { id: 'v-highbury-1', name: 'Highbury 1', surfaces: 1, homeClubIds: ['umlazi-cricket-club'] },
  { id: 'v-highbury-2', name: 'Highbury 2', surfaces: 1, homeClubIds: ['umlazi-cricket-club'] },
  { id: 'v-newlands-oval', name: 'Newlands Oval', surfaces: 1, lat: -29.8, lon: 30.98 },
  { id: 'v-varsity-4', name: 'Varsity 4', surfaces: 1, homeClubIds: ['ukzn-cricket-club'] },
];
const clubs: Club[] = [];

function womenSeries(g: (typeof GROUPS)[number], over: Partial<Series> = {}): Series {
  const teamIds = Object.values(g.teams);
  const fixtures = Array.from({ length: 40 }, (_, i) => ({
    id: `f${i + 1}`,
    round: 1,
    date: '2026-10-24',
    time: '08:30',
    home: teamIds[i % 5],
    away: teamIds[(i + 1) % 5],
    venueName: 'Somewhere Old',
  }));
  return {
    id: g.seriesId,
    name: `Promotion Women’s League · T20 · ${g.label}`,
    startDate: '2026-10-24',
    endDate: '2027-02-21',
    teams: teamIds,
    participants: teamIds.map((t) => ({
      teamId: t,
      clubId: t.startsWith('tm_umlazi') ? 'umlazi-cricket-club' : t,
      name: t,
    })),
    fixtures,
    leagueKey: 'promotion-women-s-league',
    maxOvers: 20,
    approved: true,
    approvedAt: '2026-08-17T11:55:50.247Z',
    released: false,
    releasedAt: null,
    version: 16,
    ...over,
  } as Series;
}

function otherSeries(
  id: string,
  name: string,
  fixtures: Array<Record<string, unknown>>,
  maxOvers = 20,
): Series {
  return {
    id,
    name,
    startDate: '2026-10-10',
    teams: [],
    fixtures,
    maxOvers,
    released: true,
    releasedAt: '2026-10-01T00:00:00.000Z',
    version: 3,
  } as unknown as Series;
}

const tenant = (extra: Series[] = []) => [...GROUPS.map((g) => womenSeries(g)), ...extra];

/** The tenant after a successful import. */
function imported(all: Series[]): Series[] {
  const plan = planImport(sheetRows(), all, venues);
  assert.deepEqual(plan.errors, []);
  return all.map((s) => plan.changes.find((c) => c.seriesId === s.id)?.next ?? s);
}

describe('parseWorkbook', () => {
  test('reads all 90 rows from "All Fixtures" with ISO dates and HH:MM starts', async () => {
    const parsed = parseWorkbook(await workbook(sheetRows()));
    assert.deepEqual(parsed.errors, []);
    assert.deepEqual(parsed.warnings, []);
    assert.equal(parsed.rows.length, 90);
    assert.deepEqual({ ...parsed.rows[0], row: 0 }, { ...sheetRows()[0], row: 0 });
  });

  test('a group tab that differs is a warning; "All Fixtures" wins', async () => {
    const parsed = parseWorkbook(
      await workbook(sheetRows(), (r) => (r.matchId === 'PW001' ? { ...r, time: '08:30' } : r)),
    );
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.warnings.length, 1);
    assert.match(parsed.warnings[0], /Group A tab: PW001 start "08:30" ≠ "All Fixtures" "08:00"/);
    assert.equal(parsed.rows.find((r) => r.matchId === 'PW001')?.time, '08:00');
  });
});

describe('planImport', () => {
  test('replaces each series with its 30 fixtures, ids above the high-water mark', () => {
    const plan = planImport(sheetRows(), tenant(), venues);
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.changes.length, 3);
    for (const c of plan.changes) {
      const fx = c.next.fixtures as Array<Record<string, unknown>>;
      assert.equal(fx.length, 30);
      assert.deepEqual(
        fx.map((f) => f.id),
        Array.from({ length: 30 }, (_, i) => `f${41 + i}`),
      );
      assert.equal(c.next.startDate, '2026-11-15');
      assert.equal(c.next.endDate, '2027-01-31');
      assert.equal(c.next.maxFixtureIdEver, 70);
      assert.equal(c.next.released, false);
      assert.equal(c.next.version, 16, 'version is bumped by the writer, not the plan');
      for (const f of fx) {
        assert.equal(f.venueLocked, true);
        assert.equal(f.venueReason, VENUE_REASON);
      }
    }
    // New K2 grounds are created, never invented: no address or coords.
    assert.deepEqual(
      plan.venuesToCreate.map((v) => [v.id, v.name, v.surfaces, v.lat, v.address]),
      [
        ['v-k2-manor-1', 'K2 Manor 1', 1, undefined, undefined],
        ['v-k2-manor-2', 'K2 Manor 2', 1, undefined, undefined],
      ],
    );
    const gb = plan.changes.find((c) => c.seriesId === SERIES_IDS[1])!;
    const first = (gb.next.fixtures as Array<Record<string, unknown>>)[0];
    assert.equal(first.venueId, 'v-k2-manor-1');
    assert.equal('venueLat' in first, false);
    const gc = plan.changes.find((c) => c.seriesId === SERIES_IDS[2])!;
    const newlands = (gc.next.fixtures as Array<Record<string, unknown>>)[0];
    assert.deepEqual([newlands.venueName, newlands.venueLat], ['Newlands Oval', -29.8]);
    // Umlazi at Highbury: a home ground.
    const ga = plan.changes.find((c) => c.seriesId === SERIES_IDS[0])!;
    const umlaziHome = (ga.next.fixtures as Array<Record<string, unknown>>).find(
      (f) => f.home === GROUPS[0].teams['Umlazi A'],
    )!;
    assert.equal(umlaziHome.venueStatus, 'home');
    // The stored series is untouched.
    assert.equal((tenant()[0].fixtures as unknown[]).length, 40);
  });

  test('ids climb above a stored maxFixtureIdEver too', () => {
    const all = tenant();
    all[0] = { ...all[0], maxFixtureIdEver: 55 } as Series;
    const plan = planImport(sheetRows(), all, venues);
    assert.equal((plan.changes[0].next.fixtures as Array<{ id: string }>)[0].id, 'f56');
  });

  test('raw-export storage keys do not ride into the write', () => {
    const all = tenant();
    all[0] = { ...all[0], gsi1sk: '2026-10-24', pk: 'x', sk: 'META' } as Series;
    const plan = planImport(sheetRows(), all, venues);
    assert.equal('gsi1sk' in plan.changes[0].next, false);
    assert.equal('pk' in plan.changes[0].next, false);
  });

  test('a wrong row count is a hard error', () => {
    const plan = planImport(sheetRows().slice(1), tenant(), venues);
    assert.ok(plan.errors.some((e) => /89 fixtures, expected 90/.test(e)));
    assert.equal(plan.changes.length, 0);
  });

  test('an unknown team, an unknown ground and a team from another group are hard errors', () => {
    const rows = sheetRows();
    rows[0] = { ...rows[0], team1: 'Mystery XI' };
    rows[1] = { ...rows[1], ground: 'Cato Manor 1' };
    rows[2] = { ...rows[2], team2: 'UKZN' }; // a Group B side in Group A
    const { errors } = validateRows(rows);
    assert.ok(errors.some((e) => /unknown team "Mystery XI" in Group A/.test(e)));
    assert.ok(errors.some((e) => /unknown ground "Cato Manor 1"/.test(e)));
    assert.ok(errors.some((e) => /team "UKZN" belongs to Group B, not Group A/.test(e)));
  });

  test('a ground holding two overlapping games is a hard error', () => {
    const rows = sheetRows();
    rows[2] = { ...rows[2], time: '10:00' }; // 10:00 on Highbury 1 overlaps 08:00 (+180)
    const { errors } = validateRows(rows);
    assert.ok(
      errors.some((e) => /Highbury 1 on 2026-11-15: PW001 08:00 overlaps PW003 10:00/.test(e)),
    );
  });

  test('a released series is refused', () => {
    const all = tenant();
    all[1] = { ...all[1], released: true } as Series;
    const plan = planImport(sheetRows(), all, venues);
    assert.equal(plan.casFailed, true);
    assert.ok(plan.errors.some((e) => /gb: already RELEASED/.test(e)));
  });

  test('participants that are not exactly the five sides are refused', () => {
    const all = tenant();
    all[2] = {
      ...all[2],
      participants: all[2].participants!.slice(0, 4),
    } as Series;
    const plan = planImport(sheetRows(), all, venues);
    assert.equal(plan.casFailed, true);
    assert.ok(plan.errors.some((e) => /gc: participants/.test(e)));
  });

  test('a stored state other than f1..f40 is refused', () => {
    const all = tenant();
    all[0] = { ...all[0], fixtures: (all[0].fixtures as unknown[]).slice(0, 39) } as Series;
    const plan = planImport(sheetRows(), all, venues);
    assert.equal(plan.casFailed, true);
  });

  test('a second run reports already applied', () => {
    const plan = planImport(sheetRows(), imported(tenant()), venues);
    assert.equal(plan.alreadyApplied, true);
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.changes.length, 0);
  });
});

describe('clash gate and overlap report', () => {
  const aliases = venueAliasesFor(undefined);
  const gateFor = (extra: Series[]) => {
    const all = tenant(extra);
    const plan = planImport(sheetRows(), all, venues);
    assert.deepEqual(plan.errors, []);
    const next = plan.changes.map((c) => c.next);
    const after = all.map((s) => next.find((n) => n.id === s.id) ?? s);
    return {
      gate: clashGate(all, next, clubs, plan.venuesForGate, aliases),
      overlaps: findGroundOverlaps(
        after.filter((s) => SERIES_IDS.includes(s.id)),
        after,
        clubs,
        plan.venuesForGate,
        aliases,
      ),
    };
  };

  test('an identical start on the same ground is an introduced clash', () => {
    const { gate } = gateFor([
      otherSeries('s-other', 'Premier League', [
        {
          id: 'f1',
          date: '2026-11-15',
          time: '08:00',
          venueName: 'Highbury 1',
          home: 'x',
          away: 'y',
        },
      ]),
    ]);
    assert.ok(gate.introduced.length >= 1);
    assert.equal(gate.introduced[0].ground, 'Highbury 1');
  });

  test('an EMCU overlap is listed as overruled and does not block', () => {
    const { gate, overlaps } = gateFor([
      otherSeries('s-emcu-d2', 'EMCU Division 2 · T20', [
        {
          id: 'f52',
          date: '2026-11-15',
          time: '09:00',
          venueName: 'Newlands Oval',
          home: 'x',
          away: 'y',
        },
      ]),
    ]);
    assert.equal(gate.introduced.length, 0);
    // 09:00 + 180m on Newlands Oval runs over both the 08:00 (PW011) and 11:30 (PW013) games.
    assert.deepEqual(
      overlaps.map((o) => [o.women.time, o.overruled, o.other.seriesId]),
      [
        ['08:00', true, 's-emcu-d2'],
        ['11:30', true, 's-emcu-d2'],
      ],
    );
  });

  test('a non-EMCU overlap blocks, with a 30-over game holding 270 minutes', () => {
    const { overlaps } = gateFor([
      // 06:00 + 270m runs to 10:30, over the women's 08:00 at Varsity 4.
      otherSeries(
        's-promo-30',
        'Promotion League · 30 Over',
        [
          {
            id: 'f9',
            date: '2026-11-15',
            time: '06:00',
            venueName: 'Varsity 4',
            home: 'x',
            away: 'y',
          },
        ],
        30,
      ),
      // A cancelled fixture never books.
      otherSeries('s-cancelled', 'Premier League', [
        {
          id: 'f1',
          date: '2026-11-15',
          time: '09:00',
          venueName: 'Varsity 4',
          status: 'cancelled',
        },
      ]),
    ]);
    assert.equal(overlaps.length, 1);
    assert.equal(overlaps[0].overruled, false);
    assert.deepEqual([overlaps[0].other.seriesId, overlaps[0].other.minutes], ['s-promo-30', 270]);
  });

  test('a 20-over game finishing before the women start does not overlap', () => {
    const { overlaps } = gateFor([
      otherSeries('s-t20', 'Premier T20', [
        { id: 'f1', date: '2026-11-15', time: '05:00', venueName: 'Varsity 4' },
      ]),
    ]);
    assert.equal(overlaps.length, 0);
  });
});

describe('planRelease', () => {
  const aliases = venueAliasesFor(undefined);
  const target = () => validateRows(sheetRows()).target;
  const now = '2026-12-24T08:00:00.000Z';
  const allVenues = [
    ...venues,
    { id: 'v-k2-manor-1', name: 'K2 Manor 1', surfaces: 1, homeClubIds: [] },
    { id: 'v-k2-manor-2', name: 'K2 Manor 2', surfaces: 1, homeClubIds: [] },
  ];

  test('after the import: approve + release silently, nothing withheld', () => {
    const all = imported(tenant()).map((s) =>
      SERIES_IDS.includes(s.id) ? ({ ...s, withheld: { venue: true } } as Series) : s,
    );
    const plan = planRelease(target(), all, clubs, allVenues, aliases, now);
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.release.length, 3);
    for (const r of plan.release) {
      assert.equal(r.next.released, true);
      assert.equal(r.next.releasedAt, now);
      assert.equal(r.next.approved, true);
      assert.equal(r.next.approvedAt, '2026-08-17T11:55:50.247Z', 'existing approval kept');
      assert.equal('withheld' in r.next, false);
    }
  });

  test('before the import the release is refused', () => {
    const plan = planRelease(target(), tenant(), clubs, allVenues, aliases, now);
    assert.equal(plan.errors.length, 3);
    assert.match(plan.errors[0], /does not hold the workbook's fixtures/);
  });

  test('a release-gate clash holds the release', () => {
    const all = imported(
      tenant([
        otherSeries('s-other', 'Premier League', [
          {
            id: 'f1',
            date: '2027-01-31',
            time: '15:00',
            venueName: 'Varsity 4',
            home: 'x',
            away: 'y',
          },
        ]),
      ]),
    );
    const plan = planRelease(target(), all, clubs, allVenues, aliases, now);
    assert.ok(plan.errors.some((e) => /gc: 1 venue clash/.test(e)));
  });

  test('all released already: nothing to do', () => {
    const all = imported(tenant()).map((s) => ({ ...s, released: true }) as Series);
    const plan = planRelease(target(), all, clubs, allVenues, aliases, now);
    assert.equal(plan.alreadyReleased, true);
    assert.equal(plan.release.length, 0);
  });
});

describe('syncMappedRefusals', () => {
  const repo = { getSeasonRun: async () => null };
  const config = { features: { medicoachSync: true } } as unknown as TenantConfig;

  test('passes while the tenant is not synced', async () => {
    const off = { features: { medicoachSync: false } } as unknown as TenantConfig;
    assert.deepEqual(await syncMappedRefusals(repo, 'dolphins', tenant(), off), []);
  });

  test('refuses the women series now that the league has a recipe', async () => {
    const out = await syncMappedRefusals(repo, 'dolphins', tenant(), config);
    assert.equal(out.length, GROUPS.length);
  });

  test('refuses once a series is sync-mapped', async () => {
    const mapped = { ...womenSeries(GROUPS[0]), leagueKey: 'premierWomen' } as Series;
    const out = await syncMappedRefusals(repo, 'dolphins', [mapped], config);
    assert.equal(out.length, 1);
    assert.match(out[0], /sync-mapped to medicoach — this CLI must run while the league/);
  });
});
