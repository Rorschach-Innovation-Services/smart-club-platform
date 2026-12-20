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
 * The redacted destination-side view of a clearance not yet accepted (pending or rejected). Kept: what the destination club
 * typed or owns (the request itself, its own club, its own note, the status). Dropped: the source
 * player's name, ID number and team as the SOURCE roster holds them, the source club (only for a
 * registration-origin clearance, where the lookup chose it), and a registration-origin note (it
 * names the club the lookup routed to). `redacted: true` tells the SPA to say so.
 */
export type OutboundClearanceView = Omit<
  PlayerClearance,
  'playerName' | 'idNumber' | 'team' | 'fromClubId' | 'fromClubName' | 'note'
> &
  Partial<Pick<PlayerClearance, 'playerName' | 'fromClubId' | 'fromClubName' | 'note'>> & {
    redacted?: true;
    /** Rep-initiated only: the last four digits of the ID number the rep typed in. */
    idNumberTail?: string;
  };

/** The source club (or the union office) has accepted: the transfer is done. */
export const isClearanceAccepted = (cl: Pick<PlayerClearance, 'status'>): boolean =>
  cl.status === 'approved' || cl.status === 'admin-override';

export function toOutboundClearance(cl: PlayerClearance): OutboundClearanceView {
  if (isClearanceAccepted(cl)) return cl;
  const { playerName, idNumber, team: _team, fromClubId, fromClubName, note, ...rest } = cl;
  if (cl.origin === 'registration') {
    // The destination club registered this person itself: the name is theirs to see, the club the
    // lookup routed the transfer to is not.
    return { ...rest, playerName, redacted: true };
  }
  // A rep-initiated request: the rep named the source club, typed the note and the ID number (so
  // its last four digits tell their requests apart), but the name and team came from the source
  // club's roster.
  const tail = (idNumber ?? '').replace(/\s+/g, '').slice(-4);
  return {
    ...rest,
    fromClubId,
    fromClubName,
    ...(note !== undefined ? { note } : {}),
    ...(tail ? { idNumberTail: tail } : {}),
    redacted: true,
  };
}
