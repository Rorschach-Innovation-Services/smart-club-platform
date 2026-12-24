/* ─── Player detail — read-only modal shared by the admin + club rosters ─── */

import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Icon, Btn, useEscapeClose, useNestedEscapeClose, playerStatusPill } from './atoms';
import { HistoryButton } from './AuditLog';
import { useQuery } from '@tanstack/react-query';
import { getPlayer, getPlayerIdDocViewUrl } from './api';
import { qk } from './query';
import { docPreviewKind } from './data';
import type {
  PlayerErasureCounts,
  PlayerListRow,
  PlayerRegistration,
  VeteransRequestPublic,
} from './types';
import { formatDayYear, formatStampDay } from './dates';
import { useModule, useVertical } from './branding';

/** Single human-readable role label, mirroring the admin/club rosters. */
function roleLabel(p: PlayerRegistration): string {
  const bits: string[] = [];
  if (p.isWk) bits.push('WK');
  if (p.isAllRounder) bits.push('All-rounder');
  if (!p.isAllRounder) {
    if (p.bowlerType) bits.push(p.bowlerType);
    else if (!p.isWk) bits.push('Batter');
  } else if (p.bowlerType) {
    bits.push(p.bowlerType);
  }
  return bits.join(' · ') || '—';
}

/**
 * A DATE-ONLY value (a DOB). Rendered as UTC so the calendar day can't shift with the
 * host's zone — west of Greenwich a local read shows the previous day.
 */
function fmtDate(iso?: string): string {
  return formatDayYear(iso) || '—';
}

/**
 * An INSTANT (`2026-06-04T12:34:56Z` — a registration or a clearance decision).
 * Rendered in local time, which is the day it happened for the person reading it.
 */
function fmtStamp(iso?: string): string {
  return formatStampDay(iso) || '—';
}

const SectionTitle = ({ children }: { children: React.ReactNode }) => (
  <div
    style={{
      fontSize: 11,
      textTransform: 'uppercase',
      letterSpacing: '0.08em',
      color: 'var(--muted-2)',
      margin: '14px 0 6px',
      fontWeight: 700,
    }}
  >
    {children}
  </div>
);

const Row = ({ label, value }: { label: string; value: React.ReactNode }) => (
  <div
    style={{
      display: 'flex',
      justifyContent: 'space-between',
      gap: 12,
      fontSize: 12.5,
      padding: '4px 0',
      borderBottom: '1px solid var(--line2)',
    }}
  >
    <span style={{ color: 'var(--muted)', flexShrink: 0 }}>{label}</span>
    <span
      style={{
        color: 'var(--ink)',
        fontWeight: 600,
        textAlign: 'right',
        wordBreak: 'break-word',
        minWidth: 0,
      }}
    >
      {value == null || value === '' ? '—' : value}
    </span>
  </div>
);

/**
 * Inline preview of a player's ID document (photo or PDF), replacing the old bare
 * `window.open`. Mints a presigned GET on mount (the API sets inline disposition) and
 * renders an image or a PDF iframe by kind — an <img>/<iframe> embed needs no CORS, so
 * this surface has no bucket-CORS dependency. "Open in new tab" stays as the download/
 * mobile path, and an unrecognised kind degrades to that button alone.
 */
