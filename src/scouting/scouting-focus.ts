/**
 * One client's own scouting dashboard. The operator views a single client at a time, and the
 * client's Scouting settings say what counts as theirs: its franchise's squads (by one word in
 * the squad names), its club players from the scouting reports, its sides in the events, and its
 * schools and clubs.
 *
 * Events derived from the client's own scorecards carry `union = <client slug>` and are always
 * the client's, whatever the settings say; uploaded events count when their union is one the
 * settings name. With no franchise set, no professional squad is the client's (never "every
 * squad is ours").
 */
import type { ScoutSettings } from './source-types';
import type { ScoutPool } from './scout-pool';
import { eventFromPool } from './scouting-build';
import type { ScoutingEvent } from './types';

export interface Focus {
  /** The client's slug: events derived from its own data carry it as their union. */
  tenant: string;
  /** How the dashboard names the client, e.g. "Lions". */
  label: string;
  /** The franchise's word in its squad names ("DP World Lions" → "lions"); null when unset. */
  franchise: string | null;
  /** The provincial unions whose club players and events count as ours. */
  unions: string[];
}

/** The focus for a client, from its slug, display name and Scouting settings. */
export const focusOf = (
  slug: string,
  label: string,
  settings: Pick<ScoutSettings, 'franchise' | 'unions'>,
): Focus => ({
  tenant: slug,
  label,
  franchise: settings.franchise?.trim().toLowerCase() || null,
  unions: settings.unions ?? [],
});

export const inUnion = (focus: Focus | null, union: string | undefined) =>
  !focus ||
  (!!union &&
    (union.toLowerCase() === focus.tenant.toLowerCase() ||
      focus.unions.some((u) => u.toLowerCase() === union.toLowerCase())));

/** A franchise team name is ours ("DP World Lions Women" for the Lions). */
export const isOurFranchise = (focus: Focus | null, team: string) =>
  !focus || (!!focus.franchise && team.toLowerCase().split(/\s+/).includes(focus.franchise));

/** Scouting pools, narrowed to the client's players. */
export function focusPools(focus: Focus | null, pools: ScoutPool[]): ScoutPool[] {
  if (!focus) return pools;
  return pools
    .map((p) => ({ ...p, players: p.players.filter((x) => inUnion(focus, x.union)) }))
    .filter((p) => p.players.length > 0);
}

/**
 * The events Player scouting offers: the client's own events, plus its club players from each
 * scouting report as a report-style event (players, no matches).
 */
export function focusEvents(
  focus: Focus | null,
  events: ScoutingEvent[],
  pools: ScoutPool[],
): ScoutingEvent[] {
  if (!focus) return events;
  // Scorecards keep both sides; the players listed are the client's own.
  const own = events
    .filter((e) => inUnion(focus, e.union))
    .map((e) => {
      if (!e.ourTeams) return e;
      const players = e.players.filter((p) => e.ourTeams!.includes(p.hub));
      return { ...e, players, totals: { ...e.totals, players: players.length } };
    });
  const reports = focusPools(focus, pools).map((pool) =>
    eventFromPool(pool, {
      id: `report-${pool.id}`,
      name: `${focus.label} club players — ${pool.name}`,
      ageGroup: 'Senior',
      source: pool.source,
      union: focus.unions[0] ?? focus.tenant,
    }),
  );
  // The club report first: it is the client's widest view of its players.
  return [...reports, ...own];
}
