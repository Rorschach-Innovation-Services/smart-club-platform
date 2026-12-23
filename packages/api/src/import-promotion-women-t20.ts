/**
 * One-off: replace the fixtures of the three Promotion Women's T20 group series (dolphins) with
 * the union's three-round workbook, then — as a separate step — release them SILENTLY.
 * DRY-RUN by default:
 *
 *   # 1. import (venues K2 Manor 1/2 are created if absent):
 *   npx sst shell --stage prod -- npm --prefix packages/api run import-promotion-women-t20 -- \
 *     --tenant dolphins --file ~/Downloads/Promotion_Womens_T20_2026-27_Three_Round_Fixtures_Main.xlsx
 *   … append --confirm to write
 *   # 2. release (approve + release, nothing withheld, nothing sent):
 *   … same command plus --release, then --release --confirm
 *
 *   # offline dry run against a local export (never writes; import or release):
 *   npx tsx src/import-promotion-women-t20.ts --file <xlsx> --export-json export.json [--release]
 *   # where the export is { series: [...], clubs: [[id,name]] | [...], venues: [...] }
 *
 * The workbook's "All Fixtures" sheet is authoritative (90 rows PW001..PW090); the "Group A/B/C"
 * tabs are cross-checked and any difference is printed as a warning only.
 *
 * Import end state, per group series (SERIES below): its 30 workbook fixtures in PW order, ids
 * minted ABOVE the series' fixture-id high-water mark (old ids are never reused — they are
 * would-be medicoach refs), each bound to its registry ground (venueId/venueName/lat/lon,
 * venueLocked, venueStatus as the other importers derive it, venueReason = VENUE_REASON);
 * startDate/endDate = min/max fixture date (the repo re-derives gsi1sk from startDate); every
 * other series field kept.
 *
 * Safety (the shift-vets-promotion-r3 pattern):
 *   - workbook validation (counts, unique ids, a 3-round round robin, no team or ground
 *     double-booked within T20_MINUTES) — any error ⇒ nothing written;
 *   - compare-and-set pre-state guard: each series present, a draft, participants exactly its
 *     five sides, holding exactly f1..f40. A series already holding the target is skipped
 *     ("already applied"); all three ⇒ exit 0;
 *   - whole-tenant clash gate (identical start times, findClashes before vs after): any
 *     introduced clash refuses. No override;
 *   - overlap report: same ground, overlapping playing windows, against every other series.
 *     Overlaps with "EMCU…" series are OVERRULED (the women keep the ground, as in the Nov 2026
 *     KZNCU-overrules-EMCU directive) and do not block; any other overlap blocks. No EMCU
 *     series is ever written;
 *   - --confirm refuses while any of the three is sync-mapped (the league must still be
 *     recipe-excluded, so neither write queues medicoach rows) or holds a stored result;
 *   - --confirm backs up the series as read, then writes venues, then each series through
 *     `writeSeriesFromSnapshot` (version-checked against the read).
 *
 * Release: the console's release transition without the console. Nothing here imports from
 * notify/, so nothing is sent.
 */
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import {
  findClashes,
  clashKey,
  formatClashForHumans,
  venueAliasesFor,
  isClashExempt,
  playingVenue,
  registryResolver,
  DEFAULT_VENUE_ALIASES,
  type Clash,
} from './venue-clash.js';
import { cellDate, cellText, cellTime } from './xlsx-cells.js';
import { fixtureHighWater } from './fixture-identity.js';
import { seriesMappedForSync } from './medicoach-sync/schedule.js';
import type { Club, Series, TenantConfig, Venue, VenueStatus } from './types.js';

// `./repo.js` (and its AWS SDK deps) and the medicoach writer are imported dynamically inside
// the CLI so the pure core and its unit test load without TABLE_NAME.

export const TENANT = 'dolphins';
export const VENUE_REASON = 'Union Promotion Women T20 workbook';
export const ALL_FIXTURES_SHEET = 'All Fixtures';
export const EXPECTED_ROWS = 90;
export const PER_GROUP = 30;
/** Stored pre-state: f1..f40 in each series. */
export const PRE_FIXTURES = 40;
/** A women's T20's playing window. */
export const T20_MINUTES = 180;

export interface GroupSpec {
  label: string;
  seriesId: string;
  /** Workbook team name → series participant (team) id. */
  teams: Record<string, string>;
}

export const GROUPS: GroupSpec[] = [
  {
    label: 'Group A',
    seriesId: 's-planb-promotion-women-t20-ga',
    teams: {
      'Umlazi A': 'tm_umlazi-cricket-club_promotion-women-s-league_0',
      'Southern Natal': 'southern-natal',
      Ilembe: 'ilembe-cricket-club',
      West: 'west-cc',
      Crusaders: 'crusaders',
    },
  },
  {
    label: 'Group B',
    seriesId: 's-planb-promotion-women-t20-gb',
    teams: {
      'Umlazi B': 'tm_umlazi-cricket-club_promotion-women-s-league_1',
      UKZN: 'ukzn-cricket-club',
      Chesterville: 'chesterville-cricket-clube',
      Parkgate: 'parkgate-hambanathi-cc',
      FAM: 'fam-kwamakhutha',
    },
  },
  {
    label: 'Group C',
    seriesId: 's-planb-promotion-women-t20-gc',
    teams: {
      Amanzimtoti: 'amanzimtoti-cricket-club',
      Umgababa: 'umgababa-cricket-club',
      KwaMashu: 'kwamashu-cricket-club',
      Lamontville: 'lamontville-cc',
      Simplex: 'simplex-reservoir-hills-crimson',
    },
  },
];

export const SERIES_IDS = GROUPS.map((g) => g.seriesId);

export interface GroundSpec {
  id: string;
  name: string;
  /** A new ground (user-confirmed 23 Dec 2026, NOT Cato Manor): created when absent. */
  create?: boolean;
}

