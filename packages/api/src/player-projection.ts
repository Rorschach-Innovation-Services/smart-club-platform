/**
 * Role-shaped projections of player and clearance rows (security plan Task 2.2, OWASP API3).
 *
 * - {@link toPlayerListRow}: what `GET /clubs/:id/players` returns. Name, team, status and the
 *   non-identifying fields the roster table and its filters show. NEVER the ID number, date of
 *   birth, contact details, address, guardian, race, ID-document storage keys or the previous club.
 *   Two booleans stand in for what the list used to infer from those fields: `hasIdDoc` and
 *   `hasContact`.
 * - {@link toPlayerDetail}: what `GET /clubs/:id/players/:nk` returns: the full row, except that a
 *   rep does not see where a player who is mid-transfer INTO their club is coming from until the
 *   source club accepts (security plan Task 2.2.4).
 * - {@link toOutboundClearance}: a destination club's view of a clearance it is waiting on. Until
 *   the source club (or the union office) accepts it, it carries no source-player details the destination did not type in
 *   itself, so `POST /clubs/:id/clearances` cannot be used as an ID-number → name/club oracle.
 *
 * The Medicoach sync and every CLI read rows through repo directly, never through these.
 */
import type { PlayerClearance, PlayerRegistration, Role } from './types.js';

/** Fields copied verbatim into a roster LIST row. Everything else stays on the detail route. */
export const PLAYER_LIST_FIELDS = [
  'naturalKey',
  'clubId',
  'firstName',
  'lastName',
  'team',
  'status',
  'gender',
  'district',
  'nationality',
  'isMinor',
  'battingHand',
  'bowlingHand',
  'battingType',
  'bowlerType',
  'isAllRounder',
  'isWk',
  'position',
  'veteransClub',
  'veteransClubId',
  'registeredVia',
  'createdAt',
  'placeholder',
  'version',
] as const satisfies readonly (keyof PlayerRegistration)[];

export type PlayerListRow = Pick<PlayerRegistration, (typeof PLAYER_LIST_FIELDS)[number]> & {
  /** An ID document is on file (the player's own, or the vetted one carried from a transfer). */
  hasIdDoc: boolean;
  /** The player has an email or a cell on file (the ID-document request preview needs this). */
  hasContact: boolean;
};

export function toPlayerListRow(p: PlayerRegistration): PlayerListRow {
  const row: Record<string, unknown> = {};
  for (const f of PLAYER_LIST_FIELDS) if (p[f] !== undefined) row[f] = p[f];
  row.hasIdDoc = !!(p.idDocMeta ?? p.previousIdDocMeta);
  row.hasContact = !!(p.email?.trim() || p.cell?.trim());
  return row as PlayerListRow;
}

/**
 * The player DETAIL view for the given role. Admins see the whole row. A rep sees the whole row of
 * their own club's player, except `lastClub` while the row is `clearance-pending`: that is the club
 * the transfer is coming FROM, which the registration's cross-club lookup found by ID number.
 */
export function toPlayerDetail(p: PlayerRegistration, role: Role): PlayerRegistration {
  if (role === 'admin' || p.status !== 'clearance-pending') return p;
  const { lastClub: _from, ...rest } = p;
  return rest;
}

/**
 * The redacted destination-side view of a clearance not yet accepted (pending or rejected). Built
 * from an ALLOWLIST, so a field added to PlayerClearance later never leaks by default:
 *
 * - always: {@link OUTBOUND_CLEARANCE_FIELDS} (the request, the destination club, dates, status,
 *   origin and the reject outcome);
 * - a registration-origin clearance adds `playerName` (the player typed it, and the row is already
 *   on the destination's roster). The source club is left out: the ID-number lookup chose it.
 * - a rep-initiated request adds `fromClubId` / `fromClubName` (the rep chose the club) and
 *   `idNumberTail`, the last four digits of the ID number the rep typed. The player's name is left
 *   out: it came from the source club's roster.
 *
 * Free text (`note`, `rejectReason`, `overrideReason`) stays out until the clearance is accepted.
 * `redacted: true` tells the SPA to say so.
 */
export const OUTBOUND_CLEARANCE_FIELDS = [
  'id',
  'playerNaturalKey',
  'toClubId',
  'toClubName',
  'requestedAt',
  'status',
  'origin',
  'rejectOutcome',
  'rejectedAt',
  'reopenedAt',
] as const satisfies readonly (keyof PlayerClearance)[];

export type OutboundClearanceView =
  | PlayerClearance
  | (Pick<PlayerClearance, (typeof OUTBOUND_CLEARANCE_FIELDS)[number]> &
      Partial<Pick<PlayerClearance, 'playerName' | 'fromClubId' | 'fromClubName'>> & {
        redacted: true;
        /** Rep-initiated only: the last four digits of the ID number the rep typed in. */
        idNumberTail?: string;
      });

/** The source club (or the union office) has accepted: the transfer is done. */
export const isClearanceAccepted = (cl: Pick<PlayerClearance, 'status'>): boolean =>
  cl.status === 'approved' || cl.status === 'admin-override';

export function toOutboundClearance(cl: PlayerClearance): OutboundClearanceView {
  if (isClearanceAccepted(cl)) return cl;
  const out: Record<string, unknown> = {};
  for (const f of OUTBOUND_CLEARANCE_FIELDS) if (cl[f] !== undefined) out[f] = cl[f];
  if (cl.origin === 'registration') {
    out.playerName = cl.playerName;
  } else {
    out.fromClubId = cl.fromClubId;
    out.fromClubName = cl.fromClubName;
    const tail = (cl.idNumber ?? '').replace(/\s+/g, '').slice(-4);
    if (tail) out.idNumberTail = tail;
  }
  out.redacted = true;
  return out as OutboundClearanceView;
}

/** Who is looking at a player row: their role and, for a rep, the clubs they represent. */
export interface PlayerViewer {
  role: Role;
  clubIds?: readonly string[] | null;
}

/**
 * The ONE shape for a player row in any response (security plan Task 2.2): the detail view
 * ({@link toPlayerDetail}) for an admin or a rep of the player's own club, the list row
 * ({@link toPlayerListRow}) for anyone else. Every handler that returns a player row uses it.
 */
export function playerResponse(
  p: PlayerRegistration,
  viewer: PlayerViewer,
): PlayerRegistration | PlayerListRow {
  if (viewer.role === 'admin') return p;
  if (viewer.clubIds?.includes(p.clubId)) return toPlayerDetail(p, viewer.role);
  return toPlayerListRow(p);
}
