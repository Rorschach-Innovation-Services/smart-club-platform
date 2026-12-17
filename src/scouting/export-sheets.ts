/**
 * The sheets each scouting export writes, from what the view shows (export.ts writes the
 * workbook). Pure: the views pass in what they hold.
 */
import type { ScoutListEntry } from './source-types';
import type { ExportSheet } from './export';
import type { ExitRow } from './pro-exits';
import { LEADERS, leaderboard, teamName } from './scouting';
import type { ScoutPlayer, ScoutProfile, ScoutingEvent } from './types';

type Row = ExportSheet['rows'][number];

const r1 = (v: number | null | undefined) =>
  v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10) / 10;
const day = (iso?: string) => (iso ? iso.slice(0, 10) : '');

/** Who put an entry on a shared list, and when. */
const addedBy = (e?: ScoutListEntry): Row => ({ 'Added by': e?.by ?? '', Added: day(e?.at) });

/* ── Player scouting ── */

/** Every leaderboard of the competition (one sheet each), for the team filter shown. */
export function leaderboardSheets(event: ScoutingEvent, hub = ''): ExportSheet[] {
  return LEADERS.map((def) => ({
    name: def.label,
    columns: ['Rank', 'Player', 'Team', def.label, 'Note'],
    rows: leaderboard(event.players, def.key, hub, Number.MAX_SAFE_INTEGER).map((r, i) => ({
      Rank: i + 1,
      Player: r.player.name,
      Team: teamName(event, r.player.hub),
      [def.label]: def.format(r.value),
      Note: i === 0 ? def.note : '',
    })),
  }));
}

/** The shared watch list (as it stands in this competition) and the selection shortlist. */
export function watchShortlistSheets(
  event: ScoutingEvent,
  watched: ScoutPlayer[],
  entries: ScoutListEntry[],
): ExportSheet[] {
  const entry = (p: ScoutPlayer) =>
    entries.find((e) => e.list === 'watchlist' && e.key === `${p.name}|${p.hub}`);
  const profile = (p: ScoutProfile): Row => ({
    Rank: p.rank,
    Player: p.name,
    Team: teamName(event, p.hub),
    Role: p.role,
    'Scout index': r1(p.index),
    Recommendation: p.recommendation,
    'Next step': p.nextStep,
  });
  const profileCols = [
    'Rank',
    'Player',
    'Team',
    'Role',
    'Scout index',
    'Recommendation',
    'Next step',
  ];
  return [
    {
      name: 'Watch list',
      columns: [
        'Player',
        'Team',
        'Matches',
        'Runs',
        'Strike rate',
        'Wickets',
        'Economy',
        'Added by',
        'Added',
      ],
      rows: watched.map((p) => ({
        Player: p.name,
        Team: teamName(event, p.hub),
        Matches: p.m,
        Runs: p.runs,
        'Strike rate': r1(p.sr),
        Wickets: p.wkts,
        Economy: r1(p.econ),
        ...addedBy(entry(p)),
      })),
    },
    {
      name: 'Shortlist – batters',
      columns: profileCols,
      rows: event.profiles.filter((p) => p.kind === 'batter').map(profile),
    },
    {
      name: 'Shortlist – bowlers',
      columns: profileCols,
      rows: event.profiles.filter((p) => p.kind === 'bowler').map(profile),
    },
  ];
}

/* ── Professional team ── */

export interface SquadRow {
  name: string;
  role: string;
  matches: number;
  bat: { inns: number; runs: number; avg: number | null; sr: number | null };
  bowl: { inns: number; wkts: number; econ: number | null };
  idx: { bat?: { idx: number } | null; bowl?: { idx: number } | null };
  qualifies: { bat: boolean; bowl: boolean };
  field: { ct: number; st: number; ro: number };
  signal: { label: string };
}

