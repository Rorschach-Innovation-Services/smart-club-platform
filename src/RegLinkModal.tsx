import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon, Btn } from './atoms';
import { currentSeasonLabel } from './data';
import { useCopy, useFeature } from './branding';
import { formatStamp, formatStampDay } from './dates';
import { useCopyLink } from './copyLink';
import * as api from './api';

const REG_LINK_COPY_NOTE = 'Anyone with it can register as a player until you regenerate it.';

/**
 * Whether a club needs a new registration link before it can share one: none yet, or the live
 * one is past its `expiresAt` (links minted since the security plan's Task 4.3 expire after 30
 * days; an older link has no `expiresAt` and keeps working). The callers mint on open when this
 * is true, which is the link's automatic renewal. Reads the club record's presence object: the
 * token is never on it.
 */
export function regLinkNeedsMint(
  link: { createdAt?: string; expiresAt?: string } | undefined,
  nowMs = Date.now(),
): boolean {
  if (!link) return true;
  if (!link.expiresAt) return false;
  const at = Date.parse(link.expiresAt);
  return Number.isFinite(at) && at <= nowMs;
}

/* ─── RegLinkModal — shared player-registration link modal ───
   Used on BOTH the admin club-detail page and the club portal. A per-club link
   is generated once (by admin or chair); the same token-based public link is
   what players open to self-register. Shows the link (masked) plus copy / email /
   WhatsApp sharing and a summary of what the player will be asked for.

   The token never reaches this dialog until the link is copied or shared: the club
   record carries only whether a link is live, and each copy / email / WhatsApp click
   fetches it from the audited copy route (a link copy in the audit trail). */
