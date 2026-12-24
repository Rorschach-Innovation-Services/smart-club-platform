/**
 * Notification orchestrator. Validates recipients per channel and fans email +
 * WhatsApp out concurrently (each channel never throws — failures become a
 * `failed`/`skipped` result so one bad channel can't sink the other). The HTTP
 * routes record these results and return them to the caller verbatim, so the
 * toast reflects reality instead of optimism.
 */
import type { Club, Channel, SendResult, PlayerRegistration, RejectOutcome } from '../types.js';
import {
  sendStaffInviteEmail,
  sendFixturesEmail,
  sendRegLinkEmail,
  sendClearanceEmail,
  sendClearanceResolvedEmail,
  sendClearanceReopenedSourceEmail,
  sendClearanceReopenedDestEmail,
  sendClearanceOpenedDestEmail,
  sendClearanceOpenedAdminEmail,
  sendClearanceOpenedAdminSummaryEmail,
  sendClearanceReminderDigestEmail,
  sendVeteransRequestEmail,
  sendVeteransRequestResolvedEmail,
  sendPostponementEmail,
  postponementOpenedEmailContent,
  postponementCounteredEmailContent,
  postponementAgreedEmailContent,
  postponementAdminFinalEmailContent,
  postponementDeclinedEmailContent,
  fixtureReminderEmailContent,
  sendFixtureReminderEmail,
  officialAppointedEmailContent,
  sendOfficialAppointedEmail,
  sendDocRequestEmail,
} from './email.js';
import type {
  TutorialLink,
  RegLinkOrgCopy,
  PostponementOpenedEmailInput,
  PostponementCounteredEmailInput,
  PostponementAgreedEmailInput,
  PostponementAdminFinalEmailInput,
  PostponementDeclinedEmailInput,
  FixtureReminderLine,
  ClearanceReminderDigestLine,
} from './email.js';
import {
  sendStaffInviteWhatsApp,
  sendFixturesWhatsApp,
  sendRegLinkWhatsApp,
  sendClearanceWhatsApp,
  sendFixtureReminderWhatsApp,
  sendOfficialAppointedWhatsApp,
  sendPlayerDocRequestWhatsApp,
  WhatsAppTemplatePendingError,
  toE164,
  PARAM_MAX,
} from './whatsapp.js';

// Re-export so existing import sites (index.ts) keep resolving these from here.
export type { Channel, SendResult } from '../types.js';

// Kept identical to the backend EMAIL_RE (index.ts) / frontend so a value that
// passes the form can't be rejected here.
const EMAIL_RE = /^[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}$/;

/** The staff (admin/rep) invite recipient. */
interface Contact {
  name: string;
  email: string;
  cell: string;
}

const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function sendEmailChannel(
  contact: Contact,
  orgName: string,
  link: string,
): Promise<SendResult> {
  if (!EMAIL_RE.test(contact.email)) {
    // Keep an invalid-but-present value for diagnostics; omit `to` entirely when blank.
    return {
      channel: 'email',
      status: 'skipped',
      ...(contact.email ? { to: contact.email } : {}),
      error: 'no valid staff email on file',
    };
  }
  try {
    const { messageId } = await sendStaffInviteEmail({
      to: contact.email,
      name: contact.name,
      orgName,
      link,
    });
    return { channel: 'email', status: 'sent', to: contact.email, messageId };
  } catch (err) {
    return { channel: 'email', status: 'failed', to: contact.email, error: errMessage(err) };
  }
}

async function sendWhatsAppChannel(
  contact: Contact,
  orgName: string,
  link: string,
): Promise<SendResult> {
  // The template echoes the recipient's email as {{3}}; Meta rejects an empty/invalid param,
  // so an unusable email skips WhatsApp too (not just the email channel) — a send would only
  // fail noisily. Reported as skipped, mirroring the email channel's own no-valid-email skip.
  if (!EMAIL_RE.test(contact.email)) {
    return {
      channel: 'whatsapp',
      status: 'skipped',
      ...(contact.cell ? { to: contact.cell } : {}),
      error: 'no valid staff email on file (WhatsApp echoes it as {{3}})',
    };
  }
  const e164 = toE164(contact.cell);
  if (!e164) {
    return {
      channel: 'whatsapp',
      status: 'skipped',
      ...(contact.cell ? { to: contact.cell } : {}),
      error: 'no valid staff cell on file',
    };
  }
  try {
    const { messageId } = await sendStaffInviteWhatsApp({
      to: e164,
      name: contact.name,
      orgName,
      // The WhatsApp template echoes the (already-validated) email as {{3}} so the recipient
      // knows which address the portal expects at sign-in.
      email: contact.email,
      link,
    });
    return { channel: 'whatsapp', status: 'sent', to: e164, messageId };
  } catch (err) {
    return { channel: 'whatsapp', status: 'failed', to: e164, error: errMessage(err) };
  }
}

/**
 * Send the generic staff (admin/rep) invite — "you've been added to {orgName}" — over
 * email and/or WhatsApp. Non-throwing per-channel results (a bad/blank contact becomes
 * a `skipped`/`failed` result, never sinking the other channel). Email is the primary
 * staff channel; WhatsApp is best-effort.
 */