function IdDocPreviewModal({
  clubId,
  player,
  onClose,
}: {
  clubId: string;
  player: PlayerRegistration;
  onClose: () => void;
}) {
  // A nested modal above PlayerDetailModal: capture-phase Escape so the first press
  // closes only this ID-doc preview, not the parent too (both use window keydown).
  useNestedEscapeClose(onClose);
  const [state, setState] = useState<{ status: 'loading' | 'ready' | 'error'; src: string | null }>(
    { status: 'loading', src: null },
  );
  const [reloadKey, setReloadKey] = useState(0);
  const kind = docPreviewKind(player.idDocMeta);

  useEffect(() => {
    let alive = true;
    setState({ status: 'loading', src: null });
    getPlayerIdDocViewUrl(clubId, player.naturalKey)
      .then((r) => alive && setState({ status: 'ready', src: r.viewUrl }))
      .catch(() => alive && setState({ status: 'error', src: null }));
    return () => {
      alive = false;
    };
  }, [clubId, player.naturalKey, reloadKey]);

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="task-modal"
        role="dialog"
        aria-modal="true"
        style={{ maxWidth: 720, width: '92vw' }}
      >
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">ID document</div>
            <div className="task-modal-head-title">
              {`${player.firstName ?? ''} ${player.lastName ?? ''}`.trim() || 'Player'}
            </div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          {state.status === 'ready' && state.src && (
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }}>
              <Btn
                tone="outline"
                size="sm"
                icon={Icon.Eye}
                onClick={() => window.open(state.src!, '_blank', 'noopener,noreferrer')}
              >
                Open in new tab
              </Btn>
            </div>
          )}
          {state.status === 'loading' && (
            <div style={{ textAlign: 'center', padding: '40px 8px', color: 'var(--muted)' }}>
              Loading preview…
            </div>
          )}
          {state.status === 'error' && (
            <div style={{ textAlign: 'center', padding: '40px 8px', color: 'var(--muted)' }}>
              Could not open the ID document. Please try again.
              <div style={{ marginTop: 12 }}>
                <Btn tone="outline" size="sm" onClick={() => setReloadKey((k) => k + 1)}>
                  Try again
                </Btn>
              </div>
            </div>
          )}
          {state.status === 'ready' && state.src && kind === 'image' && (
            <img
              src={state.src}
              alt="ID document"
              onError={() => setState({ status: 'error', src: null })}
              style={{
                display: 'block',
                maxWidth: '100%',
                maxHeight: '68vh',
                margin: '0 auto',
                borderRadius: 8,
              }}
            />
          )}
          {state.status === 'ready' && state.src && kind !== 'image' && (
            // pdf (and any unexpected kind) → iframe; "Open in new tab" above covers the
            // rest (mobile, or a browser that won't inline the type).
            <iframe
              title="ID document preview"
              src={state.src}
              style={{
                width: '100%',
                height: '68vh',
                border: '1px solid var(--line, rgba(10,15,20,0.12))',
                borderRadius: 8,
                background: '#fff',
              }}
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Inline editor for a player's veterans second-club affiliation. Picks a club (excluding the
 * player's own — a player can't play veterans cricket "for" the club they already belong to)
 * and Saves, or Removes the link. The server derives the club name and rejects an own-club or
 * unknown id; on a version conflict it 409s. Local `sel` state drives the current display so a
 * successful write reflects immediately without waiting on the parent's cache refetch.
 */
function VeteransClubEditor({
  player,
  ownClubId,
  clubs,
  onSave,
}: {
  player: PlayerRegistration;
  ownClubId: string;
  clubs: { id: string; name: string }[];
  onSave: (id: string | null) => Promise<void>;
}) {
  const [sel, setSel] = useState(player.veteransClubId ?? '');
  // The currently-saved link, tracked locally: the parent never refreshes the `player` prop after
  // a save, so deriving this from the prop would leave Remove hidden until the modal reopens.
  const [savedId, setSavedId] = useState(player.veteransClubId ?? '');
  const [busy, setBusy] = useState<null | 'save' | 'remove'>(null);
  const [error, setError] = useState('');
  const options = clubs.filter((c) => c.id !== ownClubId);
  const hasLink = !!savedId;

  async function run(id: string | null, which: 'save' | 'remove') {
    setBusy(which);
    setError('');
    try {
      await onSave(id);
      setSel(id ?? '');
      setSavedId(id ?? '');
    } catch (err) {
      setError((err as Error)?.message || 'Could not update the veterans club.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div style={{ padding: '6px 0' }}>
      <select
        className="field-select"
        value={sel}
        disabled={busy !== null}
        onChange={(e) => setSel(e.target.value)}
        style={{ width: '100%', fontSize: 14 }}
      >
        <option value="">— None —</option>
        {options.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
        <Btn
          tone="teal"
          size="sm"
          disabled={busy !== null || !sel || sel === savedId}
          onClick={() => run(sel, 'save')}
        >
          {busy === 'save' ? 'Saving…' : 'Save'}
        </Btn>
        {hasLink && (
          <Btn tone="ghost" size="sm" disabled={busy !== null} onClick={() => run(null, 'remove')}>
            {busy === 'remove' ? 'Removing…' : 'Remove'}
          </Btn>
        )}
      </div>
      {error && (
        <div style={{ color: 'var(--coral, #c0392b)', fontSize: 12, marginTop: 6 }}>{error}</div>
      )}
    </div>
  );
}

/**
 * Accept/Decline banner for a pending veterans squad-selection request on this player, rendered
 * inside the modal above the veterans-club editor. Same one-click confirm the roster inbox
 * offers, so a chair who opened the row can act without leaving. Decline reveals an inline
 * optional reason. Absent ⇒ nothing renders.
 */
function VeteransRequestBanner({
  request,
  onAccept,
  onDecline,
  busy,
}: {
  request: VeteransRequestPublic;
  onAccept: (req: VeteransRequestPublic) => void | Promise<unknown>;
  onDecline?: (req: VeteransRequestPublic, reason?: string) => void | Promise<unknown>;
  busy?: boolean;
}) {
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  return (
    <div
      style={{
        margin: '4px 0 10px',
        padding: '10px 12px',
        borderRadius: 8,
        background: 'rgba(214, 158, 46, 0.10)',
        border: '1px solid rgba(214, 158, 46, 0.40)',
        fontSize: 12.5,
        color: 'var(--ink)',
      }}
    >
      <div>
        <strong>{request.veteransClubName}</strong> asks to register this player for veterans
        cricket.
      </div>
      {declining ? (
        <div style={{ marginTop: 8 }}>
          <textarea
            className="field-input"
            rows={2}
            placeholder="Reason (optional) — shared with the veterans club"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            style={{ width: '100%', fontSize: 13 }}
          />
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <Btn
              tone="ink"
              size="sm"
              disabled={busy}
              onClick={() => onDecline?.(request, reason.trim() || undefined)}
            >
              {busy ? 'Declining…' : 'Confirm decline'}
            </Btn>
            <Btn tone="ghost" size="sm" disabled={busy} onClick={() => setDeclining(false)}>
              Cancel
            </Btn>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <Btn tone="teal" size="sm" disabled={busy} onClick={() => onAccept(request)}>
            {busy ? 'Accepting…' : 'Accept'}
          </Btn>
          {onDecline && (
            <Btn tone="outline" size="sm" disabled={busy} onClick={() => setDeclining(true)}>
              Decline
            </Btn>
          )}
        </div>
      )}
    </div>
  );
}

/** "2 club registrations, 1 clearance, 3 documents" — the non-zero erasure counts, for a toast. */
export function erasureSummary(counts?: Partial<PlayerErasureCounts> | null): string {
  if (!counts) return 'done';
  const n = (v: number | undefined, one: string, many: string) =>
    v ? `${v} ${v === 1 ? one : many}` : null;
  const parts = [
    n(counts.playerRows, 'club registration', 'club registrations'),
    n(counts.clearances, 'clearance', 'clearances'),
    n(counts.registrationReviews, 'registration review', 'registration reviews'),
    n(counts.veteransRequests, 'veterans request', 'veterans requests'),
    n(counts.documents, 'document', 'documents'),
    n(counts.certificates, 'certificate', 'certificates'),
    n(counts.captainsReportsScrubbed, "captain's report scrubbed", "captain's reports scrubbed"),
    // reportOpenMarkers is left out on purpose: internal sync bookkeeping, meaningless to an admin.
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'nothing left to remove';
}

/**
 * Union-admin danger zone: erase this person from EVERY club in the organisation. The button
 * stays disabled until the player's full name is typed exactly (the chair delete's one-click
 * confirm is not enough for a tenant-wide, unrecoverable cascade). `onErase` resolves on
 * success (the caller closes the modal + toasts) and rejects on failure (the caller has toasted).
 */
function AdminEraseSection({
  fullName,
  onErase,
}: {
  fullName: string;
  onErase: () => Promise<unknown>;
}) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const matches = typed.trim() === fullName && fullName !== '—';
  return (
    <>
      <SectionTitle>Erase player</SectionTitle>
      <div
        style={{
          padding: '10px 12px',
          borderRadius: 8,
          background: 'rgba(224, 82, 82, 0.08)',
          border: '1px solid rgba(224, 82, 82, 0.35)',
          fontSize: 12.5,
          color: 'var(--ink)',
          lineHeight: 1.5,
        }}
      >
        <p style={{ margin: '0 0 6px' }}>
          Permanently erases <strong>{fullName}</strong> from{' '}
          <strong>every club in this organisation</strong>:
        </p>
        <ul style={{ margin: '0 0 6px', paddingLeft: 18 }}>
          <li>their registration at every club, and every uploaded ID document</li>
          <li>their clearance history, including transfer certificates</li>
          <li>registration reviews and veterans requests naming them</li>
          <li>their name and contact details in captain&apos;s reports (the reports stay)</li>
        </ul>
        <p style={{ margin: '0 0 6px' }}>
          Data already exported to Medicoach is <strong>not</strong> recalled — ask Medicoach to
          remove it separately.
        </p>
        <p style={{ margin: '0 0 8px' }}>There is no undo.</p>
        <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }} htmlFor="erase-confirm">
          Type <strong>{fullName}</strong> to confirm
        </label>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            id="erase-confirm"
            className="input"
            value={typed}
            autoComplete="off"
            disabled={busy}
            onChange={(e) => setTyped(e.target.value)}
            style={{ flex: '1 1 180px', minWidth: 0 }}
          />
          <Btn
            tone="ink"
            size="sm"
            disabled={!matches || busy}
            onClick={() => {
              setBusy(true);
              Promise.resolve(onErase())
                .catch(() => {})
                .finally(() => setBusy(false));
            }}
          >
            {busy ? 'Erasing…' : 'Erase player everywhere'}
          </Btn>
        </div>
      </div>
    </>
  );
}

/**
 * Read-only view of a single player, opened by clicking a roster row on either the admin
 * or club players list. The row it opens from is the LIST projection (no ID number, date of
 * birth, contacts, address or guardian; security plan Task 2.2), so the modal reads the full
 * record from `GET /clubs/:id/players/:nk` and shows the row's fields while that loads. The
 * other network call is the on-demand presign for the ID document. `teamLabel` is the resolved
 * league name (the caller owns the catalogue); `clubName` is the player's current club.
 */
export function PlayerDetailModal({
  player,
  clubId,
  clubName,
  teamLabel,
  veteransEdit,
  veteransRequest,
  adminErase,
  showHistory = false,
  onClose,
}: {
  /** The row the modal opens from: a roster LIST row, or a full record. */
  player: PlayerListRow | PlayerRegistration;
  clubId: string;
  clubName?: string;
  teamLabel?: string;
  // When present, the "Veterans club" row becomes an inline editor: pick a club (excluding
  // the player's own) and Save, or Remove the link. Absent ⇒ the field is read-only.
  veteransEdit?: {
    clubs: { id: string; name: string }[];
    onSave: (id: string | null) => Promise<void>;
  };
  // A pending veterans squad-selection request on this player: renders the Accept/Decline banner
  // above the editor. Absent ⇒ nothing extra shows.
  veteransRequest?: {
    request: VeteransRequestPublic;
    onAccept: (req: VeteransRequestPublic) => void | Promise<unknown>;
    onDecline?: (req: VeteransRequestPublic, reason?: string) => void | Promise<unknown>;
    busy?: boolean;
  };
  // Union admin only (AdminPlayersView): the tenant-wide erase danger zone. Absent ⇒ no section
  // (the club portal never passes it).
  adminErase?: {
    onErase: () => Promise<unknown>;
  };
  // Union admin only: a History button (who changed this player, and when). Needs the
  // player's natural key, the id the audit trail files player changes under.
  showHistory?: boolean;
  onClose: () => void;
}) {
  useEscapeClose(onClose);
  // The full record (ID, date of birth, contacts…). Until it arrives the list row's fields show
  // and the rest read "Loading…"; a failed read says so instead of showing blanks as "—".
  const detailQuery = useQuery({
    queryKey: qk.playerDetail(clubId, player.naturalKey),
    queryFn: () => getPlayer(clubId, player.naturalKey),
    enabled: !!clubId && !!player.naturalKey,
  });
  const full = { ...player, ...(detailQuery.data ?? {}) } as PlayerRegistration;
  const detailPending = detailQuery.isLoading;
  const detailFailed = detailQuery.isError;
  const [showIdDoc, setShowIdDoc] = useState(false);
  // Sport vertical: 'positions' profiles show a Position row instead of the cricket profile;
  // the veterans module gates the whole veterans-club section.
  const vertical = useVertical();
  const positionsMode = vertical.playerProfile === 'positions';
  const veteransOn = useModule('veterans');

  const fullName = `${full.firstName ?? ''} ${full.lastName ?? ''}`.trim() || '—';

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal" style={{ maxWidth: 560, width: '92vw' }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">Player{clubName ? ` · ${clubName}` : ''}</div>
            <div className="task-modal-head-title">{fullName}</div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          <div
            style={{
              marginBottom: 4,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            {playerStatusPill(full.status)}
            {showHistory && full.naturalKey && (
              <HistoryButton type="player" id={full.naturalKey} title={fullName} />
            )}
          </div>

          <SectionTitle>Identity</SectionTitle>
          {detailPending && (
            <div className="rost-sub" style={{ marginBottom: 6 }}>
              Loading the full record…
            </div>
          )}
          {detailFailed && (
            <div
              className="rost-sub"
              role="alert"
              style={{ marginBottom: 6, color: 'var(--coral)' }}
            >
              This player&apos;s details could not be loaded. Close and open them again.
            </div>
          )}
          <Row label="ID type" value={full.idType === 'passport' ? 'Passport / visa' : 'RSA ID'} />
          <Row label="ID number" value={full.idNumber} />
          <Row label="Date of birth" value={fmtDate(full.dob)} />
          <Row label="Nationality" value={full.nationality} />
          <Row label="Race" value={full.race} />
          <Row label="Gender" value={full.gender} />
          {full.isMinor && <Row label="Guardian" value={full.guardianName} />}

          <SectionTitle>Contact</SectionTitle>
          <Row label="Cell" value={full.cell} />
          <Row label="Email" value={full.email} />
          <Row label="Postal address" value={full.postalAddress} />
          <Row label="Postal code" value={full.postalCode} />

          <SectionTitle>{positionsMode ? 'Playing profile' : 'Cricket profile'}</SectionTitle>
          <Row label="Team" value={teamLabel || full.team} />
          {positionsMode ? (
            <Row label="Position" value={full.position} />
          ) : (
            <>
              <Row label="Role" value={roleLabel(full)} />
              <Row
                label="Batting"
                value={[full.battingHand, full.battingType].filter(Boolean).join(' · ')}
              />
              <Row
                label="Bowling"
                value={[full.bowlingHand, full.bowlerType].filter(Boolean).join(' · ')}
              />
            </>
          )}

          <SectionTitle>Registration</SectionTitle>
          <Row label="Current club" value={clubName} />
          <Row
            label="Previous club"
            value={full.lastClub === '—' ? 'None (first registration)' : full.lastClub}
          />
          <Row label="District" value={full.district} />
          <Row label="Registered via" value={full.registeredVia === 'portal' ? 'Portal' : 'Link'} />
          <Row label="Registered on" value={fmtStamp(full.createdAt)} />
          {/* 'clearance-rejected' is legacy — reject no longer writes it; rows from before still render. */}
          {full.status === 'clearance-rejected' && (
            <div
              style={{
                marginTop: 10,
                padding: '8px 10px',
                borderRadius: 8,
                background: 'rgba(224, 82, 82, 0.10)',
                border: '1px solid rgba(224, 82, 82, 0.35)',
                fontSize: 12,
                color: 'var(--ink)',
              }}
            >
              <strong style={{ color: 'var(--coral, #c0392b)' }}>Clearance rejected</strong>
              {full.lastClub && full.lastClub !== '—' ? ` by ${full.lastClub}` : ''}
              {full.clearanceRejectedAt ? ` · ${fmtStamp(full.clearanceRejectedAt)}` : ''}
              {full.clearanceRejectedReason ? ` — “${full.clearanceRejectedReason}”` : ''}
            </div>
          )}

          {veteransOn && (
            <>
              <SectionTitle>Veterans club</SectionTitle>
              {veteransRequest && (
                <VeteransRequestBanner
                  request={veteransRequest.request}
                  onAccept={veteransRequest.onAccept}
                  onDecline={veteransRequest.onDecline}
                  busy={veteransRequest.busy}
                />
              )}
              {veteransEdit ? (
                <VeteransClubEditor
                  player={full}
                  ownClubId={clubId}
                  clubs={veteransEdit.clubs}
                  onSave={veteransEdit.onSave}
                />
              ) : (
                <Row label="Veterans club" value={full.veteransClub} />
              )}
            </>
          )}

          {full.idDocMeta?.objectKey && (
            <>
              <SectionTitle>ID document</SectionTitle>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 4 }}>
                <Btn tone="outline" size="sm" icon={Icon.Eye} onClick={() => setShowIdDoc(true)}>
                  View ID document
                </Btn>
                {full.previousIdDocMeta?.objectKey && (
                  <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    Vetted doc from previous club on record
                  </span>
                )}
              </div>
            </>
          )}

          {adminErase && <AdminEraseSection fullName={fullName} onErase={adminErase.onErase} />}
        </div>
      </div>
      {showIdDoc && clubId && full.naturalKey && (
        <IdDocPreviewModal clubId={clubId} player={full} onClose={() => setShowIdDoc(false)} />
      )}
    </div>,
    document.body,
  );
}