/** Workbook ground name → registry row. */
export const GROUNDS: Record<string, GroundSpec> = {
  'Highbury 1': { id: 'v-highbury-1', name: 'Highbury 1' },
  'Highbury 2': { id: 'v-highbury-2', name: 'Highbury 2' },
  Newlands: { id: 'v-newlands-oval', name: 'Newlands Oval' },
  'Varsity 4': { id: 'v-varsity-4', name: 'Varsity 4' },
  'K2 Manor 1': { id: 'v-k2-manor-1', name: 'K2 Manor 1', create: true },
  'K2 Manor 2': { id: 'v-k2-manor-2', name: 'K2 Manor 2', create: true },
};

/** The registry row a new ground gets: no address/coords (unknown — never invented). */
export const newVenueRow = (g: GroundSpec): Venue => ({
  id: g.id,
  name: g.name,
  surfaces: 1,
  homeClubIds: [],
});

// ─────────────────────────────── Workbook ───────────────────────────────

export interface SheetRow {
  matchId: string;
  round: number;
  date: string;
  time: string;
  group: string;
  ground: string;
  team1: string;
  team2: string;
  /** Spreadsheet row number, for messages. */
  row: number;
}

export interface ParsedWorkbook {
  rows: SheetRow[];
  errors: string[];
  /** Group-tab differences from "All Fixtures" (never fatal). */
  warnings: string[];
}

type Cols = Record<string, number>;

/** The header row (by its "Match ID" cell) and its column numbers keyed by header text. */
function findHeader(ws: ExcelJS.Worksheet): { row: number; cols: Cols } | undefined {
  for (let r = 1; r <= Math.min(ws.rowCount, 30); r++) {
    const row = ws.getRow(r);
    const cols: Cols = {};
    row.eachCell((cell, c) => {
      const t = cellText(cell.value);
      if (t) cols[t.toLowerCase()] = c;
    });
    if (cols['match id']) return { row: r, cols };
  }
  return undefined;
}

interface RawRow {
  matchId: string;
  round: unknown;
  date: unknown;
  time: unknown;
  group?: string;
  ground: string;
  team1: string;
  team2: string;
  row: number;
}

function readRows(ws: ExcelJS.Worksheet, need: string[], errors: string[]): RawRow[] {
  const header = findHeader(ws);
  if (!header) {
    errors.push(`sheet "${ws.name}": no header row with "Match ID"`);
    return [];
  }
  const missing = need.filter((h) => !header.cols[h]);
  if (missing.length) {
    errors.push(`sheet "${ws.name}": header lacks ${missing.map((m) => `"${m}"`).join(', ')}`);
    return [];
  }
  const c = header.cols;
  const out: RawRow[] = [];
  for (let r = header.row + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const v = (h: string) => (c[h] ? row.getCell(c[h]).value : undefined);
    const matchId = cellText(v('match id'));
    if (!matchId) continue;
    out.push({
      matchId,
      round: v('round'),
      date: v('date'),
      time: v('start'),
      group: c['group'] ? cellText(v('group')) : undefined,
      ground: cellText(v('ground')),
      team1: cellText(v('team 1')),
      team2: cellText(v('team 2')),
      row: r,
    });
  }
  return out;
}

const toRound = (v: unknown): number | undefined => {
  const n = Number(cellText(v) || v);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
};

/**
 * Parse "All Fixtures" (authoritative) and cross-check the "Group A/B/C" tabs against it.
 * Pure over an exceljs Workbook.
 */
export function parseWorkbook(wb: ExcelJS.Workbook): ParsedWorkbook {
  const errors: string[] = [];
  const warnings: string[] = [];
  const main = wb.getWorksheet(ALL_FIXTURES_SHEET);
  if (!main) return { rows: [], errors: [`no "${ALL_FIXTURES_SHEET}" sheet`], warnings };
  const raw = readRows(
    main,
    ['match id', 'round', 'date', 'start', 'group', 'ground', 'team 1', 'team 2'],
    errors,
  );
  const rows: SheetRow[] = [];
  for (const r of raw) {
    const ref = `${ALL_FIXTURES_SHEET} row ${r.row} (${r.matchId})`;
    const round = toRound(r.round);
    const date = cellDate(r.date);
    const time = cellTime(r.time);
    if (!round) errors.push(`${ref}: invalid round ${JSON.stringify(r.round)}`);
    if (!date) errors.push(`${ref}: invalid date ${JSON.stringify(r.date)}`);
    if (!time) errors.push(`${ref}: invalid start ${JSON.stringify(r.time)}`);
    if (!r.ground) errors.push(`${ref}: no ground`);
    if (!r.team1 || !r.team2) errors.push(`${ref}: missing a team`);
    if (!round || !date || !time) continue;
    rows.push({
      matchId: r.matchId,
      round,
      date,
      time,
      group: r.group ?? '',
      ground: r.ground,
      team1: r.team1,
      team2: r.team2,
      row: r.row,
    });
  }

  // Cross-check the group tabs: warnings only.
  const byId = new Map(rows.map((r) => [r.matchId, r]));
  for (const g of GROUPS) {
    const ws = wb.getWorksheet(g.label);
    if (!ws) {
      warnings.push(`no "${g.label}" tab to cross-check`);
      continue;
    }
    const tabErrors: string[] = [];
    const tab = readRows(
      ws,
      ['match id', 'round', 'date', 'start', 'ground', 'team 1', 'team 2'],
      tabErrors,
    );
    for (const e of tabErrors) warnings.push(e);
    const seen = new Set<string>();
    for (const t of tab) {
      seen.add(t.matchId);
      const m = byId.get(t.matchId);
      if (!m) {
        warnings.push(`${g.label} tab: ${t.matchId} is not in "${ALL_FIXTURES_SHEET}"`);
        continue;
      }
      if (m.group !== g.label)
        warnings.push(`${g.label} tab: ${t.matchId} is "${m.group}" in "${ALL_FIXTURES_SHEET}"`);
      const tabVals: Record<string, unknown> = {
        round: toRound(t.round),
        date: cellDate(t.date),
        start: cellTime(t.time),
        ground: t.ground,
        'team 1': t.team1,
        'team 2': t.team2,
      };
      const mainVals: Record<string, unknown> = {
        round: m.round,
        date: m.date,
        start: m.time,
        ground: m.ground,
        'team 1': m.team1,
        'team 2': m.team2,
      };
      for (const k of Object.keys(tabVals))
        if (tabVals[k] !== mainVals[k])
          warnings.push(
            `${g.label} tab: ${t.matchId} ${k} ${JSON.stringify(tabVals[k] ?? null)} ≠ "${ALL_FIXTURES_SHEET}" ${JSON.stringify(mainVals[k])} (using "${ALL_FIXTURES_SHEET}")`,
          );
    }
    for (const r of rows)
      if (r.group === g.label && !seen.has(r.matchId))
        warnings.push(`${g.label} tab: ${r.matchId} missing`);
  }
  return { rows, errors, warnings };
}