export async function sendStaffInvite(args: {
  email: string;
  name?: string;
  cell?: string;
  orgName: string;
  channels: Channel[];
  link: string;
}): Promise<{ results: SendResult[] }> {
  const { email, name, cell, orgName, channels, link } = args;
  const contact: Contact = {
    name: (name ?? '').trim(),
    email: (email ?? '').trim(),
    cell: (cell ?? '').trim(),
  };
  // Concurrent fan-out keeps worst-case latency to the slowest single channel rather
  // than the sum (only ≤2 calls — one recipient × ≤2 channels). Order is preserved.
  // Note: WhatsApp retries on rate-limit; SES (email) does not.
  const results = await Promise.all(
    channels.map((channel) =>
      channel === 'email'
        ? sendEmailChannel(contact, orgName, link)
        : sendWhatsAppChannel(contact, orgName, link),
    ),
  );
  return { results };
}

// ───────────────────────── Chair onboarding (reg link + tutorials) ─────────────────────────

interface ChairContact {
  name: string;
  email: string;
  cell: string;
}

interface OnboardingTutorials {
  /** Absolute URL of the in-app /tutorials page. */
  pageUrl: string;
  /** Direct video links (absolute URLs) listed in the email body. */
  videos: TutorialLink[];
}

async function sendOnboardingEmail(
  chair: ChairContact,
  clubName: string,
  season: string,
  regLink: string,
  tutorials: OnboardingTutorials,
  org: RegLinkOrgCopy,
): Promise<SendResult> {
  if (!EMAIL_RE.test(chair.email)) {
    return {
      channel: 'email',
      status: 'skipped',
      ...(chair.email ? { to: chair.email } : {}),
      error: 'no valid chair email on file',
    };
  }
  try {
    const { messageId } = await sendRegLinkEmail({
      to: chair.email,
      chairName: chair.name,
      clubName,
      season,
      link: regLink,
      org,
      tutorials,
    });
    return { channel: 'email', status: 'sent', to: chair.email, messageId };
  } catch (err) {
    return { channel: 'email', status: 'failed', to: chair.email, error: errMessage(err) };
  }
}

async function sendOnboardingWhatsApp(
  chair: ChairContact,
  clubName: string,
  regLink: string,
  tutorialsUrl: string,
): Promise<SendResult> {
  const e164 = toE164(chair.cell);
  if (!e164) {
    return {
      channel: 'whatsapp',
      status: 'skipped',
      ...(chair.cell ? { to: chair.cell } : {}),
      error: 'no valid chair cell on file',
    };
  }
  try {
    const { messageId } = await sendRegLinkWhatsApp({
      to: e164,
      chairName: chair.name,
      clubName,
      regLink,
      tutorialsUrl,
    });
    return { channel: 'whatsapp', status: 'sent', to: e164, messageId };
  } catch (err) {
    return { channel: 'whatsapp', status: 'failed', to: e164, error: errMessage(err) };
  }
}

/**
 * Deliver the chair's onboarding bundle — their club's player-registration link plus the
 * how-to-use-the-app tutorials — over email and/or WhatsApp, the moment affiliation
 * completes. The reg-link email carries the tutorials section inline; the reg-link
 * WhatsApp carries the tutorials-page URL. Non-throwing per channel (a bad/blank chair
 * contact becomes a `skipped`/`failed` result, never sinking the other channel). Email is
 * primary; WhatsApp is best-effort.
 */
export async function sendChairOnboarding(args: {
  chair: { name?: string; email?: string; cell?: string };
  clubName: string;
  channels: Channel[];
  regLink: string;
  tutorials: OnboardingTutorials;
  season: string;
  /** Tenant org copy for the email body (see orgCopy in branding.ts). */
  org: RegLinkOrgCopy;
}): Promise<{ results: SendResult[] }> {
  const { chair, clubName, channels, regLink, tutorials, season, org } = args;
  const contact: ChairContact = {
    name: (chair.name ?? '').trim(),
    email: (chair.email ?? '').trim(),
    cell: (chair.cell ?? '').trim(),
  };
  const results = await Promise.all(
    channels.map((channel) =>
      channel === 'email'
        ? sendOnboardingEmail(contact, clubName, season, regLink, tutorials, org)
        : sendOnboardingWhatsApp(contact, clubName, regLink, tutorials.pageUrl),
    ),
  );
  return { results };
}

// ───────────────────────── Clearance pending (chairman heads-up) ─────────────────────────

interface ClearanceCopy {
  fromClubName: string;
  playerName: string;
  toClubName: string;
  /** Deep link to the clearance in THIS recipient's club portal; absent when no origin resolves. */
  portalLink?: string;
}

async function sendClearanceEmailChannel(
  chair: ChairContact,
  copy: ClearanceCopy,
): Promise<SendResult> {
  if (!EMAIL_RE.test(chair.email)) {
    return {
      channel: 'email',
      status: 'skipped',
      ...(chair.email ? { to: chair.email } : {}),
      error: 'no valid chair email on file',
    };
  }
  try {
    const { messageId } = await sendClearanceEmail({
      to: chair.email,
      chairName: chair.name,
      ...copy,
    });
    return { channel: 'email', status: 'sent', to: chair.email, messageId };
  } catch (err) {
    return { channel: 'email', status: 'failed', to: chair.email, error: errMessage(err) };
  }
}

async function sendClearanceWhatsAppChannel(
  chair: ChairContact,
  copy: ClearanceCopy,
): Promise<SendResult> {
  const e164 = toE164(chair.cell);
  if (!e164) {
    return {
      channel: 'whatsapp',
      status: 'skipped',
      ...(chair.cell ? { to: chair.cell } : {}),
      error: 'no valid chair cell on file',
    };
  }
  const { portalLink, ...names } = copy;
  if (!portalLink) {
    // The only clearance template (club_clearance_pending_v2) carries the link as {{5}} and Meta
    // rejects an empty param, so a link-less notice (no canonical origin — e.g. dev stages) skips.
    return {
      channel: 'whatsapp',
      status: 'skipped',
      to: e164,
      error: 'no portal link for this tenant',
    };
  }
  try {
    const { messageId } = await sendClearanceWhatsApp({
      to: e164,
      chairName: chair.name,
      ...names,
      portalLink,
    });
    return { channel: 'whatsapp', status: 'sent', to: e164, messageId };
  } catch (err) {
    return { channel: 'whatsapp', status: 'failed', to: e164, error: errMessage(err) };
  }
}