export function RegLinkModal({ club, onClose, onRegenerate, toast }) {
  const baseUrl = (typeof window !== 'undefined' && window.location.origin) || '';
  // An expired link is treated as no link: the modal offers to generate a fresh one.
  const linkRecord = regLinkNeedsMint(club.playerRegLink) ? undefined : club.playerRegLink;
  const hadExpiredLink = !!club.playerRegLink && !linkRecord;
  const maskedUrl = `${baseUrl}/register/${club.id}?t=••••••••`;
  const season = currentSeasonLabel();
  const copy = useCopy();
  // Tenants without their own WhatsApp templates launch email-only: hide every
  // WhatsApp share affordance so the chair is never nudged down a dead channel.
  const whatsappEnabled = useFeature('whatsappInvites', true);
  const [sharing, setSharing] = useState(false);

  /** The live registration URL, from the audited copy route (the only read of the token). */
  function fetchRegUrl(): Promise<{ url: string }> {
    return api
      .copyRegLink(club.id)
      .then((r) => ({ url: `${baseUrl}/register/${club.id}?t=${r.playerRegLink.token}` }));
  }
  const {
    copy: copyLink,
    busyId: copyBusy,
    node: copyNode,
  } = useCopyLink(fetchRegUrl, REG_LINK_COPY_NOTE);

  function emailBody(url) {
    return `Hi ${club.chair || 'team'},\n\nPlease share this player-registration link with your members so they can register directly into ${club.name} for the ${season} season:\n\n${url}\n\nThe link is unique to your club — each registration flows straight into the ${copy.cohortName}.\n\nThe ${copy.office}`;
  }
  function whatsappText(url) {
    return `${club.name} player registration · ${season} season: ${url}`;
  }

  const createdLabel = linkRecord ? formatStamp(linkRecord.createdAt) : null;
  const expiresLabel = linkRecord?.expiresAt ? formatStampDay(linkRecord.expiresAt) : null;

  // Normalise the chair's cell into wa.me format (digits only, 0→27)
  function waNumber(cell) {
    const digits = (cell || '').replace(/\D+/g, '');
    if (!digits) return '';
    if (digits.startsWith('0')) return '27' + digits.slice(1);
    if (digits.startsWith('27')) return digits;
    return digits;
  }
  const chairEmailValue = club.exco?.chair?.email || '';
  const chairCellValue = club.exco?.chair?.cell || '';
  const wa = waNumber(chairCellValue);
  const mailtoUrl = (url) =>
    `mailto:${chairEmailValue}?subject=${encodeURIComponent(`${club.name} · Player Registration Link`)}&body=${encodeURIComponent(emailBody(url))}`;
  const waUrl = (url) =>
    wa
      ? `https://wa.me/${wa}?text=${encodeURIComponent(whatsappText(url))}`
      : `https://wa.me/?text=${encodeURIComponent(whatsappText(url))}`;

  /**
   * Fetch the link at click time, then send it. WhatsApp opens its tab inside the click (a
   * popup blocker allows that) and is pointed at wa.me once the link is back; `opener` is cut
   * first, as `noopener` did on the old anchor.
   */
  async function share(channels: { email: boolean; whatsapp: boolean }) {
    if (sharing) return;
    const tab = channels.whatsapp ? window.open('', '_blank') : null;
    if (tab) tab.opener = null;
    setSharing(true);
    try {
      const { url } = await fetchRegUrl();
      if (channels.whatsapp) {
        if (tab) tab.location.href = waUrl(url);
        else if (!channels.email) window.location.href = waUrl(url);
      }
      if (channels.email) window.location.href = mailtoUrl(url);
      return true;
    } catch (err) {
      tab?.close();
      toast?.(err instanceof api.ApiError ? err.message : 'Could not get the link', 'warn');
      return false;
    } finally {
      setSharing(false);
    }
  }
  async function sendBoth() {
    const ok = await share({ email: true, whatsapp: whatsappEnabled });
    if (ok)
      toast?.(
        whatsappEnabled ? 'Player link sent via email & WhatsApp' : 'Player link sent via email',
      );
  }

  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      {copyNode}
      <div className="task-modal narrow" style={{ maxWidth: 620 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">Phase 03 · Player Registration</div>
            <div className="task-modal-head-title">
              Player <em>registration link</em> · {club.name}
            </div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          {!linkRecord ? (
            <div style={{ textAlign: 'center', padding: '32px 20px' }}>
              <div
                style={{
                  width: 54,
                  height: 54,
                  borderRadius: '50%',
                  margin: '0 auto 14px',
                  background: 'rgba(15,143,74,0.12)',
                  color: 'var(--teal-deep)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Icon.Form />
              </div>
              <div
                style={{
                  fontFamily: "'Montserrat',sans-serif",
                  fontSize: 14,
                  fontWeight: 700,
                  marginBottom: 6,
                }}
              >
                {hadExpiredLink ? 'The registration link has expired' : 'No registration link yet'}
              </div>
              <p
                style={{
                  fontSize: 12.5,
                  color: 'var(--muted)',
                  maxWidth: 420,
                  margin: '0 auto 18px',
                }}
              >
                Generate a unique link for{' '}
                <strong style={{ color: 'var(--ink)' }}>{club.name}</strong>. Players opening it
                will register directly into the cohort — their data flows into club statistics and
                roster metrics automatically.
              </p>
              <Btn tone="teal" icon={Icon.Plus} onClick={onRegenerate}>
                Generate link
              </Btn>
            </div>
          ) : (
            <>
              <div
                style={{
                  background: 'var(--paper)',
                  borderRadius: 10,
                  padding: '14px 16px',
                  marginBottom: 14,
                  border: '1px solid var(--line)',
                }}
              >
                <div
                  style={{
                    fontSize: 10.5,
                    letterSpacing: '0.12em',
                    textTransform: 'uppercase',
                    color: 'var(--muted-2)',
                    fontFamily: "'Montserrat',sans-serif",
                    fontWeight: 700,
                    marginBottom: 6,
                  }}
                >
                  Registration link
                </div>
                <div
                  style={{
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    fontSize: 13,
                    color: 'var(--ink)',
                    wordBreak: 'break-all',
                    lineHeight: 1.45,
                    padding: '10px 12px',
                    background: 'var(--white)',
                    borderRadius: 8,
                    border: '1px solid var(--line)',
                  }}
                >
                  {maskedUrl}
                </div>
                <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 8 }}>
                  Created {createdLabel}
                  {expiresLabel ? ` · works until ${expiresLabel}` : ''} · the full link is fetched
                  when you copy or share it
                </div>
              </div>

              {/* Primary one-click send: fires email (+ WhatsApp when the tenant has it) */}
              <Btn
                tone="teal"
                icon={Icon.Mail}
                disabled={sharing}
                onClick={sendBoth}
                style={{ width: '100%', justifyContent: 'center', marginBottom: 8 }}
              >
                {whatsappEnabled ? 'Send via Email + WhatsApp' : 'Send via Email'}
              </Btn>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: `repeat(${whatsappEnabled ? 3 : 2}, 1fr)`,
                  gap: 8,
                  marginBottom: 14,
                }}
              >
                <Btn
                  tone="outline"
                  icon={Icon.Form}
                  disabled={copyBusy !== null}
                  onClick={() => copyLink(club.id)}
                >
                  {copyBusy ? 'Copying…' : 'Copy link'}
                </Btn>
                <Btn
                  tone="outline"
                  icon={Icon.Mail}
                  disabled={sharing}
                  onClick={() => share({ email: true, whatsapp: false })}
                >
                  Email only
                </Btn>
                {whatsappEnabled && (
                  <Btn
                    tone="outline"
                    icon={Icon.Arrow}
                    disabled={sharing}
                    onClick={() => share({ email: false, whatsapp: true })}
                  >
                    WhatsApp only
                  </Btn>
                )}
              </div>

              <div
                style={{
                  background: 'var(--paper)',
                  border: '1px solid var(--line)',
                  borderRadius: 10,
                  padding: '12px 14px',
                  marginBottom: 14,
                }}
              >
                <div
                  style={{
                    fontSize: 10.5,
                    letterSpacing: '0.12em',
                    textTransform: 'uppercase',
                    color: 'var(--muted-2)',
                    fontFamily: "'Montserrat',sans-serif",
                    fontWeight: 700,
                    marginBottom: 6,
                  }}
                >
                  What the player completes
                </div>
                <div style={{ fontSize: 12, color: 'var(--ink)', lineHeight: 1.5 }}>
                  Name, ID number, contact details, playing role and an ID-document upload. Every
                  submission flows straight into this club's roster — no manual capture.
                </div>
              </div>

              <div
                className="row"
                style={{
                  justifyContent: 'space-between',
                  gap: 10,
                  paddingTop: 6,
                  borderTop: '1px solid var(--line)',
                }}
              >
                <Btn tone="ghost" onClick={onRegenerate}>
                  ↻ Regenerate (invalidates old link)
                </Btn>
                <Btn tone="ink" onClick={onClose}>
                  Done
                </Btn>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