export function squadSheet(players: SquadRow[]): ExportSheet {
  return {
    name: 'Squad leaderboard',
    columns: [
      'Player',
      'Role',
      'Matches',
      'Runs',
      'Average',
      'Strike rate',
      'Batting index',
      'Wickets',
      'Economy',
      'Bowling index',
      'Catches',
      'Stumpings',
      'Run-outs',
      'Signal',
    ],
    rows: [...players]
      .sort((a, b) => b.matches - a.matches || a.name.localeCompare(b.name))
      .map((p) => ({
        Player: p.name,
        Role: p.role,
        Matches: p.matches,
        Runs: p.bat.inns ? p.bat.runs : null,
        Average: r1(p.bat.avg),
        'Strike rate': r1(p.bat.sr),
        'Batting index': p.qualifies.bat ? r1(p.idx.bat?.idx) : 'small sample',
        Wickets: p.bowl.inns ? p.bowl.wkts : null,
        Economy: r1(p.bowl.econ),
        'Bowling index': p.qualifies.bowl
          ? r1(p.idx.bowl?.idx)
          : p.bowl.inns
            ? 'small sample'
            : null,
        Catches: p.field.ct,
        Stumpings: p.field.st,
        'Run-outs': p.field.ro,
        Signal: p.signal.label,
      })),
  };
}

export interface CallupRow {
  key: string;
  name: string;
  club: string;
  union: string;
  role: string;
  index: number | null;
  line: string;
  lists: string[];
}

const TRACK_WORDS = { tracked: 'Tracking', 'called-up': 'Called up' } as const;

/** The Call-ups pool as ranked on the page, with each player's tracking status. */
export function callupsSheet(ranked: CallupRow[], entries: ScoutListEntry[]): ExportSheet {
  const tracking = new Map(entries.filter((e) => e.list === 'tracking').map((e) => [e.key, e]));
  return {
    name: 'Call-ups',
    columns: [
      'Player',
      'Club',
      'Union',
      'Role',
      'Index',
      'Numbers',
      'Lists',
      'Tracking',
      'Added by',
      'Added',
    ],
    rows: ranked.map((c) => {
      const t = tracking.get(c.key);
      return {
        Player: c.name,
        Club: c.club,
        Union: c.union,
        Role: c.role,
        Index: r1(c.index),
        Numbers: c.line,
        Lists: c.lists.join('; '),
        Tracking: t ? TRACK_WORDS[t.status ?? 'tracked'] : '',
        ...(t ? addedBy(t) : { 'Added by': '', Added: '' }),
      };
    }),
  };
}

const EXIT_STATUS = { active: 'In the squad', fading: 'Dropped out', exited: 'Gone 12+ months' };
const WHERE_NOW = {
  'in-squad': 'In the squad',
  'still-playing': 'Still playing',
  'no-trace': 'No trace since',
  moving: 'Moving',
};

export function exitsSheet(rows: ExitRow[]): ExportSheet {
  return {
    name: 'Exits',
    columns: [
      'Player',
      'Status',
      'Where now',
      'Games',
      'First game',
      'Last game',
      'Last format',
      'Games missed since',
      'Seen since',
    ],
    rows: rows.map((r) => ({
      Player: r.name,
      Status: r.whereNow === 'moving' ? 'Moving (clearance pending)' : EXIT_STATUS[r.status],
      'Where now':
        r.whereNow === 'moving' && r.pendingTo ? `Moving to ${r.pendingTo}` : WHERE_NOW[r.whereNow],
      Games: r.games,
      'First game': r.first,
      'Last game': r.last,
      'Last format': r.lastFormat,
      'Games missed since': r.missed,
      'Seen since': r.sightings
        .map((s) => `${s.where}${s.date ? ` (${s.date})` : ''}: ${s.detail}`)
        .join('; '),
    })),
  };
}

/* ── Schools / Pyramid ── */

export interface ShortlistedClub {
  club: string;
  site: string;
  topTier: string;
  breadth: number;
  matches: number;
  winPct: number | null;
  nrr: number | null | undefined;
  rungs: string;
}

export function clubShortlistSheet(
  rows: (ShortlistedClub & { key: string })[],
  entries: ScoutListEntry[],
): ExportSheet {
  const entry = new Map(entries.filter((e) => e.list === 'shortlist').map((e) => [e.key, e]));
  return {
    name: 'Shortlist',
    columns: [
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
    ],
    rows: rows.map((r) => ({
      'Club or school': r.club,
      Kind: r.site === 'school' ? 'School' : 'Club',
      'Top level': r.topTier,
      'Age rungs': r.breadth,
      Matches: r.matches,
      'Won %': r.winPct === null ? null : Math.round(r.winPct),
      'Net run rate': r.nrr === null || r.nrr === undefined ? null : Math.round(r.nrr * 100) / 100,
      'Per age': r.rungs,
      ...addedBy(entry.get(r.key)),
    })),
  };
}