/**
 * Whether {@link sendClearanceNotice} could deliver on at least one of `channels` — the exact
 * per-channel validation it applies (a valid email, or a cell that converts to E.164 when
 * WhatsApp is a channel). False ⇒ every channel would come back `skipped`.
 */
export function hasUsableChairContact(
  chair: { email?: string; cell?: string },
  channels: Channel[],
): boolean {
  if (channels.includes('email') && EMAIL_RE.test((chair.email ?? '').trim())) return true;
  return channels.includes('whatsapp') && !!toE164((chair.cell ?? '').trim());
}

/**
 * Tell the FROM-club chairman a clearance now awaits the club's decision, over email
 * and/or WhatsApp. Non-throwing per channel (a bad/blank chair contact becomes a
 * `skipped`/`failed` result, never sinking the other channel). The caller owns the
 * daily cap and the comm-log append — this only fans out the channels.
 */
export async function sendClearanceNotice(args: {
  chair: { name?: string; email?: string; cell?: string };
  fromClubName: string;
  playerName: string;
  toClubName: string;
  /** Deep link to the clearance in the source club's portal; optional, but WhatsApp is recorded
   *  `skipped` without it (the template's {{5}} is the link). */
  portalLink?: string;
  channels: Channel[];
}): Promise<{ results: SendResult[] }> {
  const { chair, fromClubName, playerName, toClubName, portalLink, channels } = args;
  const contact: ChairContact = {
    name: (chair.name ?? '').trim(),
    email: (chair.email ?? '').trim(),
    cell: (chair.cell ?? '').trim(),
  };
  const copy: ClearanceCopy = {
    fromClubName,
    playerName,
    toClubName,
    ...(portalLink ? { portalLink } : {}),
  };
  const results = await Promise.all(
    channels.map((channel) =>
      channel === 'email'
        ? sendClearanceEmailChannel(contact, copy)
        : sendClearanceWhatsAppChannel(contact, copy),
    ),
  );
  return { results };
}

// ───────────────────────── Clearance resolved (both clubs' chairs) ─────────────────────────

interface ClearanceResolvedCopy {
  fromClubName: string;
  playerName: string;
  toClubName: string;
  outcome: 'approved' | 'rejected';
  /** Admin note carried in the resolved email body. */
  reason?: string;
  /** Reject outcome — steers the rejected email copy (see ClearanceResolvedEmailInput). */
  rejectOutcome?: RejectOutcome;
  /** Deep link to the clearance in THIS recipient's club portal; absent when no origin resolves. */
  portalLink?: string;
}

async function sendClearanceResolvedEmailChannel(
  chair: ChairContact,
  copy: ClearanceResolvedCopy,
): Promise<SendResult> {
  if (!EMAIL_RE.test(chair.email)) {
    return {
      channel: 'email',
      status: 'skipped',
      ...(chair.email ? { to: chair.email } : {}),
      error: 'no valid chair email on file',
    };
  }
  try {
    const { messageId } = await sendClearanceResolvedEmail({
      to: chair.email,
      chairName: chair.name,
      ...copy,
    });
    return { channel: 'email', status: 'sent', to: chair.email, messageId };
  } catch (err) {
    return { channel: 'email', status: 'failed', to: chair.email, error: errMessage(err) };
  }
}

/**
 * Tell a club chairman the union office has RESOLVED a clearance (issued or declined it).
 * Email only by design — the pending notice is the one that needs a response; resolutions are
 * informational, the email carries the reason, and 2 clubs × 2 channels per resolution was
 * judged too much WhatsApp volume (each business-initiated message is a billed Meta
 * conversation). Called once per club (source and destination) by the caller, who owns the
 * comm-log append. Non-throwing (a bad/blank chair email becomes a `skipped`/`failed` result),
 * so the comm log still records a `skipped` row when there is no chair email on file.
 */
export async function sendClearanceResolvedNotice(args: {
  chair: { name?: string; email?: string; cell?: string };
  fromClubName: string;
  playerName: string;
  toClubName: string;
  outcome: 'approved' | 'rejected';
  reason?: string;
  rejectOutcome?: RejectOutcome;
  /** Deep link to the clearance in THIS chair's club portal (each club gets its own); optional. */
  portalLink?: string;
}): Promise<{ results: SendResult[] }> {
  const {
    chair,
    fromClubName,
    playerName,
    toClubName,
    outcome,
    reason,
    rejectOutcome,
    portalLink,
  } = args;
  const contact: ChairContact = {
    name: (chair.name ?? '').trim(),
    email: (chair.email ?? '').trim(),
    cell: (chair.cell ?? '').trim(),
  };
  const copy: ClearanceResolvedCopy = {
    fromClubName,
    playerName,
    toClubName,
    outcome,
    reason,
    rejectOutcome,
    ...(portalLink ? { portalLink } : {}),
  };
  const results = [await sendClearanceResolvedEmailChannel(contact, copy)];
  return { results };
}

// ───────────────────── Clearance reopened (source decides again; dest FYI) ─────────────────────

