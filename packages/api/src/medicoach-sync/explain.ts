/**
 * Medicoach sync failures in plain language (ADR 0016) — what the admin "Medicoach sync" page
 * and the SYNCLOG `message` say, next to the technical text kept for the "Details" toggle.
 *
 * The input is the technical message the puller (`MedicoachSyncError`) or the outbox flush
 * (`markPendingSyncFailed`) stored. Matching on those strings rather than on a stored code
 * also explains rows written before this module existed. Anything unrecognised is a
 * per-fixture message from medicoach's push answer (`results[].message`).
 *
 * Never echo a payload value here: the technical strings name field paths and statuses only
 * (a player ref must never reach a page — see the PII notes in puller.ts).
 */

import { parseMedicoachHttpError, playerEntryRefusalCode } from '../medicoach-sync-contract.js';

/**
 * Whether a failed push request means later requests in the same flush would fail the same way,
 * so the flush must not send them (contract §10.3: a 403 is a configuration error, never
 * hot-retried; a wrong key answers 401):
 * - `all`: a 401 (our signature or this tenant's key), `SYNC_KEY_TENANT_FORBIDDEN`, or any
 *   other 403 (contract §10.3: a 403 is a configuration error, never hot-retried);
 * - `op`: `SYNC_KEY_SCOPE_FORBIDDEN`, which refuses only the scope this request needed;
 * - null: anything else (a timeout, a 5xx), where the next request may well get through.
 * The rows a stopped flush did not send stay queued with the refusal; the next run tries again.
 */
export function flushStopFor(message: string): 'all' | 'op' | null {
  const http = parseMedicoachHttpError(message);
  if (!http) return null;
  if (http.code === 'SYNC_KEY_SCOPE_FORBIDDEN') return 'op';
  if (http.status === 401 || http.status === 403) return 'all';
  return null;
}

/** "We'll try again" — the cron runs every 15 minutes (ADR 0016). */
const RETRY = "We'll try again automatically in 15 minutes.";

/** The plain-language text for one technical sync error; '' for none. */
export function explainSyncError(technical: string | null | undefined): string {
  const t = String(technical ?? '').trim();
  if (!t) return '';

  const unreachable = t.match(/^medicoach unreachable: (.*)$/);
  if (unreachable)
    return /timeout|abort/i.test(unreachable[1])
      ? `Couldn't reach medicoach — timed out. ${RETRY}`
      : `Couldn't reach medicoach — the connection failed. Check MedicoachSyncUrl if this keeps happening. ${RETRY}`;

  const http = parseMedicoachHttpError(t);
  if (http) {
    const code = http.status;
    // Contract §10: medicoach refused this union's sync key. A configuration error on one
    // side or the other; retrying changes nothing until the key is fixed.
    if (http.code === 'SYNC_KEY_TENANT_FORBIDDEN')
      return "medicoach refused this union's sync key: it is registered to a different union (SYNC_KEY_TENANT_FORBIDDEN). Check this union's entry in MedicoachSyncKeys against medicoach's key list. Retrying will not help until the key is fixed.";
    if (http.code === 'SYNC_KEY_SCOPE_FORBIDDEN')
      return "medicoach refused this union's sync key for this kind of request (SYNC_KEY_SCOPE_FORBIDDEN). Ask the medicoach team to grant the key the missing scope. Retrying will not help until the key is fixed.";
    // A union with its own sync key signs v2 with it: MedicoachSyncSecret plays no part.
    if (code === 401 && http.kid)
      return `medicoach rejected this union's sync key (${http.kid}). Check that medicoach has registered this key id for this union, and that this union's entry in MedicoachSyncKeys carries the same secret medicoach holds. Retrying will not help until the key is fixed.`;
    if (code === 401)
      return 'medicoach rejected our credentials — check the MedicoachSyncSecret matches on both sides.';
    if (code === 403)
      return 'medicoach refused access for this union — ask the medicoach team to check the sync is switched on for it.';
    if (code === 503)
      return `medicoach is unavailable right now (HTTP 503) — it may be down for maintenance, or its SmartClubSyncSecret isn't set. ${RETRY}`;
    if (code >= 500) return `medicoach had a server error (HTTP ${code}). ${RETRY}`;
    return `medicoach refused the request (HTTP ${code}) — check MedicoachSyncUrl points at medicoach's API.`;
  }

  if (t === 'medicoach answered with a body that is not JSON')
    return "medicoach sent back something that isn't sync data — check MedicoachSyncUrl points at medicoach's API, not its website.";
  if (t.startsWith('medicoach response failed the v1 contract'))
    return "medicoach's reply didn't match the agreed format (contract v1), so nothing in it was applied. One side has changed — tell the medicoach team.";
  if (t === 'medicoach answered for a different tenant')
    return 'medicoach answered for a different union — ask the medicoach team to check this union is set up on their side.';
  if (/^stopped after \d+ pages/.test(t))
    return 'There were more changes than one run fetches. The next run carries on automatically.';
  if (t === 'internal error')
    return `Something went wrong on our side while applying medicoach's changes. ${RETRY} If it keeps happening, report it.`;
  if (t === 'medicoach returned no result for this player')
    return `medicoach didn't confirm this player. ${RETRY}`;
  if (t.startsWith('the player does not fit the sync contract'))
    return "This player can't be sent: their registration is missing something the sync needs (see Details). Correct the registration and it is sent again.";
  if (t === 'medicoach returned no result for this fixture')
    return `medicoach didn't confirm this change. ${RETRY}`;
  if (t === 'the stored schedule does not fit the v1 contract')
    return "This change can't be sent: its schedule doesn't fit the sync format. Edit the fixture to correct it, or drop the change.";
  if (t === 'medicoach reported an error')
    return `medicoach couldn't apply this change and didn't say why. ${RETRY}`;
  if (t === 'player push held: v2-only is on but SyncRefPepper is unset')
    return "Player changes are on hold: this union sends v2 player refs only, but this stage's SyncRefPepper is unset or malformed. Set SyncRefPepper (the same value medicoach holds) and deploy; nothing is lost, the changes are sent once it is back.";
  if (t === 'push failed') return `The change couldn't be sent to medicoach. ${RETRY}`;
  // Per-player refusals (contract §10.1, §11.2, §11.3): the code leads medicoach's message.
  switch (playerEntryRefusalCode(t)) {
    case 'SYNC_KEY_SCOPE_FORBIDDEN':
      return "medicoach refused this union's sync key for this kind of player change (SYNC_KEY_SCOPE_FORBIDDEN). Ask the medicoach team to grant the key the missing scope, then retry. These players are not sent again until then.";
    case 'REF_ALIAS_REFUSED':
      return "medicoach refused to link this player's new-style reference to the one it already holds (REF_ALIAS_REFUSED), so the change was not applied. This needs the platform operator: see the sync ref v2 runbook. The player is not sent again until someone retries.";
    case 'REF_V2_UNALIASED':
      return `medicoach did not recognise this player's new-style reference (REF_V2_UNALIASED); it was sent again with both references and still not applied. ${RETRY}`;
    default:
      break;
  }
  return `medicoach couldn't apply this change: ${t.replace(/\.$/, '')}. ${RETRY}`;
}