export async function loadWorkbook(path: string): Promise<ParsedWorkbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path);
  return parseWorkbook(wb);
}

// ─────────────────────────────── Plan ───────────────────────────────

interface Fx {
  id?: string;
  round?: number;
  date?: string;
  time?: string;
  home?: string;
  away?: string;
  venueId?: string;
  venueName?: string;
  status?: string;
  dateTbc?: boolean;
  [key: string]: unknown;
}

export interface TargetFixture {
  matchId: string;
  seriesId: string;
  round: number;
  date: string;
  time: string;
  home: string;
  away: string;
  venueId: string;
  venueName: string;
}

export interface SeriesChange {
  seriesId: string;
  original: Series;
  next: Series;
  /** PW id → new fixture id. */
  ids: Array<{ matchId: string; fixtureId: string }>;
}

export interface ImportPlan {
  /** Hard errors — any ⇒ nothing may be written. */
  errors: string[];
  /** True when the errors are the stored-state guard. */
  casFailed: boolean;
  /** Every series already holds the target. */
  alreadyApplied: boolean;
  /** Series that already hold the target (skipped). */
  appliedIds: string[];
  changes: SeriesChange[];
  /** Registry rows to create (absent new grounds). */
  venuesToCreate: Venue[];
  /** The registry as the plan/gate sees it (stored + to-create). */
  venuesForGate: Venue[];
  /** Target fixtures, per series id, in PW order. */
  target: Map<string, TargetFixture[]>;
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};
const overlaps = (a: number, aLen: number, b: number, bLen: number) => a < b + bLen && b < a + aLen;

function deriveStatus(venue: Venue | undefined, homeClubId: string, awayClubId: string) {
  const ids = venue?.homeClubIds ?? [];
  if (ids.includes(homeClubId)) return 'home' as VenueStatus;
  if (ids.includes(awayClubId)) return 'alternative' as VenueStatus;
  return 'neutral' as VenueStatus;
}

const CORE = ['round', 'date', 'time', 'home', 'away', 'venueId', 'venueName'] as const;

/** Does the stored series already hold exactly the target fixtures (ids aside)? */
function holdsTarget(stored: Series, target: TargetFixture[]): boolean {
  const fx = (stored.fixtures as Fx[]) ?? [];
  if (fx.length !== target.length) return false;
  return target.every((t, i) => CORE.every((k) => fx[i]?.[k] === t[k]));
}

/** The workbook rows validated and mapped onto the target fixtures. Pure. */
export function validateRows(rows: SheetRow[]): {
  errors: string[];
  target: Map<string, TargetFixture[]>;
} {
  const errors: string[] = [];
  const target = new Map<string, TargetFixture[]>(GROUPS.map((g) => [g.seriesId, []]));
  if (rows.length !== EXPECTED_ROWS)
    errors.push(`"${ALL_FIXTURES_SHEET}" has ${rows.length} fixtures, expected ${EXPECTED_ROWS}`);
  const ids = new Map<string, number>();
  for (const r of rows) ids.set(r.matchId, (ids.get(r.matchId) ?? 0) + 1);
  for (const [id, n] of ids) if (n > 1) errors.push(`match id ${id} appears ${n} times`);

  const groupOf = new Map<string, string>();
  for (const g of GROUPS) for (const name of Object.keys(g.teams)) groupOf.set(name, g.label);

  for (const r of rows) {
    const ref = `${r.matchId} (row ${r.row})`;
    const g = GROUPS.find((x) => x.label === r.group);
    if (!g) {
      errors.push(`${ref}: unknown group ${JSON.stringify(r.group)}`);
      continue;
    }
    const side = (name: string) => {
      const id = g.teams[name];
      if (id) return id;
      const other = groupOf.get(name);
      errors.push(
        other
          ? `${ref}: team "${name}" belongs to ${other}, not ${g.label}`
          : `${ref}: unknown team "${name}" in ${g.label}`,
      );
      return undefined;
    };
    const home = side(r.team1);
    const away = side(r.team2);
    if (home && home === away) errors.push(`${ref}: "${r.team1}" plays itself`);
    const ground = GROUNDS[r.ground];
    if (!ground) errors.push(`${ref}: unknown ground "${r.ground}"`);
    if (r.round > 3) errors.push(`${ref}: round ${r.round} (expected 1..3)`);
    if (!home || !away || !ground) continue;
    target.get(g.seriesId)!.push({
      matchId: r.matchId,
      seriesId: g.seriesId,
      round: r.round,
      date: r.date,
      time: r.time,
      home,
      away,
      venueId: ground.id,
      venueName: ground.name,
    });
  }

  for (const g of GROUPS) {
    const list = target.get(g.seriesId)!;
    const n = rows.filter((r) => r.group === g.label).length;
    if (n !== PER_GROUP) errors.push(`${g.label}: ${n} fixtures, expected ${PER_GROUP}`);
    list.sort((a, b) => a.matchId.localeCompare(b.matchId, 'en', { numeric: true }));
    const teamIds = Object.values(g.teams);
    const name = (id: string) => Object.keys(g.teams).find((k) => g.teams[k] === id) ?? id;
    const games = new Map(teamIds.map((t) => [t, 0]));
    const pairs = new Map<string, number>();
    for (const f of list) {
      games.set(f.home, (games.get(f.home) ?? 0) + 1);
      games.set(f.away, (games.get(f.away) ?? 0) + 1);
      const k = [f.home, f.away].sort().join('|');
      pairs.set(k, (pairs.get(k) ?? 0) + 1);
    }
    for (const [t, n] of games)
      if (n !== 12) errors.push(`${g.label}: ${name(t)} plays ${n} games, expected 12`);
    for (let i = 0; i < teamIds.length; i++)
      for (let j = i + 1; j < teamIds.length; j++) {
        const n = pairs.get([teamIds[i], teamIds[j]].sort().join('|')) ?? 0;
        if (n !== 3)
          errors.push(
            `${g.label}: ${name(teamIds[i])} v ${name(teamIds[j])} meet ${n} times, expected 3`,
          );
      }
    // A team in two overlapping games.
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (a.date !== b.date) continue;
        if (!overlaps(minutes(a.time), T20_MINUTES, minutes(b.time), T20_MINUTES)) continue;
        for (const t of [a.home, a.away])
          if (t === b.home || t === b.away)
            errors.push(
              `${g.label}: ${name(t)} plays ${a.matchId} ${a.time} and ${b.matchId} ${b.time} on ${a.date} (overlap)`,
            );
      }
  }

  // No ground holds two overlapping games (across all three groups).
  const all = [...target.values()].flat();
  for (let i = 0; i < all.length; i++)
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i];
      const b = all[j];
      if (a.date !== b.date || a.venueId !== b.venueId) continue;
      if (overlaps(minutes(a.time), T20_MINUTES, minutes(b.time), T20_MINUTES))
        errors.push(
          `${a.venueName} on ${a.date}: ${a.matchId} ${a.time} overlaps ${b.matchId} ${b.time}`,
        );
    }
  return { errors, target };
}