async function sendReopenedSourceEmailChannel(
  chair: ChairContact,
  copy: ClearanceCopy,
): Promise<SendResult> {
  if (!EMAIL_RE.test(chair.email)) {
    return {
      channel: 'email',
      status: 'skipped',
      ...(chair.email ? { to: chair.email } : {}),
      error: 'no valid chair email on file',
    };
  }
  try {
    const { messageId } = await sendClearanceReopenedSourceEmail({
      to: chair.email,
      chairName: chair.name,
      ...copy,
    });
    return { channel: 'email', status: 'sent', to: chair.email, messageId };
  } catch (err) {
    return { channel: 'email', status: 'failed', to: chair.email, error: errMessage(err) };
  }
}

async function sendReopenedDestEmailChannel(
  chair: ChairContact,
  copy: ClearanceCopy,
): Promise<SendResult> {
  if (!EMAIL_RE.test(chair.email)) {
    return {
      channel: 'email',
      status: 'skipped',
      ...(chair.email ? { to: chair.email } : {}),
      error: 'no valid chair email on file',
    };
  }
  try {
    const { messageId } = await sendClearanceReopenedDestEmail({
      to: chair.email,
      chairName: chair.name,
      ...copy,
    });
    return { channel: 'email', status: 'sent', to: chair.email, messageId };
  } catch (err) {
    return { channel: 'email', status: 'failed', to: chair.email, error: errMessage(err) };
  }
}

/**
 * Tell one club's chairman the union office has REOPENED a rejected clearance. The two clubs get
 * DIFFERENT content: the pending copy ("your club must decide") is true only for the SOURCE, so
 * the source chair receives the pending email (with a reopen preamble) plus the pending WhatsApp
 * template — there is no new Meta template — while the destination chair receives an email-only
 * heads-up and the WhatsApp channel is recorded `skipped` ('no destination template for reopen')
 * so the comm log stays honest. Called once per club (source and destination) by the caller, who
 * owns the comm-log append. Non-throwing per channel, like the other clearance senders.
 */
export async function sendClearanceReopenedNotice(args: {
  side: 'source' | 'destination';
  chair: { name?: string; email?: string; cell?: string };
  fromClubName: string;
  playerName: string;
  toClubName: string;
  /** Deep link to the clearance in THIS chair's club portal (each club gets its own); optional. */
  portalLink?: string;
  channels: Channel[];
}): Promise<{ results: SendResult[] }> {
  const { side, chair, fromClubName, playerName, toClubName, portalLink, channels } = args;
  const contact: ChairContact = {
    name: (chair.name ?? '').trim(),
    email: (chair.email ?? '').trim(),
    cell: (chair.cell ?? '').trim(),
  };
  const copy: ClearanceCopy = {
    fromClubName,
    playerName,
    toClubName,
    ...(portalLink ? { portalLink } : {}),
  };
  const results = await Promise.all(
    channels.map((channel): Promise<SendResult> => {
      if (channel === 'email') {
        return side === 'source'
          ? sendReopenedSourceEmailChannel(contact, copy)
          : sendReopenedDestEmailChannel(contact, copy);
      }
      // WhatsApp: the source reuses the pending template (club_clearance_pending_v2; skipped when
      // there is no link — see sendClearanceWhatsAppChannel); the destination has no template at all,
      // so its channel is recorded skipped rather than sent — the comm log must not imply a send.
      if (side === 'source') return sendClearanceWhatsAppChannel(contact, copy);
      return Promise.resolve<SendResult>({
        channel: 'whatsapp',
        status: 'skipped',
        ...(contact.cell ? { to: contact.cell } : {}),
        error: 'no destination template for reopen',
      });
    }),
  );
  return { results };
}

// ───────────────── Clearance opened (destination chair + union admins) ─────────────────

/**
 * Tell the DESTINATION chairman a clearance opened into their club. Email only (there is no
 * destination WhatsApp template). Non-throwing: a bad/blank chair email becomes a `skipped` /
 * `failed` result. The caller owns the comm-log append (kind `clearance-inbound`).
 */
export async function sendClearanceDestNotice(args: {
  chair: { name?: string; email?: string; cell?: string };
  fromClubName?: string;
  playerName?: string;
  toClubName: string;
  /** Deep link to the clearance in the destination club's portal; optional. */
  portalLink?: string;
}): Promise<{ results: SendResult[] }> {
  const { chair, fromClubName, playerName, toClubName, portalLink } = args;
  const email = (chair.email ?? '').trim();
  if (!EMAIL_RE.test(email)) {
    return {
      results: [
        {
          channel: 'email',
          status: 'skipped',
          ...(email ? { to: email } : {}),
          error: 'no valid chair email on file',
        },
      ],
    };
  }
  try {
    const { messageId } = await sendClearanceOpenedDestEmail({
      to: email,
      chairName: (chair.name ?? '').trim(),
      ...(fromClubName ? { fromClubName } : {}),
      ...(playerName ? { playerName } : {}),
      toClubName,
      ...(portalLink ? { portalLink } : {}),
    });
    return { results: [{ channel: 'email', status: 'sent', to: email, messageId }] };
  } catch (err) {
    return { results: [{ channel: 'email', status: 'failed', to: email, error: errMessage(err) }] };
  }
}

/** Send one email per address, sequentially; never throws (each failure becomes a result). */
async function sendAdminEmails(
  to: string[],
  send: (address: string) => Promise<{ messageId: string }>,
): Promise<{ results: SendResult[] }> {
  const results: SendResult[] = [];
  for (const address of to) {
    if (!EMAIL_RE.test(address)) {
      results.push({ channel: 'email', status: 'skipped', to: address, error: 'invalid email' });
      continue;
    }
    try {
      const { messageId } = await send(address);
      results.push({ channel: 'email', status: 'sent', to: address, messageId });
    } catch (err) {
      results.push({ channel: 'email', status: 'failed', to: address, error: errMessage(err) });
    }
  }
  return { results };
}

