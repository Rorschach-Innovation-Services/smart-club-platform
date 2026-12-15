/**
 * The scouting Excel exports: what each workbook holds, read back with exceljs as a spreadsheet
 * program would — the About sheet first (client, sources, time, operator, confidentiality), then
 * the view's sheets with their header rows.
 */
import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import { SAMPLE_TOURNAMENT } from './__fixtures__/scouting-sample';
import { SAMPLE_PRO_MATCHES } from './__fixtures__/pro-sample';
import { buildScoutingWorkbook, exportFileName, type ExportSheet } from './export';
import {
  callupsSheet,
  clubShortlistSheet,
  exitsSheet,
  leaderboardSheets,
  squadSheet,
  watchShortlistSheets,
} from './export-sheets';
import { detectSquads, squadPlayers } from './pro-team';
import { exitReport } from './pro-exits';
import type { ScoutListEntry } from './source-types';

const CTX = {
  clientName: 'Acme Union',
  sources: 'Acme Union · 3 synced scorecards (Oct 2026, scorecard detail) · 2 uploaded files',
  operator: 'op@platform.test',
  at: new Date(2026, 11, 15, 9, 5),
};

/** Writes the workbook to bytes and reads it back. */
async function roundTrip(view: string, sheets: ExportSheet[]) {
  const wb = await buildScoutingWorkbook(CTX, view, sheets);
  const back = new ExcelJS.Workbook();
  await back.xlsx.load((await wb.xlsx.writeBuffer()) as ArrayBuffer);
  return back;
}

const header = (ws: ExcelJS.Worksheet) =>
  (ws.getRow(1).values as unknown[]).slice(1).map((v) => String(v ?? ''));
const column = (ws: ExcelJS.Worksheet, n: number) =>
  ws
    .getColumn(n)
    .values.slice(2)
    .map((v) => String(v ?? ''));

describe('a scouting workbook', () => {
  it('opens on an About sheet naming the client, the sources, the time, the operator and confidentiality', async () => {
    const wb = await roundTrip('Leaderboards', []);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['About']);
    const about = wb.getWorksheet('About')!;
    const rows = Object.fromEntries(
      column(about, 1).map((k, i) => [k, column(about, 2)[i]]),
    ) as Record<string, string>;
    expect(rows.Client).toBe('Acme Union');
    expect(rows.View).toBe('Leaderboards');
    expect(rows['Data sources']).toBe(CTX.sources);
    expect(rows.Exported).toMatch(/^2026-12-15 09:05/);
    expect(rows['Exported by']).toBe('op@platform.test');
    expect(rows.Confidentiality).toBe('Confidential — selection use');
  });

  it('is named "<client> – <view> – YYYY-MM-DD.xlsx", without characters a file name can’t hold', () => {
    expect(exportFileName('Acme Union', 'Leaderboards', CTX.at)).toBe(
      'Acme Union – Leaderboards – 2026-12-15.xlsx',
    );
    expect(exportFileName('A/B: Union', 'Shortlist?', CTX.at)).toBe(
      'A B Union – Shortlist – 2026-12-15.xlsx',
    );
  });

  it('drops control characters from the file name', () => {
    expect(exportFileName('Acme\nUnion\u0000', 'Short\tlist\u001f\u007f', CTX.at)).toBe(
      'Acme Union – Short list – 2026-12-15.xlsx',
    );
  });

  it('keeps the header row of an empty sheet, so it says what it would hold', async () => {
    const wb = await roundTrip('Shortlist', [
      { name: 'Watch list', columns: ['Player', 'Team'], rows: [] },
    ]);
    expect(header(wb.getWorksheet('Watch list')!)).toEqual(['Player', 'Team']);
    expect(wb.getWorksheet('Watch list')!.rowCount).toBe(1);
  });
});

describe('Player scouting exports', () => {
  it('leaderboards: one sheet per board, ranked as the page ranks them', async () => {
    const sheets = leaderboardSheets(SAMPLE_TOURNAMENT);
    const wb = await roundTrip('Leaderboards', sheets);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['About', ...sheets.map((s) => s.name)]);
    const runs = wb.getWorksheet('Most runs')!;
    expect(header(runs)).toEqual(['Rank', 'Player', 'Team', 'Most runs', 'Note']);
    const top = [...SAMPLE_TOURNAMENT.players].sort((a, b) => (b.runs ?? 0) - (a.runs ?? 0))[0];
    expect(column(runs, 2)[0]).toBe(top.name);
    expect(column(runs, 4)[0]).toBe(String(top.runs));
  });

  it('shortlist: the shared watch list (who added each) and the selection shortlist', async () => {
    const p = SAMPLE_TOURNAMENT.players[0];
    const entries: ScoutListEntry[] = [
      { list: 'watchlist', key: `${p.name}|${p.hub}`, at: '2026-12-01T08:00:00Z', by: 'a@x.test' },
    ];
    const wb = await roundTrip('Shortlist', watchShortlistSheets(SAMPLE_TOURNAMENT, [p], entries));
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'About',
      'Watch list',
      'Shortlist – batters',
      'Shortlist – bowlers',
    ]);
    const watch = wb.getWorksheet('Watch list')!;
    expect(header(watch)).toEqual([
      'Player',
      'Team',
      'Matches',
      'Runs',
      'Strike rate',
      'Wickets',
      'Economy',
      'Added by',
      'Added',
    ]);
    expect(column(watch, 1)).toEqual([p.name]);
    expect(column(watch, 8)).toEqual(['a@x.test']);
    expect(column(watch, 9)).toEqual(['2026-12-01']);
    expect(header(wb.getWorksheet('Shortlist – batters')!)).toEqual([
      'Rank',
      'Player',
      'Team',
      'Role',
      'Scout index',
      'Recommendation',
      'Next step',
    ]);
    expect(wb.getWorksheet('Shortlist – batters')!.rowCount).toBe(
      1 + SAMPLE_TOURNAMENT.profiles.filter((x) => x.kind === 'batter').length,
    );
  });
});