const STORAGE_KEYS = ['pk', 'sk', 'gsi1pk', 'gsi1sk'] as const;

/**
 * Pure core: validate the workbook rows, guard the stored state and build the three series'
 * replacements. `all` is the tenant's series list; only SERIES_IDS are read for change.
 */
export function planImport(rows: SheetRow[], all: Series[], venues: Venue[]): ImportPlan {
  const plan: ImportPlan = {
    errors: [],
    casFailed: false,
    alreadyApplied: false,
    appliedIds: [],
    changes: [],
    venuesToCreate: [],
    venuesForGate: venues,
    target: new Map(),
  };
  const { errors, target } = validateRows(rows);
  plan.target = target;
  if (errors.length) return { ...plan, errors };

  // Registry rows.
  const venueById = new Map(venues.map((v) => [String(v.id), v]));
  const usedGrounds = new Set([...target.values()].flat().map((f) => f.venueId));
  for (const g of Object.values(GROUNDS)) {
    if (!usedGrounds.has(g.id)) continue;
    const v = venueById.get(g.id);
    if (!v) {
      if (g.create) plan.venuesToCreate.push(newVenueRow(g));
      else errors.push(`venue ${g.id} ("${g.name}") not in the tenant's venue registry`);
    } else if (v.name !== g.name)
      errors.push(
        `venue ${g.id} is named ${JSON.stringify(v.name)}, expected ${JSON.stringify(g.name)}`,
      );
  }
  if (errors.length) return { ...plan, errors };
  const venuesForGate = [...venues, ...plan.venuesToCreate];
  plan.venuesForGate = venuesForGate;
  const gateVenueById = new Map(venuesForGate.map((v) => [String(v.id), v]));

  // Stored-state guard.
  const cas: string[] = [];
  const seriesById = new Map(all.map((s) => [String(s.id), s]));
  for (const g of GROUPS) {
    const stored = seriesById.get(g.seriesId);
    if (!stored) {
      cas.push(`series ${g.seriesId} not found`);
      continue;
    }
    if (stored.released === true) cas.push(`${g.seriesId}: already RELEASED — refusing`);
    const want = new Set(Object.values(g.teams));
    const have = (stored.participants ?? []).map((p) => p.teamId);
    const extra = have.filter((t) => !want.has(t));
    const absent = [...want].filter((t) => !have.includes(t));
    if (extra.length || absent.length || have.length !== want.size)
      cas.push(
        `${g.seriesId}: participants ${JSON.stringify(have)} are not exactly ${JSON.stringify([...want])}`,
      );
    if (holdsTarget(stored, target.get(g.seriesId)!)) {
      plan.appliedIds.push(g.seriesId);
      continue;
    }
    const fx = (stored.fixtures as Fx[]) ?? [];
    const ids = fx.map((f) => String(f.id));
    const pre = Array.from({ length: PRE_FIXTURES }, (_, i) => `f${i + 1}`);
    if (fx.length !== PRE_FIXTURES || !pre.every((id) => ids.includes(id)))
      cas.push(
        `${g.seriesId}: holds ${fx.length} fixture(s) [${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ', …' : ''}], expected exactly f1..f${PRE_FIXTURES} (or the target)`,
      );
  }
  if (cas.length) return { ...plan, errors: cas, casFailed: true };
  if (plan.appliedIds.length === GROUPS.length) return { ...plan, alreadyApplied: true };

  for (const g of GROUPS) {
    if (plan.appliedIds.includes(g.seriesId)) continue;
    const stored = seriesById.get(g.seriesId)!;
    const clubOf = new Map((stored.participants ?? []).map((p) => [p.teamId, p.clubId]));
    let n = fixtureHighWater(stored);
    const list = target.get(g.seriesId)!;
    const ids: SeriesChange['ids'] = [];
    const fixtures = list.map((t) => {
      const v = gateVenueById.get(t.venueId)!;
      const f: Fx = {
        id: `f${++n}`,
        round: t.round,
        date: t.date,
        time: t.time,
        home: t.home,
        away: t.away,
        venueId: v.id,
        venueName: v.name,
      };
      if (Number.isFinite(v.lat)) f.venueLat = v.lat;
      if (Number.isFinite(v.lon)) f.venueLon = v.lon;
      f.venueLocked = true;
      f.venueStatus = deriveStatus(v, clubOf.get(t.home) ?? '', clubOf.get(t.away) ?? '');
      f.venueReason = VENUE_REASON;
      ids.push({ matchId: t.matchId, fixtureId: String(f.id) });
      return f;
    });
    const dates = list.map((t) => t.date).sort();
    const next = {
      ...stored,
      fixtures,
      startDate: dates[0],
      endDate: dates[dates.length - 1],
      maxFixtureIdEver: n,
    } as Series;
    // Storage keys (present in raw exports) must not ride into the put: the repo derives them,
    // gsi1sk from the new startDate.
    for (const k of STORAGE_KEYS) delete next[k];
    plan.changes.push({ seriesId: g.seriesId, original: stored, next, ids });
  }
  return plan;
}