/** Tell each tenant admin a clearance opened. Email only; not comm-logged (no club owns it). */
export async function sendClearanceAdminNotice(args: {
  to: string[];
  fromClubName: string;
  playerName: string;
  toClubName: string;
  fromClubDirectory?: boolean;
  /** Deep link to the clearance in the admin console; optional. */
  adminLink?: string;
}): Promise<{ results: SendResult[] }> {
  const { to, ...copy } = args;
  return sendAdminEmails(to, (address) => sendClearanceOpenedAdminEmail({ to: address, ...copy }));
}

/**
 * Tell each tenant admin, in ONE email, about every clearance a chair bulk registration opened
 * (the per-creation admin notice is collapsed into this on the bulk routes). Email only; not
 * comm-logged.
 */
export async function sendClearanceAdminSummaryNotice(args: {
  to: string[];
  toClubName: string;
  clearances: Array<{ playerName: string; fromClubName: string; fromClubDirectory?: boolean }>;
  /** Link to the admin console's clearances list; optional. */
  adminLink?: string;
}): Promise<{ results: SendResult[] }> {
  const { to, ...copy } = args;
  return sendAdminEmails(to, (address) =>
    sendClearanceOpenedAdminSummaryEmail({ to: address, ...copy }),
  );
}

/** The ClearanceReminders cron's per-tenant admin digest, one email per admin. */
export async function sendClearanceReminderDigest(args: {
  to: string[];
  orgName: string;
  nudged: ClearanceReminderDigestLine[];
  chairless: ClearanceReminderDigestLine[];
  noContact?: ClearanceReminderDigestLine[];
}): Promise<{ results: SendResult[] }> {
  const { to, orgName, nudged, chairless, noContact = [] } = args;
  return sendAdminEmails(to, (address) =>
    sendClearanceReminderDigestEmail({ to: address, orgName, nudged, chairless, noContact }),
  );
}

// ───────────────────────── Fixtures broadcast ─────────────────────────

interface PlayerContact {
  name: string;
  email: string;
  cell: string;
  isMinor: boolean;
}