describe('Professional team export', () => {
  it('writes the squad leaderboard, Call-ups and Exits', async () => {
    const squad = detectSquads(SAMPLE_PRO_MATCHES).find((s) => s.gender === 'men')!;
    const players = squadPlayers(squad, { format: 'all', season: 'all' }, SAMPLE_PRO_MATCHES);
    const exits = exitReport(squad, SAMPLE_PRO_MATCHES, {
      pools: [],
      events: [],
      register: [],
      clearances: [],
    }).rows;
    const tracked: ScoutListEntry = {
      list: 'tracking',
      key: 'k1',
      status: 'called-up',
      at: '2026-12-02T10:00:00Z',
      by: 'b@x.test',
    };
    const wb = await roundTrip('Professional team', [
      squadSheet(players),
      callupsSheet(
        [
          {
            key: 'k1',
            name: 'Ann Pool',
            club: 'Rivers CC',
            union: 'Inland',
            role: 'Batter',
            index: 112.34,
            line: '412 runs',
            lists: ['Watch list'],
          },
        ],
        [tracked],
      ),
      exitsSheet(exits),
    ]);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'About',
      'Squad leaderboard',
      'Call-ups',
      'Exits',
    ]);
    const squadWs = wb.getWorksheet('Squad leaderboard')!;
    expect(header(squadWs).slice(0, 4)).toEqual(['Player', 'Role', 'Matches', 'Runs']);
    expect(squadWs.rowCount).toBe(1 + players.length);
    const callups = wb.getWorksheet('Call-ups')!;
    expect(column(callups, 1)).toEqual(['Ann Pool']);
    expect(column(callups, 5)).toEqual(['112.3']);
    expect(column(callups, 8)).toEqual(['Called up']);
    expect(header(wb.getWorksheet('Exits')!)).toEqual([
      'Player',
      'Status',
      'Where now',
      'Games',
      'First game',
      'Last game',
      'Last format',
      'Games missed since',
      'Seen since',
    ]);
    expect(wb.getWorksheet('Exits')!.rowCount).toBe(1 + exits.length);
  });

  it('says a player with a clearance pending is moving, and where to', () => {
    const sheet = exitsSheet([
      {
        name: 'Cal Mover',
        games: 9,
        first: '2024-10-01',
        last: '2025-11-02',
        lastFormat: 'T20',
        formats: ['T20'],
        missed: 1,
        seasons: {},
        daysSince: 30,
        status: 'active',
        sightings: [],
        whereNow: 'moving',
        pendingTo: 'Rivers CC',
      },
    ]);
    expect(sheet.rows[0]).toMatchObject({
      Status: 'Moving (clearance pending)',
      'Where now': 'Moving to Rivers CC',
    });
  });
});

describe('Schools / Pyramid export', () => {
  it('writes the shortlisted clubs and schools, with who shortlisted each', async () => {
    const wb = await roundTrip('Schools – Shortlist', [
      clubShortlistSheet(
        [
          {
            key: 'kes',
            club: 'King Edward VII School',
            site: 'school',
            topTier: 'High school',
            breadth: 4,
            matches: 31,
            winPct: 64.5,
            nrr: 0.4321,
            rungs: 'U13 60% · U15 70%',
          },
        ],
        [{ list: 'shortlist', key: 'kes', at: '2026-12-03T10:00:00Z', by: 'c@x.test' }],
      ),
    ]);
    const ws = wb.getWorksheet('Shortlist')!;
    expect(header(ws)).toEqual([
      'Club or school',
      'Kind',
      'Top level',
      'Age rungs',
      'Matches',
      'Won %',
      'Net run rate',
      'Per age',
      'Added by',
      'Added',
    ]);
    expect(column(ws, 1)).toEqual(['King Edward VII School']);
    expect(column(ws, 2)).toEqual(['School']);
    expect(column(ws, 7)).toEqual(['0.43']);
    expect(column(ws, 9)).toEqual(['c@x.test']);
  });
});