// ─────────────────────────────── Gates ───────────────────────────────

export interface GateResult {
  beforeCount: number;
  afterCount: number;
  introduced: Clash[];
  resolved: Clash[];
}

/** Every season-wide clash, deduped by clashKey, with each series as the subject in turn. */
function clashSet(all: Series[], clubs: Club[], venues: Venue[], aliases: Record<string, string>) {
  const out = new Map<string, Clash>();
  for (const s of all)
    for (const c of findClashes(s, all, clubs, venues, aliases)) {
      const k = clashKey(c, aliases);
      if (!out.has(k)) out.set(k, c);
    }
  return out;
}

/** The whole-tenant before/after gate. Pure. Any `introduced` ⇒ the run must refuse. */
export function clashGate(
  all: Series[],
  next: Series[],
  clubs: Club[],
  venues: Venue[],
  aliases: Record<string, string> = DEFAULT_VENUE_ALIASES,
): GateResult {
  const nextById = new Map(next.map((s) => [String(s.id), s]));
  const after = all.map((s) => nextById.get(String(s.id)) ?? s);
  const b = clashSet(all, clubs, venues, aliases);
  const a = clashSet(after, clubs, venues, aliases);
  return {
    beforeCount: b.size,
    afterCount: a.size,
    introduced: [...a].filter(([k]) => !b.has(k)).map(([, c]) => c),
    resolved: [...b].filter(([k]) => !a.has(k)).map(([, c]) => c),
  };
}

/** A fixture's playing window in minutes, from its series' overs. */
export function seriesMinutes(s: { maxOvers?: unknown; [k: string]: unknown }): number {
  const overs = Number(s.maxOvers);
  if (!Number.isFinite(overs) || overs <= 0) return 420; // unknown ⇒ the longest window
  if (overs >= 40) return 420;
  if (overs > 20) return 270;
  return 180;
}

export const isEmcuSeries = (s: Pick<Series, 'name'>) => /^EMCU/.test(String(s.name ?? ''));

export interface Overlap {
  women: { seriesId: string; fixtureId: string; matchId?: string; time: string };
  date: string;
  ground: string;
  other: {
    seriesId: string;
    seriesName: string;
    fixtureId: string;
    time?: string;
    minutes: number;
    home?: string;
    away?: string;
  };
  /** EMCU: the women keep the ground — listed, not blocking. */
  overruled: boolean;
}

/**
 * Same-ground playing-window overlaps of the women's fixtures (T20_MINUTES each) against every
 * OTHER series (its window from `seriesMinutes`; an untimed fixture holds the whole day). The
 * ground is resolved through the registry/aliases like the clash engine, so "Newlands" on a
 * club record and "Newlands Oval" on a fixture are one field. Clash-exempt fixtures skipped.
 */
export function findGroundOverlaps(
  women: Series[],
  all: Series[],
  clubs: Club[],
  venues: Venue[],
  aliases: Record<string, string> = DEFAULT_VENUE_ALIASES,
  matchIds: Map<string, string> = new Map(),
): Overlap[] {
  const resolve = registryResolver(venues, aliases);
  const clubsById = new Map(clubs.map((c) => [c.id, c]));
  const womenIds = new Set(SERIES_IDS);
  const others: Array<{ s: Series; f: Fx; key: string; ground: string }> = [];
  for (const s of all) {
    if (womenIds.has(String(s.id))) continue;
    for (const f of (s.fixtures as Fx[]) ?? []) {
      if (!f || isClashExempt(f)) continue;
      const ground = playingVenue(s, f, clubsById);
      if (!ground) continue;
      others.push({ s, f, key: resolve(ground).key, ground });
    }
  }
  const out: Overlap[] = [];
  for (const w of women)
    for (const f of (w.fixtures as Fx[]) ?? []) {
      if (!f?.date || !f.time || isClashExempt(f)) continue;
      const ground = playingVenue(w, f, clubsById);
      if (!ground) continue;
      const key = resolve(ground).key;
      for (const o of others) {
        if (o.key !== key || o.f.date !== f.date) continue;
        const len = seriesMinutes(o.s);
        const hit = o.f.time
          ? overlaps(minutes(f.time), T20_MINUTES, minutes(o.f.time), len)
          : true;
        if (!hit) continue;
        const name = String(o.s.name ?? o.s.id);
        const side = (ref?: string) =>
          (o.s.participants ?? []).find((p) => p.teamId === ref)?.name ??
          clubsById.get(ref ?? '')?.name ??
          ref;
        out.push({
          women: {
            seriesId: String(w.id),
            fixtureId: String(f.id),
            matchId: matchIds.get(`${w.id}/${f.id}`),
            time: f.time,
          },
          date: f.date,
          ground,
          other: {
            seriesId: String(o.s.id),
            seriesName: name,
            fixtureId: String(o.f.id ?? ''),
            time: o.f.time,
            minutes: len,
            home: side(o.f.home),
            away: side(o.f.away),
          },
          overruled: isEmcuSeries(o.s),
        });
      }
    }
  return out.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.ground.localeCompare(b.ground) ||
      a.women.time.localeCompare(b.women.time),
  );
}