function playerContact(p: PlayerRegistration): PlayerContact {
  return {
    name: `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim(),
    email: (p.email ?? '').trim(),
    cell: (p.cell ?? '').trim(),
    isMinor: !!p.isMinor,
  };
}

/**
 * Run thunks with a bounded concurrency pool. A 50-player roster × 2 channels is 100
 * sends; firing them all at once would exceed SES's send rate and thunder-herd Meta's
 * rate limiter. A small pool keeps us within provider limits while staying parallel.
 */
async function runPool<T>(thunks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results: T[] = new Array(thunks.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < thunks.length) {
      const idx = next++;
      results[idx] = await thunks[idx]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, thunks.length) }, worker));
  return results;
}

const SEND_CONCURRENCY = 8;

async function sendPlayerChannel(
  channel: Channel,
  contact: PlayerContact,
  clubName: string,
  season: string,
  scheduleText: string,
): Promise<SendResult> {
  // POPIA / child-protection: there is no guardian contact on file, so we do not
  // message a minor's own email/cell directly. Skip with a clear, PII-free reason.
  if (contact.isMinor) {
    return {
      channel,
      status: 'skipped',
      error: 'minor — not messaged directly (no guardian contact on file)',
    };
  }
  if (channel === 'email') {
    if (!EMAIL_RE.test(contact.email)) {
      return {
        channel: 'email',
        status: 'skipped',
        ...(contact.email ? { to: contact.email } : {}),
        error: 'no valid player email on file',
      };
    }
    try {
      const { messageId } = await sendFixturesEmail({
        to: contact.email,
        playerName: contact.name,
        clubName,
        season,
        scheduleText,
      });
      return { channel: 'email', status: 'sent', to: contact.email, messageId };
    } catch (err) {
      return { channel: 'email', status: 'failed', to: contact.email, error: errMessage(err) };
    }
  }
  const e164 = toE164(contact.cell);
  if (!e164) {
    return {
      channel: 'whatsapp',
      status: 'skipped',
      ...(contact.cell ? { to: contact.cell } : {}),
      error: 'no valid player cell on file',
    };
  }
  try {
    const { messageId } = await sendFixturesWhatsApp({
      to: e164,
      playerName: contact.name,
      clubName,
      season,
    });
    return { channel: 'whatsapp', status: 'sent', to: e164, messageId };
  } catch (err) {
    return { channel: 'whatsapp', status: 'failed', to: e164, error: errMessage(err) };
  }
}

/**
 * Broadcast a club's released fixtures to its registered players over email and/or
 * WhatsApp. Fans out per eligible player × channel under a bounded pool; each send is
 * non-throwing (a bad recipient becomes a `failed`/`skipped` result, never sinking the
 * batch). Minors are skipped (see sendPlayerChannel). Caller summarizes the results —
 * per-recipient outcomes are intentionally not persisted (POPIA minimisation).
 */
export async function sendClubFixtures(args: {
  club: Club;
  players: PlayerRegistration[];
  channels: Channel[];
  scheduleText: string;
  season: string;
}): Promise<{ results: SendResult[] }> {
  const { club, players, channels, scheduleText, season } = args;
  const thunks: Array<() => Promise<SendResult>> = [];
  for (const p of players) {
    const contact = playerContact(p);
    for (const channel of channels) {
      thunks.push(() => sendPlayerChannel(channel, contact, club.name, season, scheduleText));
    }
  }
  const results = await runPool(thunks, SEND_CONCURRENCY);
  return { results };
}

// ───────────────────── Veterans squad-selection requests (ADR 0013) ─────────────────────
//
// Email only, by design: this is a low-volume, admin-adjacent flow and the resolved email carries
// the reason inside the union's own channel (same reasoning as the clearance-resolved notice —
// no WhatsApp template, no billed Meta conversation per request). Each function is called once per
// recipient chair by the caller, who owns the comm-log append. Non-throwing: a bad/blank chair
// email becomes a `skipped`/`failed` result so the comm log still records what happened.

/** Notify the PRIMARY club chairman that a veterans club wants to register one of their players. */
export async function sendVeteransRequestNotice(args: {
  chair: { name?: string; email?: string; cell?: string };
  veteransClubName: string;
  playerName: string;
  primaryClubName: string;
  note?: string;
}): Promise<{ results: SendResult[] }> {
  const { chair, veteransClubName, playerName, primaryClubName, note } = args;
  const email = (chair.email ?? '').trim();
  if (!EMAIL_RE.test(email)) {
    return {
      results: [
        {
          channel: 'email',
          status: 'skipped',
          ...(email ? { to: email } : {}),
          error: 'no valid chair email on file',
        },
      ],
    };
  }
  try {
    const { messageId } = await sendVeteransRequestEmail({
      to: email,
      chairName: (chair.name ?? '').trim(),
      veteransClubName,
      playerName,
      primaryClubName,
      ...(note ? { note } : {}),
    });
    return { results: [{ channel: 'email', status: 'sent', to: email, messageId }] };
  } catch (err) {
    return { results: [{ channel: 'email', status: 'failed', to: email, error: errMessage(err) }] };
  }
}

/** Notify a club chairman that a veterans request was resolved (accepted / declined). */
export async function sendVeteransRequestResolvedNotice(args: {
  chair: { name?: string; email?: string; cell?: string };
  veteransClubName: string;
  playerName: string;
  primaryClubName: string;
  outcome: 'accepted' | 'declined';
  reason?: string;
}): Promise<{ results: SendResult[] }> {
  const { chair, veteransClubName, playerName, primaryClubName, outcome, reason } = args;
  const email = (chair.email ?? '').trim();
  if (!EMAIL_RE.test(email)) {
    return {
      results: [
        {
          channel: 'email',
          status: 'skipped',
          ...(email ? { to: email } : {}),
          error: 'no valid chair email on file',
        },
      ],
    };
  }
  try {
    const { messageId } = await sendVeteransRequestResolvedEmail({
      to: email,
      chairName: (chair.name ?? '').trim(),
      veteransClubName,
      playerName,
      primaryClubName,
      outcome,
      ...(reason ? { reason } : {}),
    });
    return { results: [{ channel: 'email', status: 'sent', to: email, messageId }] };
  } catch (err) {
    return { results: [{ channel: 'email', status: 'failed', to: email, error: errMessage(err) }] };
  }
}

// ───────────────────── Fixture postponement negotiation (ADR 0015) ─────────────────────
//
// Email only, same reasoning as the veterans notices (low volume, no WhatsApp template / billed
// Meta conversation per request). Each function is called once per recipient chair; the caller
// owns the club lookup, the `{ both }` fan-out on agree/admin-final and the comm-log append.
// Non-throwing: a bad/blank chair email becomes a `skipped`/`failed` result.

type PostponementChair = { name?: string; email?: string; cell?: string };

async function sendChairPostponementNotice(
  chair: PostponementChair,
  render: (chairName: string) => { subject: string; text: string; html: string },
  label: string,
): Promise<{ results: SendResult[] }> {
  const email = (chair.email ?? '').trim();
  if (!EMAIL_RE.test(email)) {
    return {
      results: [
        {
          channel: 'email',
          status: 'skipped',
          ...(email ? { to: email } : {}),
          error: 'no valid chair email on file',
        },
      ],
    };
  }
  try {
    const { messageId } = await sendPostponementEmail(
      email,
      render((chair.name ?? '').trim()),
      label,
    );
    return { results: [{ channel: 'email', status: 'sent', to: email, messageId }] };
  } catch (err) {
    return { results: [{ channel: 'email', status: 'failed', to: email, error: errMessage(err) }] };
  }
}

/** Notify the OPPOSING club chairman that the other club asked to postpone their fixture. */
export function notifyPostponementOpened(
  args: { chair: PostponementChair } & Omit<PostponementOpenedEmailInput, 'chairName'>,
): Promise<{ results: SendResult[] }> {
  const { chair, ...rest } = args;
  return sendChairPostponementNotice(
    chair,
    (chairName) => postponementOpenedEmailContent({ ...rest, chairName }),
    'postponement-request',
  );
}

/** Notify the OTHER club chairman that a side counter-proposed a new date. */
export function notifyPostponementCountered(
  args: { chair: PostponementChair } & Omit<PostponementCounteredEmailInput, 'chairName'>,
): Promise<{ results: SendResult[] }> {
  const { chair, ...rest } = args;
  return sendChairPostponementNotice(
    chair,
    (chairName) => postponementCounteredEmailContent({ ...rest, chairName }),
    'postponement-counter',
  );
}

/** The resolution notice inputs, discriminated by outcome. */
export type PostponementResolvedNotice =
  | ({ outcome: 'agreed' } & Omit<PostponementAgreedEmailInput, 'chairName'>)
  | ({ outcome: 'admin-final' } & Omit<PostponementAdminFinalEmailInput, 'chairName'>)
  | Omit<PostponementDeclinedEmailInput, 'chairName'>;

/**
 * Notify a club chairman that a postponement resolved: `agreed` (fixture moved by chair
 * agreement) / `admin-final` (union ruling, acknowledge CTA) go to BOTH chairs; `declined` /
 * `withdrawn` to the counterpart.
 */
export function notifyPostponementResolved(
  args: { chair: PostponementChair } & PostponementResolvedNotice,
): Promise<{ results: SendResult[] }> {
  const { chair, ...notice } = args;
  const render = (chairName: string) => {
    if (notice.outcome === 'agreed') {
      const { outcome: _o, ...input } = notice;
      return postponementAgreedEmailContent({ ...input, chairName });
    }
    if (notice.outcome === 'admin-final') {
      const { outcome: _o, ...input } = notice;
      return postponementAdminFinalEmailContent({ ...input, chairName });
    }
    return postponementDeclinedEmailContent({ ...notice, chairName });
  };
  return sendChairPostponementNotice(chair, render, `postponement-${notice.outcome}`);
}

// ───────────────────── Scheduled fixture reminders (FixtureReminders cron) ─────────────────────
//
// One reminder per (club, match date) to the club chair, over the channels the caller passes —
// the cron has already applied the tenant's channel config, the whatsappInvites flag and the
// template-registered gate. Non-throwing per channel, like every orchestrator here: a bad/blank
// contact becomes a `skipped` result and a provider fault a `failed` one, so one channel can never
// sink the other and the caller always has a full set of results to record.

/** Remind a club chair of the club's fixtures on one date. */
export async function sendFixtureReminder(args: {
  chair: { name?: string; email?: string; cell?: string };
  clubName: string;
  /** "Sat 2026-11-07". */
  dateLabel: string;
  /** Already projected for the club: no withheld time/venue. */
  fixtures: FixtureReminderLine[];
  /** Tenant portal origin; required by the WhatsApp template ({{4}}), optional in the email. */
  portalLink?: string;
  channels: Channel[];
}): Promise<{ results: SendResult[] }> {
  const { chair, clubName, dateLabel, fixtures, portalLink, channels } = args;
  const chairName = (chair.name ?? '').trim();

  const email = async (): Promise<SendResult> => {
    const to = (chair.email ?? '').trim();
    if (!EMAIL_RE.test(to)) {
      return {
        channel: 'email',
        status: 'skipped',
        ...(to ? { to } : {}),
        error: 'no valid chair email on file',
      };
    }
    try {
      const { messageId } = await sendFixtureReminderEmail(
        to,
        fixtureReminderEmailContent({
          chairName,
          clubName,
          dateLabel,
          fixtures,
          ...(portalLink ? { portalLink } : {}),
        }),
      );
      return { channel: 'email', status: 'sent', to, messageId };
    } catch (err) {
      return { channel: 'email', status: 'failed', to, error: errMessage(err) };
    }
  };

  const whatsapp = async (): Promise<SendResult> => {
    const cell = (chair.cell ?? '').trim();
    const e164 = toE164(cell);
    if (!e164) {
      return {
        channel: 'whatsapp',
        status: 'skipped',
        ...(cell ? { to: cell } : {}),
        error: 'no valid chair cell on file',
      };
    }
    if (!portalLink) {
      // The template's {{4}} is the portal link and Meta rejects an empty param.
      return {
        channel: 'whatsapp',
        status: 'skipped',
        to: e164,
        error: 'no portal link for this tenant',
      };
    }
    try {
      const { messageId } = await sendFixtureReminderWhatsApp({
        to: e164,
        chairName,
        clubName,
        dateLabel,
        portalLink,
      });
      return { channel: 'whatsapp', status: 'sent', to: e164, messageId };
    } catch (err) {
      return { channel: 'whatsapp', status: 'failed', to: e164, error: errMessage(err) };
    }
  };

  const results = await Promise.all(channels.map((ch) => (ch === 'email' ? email() : whatsapp())));
  return { results };
}

// ───────────────────── Official appointment notices (OfficialNotices cron) ─────────────────────
//
// One notice per (fixture, role, official), over the channels the caller passes (the cron has
// already applied the whatsappInvites flag and the template-registered gate). Non-throwing per
// channel. Officials get the real time/venue even when withheld from clubs (ADR 0011 is a
// club-facing gate).

/** The `official_appointed` whenWhere param: "Sun 2026-11-15, 09:00 at Kingsmead · with B.Tyali". */
export function officialWhenWhere(p: {
  dateLabel: string;
  time?: string;
  venue?: string;
  coOfficialName?: string;
}): string {
  const base = `${p.dateLabel}, ${p.time ?? 'time TBC'} at ${p.venue ?? 'venue TBC'}`;
  const withCo = p.coOfficialName ? `${base} · with ${p.coOfficialName}` : base;
  // cleanParam truncates at PARAM_MAX: drop the co-umpire rather than cut a name (email still has it).
  return withCo.length <= PARAM_MAX ? withCo : base;
}

/** Tell an umpire/referee they were appointed to a fixture. */
export async function sendOfficialAppointedNotice(args: {
  official: { name?: string; email?: string; phone?: string };
  roleLabel: 'umpire' | 'referee' | 'scorer';
  orgName: string;
  seriesName: string;
  /** "Umzinto CC v African Warriors". */
  fixtureLabel: string;
  /** "Sat 2026-11-15". */
  dateLabel: string;
  time?: string;
  venue?: string;
  /** The fixture's other umpire (umpire notices only). */
  coOfficialName?: string;
  /** Closing contact line (officialsContactLineFor — scorers always get the default). */
  contactLine: string;
  /** WhatsApp template the cron picked: 'v2' (carries contactLine) once registered, else 'v1'. */
  whatsappTemplate: 'v1' | 'v2';
  channels: Channel[];
}): Promise<{ results: SendResult[] }> {
  const { official, roleLabel, orgName, seriesName, fixtureLabel, dateLabel, channels } = args;
  const { contactLine } = args;
  const time = args.time?.trim() || undefined;
  const venue = args.venue?.trim() || undefined;
  const coOfficialName = args.coOfficialName?.trim() || undefined;
  const whenWhere = officialWhenWhere({
    dateLabel,
    ...(time ? { time } : {}),
    ...(venue ? { venue } : {}),
    ...(coOfficialName ? { coOfficialName } : {}),
  });
  const officialName = (official.name ?? '').trim();

  const email = async (): Promise<SendResult> => {
    const to = (official.email ?? '').trim();
    if (!EMAIL_RE.test(to)) {
      return {
        channel: 'email',
        status: 'skipped',
        ...(to ? { to } : {}),
        error: 'no valid official email on file',
      };
    }
    try {
      const { messageId } = await sendOfficialAppointedEmail(
        to,
        officialAppointedEmailContent({
          officialName,
          roleLabel,
          orgName,
          seriesName,
          fixtureLabel,
          dateLabel,
          ...(time ? { time } : {}),
          ...(venue ? { venue } : {}),
          ...(coOfficialName ? { coOfficialName } : {}),
          contactLine,
        }),
        roleLabel,
      );
      return { channel: 'email', status: 'sent', to, messageId };
    } catch (err) {
      return { channel: 'email', status: 'failed', to, error: errMessage(err) };
    }
  };

  const whatsapp = async (): Promise<SendResult> => {
    const cell = (official.phone ?? '').trim();
    const e164 = toE164(cell);
    if (!e164) {
      return {
        channel: 'whatsapp',
        status: 'skipped',
        ...(cell ? { to: cell } : {}),
        error: 'no valid official cell on file',
      };
    }
    try {
      const { messageId } = await sendOfficialAppointedWhatsApp({
        to: e164,
        officialName,
        roleLabel,
        orgName,
        matchLine: `${fixtureLabel} · ${seriesName}`,
        whenWhere,
        contactLine,
        template: args.whatsappTemplate,
      });
      return { channel: 'whatsapp', status: 'sent', to: e164, messageId };
    } catch (err) {
      return { channel: 'whatsapp', status: 'failed', to: e164, error: errMessage(err) };
    }
  };

  const results = await Promise.all(channels.map((ch) => (ch === 'email' ? email() : whatsapp())));
  return { results };
}

/** `SendResult.error` on a WhatsApp leg skipped because the Meta template is not approved yet. */
export const TEMPLATE_PENDING = 'template-pending';

/**
 * Ask a player to upload a document through their signed link: email (link in the body) and
 * WhatsApp (`player_doc_request`, the token as the URL-button suffix) concurrently. Per-channel
 * results, never throwing — a blank/invalid contact is `skipped`, a provider error `failed`, and
 * a not-yet-approved template is `skipped` with `error: TEMPLATE_PENDING`. The caller gates
 * WhatsApp on the tenant's `whatsappInvites` feature by passing `channels`.
 */
export async function sendDocRequestNotice(args: {
  player: { firstName: string; email?: string; cell?: string };
  orgName: string;
  clubName: string;
  docName: string;
  /** The email link (canonical tenant origin + `/d/<token>`). NEVER logged. */
  link: string;
  /** The signed token — the WhatsApp URL-button suffix. NEVER logged. */
  token: string;
  expiresText: string;
  channels: Channel[];
  /** Optional email-only correction paragraph (see DocRequestEmailInput). */
  correctionNote?: string;
}): Promise<{ results: SendResult[] }> {
  const { player, orgName, clubName, docName } = args;

  const email = async (): Promise<SendResult> => {
    const to = (player.email ?? '').trim();
    if (!EMAIL_RE.test(to)) {
      return {
        channel: 'email',
        status: 'skipped',
        ...(to ? { to } : {}),
        error: 'no valid player email on file',
      };
    }
    try {
      const { messageId } = await sendDocRequestEmail({
        to,
        firstName: player.firstName,
        orgName,
        clubName,
        docName,
        link: args.link,
        expiresText: args.expiresText,
        ...(args.correctionNote ? { correctionNote: args.correctionNote } : {}),
      });
      return { channel: 'email', status: 'sent', to, messageId };
    } catch (err) {
      return { channel: 'email', status: 'failed', to, error: errMessage(err) };
    }
  };

  const whatsapp = async (): Promise<SendResult> => {
    const cell = (player.cell ?? '').trim();
    const e164 = toE164(cell);
    if (!e164) {
      return {
        channel: 'whatsapp',
        status: 'skipped',
        ...(cell ? { to: cell } : {}),
        error: 'no valid player cell on file',
      };
    }
    try {
      const { messageId } = await sendPlayerDocRequestWhatsApp({
        to: e164,
        firstName: player.firstName,
        orgName,
        docName,
        token: args.token,
      });
      return { channel: 'whatsapp', status: 'sent', to: e164, messageId };
    } catch (err) {
      if (err instanceof WhatsAppTemplatePendingError)
        return { channel: 'whatsapp', status: 'skipped', to: e164, error: TEMPLATE_PENDING };
      return { channel: 'whatsapp', status: 'failed', to: e164, error: errMessage(err) };
    }
  };

  const results = await Promise.all(
    args.channels.map((ch) => (ch === 'email' ? email() : whatsapp())),
  );
  return { results };
}
