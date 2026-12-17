/**
 * Excel exports of the scouting views (operators only; the whole area is). Each workbook opens
 * on an "About" sheet that says whose data it is, where it came from, when and by whom it was
 * exported, and that it is confidential — a file outlives the page it came from.
 *
 * exceljs is imported on first export only, so it stays out of every bundle until it's needed
 * (the exportXlsx.ts pattern).
 */
import type { Workbook } from 'exceljs';
import { downloadXlsx } from '../exportXlsx';

/** One sheet: its columns (always written, so an empty sheet still says what it would hold). */
export interface ExportSheet {
  name: string;
  columns: string[];
  rows: Record<string, string | number | null | undefined>[];
}

export interface ExportContext {
  clientName: string;
  /** The provenance line: the sources behind the view (notices.tsx provenanceLine). */
  sources: string;
  /** The signed-in operator, when the host knows it. */
  operator?: string;
  /** Defaults to now. */
  at?: Date;
}

export const CONFIDENTIAL = 'Confidential — selection use';

const pad = (n: number) => String(n).padStart(2, '0');
const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * "<client> – <view> – YYYY-MM-DD.xlsx", without characters a file name can't hold (path and
 * reserved characters, and control characters such as a newline or NUL).
 */
export function exportFileName(clientName: string, view: string, at = new Date()): string {
  const safe = (s: string) =>
    s
      // eslint-disable-next-line no-control-regex
      .replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  return `${safe(clientName)} – ${safe(view)} – ${isoDay(at)}.xlsx`;
}

/** Excel's sheet-name rules: 31 characters, none of []:*?/\, unique in the workbook. */
function sheetName(name: string, taken: Set<string>): string {
  const base =
    name
      .replace(/[[\]:*?/\\]+/g, ' ')
      .trim()
      .slice(0, 31) || 'Sheet';
  let out = base;
  for (let n = 2; taken.has(out.toLowerCase()); n++)
    out = `${base.slice(0, 31 - String(n).length - 1)} ${n}`;
  taken.add(out.toLowerCase());
  return out;
}

/** The About sheet's rows: label → value. */
export function aboutRows(ctx: ExportContext, view: string): [string, string][] {
  const at = ctx.at ?? new Date();
  return [
    ['Client', ctx.clientName],
    ['View', view],
    ['Data sources', ctx.sources],
    [
      'Exported',
      `${isoDay(at)} ${pad(at.getHours())}:${pad(at.getMinutes())} (${
        Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time'
      })`,
    ],
    ['Exported by', ctx.operator || 'Operator (email not available)'],
    ['Confidentiality', CONFIDENTIAL],
  ];
}

/** The workbook: About first, then each sheet with a bold header row. */
export async function buildScoutingWorkbook(
  ctx: ExportContext,
  view: string,
  sheets: ExportSheet[],
): Promise<Workbook> {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = ctx.operator || 'Smart Club operator';
  wb.created = ctx.at ?? new Date();
  wb.title = `${ctx.clientName} – ${view}`;
  wb.subject = CONFIDENTIAL;
  const taken = new Set<string>(['about']);

  const about = wb.addWorksheet('About');
  about.columns = [
    { header: 'About this export', key: 'k', width: 18 },
    { header: '', key: 'v', width: 90 },
  ];
  for (const [k, v] of aboutRows(ctx, view)) about.addRow({ k, v });
  about.getRow(1).font = { bold: true };
  about.getColumn(1).font = { bold: true };

  for (const s of sheets) {
    const ws = wb.addWorksheet(sheetName(s.name, taken));
    ws.columns = s.columns.map((c) => ({
      header: c,
      key: c,
      width: Math.min(40, Math.max(10, c.length + 4)),
    }));
    for (const r of s.rows)
      ws.addRow(
        Object.fromEntries(s.columns.map((c) => [c, r[c] ?? ''])) as Record<string, unknown>,
      );
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  }
  return wb;
}

/** Builds the workbook and downloads it as "<client> – <view> – YYYY-MM-DD.xlsx". */
export async function downloadScoutingWorkbook(
  ctx: ExportContext,
  view: string,
  sheets: ExportSheet[],
): Promise<string> {
  const wb = await buildScoutingWorkbook(ctx, view, sheets);
  const name = exportFileName(ctx.clientName, view, ctx.at);
  downloadXlsx(await wb.xlsx.writeBuffer(), name);
  return name;
}