export function formatOverlap(o: Overlap): string {
  return (
    `${o.overruled ? 'OVERRULED' : 'BLOCKING '} ${o.date} ${o.ground}: ` +
    `${o.women.matchId ?? o.women.fixtureId} (${o.women.seriesId}/${o.women.fixtureId}) ${o.women.time}+${T20_MINUTES}m ` +
    `vs ${o.other.seriesName} ${o.other.fixtureId} ${o.other.home ?? '?'} v ${o.other.away ?? '?'} ` +
    `${o.other.time ?? 'untimed'}${o.other.time ? `+${o.other.minutes}m` : ''}`
  );
}

/**
 * Why a --confirm run must not start: a series that is sync-mapped would queue medicoach rows
 * from this CLI. The league must stay recipe-excluded until both steps are done.
 */
export async function syncMappedRefusals(
  repo: Parameters<typeof seriesMappedForSync>[0],
  tenant: string,
  series: Series[],
  config: TenantConfig | null | undefined,
): Promise<string[]> {
  const out: string[] = [];
  for (const s of series)
    if (await seriesMappedForSync(repo, tenant, s, config))
      out.push(
        `${s.id} is sync-mapped to medicoach — this CLI must run while the league "${String(s.leagueKey ?? '')}" ` +
          'is still recipe-excluded (import, then release, THEN connect the league so the bundle carries it)',
      );
  return out;
}

// ─────────────────────────────── Release ───────────────────────────────

export interface ReleasePlan {
  errors: string[];
  /** Every series is already released. */
  alreadyReleased: boolean;
  release: Array<{ original: Series; next: Series; clashes: Clash[] }>;
  alreadyReleasedIds: string[];
}

/**
 * Approve + release the three series: only when each holds the target fixtures; the console's
 * release gate (`findClashes` against every stored series) per series; nothing withheld. Any
 * failure refuses the whole release. Pure.
 */
export function planRelease(
  target: Map<string, TargetFixture[]>,
  all: Series[],
  clubs: Club[],
  venues: Venue[],
  aliases: Record<string, string>,
  nowIso: string,
): ReleasePlan {
  const plan: ReleasePlan = {
    errors: [],
    alreadyReleased: false,
    release: [],
    alreadyReleasedIds: [],
  };
  const byId = new Map(all.map((s) => [String(s.id), s]));
  for (const g of GROUPS) {
    const current = byId.get(g.seriesId);
    if (!current) {
      plan.errors.push(`series ${g.seriesId} not found`);
      continue;
    }
    if (!holdsTarget(current, target.get(g.seriesId) ?? [])) {
      plan.errors.push(
        `${g.seriesId} does not hold the workbook's fixtures — run the import (--confirm) first`,
      );
      continue;
    }
    if (current.released === true) {
      plan.alreadyReleasedIds.push(g.seriesId);
      continue;
    }
    const next: Series = {
      ...current,
      approved: true,
      approvedAt: current.approved && current.approvedAt ? current.approvedAt : nowIso,
      released: true,
      releasedAt: nowIso,
    };
    delete next.withheld;
    delete next.revealedAt;
    for (const k of STORAGE_KEYS) delete next[k];
    const clashes = findClashes(next, all, clubs, venues, aliases);
    if (clashes.length)
      plan.errors.push(`${g.seriesId}: ${clashes.length} venue clash(es) — release held`);
    plan.release.push({ original: current, next, clashes });
  }
  if (!plan.errors.length && plan.alreadyReleasedIds.length === GROUPS.length)
    plan.alreadyReleased = true;
  return plan;
}

// ─────────────────────────────── CLI ───────────────────────────────

interface CliArgs {
  tenant: string;
  confirm: boolean;
  release: boolean;
  file?: string;
  exportJson?: string;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { tenant: TENANT, confirm: false, release: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--confirm') args.confirm = true;
    else if (a === '--release') args.release = true;
    else if (a === '--tenant') args.tenant = argv[++i] ?? '';
    else if (a === '--file') args.file = argv[++i];
    else if (a === '--export-json') args.exportJson = argv[++i];
    else throw new Error(`unknown flag ${a}`);
  }
  if (args.tenant !== TENANT)
    throw new Error(`this one-off is for tenant "${TENANT}" only, got "${args.tenant}"`);
  if (!args.file) throw new Error('--file <xlsx> is required (the union workbook)');
  if (args.exportJson !== undefined && !args.exportJson)
    throw new Error('--export-json needs a path');
  if (args.exportJson && args.confirm)
    throw new Error('offline mode (local JSON export) never writes — drop --confirm');
  return args;
}

/** The ad-hoc export shape: { series: [...], clubs: [[id,name]] | Club[], venues: [...] }. */
export function loadExport(path: string): { series: Series[]; clubs: Club[]; venues: Venue[] } {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as {
    series?: unknown[];
    clubs?: unknown[];
    venues?: unknown[];
  };
  if (!Array.isArray(raw.series) || !Array.isArray(raw.clubs) || !Array.isArray(raw.venues))
    throw new Error(`${path}: expected { series: [], clubs: [], venues: [] }`);
  const clubs = raw.clubs.map((c) =>
    Array.isArray(c) ? ({ id: String(c[0]), name: String(c[1]) } as Club) : (c as Club),
  );
  return { series: raw.series as Series[], clubs, venues: raw.venues as Venue[] };
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

export async function runImportPromotionWomenT20(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  const tenant = args.tenant;
  const offline = Boolean(args.exportJson);

  const wb = await loadWorkbook(args.file!);

  let all: Series[];
  let clubs: Club[];
  let venues: Venue[];
  let aliases: Record<string, string>;
  let config: TenantConfig | null = null;
  let repo: typeof import('./repo.js') | undefined;
  if (offline) {
    ({ series: all, clubs, venues } = loadExport(args.exportJson!));
    aliases = venueAliasesFor(undefined);
  } else {
    repo = await import('./repo.js');
    config = await repo.getTenantConfig(tenant);
    aliases = venueAliasesFor(config);
    [all, clubs, venues] = await Promise.all([
      repo.listSeries(tenant),
      repo.listClubs(tenant),
      repo.listVenues(tenant),
    ]);
  }

  const mode = args.release ? 'RELEASE' : 'IMPORT';
  console.log(
    `import-promotion-women-t20 (${tenant}) — ${mode} ${offline ? 'OFFLINE ' : ''}${args.confirm ? 'CONFIRM (write)' : 'DRY-RUN'}\n` +
      `${args.file}: ${wb.rows.length} fixture row(s)\n` +
      `${all.length} series, ${clubs.length} clubs, ${venues.length} venues` +
      (offline
        ? ''
        : `\nfeatures.medicoachSync ${config?.features?.medicoachSync ? 'ON' : 'off'} · fixtureReminders ${config?.fixtureReminders?.enabled ? 'ENABLED' : 'off'}`) +
      '\n',
  );

  if (wb.warnings.length) {
    console.log(`Workbook warnings (${wb.warnings.length}, not fatal):`);
    for (const w of wb.warnings) console.log(`  ⚠ ${w}`);
    console.log('');
  }
  if (wb.errors.length) {
    console.error('WORKBOOK ERRORS — nothing written:');
    for (const e of wb.errors) console.error(`  ✗ ${e}`);
    process.exitCode = 1;
    return;
  }

  if (args.confirm && repo) {
    const women = all.filter((s) => SERIES_IDS.includes(String(s.id)));
    const refusals = await syncMappedRefusals(repo, tenant, women, config);
    if (refusals.length) {
      for (const r of refusals) console.error(`✗ ${r}`);
      console.error('\n✗ Refusing to write.');
      process.exitCode = 1;
      return;
    }
  }

  if (args.release) return runRelease(args, wb, all, clubs, venues, aliases, repo);

  const plan = planImport(wb.rows, all, venues);
  if (plan.alreadyApplied) {
    console.log(
      `Already applied: all ${GROUPS.length} series hold the workbook's ${EXPECTED_ROWS} fixtures. Nothing to do.`,
    );
    return;
  }
  if (plan.errors.length) {
    if (plan.casFailed) console.error('Stored-state guard failed. Refusing:');
    else console.error('HARD ERRORS — nothing written:');
    for (const e of plan.errors) console.error(`  ✗ ${e}`);
    process.exitCode = 1;
    return;
  }
  for (const id of plan.appliedIds) console.log(`already applied (skipped): ${id}`);

  const matchIds = new Map<string, string>();
  for (const c of plan.changes)
    for (const x of c.ids) matchIds.set(`${c.seriesId}/${x.fixtureId}`, x.matchId);
  for (const c of plan.changes) {
    const o = c.original;
    console.log(
      `── ${c.seriesId}  (${o.name})  released=${o.released ? 'yes' : 'no'} approved=${o.approved ? 'yes' : 'no'} v${o.version}\n` +
        `   ${(o.fixtures ?? []).length} fixtures → ${(c.next.fixtures ?? []).length}; ` +
        `${o.startDate}..${o.endDate ?? '?'} → ${c.next.startDate}..${c.next.endDate}; ` +
        `maxFixtureIdEver ${o.maxFixtureIdEver ?? '(unset)'} → ${c.next.maxFixtureIdEver}`,
    );
    const names = new Map((o.participants ?? []).map((p) => [p.teamId, p.name]));
    for (const f of c.next.fixtures as Fx[])
      console.log(
        `   ${matchIds.get(`${c.seriesId}/${f.id}`)} ${String(f.id).padEnd(4)} R${f.round} ${f.date} ${f.time}  ` +
          `${names.get(String(f.home)) ?? f.home} v ${names.get(String(f.away)) ?? f.away}  @ ${f.venueName} [${f.venueStatus}]`,
      );
  }
  if (plan.venuesToCreate.length)
    console.log(
      `\nVenues to create: ${plan.venuesToCreate.map((v) => `${v.id} "${v.name}"`).join(', ')} (surfaces 1, no address/coords)`,
    );

  const next = plan.changes.map((c) => c.next);
  const gate = clashGate(all, next, clubs, plan.venuesForGate, aliases);
  console.log(
    `\nClash gate (whole tenant, identical start times): ${gate.beforeCount} before, ${gate.afterCount} after, ` +
      `${gate.introduced.length} NEWLY introduced, ${gate.resolved.length} resolved`,
  );
  for (const c of gate.introduced) console.log(`   NEW       ${formatClashForHumans(c)}`);
  for (const c of gate.resolved) console.log(`   resolved  ${formatClashForHumans(c)}`);

  const afterAll = all.map((s) => next.find((n) => n.id === s.id) ?? s);
  const womenAfter = afterAll.filter((s) => SERIES_IDS.includes(String(s.id)));
  const ov = findGroundOverlaps(womenAfter, afterAll, clubs, plan.venuesForGate, aliases, matchIds);
  const blocking = ov.filter((o) => !o.overruled);
  console.log(
    `\nGround overlaps vs other series (women ${T20_MINUTES}m; others 180/270/420m by overs): ` +
      `${ov.length} total, ${ov.length - blocking.length} OVERRULED (EMCU), ${blocking.length} BLOCKING`,
  );
  for (const o of ov) console.log(`   ${formatOverlap(o)}`);
  console.log('');

  if (gate.introduced.length || blocking.length) {
    if (gate.introduced.length)
      console.error(
        `Refusing to write: the change would introduce ${gate.introduced.length} new venue clash(es).`,
      );
    if (blocking.length)
      console.error(
        `Refusing to write: ${blocking.length} ground overlap(s) with non-EMCU series.`,
      );
    process.exitCode = 1;
    return;
  }

  if (!args.confirm || !repo) {
    console.log('[dry-run] nothing written. Re-run with --confirm to apply.');
    return;
  }

  // ── Write. ──
  const results = (await repo.listFixtureResults(tenant)).filter((r) =>
    SERIES_IDS.includes(String(r.seriesId)),
  );
  if (results.length) {
    console.error(
      `✗ Refusing to write: ${results.length} stored result(s) on these series: ` +
        results
          .slice(0, 10)
          .map((r) => `${r.seriesId}/${r.fixtureId}`)
          .join(', '),
    );
    process.exitCode = 1;
    return;
  }

  const { writeSeriesFromSnapshot } = await import('./medicoach-sync/cli-write.js');
  const path = `./import-promotion-women-t20-${tenant}-${stamp()}.json`;
  await writeFile(
    path,
    JSON.stringify(
      plan.changes.map((c) => c.original),
      null,
      2,
    ),
  );
  console.log(`Backup written: ${path} (${plan.changes.length} series)`);

  for (const v of plan.venuesToCreate) {
    if (await repo.getVenue(tenant, v.id)) {
      console.log(`venue ${v.id} already exists — not overwritten`);
      continue;
    }
    await repo.putVenue(tenant, v);
    console.log(`created venue ${v.id} "${v.name}"`);
  }

  let drifted = 0;
  for (const c of plan.changes) {
    const out = structuredClone(c.next);
    if ((await writeSeriesFromSnapshot(repo, tenant, c.original, out)) === 'drifted') {
      drifted++;
      continue;
    }
    console.log(`wrote ${c.seriesId} v${out.version}`);
  }
  if (drifted) {
    process.exitCode = 1;
    console.error(`\n${drifted} series NOT written — re-run to work from the current state.`);
    return;
  }
  console.log('Done. Next: --release (dry run), then --release --confirm.');
}

async function runRelease(
  args: CliArgs,
  wb: ParsedWorkbook,
  all: Series[],
  clubs: Club[],
  storedVenues: Venue[],
  aliases: Record<string, string>,
  repo: typeof import('./repo.js') | undefined,
): Promise<void> {
  const { errors, target } = validateRows(wb.rows);
  if (errors.length) {
    console.error('HARD ERRORS — nothing written:');
    for (const e of errors) console.error(`  ✗ ${e}`);
    process.exitCode = 1;
    return;
  }
  const nowIso = new Date().toISOString();
  let plan = planRelease(target, all, clubs, storedVenues, aliases, nowIso);
  let preview = false;
  if (plan.errors.some((e) => e.includes('does not hold')) && !args.confirm) {
    // A dry run before the import: preview the release against the planned import.
    const imp = planImport(wb.rows, all, storedVenues);
    if (!imp.errors.length) {
      console.log(
        'The series do not hold the workbook fixtures yet — PREVIEW of the release against the planned import:\n',
      );
      const after = all.map((s) => imp.changes.find((c) => c.seriesId === s.id)?.next ?? s);
      plan = planRelease(target, after, clubs, imp.venuesForGate, aliases, nowIso);
      preview = true;
    }
  }
  if (plan.alreadyReleased) {
    console.log(`Already released: all ${GROUPS.length} series. Nothing to do.`);
    return;
  }
  for (const id of plan.alreadyReleasedIds) console.log(`already released (skipped): ${id}`);
  for (const r of plan.release) {
    console.log(
      `${r.clashes.length ? 'HELD ' : args.confirm ? 'release' : '[dry-run] would release'}  ${r.original.id}  ` +
        `(${r.original.name} · ${(r.original.fixtures ?? []).length} fixtures · approvedAt ${r.next.approvedAt})`,
    );
    for (const c of r.clashes) console.log(`   ${formatClashForHumans(c)}`);
  }
  if (plan.errors.length) {
    console.error('\nRelease refused (nothing written):');
    for (const e of plan.errors) console.error(`  ✗ ${e}`);
    process.exitCode = 1;
    return;
  }
  if (preview) {
    console.log('\n[preview] nothing written. Import with --confirm first, then --release.');
    return;
  }
  if (!args.confirm || !repo) {
    console.log(
      `\n[dry-run] ${plan.release.length} series would be released silently. Re-run with --confirm.`,
    );
    return;
  }
  const { writeSeriesFromSnapshot } = await import('./medicoach-sync/cli-write.js');
  const path = `./import-promotion-women-t20-release-${args.tenant}-${stamp()}.json`;
  await writeFile(
    path,
    JSON.stringify(
      plan.release.map((r) => r.original),
      null,
      2,
    ),
  );
  console.log(`Backup written: ${path} (${plan.release.length} series)`);
  let drifted = 0;
  for (const r of plan.release) {
    const out = structuredClone(r.next);
    if ((await writeSeriesFromSnapshot(repo, args.tenant, r.original, out)) === 'drifted') {
      drifted++;
      continue;
    }
    console.log(`released ${r.original.id} v${out.version}`);
  }
  if (drifted) {
    process.exitCode = 1;
    console.error(`\n${drifted} series NOT released — re-run to work from the current state.`);
    return;
  }
  console.log('\nReleased silently (venues/times as imported, nothing withheld, nothing sent).');
}

// Run only as a script, not when imported by the test.
if (process.argv[1] && /import-promotion-women-t20\.(ts|js)$/.test(process.argv[1])) {
  runImportPromotionWomenT20(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}
