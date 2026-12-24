/**
 * Authed, tenant-aware API client for the Smart Club Platform.
 *
 * Every request carries the Cognito ID token (Authorization: Bearer) and the
 * tenant (x-tenant in dev; the host carries it in prod). The token provider,
 * auth-lost handler, and active tenant are injected by the auth/config modules to
 * avoid React imports here. Non-2xx responses throw ApiError carrying the status
 * (used to surface 409 version conflicts and 403 authorization failures in the
 * UI); a missing/rejected token additionally triggers the auth-lost handler so
 * the app can fall back to the login screen.
 */

import { Sentry } from './sentry';
import { devAuthHeader } from './devAuth';
import type { CompetitionSpec } from '../packages/engine/src/competition';
import type { WeekendPosts } from '../packages/engine/src/resultPosts';
import type { PostChange, PostsFingerprint } from '../packages/engine/src/resultPostsDiff';
import type {
  ScoutCommitRequest,
  ScoutFile,
  ScoutFileWithUrl,
  ScoutListChange,
  ScoutListEntry,
  ScoutListName,
  ScoutLists,
  ScoutPresignRequest,
  ScoutPresignResponse,
  ScoutSettingsResponse,
  ScoutSettingsUpdate,
  SourcePage,
  SourcePart,
} from './scouting/source-types';
import type {
  TenantConfig,
  TenantBranding,
  TenantSummary,
  MedicoachConnection,
  MedicoachOverviewRow,
  TutorialVideo,
  UserProfile,
  Club,
  PlayerRegistration,
  PlayerListRow,
  OutboundClearance,
  PlayerClearance,
  VeteransAffiliatePublic,
  VeteransRequestPublic,
  VeteransCandidate,
  RegistrationReview,
  League,
  Series,
  Clash,
  SeasonRun,
  Venue,
  Umpire,
  Scorer,
  FixtureOfficials,
  CaptainsReport,
  CaptainsReportFields,
  ClubCaptainsReportDetail,
  LinkedCaptainsReport,
  LinkedSquadRequest,
  LinkedDocRequest,
  DocRequestSummary,
  DocRequestSendResult,
  SquadRequestView,
  SquadSaveBody,
  TeamCaptainPutResponse,
  TeamCaptainResponse,
  CaptainCandidatesResponse,
  ScorecardConsoleFilter,
  ScorecardConsolePayload,
  SendResult,
  PlayerErasureCounts,
  LogoUploadPost,
  TutorialUploadGrant,
  TenantOverview,
  DemographicsResponse,
  DocIntakePresignItem,
  DocIntakePresignResult,
  DocIntakeCommitItem,
  DocIntakeCommitClubResult,
  RosterIntakeParseRequest,
  RosterIntakeParseResponse,
  RosterDraftRow,
  RosterSheetParseResult,
  AgeGroupRaw,
  RosterIntakeCommitItem,
  RosterIntakeCommitResponse,
  StructureIntakeParseResponse,
  StructureIntakeCommitRequest,
  StructureIntakeCommitResponse,
  TenantRepsResponse,
  InviteRepRequest,
  InviteRepResponse,
  CommitteeExtractResponse,
  PlatformDocViewUrlResponse,
  CertificateVerifyResult,
  ClearanceCertTemplate,
  TenantUser,
  ClubSignupLink,
  ClubSignupLinkState,
  ClubSignupInfo,
  ClubSignupResult,
  PendingClubSignup,
  PostponementRequest,
  AuditPage,
  AuditEntryWithDetail,
  ResultCorrectionPrefill,
  ResultCorrectionResponse,
  ResultCorrectionSubmitBody,
} from './types';

/**
 * Resolve the API base URL for the current host. Each vanity web host has its
 * own API host (the API resolves tenant from ITS OWN Host header), mapped via
 * VITE_API_HOST_MAP (JSON, baked by sst.config.ts from infra/tenants.ts). An
 * unmapped host (dev, bare CloudFront) falls back to VITE_API_URL — dolphins
 * prod maps to the same URL VITE_API_URL carries, so behavior is unchanged.
 */
export function apiBase(): string {
  // Malformed map → {} (safe: falls back to VITE_API_URL). console.error so a
  // prod misconfiguration is debuggable — mirrors HOST_TENANT_MAP in config.ts.
  let map: Record<string, string> = {};
  try {
    map = JSON.parse(import.meta.env.VITE_API_HOST_MAP ?? '{}');
  } catch (e) {
    console.error('VITE_API_HOST_MAP is not valid JSON; ignoring it', e);
  }
  const host = typeof window !== 'undefined' ? window.location?.hostname?.toLowerCase() : undefined;
  if (host && map[host]) return map[host];
  // Wildcard host `<slug>.club.medicoach.co.za` → the ONE shared API host (the API
  // resolves the tenant from this SPA's Origin header). Checked after the explicit map
  // so a vanity host with its own API host still wins. Gated on VITE_WILDCARD_ENABLED to
  // match the API/auth.ts gating (inert until the wildcard platform is armed).
  const wildcardEnabled = import.meta.env.VITE_WILDCARD_ENABLED === '1';
  const suffix = import.meta.env.VITE_WILDCARD_WEB_SUFFIX ?? '';
  const sharedApiUrl = import.meta.env.VITE_SHARED_API_URL ?? '';
  if (wildcardEnabled && host && suffix && sharedApiUrl && host.endsWith(suffix))
    return sharedApiUrl;
  return import.meta.env.VITE_API_URL ?? '';
}

const BASE = apiBase();
const LOCAL_AUTH = import.meta.env.VITE_LOCAL_AUTH === '1';

let _tenant: string | null = null;
let _getToken: () => Promise<string | null> = async () => null;

/**
 * Set by main.tsx once the host's tenant LABEL is resolved (host label, or ?tenant= on a
 * bare host). Since ADR 0024 this is the public address label, which may differ from the
 * tenant's internal ID: it keys the dev `x-tenant` header and the query-cache namespace.
 * Never compare it with a membership's tenantId or a token's tenant — use the GET /tenant
 * payload's `tenant` (useTenantId() in branding.ts).
 */
export function setActiveTenant(slug: string) {
  _tenant = slug;
}
/** The host's public address label (see setActiveTenant). */
export function getActiveTenant(): string | null {
  return _tenant;
}

/** Set by the AuthProvider so requests can attach the current ID token. */
export function setTokenProvider(fn: () => Promise<string | null>) {
  _getToken = fn;
}

/**
 * Set by the AuthProvider; called when an authed request finds no session (or the
 * API rejects the token) so the UI can revalidate and fall back to the login
 * screen. Must be idempotent — query retries can fire it several times per expiry.
 */
let _onAuthLost: (() => void) | null = null;
export function setAuthLostHandler(fn: (() => void) | null) {
  _onAuthLost = fn;
}

const SESSION_EXPIRED = 'Your session has expired — please sign in again.';

// A plain optimistic-concurrency race surfaces as exactly this server boilerplate
// (never admin-facing copy); the UI swaps it for the friendly refresh line. Shared so
// withToast (main.tsx) and ReleaseDialog match one source instead of duplicating the
// literals (ADR 0011).
export const SERIES_CONFLICT_MESSAGE = 'series changed; refetch';
export const SERIES_CONFLICT_FRIENDLY =
  'Someone else changed this at the same time. It has been refreshed — try again.';

export class ApiError extends Error {
  status: number;
  // Optional machine-readable discriminator from the error body (e.g. club
  // signup's 'name_taken') so callers can branch on more than the status.
  code?: string;
  // Everything else the error body carried besides `error`/`code` — e.g. the clash
  // gate's `clashes: Clash[]` on a 409 (ADR 0011 addendum). Lets a caller read
  // structured detail off the rejection without re-parsing the response.
  details?: Record<string, unknown>;
  constructor(status: number, message: string, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  auth?: boolean;
  query?: Record<string, string | number | null | undefined>;
  /**
   * Opt-in: give up after this long (ms) with ApiError code 'timeout'. No timeout by default —
   * an abandoned mutation may still complete server-side, so a "try again" could send it twice.
   */
  timeoutMs?: number;
  /** Let the request outlive the page (fetch keepalive) — for a last save on pagehide. */
  keepalive?: boolean;
}

/** The result-posts reads' timeout (the API gateway itself stops at 30 s). */
export const REQUEST_TIMEOUT_MS = 20_000;
/** "Sync now" pulls from Medicoach first: just past the sync Lambda's own 30 s limit. */
export const SYNC_NOW_TIMEOUT_MS = 32_000;
/** The plain message of an ApiError with code 'timeout' from a read (GET). */
export const REQUEST_TIMEOUT_MESSAGE =
  'Smart Club took too long to answer. Check your connection and try again.';
/** The timeout message for a write: the server may still have done it. */
export const WRITE_TIMEOUT_MESSAGE =
  'Smart Club took too long to answer. It may still have gone through — refresh before trying again.';

async function request<T = unknown>(
  path: string,
  { method = 'GET', body, auth = true, query, timeoutMs, keepalive }: RequestOptions = {},
): Promise<T> {
  const url = new URL(BASE + path, BASE || window.location.origin);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v != null) url.searchParams.set(k, String(v));
    }
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (_tenant) headers['x-tenant'] = _tenant;
  if (auth) {
    if (LOCAL_AUTH) {
      // Local dev: send the dev identity instead of a Cognito token.
      const dev = devAuthHeader();
      if (dev) headers['x-dev-auth'] = dev;
    } else {
      // The provider returns null only when the session is definitively gone
      // (it rethrows transient refresh errors) — don't send an unauthenticated
      // request the API will 401 anyway; surface the expiry instead.
      const token = await _getToken();
      if (token == null) {
        _onAuthLost?.();
        throw new ApiError(401, SESSION_EXPIRED);
      }
      headers.authorization = `Bearer ${token}`;
    }
  }
  if (timeoutMs == null) {
    return send<T>(url, method, headers, body, auth, path, undefined, keepalive);
  }
  // The timer covers the response body too, so a stalled body can't hang the caller either.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await send<T>(url, method, headers, body, auth, path, controller.signal, keepalive);
  } catch (err) {
    if (timedOut) {
      const message = method === 'GET' ? REQUEST_TIMEOUT_MESSAGE : WRITE_TIMEOUT_MESSAGE;
      throw new ApiError(0, message, 'timeout');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function send<T>(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: unknown,
  auth: boolean,
  path: string,
  signal?: AbortSignal,
  keepalive?: boolean,
): Promise<T> {
  const res = await fetch(url.toString(), {
    method,
    headers,
    body: body == null ? undefined : JSON.stringify(body),
    ...(signal ? { signal } : {}),
    ...(keepalive ? { keepalive } : {}),
  });
  if (!res.ok) {
    let message = res.statusText;
    let code: string | undefined;
    let details: Record<string, unknown> | undefined;
    try {
      const data = await res.json();
      message = data.error || message;
      code = data.code;
      // Keep every other field from the error body (e.g. the clash gate's `clashes`)
      // as structured detail on the rejection. `error`/`code` are pulled out above so
      // they don't duplicate onto `details`.
      const { error: _e, code: _c, ...rest } = data;
      if (Object.keys(rest).length) details = rest;
    } catch {
      /* non-JSON error body */
    }
    // Token present but rejected (expired/revoked server-side): revalidate the
    // session, and replace the API's raw copy ("missing bearer token") with the
    // same friendly message as the pre-flight check — it's what callers surface.
    // The handler only signs out if the local session is really gone, so a
    // systemic 401 (e.g. config mismatch) can't cause a sign-in loop.
    if (res.status === 401 && auth && !LOCAL_AUTH) {
      _onAuthLost?.();
      message = SESSION_EXPIRED;
    }
    const err = new ApiError(res.status, message, code, details);
    // Report genuine server failures (5xx) — these are real outages worth knowing
    // about even when a caller swallows the rejection. Expected 4xx (validation,
    // auth, 404, 409 conflicts) are intentionally excluded as normal UI flow.
    // No-op without a DSN.
    if (res.status >= 500) {
      Sentry.captureException(err, {
        tags: { api_path: path, api_method: method, http_status: res.status },
      });
    }
    throw err;
  }
  // No current backend route emits 204; kept for forward-compat (callers of a
  // future 204 route should type T to include null).
  if (res.status === 204) return null as T;
  return res.json();
}

// ── Tenant config ──
// Email validation — kept identical to the backend EMAIL_RE (index.ts) so a value
// that passes the form can't be rejected by the API.
export const EMAIL_RE = /^[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}$/;
// ZA cell normalization — kept identical to the backend normalizer in index.ts so
// a value that passes the form can't be rejected by the API. Accepts local
// (083…) and international (+27/27) forms with spaces/dashes/dots/parens; returns
// the canonical stored form `0XXXXXXXXX` (what waNumber/toE164 expect) or null.
// The [6-8] range is a deliberate permissive SUPERSET of real mobile prefixes (it
// admits some non-mobile ranges like 080x/086/087) — don't "tighten" it; WhatsApp
// sends already skip undeliverable numbers, and false rejections cost signups.
export function normalizeZaCell(raw: unknown): string | null {
  const digits = String(raw ?? '').replace(/[\s\-().]/g, '');
  const m = digits.match(/^(?:\+?27|0)([6-8]\d{8})$/);
  return m ? `0${m[1]}` : null;
}
/**
 * The host tenant's public payload. Its `tenant` is the internal ID (ADR 0024), the single
 * source for it in the SPA (read via useTenantId() in branding.ts, or the payload itself).
 */
export const getTenant = () => request<TenantConfig>('/tenant', { auth: false });
// How-to-use-the-app tutorial videos ride the public /tenant payload (falls back to the
// backend default set). Thin accessor for the public Tutorials page.
export const getTutorials = async (): Promise<TutorialVideo[]> =>
  (await getTenant()).tutorials ?? [];
export const putTenantConfig = (patch: Partial<TenantConfig>) =>
  request<TenantConfig>('/tenant/config', { method: 'PUT', body: patch });
export const putSupportContact = ({ name, email }: { name: string; email: string }) =>
  request<TenantConfig>('/tenant/support', { method: 'PUT', body: { name, email } });

// ── Current user ──
export const getMe = () => request<UserProfile>('/me');
export const patchMe = (patch: Partial<UserProfile>) =>
  request<UserProfile>('/me', { method: 'PATCH', body: patch });
/** Set (`"082 123 4567"`) or clear (`null`) the caller's own WhatsApp cell (400: not an SA cell). */
export const putMyCell = (cell: string | null) =>
  request<UserProfile>('/me/cell', { method: 'PUT', body: { cell } });
/** Set (`"Alex Example"`, 1–60 characters) or clear (`null`) the caller's own display name. */
export const putMyName = (name: string | null) =>
  request<UserProfile>('/me/name', { method: 'PUT', body: { name } });

// ── Clubs ──
export const getClubs = () => request<Club[]>('/clubs');
export const getClub = (id: string) => request<Club>(`/clubs/${id}`);
export const patchClub = (id: string, patch: Partial<Club>) =>
  request<Club>(`/clubs/${id}`, { method: 'PATCH', body: patch });
// Admin-only hard delete: cascades players/docs/clearances, strips the club from draft series,
// and offboards reps server-side. Resolves to { ok, removed: { players, clearances, users,
// series, seriesFailed } } — seriesFailed counts draft series left with the dead club after a
// version-conflict retry (re-run the delete to retry them).
export const deleteClub = (id: string) =>
  request<{
    ok: boolean;
    removed: {
      players: number;
      clearances: number;
      users: number;
      series: number;
      seriesFailed: number;
    };
  }>(`/clubs/${id}`, { method: 'DELETE' });
export const saveExco = (id: string, exco: Record<string, unknown>) =>
  request<Club>(`/clubs/${id}/exco`, { method: 'POST', body: exco });
export const generateRegLink = (id: string) =>
  request<{ playerRegLink: { token: string; createdAt: string; expiresAt?: string } }>(
    `/clubs/${id}/reg-link`,
    { method: 'POST' },
  );
/** The club's live registration link token, fetched when it is copied or shared (audited). */
export const copyRegLink = (id: string) =>
  request<{ playerRegLink: { token: string; createdAt: string; expiresAt?: string } }>(
    `/clubs/${id}/reg-link/copy`,
    { method: 'POST' },
  );
// `size` (the file's byte length) is signed as the PUT's Content-Length: S3 refuses any
// other body, and the API refuses a size over the document cap before signing.
export const getDocUploadUrl = (id: string, key: string, contentType: string, size: number) =>
  request<{ uploadUrl: string; objectKey: string; contentType: string }>(
    `/clubs/${id}/docs/${key}/upload-url`,
    {
      method: 'POST',
      body: { contentType, size },
    },
  );
export const markDocUploaded = (id: string, key: string, meta: Record<string, unknown>) =>
  request<Club>(`/clubs/${id}/docs/${key}`, { method: 'PATCH', body: meta });
// objectKey selects one of a multi-file doc's stored files (safeguarding);
// omitted for single-file docs.
export const getDocViewUrl = (id: string, key: string, objectKey?: string) =>
  request<{ viewUrl: string }>(`/clubs/${id}/docs/${key}/view-url`, {
    method: 'POST',
    body: objectKey ? { objectKey } : undefined,
  });
export const deleteDocFile = (id: string, key: string, objectKey: string) =>
  request<Club>(`/clubs/${id}/docs/${key}/file`, { method: 'DELETE', body: { objectKey } });
export const addClubNote = (id: string, text: string) =>
  request<Club>(`/clubs/${id}/notes`, { method: 'POST', body: { text } });
/**
 * Audit a player-register export (who/when/rowCount/scope) — the .xlsx is built
 * client-side, so this only records the event. `erroredClubs` flags an "export all" run
 * where some rosters failed to load, so the trail never reads a partial file as complete.
 * Best-effort: callers fire-and-forget so a log failure never blocks the download.
 */
export const logPlayerExport = (body: {
  rowCount: number;
  scope: 'all' | 'filtered';
  erroredClubs?: number;
}) => request<{ ok: boolean }>('/admin/export-log', { method: 'POST', body });
/**
 * Share the club's released fixtures with its registered players over the given
 * channels (['email'] | ['whatsapp'] | both). The schedule is built server-side; this
 * just selects channels. idempotencyKey makes a lost-response retry replay instead of
 * re-broadcasting. Resolves to { results: [{ channel, status, summary }] } — one
 * PII-free per-channel row whose `summary` carries the counts (e.g. "8 sent · 2 skipped").
 */
export const sendClubFixtures = (
  id: string,
  { channels, idempotencyKey }: { channels: string[]; idempotencyKey: string },
) =>
  request<{ results: SendResult[] }>(`/clubs/${id}/send-fixtures`, {
    method: 'POST',
    body: { channels, idempotencyKey },
  });

// ── Players (roster) ──
// Players self-register via the public link (see register* below) OR the chair registers them
// in the portal (registerPlayer / the quick-add batch / the spreadsheet upload below). Every
// chair path runs through the same clearance-aware core as the public link, so a player
// already registered at another club opens a clearance rather than a silent duplicate.
// The LIST projection only (no ID number, date of birth, contacts, address or guardian).
export const getPlayers = (clubId: string) => request<PlayerListRow[]>(`/clubs/${clubId}/players`);
// One player's full record: tenant admins, or a rep of the player's own club. While a transfer
// into the club is pending, a rep's copy leaves out `lastClub` (where the player is coming from).
export const getPlayer = (clubId: string, naturalKey: string) =>
  request<PlayerRegistration>(`/clubs/${clubId}/players/${encodeURIComponent(naturalKey)}`);
// Admin register export: one club's FULL player rows. Audited, and capped per admin per day
// (429 `export-daily-limit`).
export const exportClubPlayers = (clubId: string) =>
  request<PlayerRegistration[]>(`/admin/clubs/${encodeURIComponent(clubId)}/players/export`);

/**
 * What a chair registration did. `created` — on the roster, active. `clearance-opened` — on the
 * roster as clearance-pending; `clearance` names the source club. `review-opened` — the declared
 * previous club is not on the system, so the union office was flagged to check it (the player is
 * still registered). A duplicate or an already-open transfer is a plain 409 instead.
 */
export type ChairRegisterOutcome = 'created' | 'clearance-opened' | 'review-opened';
export type RegisterPlayerResponse = PlayerRegistration & {
  outcome: ChairRegisterOutcome;
  /** `fromClubId` / `fromClubName` reach admins only: a rep learns the club once it accepts. */
  clearance?: { id: string; fromClubId?: string; fromClubName?: string };
  /** Clubs where the same name + date of birth is registered under another ID (a soft warning).
   *  Admins only; a rep gets `possibleExisting: true` without the club names. */
  possibleExistingAt?: string[];
  possibleExisting?: true;
};
export const registerPlayer = (clubId: string, body: Record<string, unknown>) =>
  request<RegisterPlayerResponse>(`/clubs/${clubId}/players`, { method: 'POST', body });
// Post-create ID document: presign a PUT, upload via uploadToPresigned, then record the meta.
export const getPlayerIdDocUploadUrl = (
  clubId: string,
  naturalKey: string,
  contentType: string,
  size: number,
) =>
  request<{ uploadUrl: string; objectKey: string; contentType: string }>(
    `/clubs/${clubId}/players/${encodeURIComponent(naturalKey)}/id-doc/upload-url`,
    { method: 'POST', body: { contentType, size } },
  );
export const markPlayerIdDoc = (
  clubId: string,
  naturalKey: string,
  meta: { objectKey: string; size: number; contentType?: string },
) =>
  request<PlayerRegistration>(`/clubs/${clubId}/players/${encodeURIComponent(naturalKey)}/id-doc`, {
    method: 'PATCH',
    body: meta,
  });

/** Per-row outcome of a bulk chair registration (quick-add batch or spreadsheet commit). */
export type ChairBulkOutcome =
  | 'created'
  | 'clearance-opened'
  | 'clearance-already-open'
  | 'skipped-duplicate'
  | 'error';
export interface ChairBulkResult {
  /** Position of the row in the request that produced it. */
  index: number;
  rowNumber?: number;
  sheet?: string;
  outcome: ChairBulkOutcome;
  naturalKey?: string;
  /** Admin callers only: a rep learns the source club once it accepts the clearance. */
  fromClubName?: string;
  /** Clubs where the same name + date of birth is registered under another ID (a soft warning).
   *  Admins only; a rep gets `possibleExisting: true` without the club names. */
  possibleExistingAt?: string[];
  possibleExisting?: true;
  error?: string;
  /** A grid-cell-sized form of `error`, when the server has one (full text stays in `error`). */
  errorShort?: string;
}
export interface ChairBulkResponse {
  results: ChairBulkResult[];
  summary: Record<ChairBulkOutcome, number>;
  playerCount: number;
}
/** One quick-add row. SA ID rows derive dob server-side; passport rows need nationality + dob. */
export interface ChairBatchRow {
  firstName: string;
  lastName: string;
  idType?: 'sa-id' | 'passport';
  idNumber: string;
  nationality?: string;
  dob?: string;
  gender?: string;
  race?: string;
  team?: string;
}
/** At most CHAIR_BATCH_MAX_ROWS rows per call (the server 400s above it). */
export const CHAIR_BATCH_MAX_ROWS = 25;
export const registerPlayersBatch = (clubId: string, rows: ChairBatchRow[]) =>
  request<ChairBulkResponse>(`/clubs/${clubId}/players/batch`, {
    method: 'POST',
    body: { rows },
  });

/** Why a parsed spreadsheet row won't simply be created (chair roster parse). */
export type ChairRosterConflict =
  | { type: 'in-club-duplicate' }
  | {
      type: 'cross-club';
      /** Admin callers only: a rep is not told which club holds this ID. */
      clubId?: string;
      clubName?: string;
      /** 'active' → commit opens a clearance; 'clearance-pending' → a transfer is in flight. */
      status: string;
    }
  | {
      /** The same ID is rostered under an older record (a different key): commit would refuse. */
      type: 'legacy-id';
      /** Admin callers only: a rep is not told which club holds this ID. */
      clubId?: string;
      clubName?: string;
      /** Full chair-facing reason (tooltip); `messageShort` fits the review column. */
      message: string;
      messageShort: string;
    };
export type ChairRosterParseRow = RosterDraftRow & { conflict?: ChairRosterConflict };
/** The operator parse's shape (RosterIntakeParseResponse, parseable branch) plus `conflict`. */
export interface ChairRosterParseResponse {
  parseable: true;
  sheets: Array<Omit<RosterSheetParseResult, 'rows'> & { rows: ChairRosterParseRow[] }>;
  dobOnlyCount: number;
  juniorLeagueKeys: string[];
  ageGroupRaws: AgeGroupRaw[];
}
export interface ChairRosterCommitItem {
  rowNumber: number;
  firstName: string;
  lastName: string;
  dob: string;
  idNumber: string;
  gender?: string;
  race?: string;
  team?: string;
  sheet?: string;
}
/** At most this many items per commit call — the client drives chunks sequentially. */
export const CHAIR_ROSTER_COMMIT_MAX_ROWS = 50;
// The workbook rides as base64 JSON (the route accepts multipart too) — ≤ 2 MB by contract.
export const parseClubRoster = async (
  clubId: string,
  file: File,
  ageGroupMap?: Record<string, string>,
) =>
  request<ChairRosterParseResponse>(`/clubs/${clubId}/roster/parse`, {
    method: 'POST',
    body: {
      dataBase64: await fileToBase64(file),
      ...(ageGroupMap && Object.keys(ageGroupMap).length ? { ageGroupMap } : {}),
    },
  });
export const commitClubRoster = (clubId: string, items: ChairRosterCommitItem[]) =>
  request<ChairBulkResponse>(`/clubs/${clubId}/roster/commit`, {
    method: 'POST',
    body: { items },
  });
export const getPlayerIdDocViewUrl = (clubId: string, naturalKey: string) =>
  request<{ viewUrl: string }>(`/clubs/${clubId}/players/${naturalKey}/id-doc/view-url`, {
    method: 'POST',
  });
// Chair removes a player from their own roster (hard delete; purges the ID doc). 409 if the
// player is mid-transfer.
export const deletePlayer = (clubId: string, naturalKey: string) =>
  request(`/clubs/${clubId}/players/${encodeURIComponent(naturalKey)}`, { method: 'DELETE' });
// Union admin: erase a person from EVERY club in this organisation (rows, ID documents,
// clearances + certificates, reviews, veterans requests; captain's-report mentions scrubbed).
// 404 when nothing names them; 409 while a clearance naming them is pending.
export const adminErasePlayer = (naturalKey: string) =>
  request<{ ok: true; counts: PlayerErasureCounts }>(
    `/admin/players/${encodeURIComponent(naturalKey)}`,
    { method: 'DELETE' },
  );

// Rep-safe {id,name} list of sibling clubs (for clearance source/destination choice).
export const getClubDirectory = () => request<{ id: string; name: string }[]>('/clubs/directory');

// ── Veterans second-club affiliation (capture-only) ──
// A player whose own club has no veterans team may play veterans cricket for another club.
// This links the primary player row to that club without a second roster row (no double-count).
// Set/swap the veterans club on a player. The name is derived server-side from the id; 400 on
// own-club/unknown id, 404 unknown player, 409 version conflict. Returns the updated player.
export const setPlayerVeteransClub = (clubId: string, naturalKey: string, veteransClubId: string) =>
  request<PlayerRegistration>(
    `/clubs/${clubId}/players/${encodeURIComponent(naturalKey)}/veterans-club`,
    { method: 'PUT', body: { veteransClubId } },
  );
// Clear a player's veterans club (removes both fields + the affiliation record).
export const removePlayerVeteransClub = (clubId: string, naturalKey: string) =>
  request<PlayerRegistration>(
    `/clubs/${clubId}/players/${encodeURIComponent(naturalKey)}/veterans-club`,
    { method: 'DELETE' },
  );
// The veterans club's view of its affiliates — projected WITHOUT the player's ID number
// (naturalKey), which is PII the veterans club (not the player's own club) must not see.
export const getVeteransAffiliates = (clubId: string) =>
  request<VeteransAffiliatePublic[]>(`/clubs/${clubId}/veterans-affiliates`);

// ── Veterans squad-selection (ADR 0013) ──
// The finder: search the tenant-wide roster for players a veterans club may request. 400 under
// 3 chars, 403 unless the club is fixtured in a released veterans series (server-side gate).
// `:id` is the requesting veterans club; results carry only an opaque `candidateId` handle.
export const searchVeteransCandidates = (clubId: string, q: string) =>
  request<{ candidates: VeteransCandidate[]; truncated: boolean }>(
    `/clubs/${clubId}/veterans-candidates`,
    { query: { q } },
  );
// A club's requests: inbound (it is the primary club, it must confirm) + outbound (it is the
// veterans club that asked). `:id` is the club in whose portal these are shown.
export const getVeteransRequests = (clubId: string) =>
  request<{ inbound: VeteransRequestPublic[]; outbound: VeteransRequestPublic[] }>(
    `/clubs/${clubId}/veterans-requests`,
  );
// The VETERANS club opens a request for a tenant-wide player it found. 409 = ineligible player
// or a duplicate pending request (surface the server message).
export const createVeteransRequest = (vetsClubId: string, body: unknown) =>
  request<VeteransRequestPublic>(`/clubs/${vetsClubId}/veterans-requests`, {
    method: 'POST',
    body,
  });
// The PRIMARY club accepts (writes the affiliation) / declines a request; `:id` = primary club.
export const acceptVeteransRequest = (primaryClubId: string, rid: string, body: unknown) =>
  request<VeteransRequestPublic>(`/clubs/${primaryClubId}/veterans-requests/${rid}/accept`, {
    method: 'POST',
    body,
  });
export const declineVeteransRequest = (primaryClubId: string, rid: string, body: unknown) =>
  request<VeteransRequestPublic>(`/clubs/${primaryClubId}/veterans-requests/${rid}/decline`, {
    method: 'POST',
    body,
  });
// The VETERANS club withdraws its own pending request; `:id` = veterans club.
export const withdrawVeteransRequest = (vetsClubId: string, rid: string, body: unknown) =>
  request<VeteransRequestPublic>(`/clubs/${vetsClubId}/veterans-requests/${rid}/withdraw`, {
    method: 'POST',
    body,
  });
// Admin (union office) cohort-wide view + override resolve. `action` is 'accept' | 'decline';
// the body carries `primaryClubId` (rebuilds the canonical key) + optional `reason`/`version`.
// ── Player clearances (inter-club transfers) ──
// Returns { incoming, outbound } for a club: incoming = it must action (source),
// outbound = players moving to it (destination).
export const getClearances = (clubId: string) =>
  request<{ incoming: PlayerClearance[]; outbound: OutboundClearance[] }>(
    `/clubs/${clubId}/clearances`,
  );
// Destination club initiates: body { fromClubId, idNumber | playerNaturalKey, note? }. The answer
// is only `{ status: 'requested' }`: nothing about the matched player comes back. A rep may file
// 20 a day (429 `clearance-daily-limit`).
export const createClearance = (toClubId: string, body: unknown) =>
  request<{ status: 'requested' }>(`/clubs/${toClubId}/clearances`, { method: 'POST', body });
export const patchClearance = (fromClubId: string, clearanceId: string, body: unknown) =>
  request<PlayerClearance>(`/clubs/${fromClubId}/clearances/${clearanceId}`, {
    method: 'PATCH',
    body,
  });
export const getAllClearances = () => request<PlayerClearance[]>('/admin/clearances');
// Body { fromClubId, version?, reason?, issueCertificate? } — issueCertificate defaults to true
// server-side; admins untick it when the override is a disposal (junk clearance), not a transfer.
export const overrideClearance = (
  clearanceId: string,
  body: { issueCertificate?: boolean } & Record<string, unknown>,
) =>
  request<PlayerClearance>(`/admin/clearances/${clearanceId}/override`, { method: 'POST', body });

// ── Clearance transfer certificates ──
// Presigned inline GET for the certificate PDF. `:clubId` may be the source OR destination club.
// 409 = clearance not approved/admin-override; 410 { error, revokedAt } = certificate revoked.
export interface CertificateViewUrlResponse {
  viewUrl: string;
  serial: string;
  template: ClearanceCertTemplate;
  generatedAt: string;
}
export const getClearanceCertificateViewUrl = (clubId: string, clearanceId: string) =>
  request<CertificateViewUrlResponse>(
    `/clubs/${clubId}/clearances/${encodeURIComponent(clearanceId)}/certificate/view-url`,
    { method: 'POST' },
  );
// Admin twins: clearances are stored under the SOURCE club, so the body names it.
export const getAdminClearanceCertificateViewUrl = (clearanceId: string, fromClubId: string) =>
  request<CertificateViewUrlResponse>(
    `/admin/clearances/${encodeURIComponent(clearanceId)}/certificate/view-url`,
    { method: 'POST', body: { fromClubId } },
  );
// Reason required (≤500 chars). Marks the registry entry + both clearance rows revoked.
export const revokeClearanceCertificate = (
  clearanceId: string,
  fromClubId: string,
  reason: string,
) =>
  request<{ serial: string; status: 'revoked'; revokedAt: string }>(
    `/admin/clearances/${encodeURIComponent(clearanceId)}/certificate/revoke`,
    {
      method: 'POST',
      body: { fromClubId, reason },
    },
  );
// Public (no auth) certificate check behind the QR code. 404 ⇒ ApiError status 404.
export const verifyCertificate = (serial: string) =>
  request<CertificateVerifyResult>(`/verify/${encodeURIComponent(serial)}`, { auth: false });
// Union reject on the clubs' behalf: body { fromClubId, version?, reason? }. Cancels the move —
// the player ends up active at the source club (how depends on the case; see rejectOutcome on the
// response). Reversible via reopenClearance.
export const rejectClearance = (clearanceId: string, body: unknown) =>
  request<PlayerClearance>(`/admin/clearances/${clearanceId}/reject`, { method: 'POST', body });
// Union reopen of a rejected clearance (rejected → pending): body { fromClubId, version? }.
// Restores the pre-reject rows from the snapshot the reject stored; the source club decides again.
export const reopenClearance = (clearanceId: string, body: unknown) =>
  request<PlayerClearance>(`/admin/clearances/${clearanceId}/reopen`, { method: 'POST', body });
// Union "Send reminder" to a pending clearance's source chair (email + WhatsApp). 409 when it
// was already reminded today (manually or by the daily cron) or is no longer pending; 422 when
// the source club is not on the system. `reminded: false` ⇒ nothing was delivered (no usable
// chair contact, or every channel failed); the day's claim was released, so a retry may follow.
export const remindClearance = (clearanceId: string, fromClubId: string) =>
  request<{ results: SendResult[]; reminded: boolean }>(
    `/admin/clearances/${encodeURIComponent(clearanceId)}/remind`,
    { method: 'POST', body: { fromClubId } },
  );
// Union reallocation of a directory-sourced clearance to a real club that has since
// registered: body { fromClubId, newFromClubId, version? }. The clearance moves into the
// target club's queue for its rep to action via the normal flow.
export const reassignClearance = (clearanceId: string, body: unknown) =>
  request<PlayerClearance>(`/admin/clearances/${clearanceId}/reassign`, { method: 'POST', body });

// ── Insights ──
// Anonymised player demographics (age/gender/race buckets + per-league split) —
// aggregate counts only, no player rows cross the wire.
export const getDemographics = () => request<DemographicsResponse>('/admin/insights/demographics');

// ── Registration reviews (off-system alerts) ──
// Admin: every review in the tenant (off-system alerts to acknowledge).
export const getAllRegistrationReviews = () =>
  request<RegistrationReview[]>('/admin/registration-reviews');
// Admin acknowledges an off-system alert: body { destClubId, version? }.
export const ackRegistrationReview = (reviewId: string, body: unknown) =>
  request<RegistrationReview>(`/admin/registration-reviews/${reviewId}/ack`, {
    method: 'POST',
    body,
  });

// ── Series ──
export const getSeriesList = () => request<Series[]>('/series');
export const createSeries = (series: unknown) =>
  request<Series>('/series', { method: 'POST', body: series });
export const patchSeries = (id: string, patch: unknown) =>
  request<Series>(`/series/${id}`, { method: 'PATCH', body: patch });
export const deleteSeriesReq = (id: string) => request(`/series/${id}`, { method: 'DELETE' });
// Admin-only pre-check: ask the server which of these candidate fixtures would clash if
// saved onto this series (ADR 0011 addendum). `introduced` is exactly what the save gate
// would refuse on a released series, so the editor's hints can never disagree with the
// gate; `clashes` includes pre-existing clashes the candidate merely keeps. Results are
// aligned by index with `candidates`. Pure read — no write, no version check.
export const checkSeriesClashes = (id: string, candidates: unknown[]) =>
  request<{ results: Array<{ clashes: Clash[]; introduced: Clash[] }> }>(
    `/series/${id}/clash-check`,
    { method: 'POST', body: { candidates } },
  );
// ── Fixture postponements (ADR 0015) ──
// A chair asks to move a released fixture; the other club counters / accepts / declines; an
// accepted date applies to the fixture immediately. 409 codes the UI branches on (ApiError.code):
// postponement_exists, fixture_cancelled, fixture_past, version_conflict, not_your_turn,
// postponement_closed, fixture_changed, venue_clash (details: clashes + teamBusy),
// fixture_live_in_medicoach (accept / override: retry with confirmLive once the user agrees).
export interface ClubPostponements {
  /** This club is the OPPOSING side (asked to agree). */
  inbound: PostponementRequest[];
  /** This club opened the request. */
  outbound: PostponementRequest[];
}
export const getPostponements = (clubId: string) =>
  request<ClubPostponements>(`/clubs/${clubId}/postponements`);
export const createPostponement = (
  clubId: string,
  body: {
    seriesId: string;
    fixtureId: string;
    proposedDate: string;
    proposedTime?: string;
    reason?: string;
  },
) => request<PostponementRequest>(`/clubs/${clubId}/postponements`, { method: 'POST', body });
export const counterPostponement = (
  clubId: string,
  reqId: string,
  body: { proposedDate: string; proposedTime?: string; note?: string; version?: number },
) =>
  request<PostponementRequest>(`/clubs/${clubId}/postponements/${reqId}/counter`, {
    method: 'POST',
    body,
  });
// `confirmLive`: go ahead although medicoach is scoring the game right now (the first try
// answers 409 `fixture_live_in_medicoach` instead).
export const acceptPostponement = (
  clubId: string,
  reqId: string,
  version?: number,
  confirmLive?: boolean,
) =>
  request<PostponementRequest>(`/clubs/${clubId}/postponements/${reqId}/accept`, {
    method: 'POST',
    body: { version, ...(confirmLive ? { confirmLive } : {}) },
  });
export const withdrawPostponement = (clubId: string, reqId: string, version?: number) =>
  request<PostponementRequest>(`/clubs/${clubId}/postponements/${reqId}/withdraw`, {
    method: 'POST',
    body: { version },
  });
export const declinePostponement = (
  clubId: string,
  reqId: string,
  body: { declineReason?: string; version?: number },
) =>
  request<PostponementRequest>(`/clubs/${clubId}/postponements/${reqId}/decline`, {
    method: 'POST',
    body,
  });
export const acknowledgePostponement = (clubId: string, reqId: string, version?: number) =>
  request<PostponementRequest>(`/clubs/${clubId}/postponements/${reqId}/acknowledge`, {
    method: 'POST',
    body: { version },
  });
/** Coarse, rep-safe busy signals for a candidate move — never the clashing fixture itself. */
export interface ClashHint {
  groundBusy: boolean;
  homeTeamBusy: boolean;
  awayTeamBusy: boolean;
}
export const getClashHints = (
  clubId: string,
  candidates: Array<{ seriesId: string; fixtureId: string; date: string; time?: string }>,
) =>
  request<{ results: ClashHint[] }>(`/clubs/${clubId}/clash-hints`, {
    method: 'POST',
    body: { candidates },
  });
// Admin (union office): every request in the tenant, newest first, optionally status-filtered.
export const getAllPostponements = (status?: PostponementRequest['status']) =>
  request<PostponementRequest[]>('/admin/postponements', { query: { status } });
// Admin ruling: set the final date (+ optional time / venue). A clash 409 carries
// details.clashes (full Clash[]) for ClashPanel.
export const overridePostponement = (
  reqId: string,
  body: {
    date: string;
    time?: string;
    venueId?: string;
    venueName?: string;
    note?: string;
    version?: number;
    /** Go ahead although medicoach is scoring the game right now. */
    confirmLive?: boolean;
  },
) =>
  request<PostponementRequest>(`/admin/postponements/${reqId}/override`, {
    method: 'POST',
    body,
  });

export const duplicateSeriesReq = (id: string) =>
  request<Series>(`/series/${id}/duplicate`, { method: 'POST' });

// ── Season runs (ADR 0008) ──
// A run orchestrates one competition's stages for a season; its fixtures live on the
// Series each stage-group materialises into. Deleting a run leaves those series alone.
export const getSeasonRuns = () => request<SeasonRun[]>('/season-runs');
export const createSeasonRun = (run: unknown) =>
  request<SeasonRun>('/season-runs', { method: 'POST', body: run });
export const patchSeasonRun = (id: string, patch: unknown) =>
  request<SeasonRun>(`/season-runs/${id}`, { method: 'PATCH', body: patch });
export const deleteSeasonRunReq = (id: string) =>
  request(`/season-runs/${id}`, { method: 'DELETE' });
export const getSeasonRun = (id: string) => request<SeasonRun>(`/season-runs/${id}`);
// Adopt the structure the run's league is set up on now (`rebaseTargetFor`) — the one
// audited exception to snapshot immutability. The server reads the structure itself; the
// body only names the structure and version the admin reviewed and the run version they
// read, so any of them moving underneath 409s. `warnings` appears only when non-empty (a
// `derivedFrom.fromStage` that no longer resolves).
export const rebaseSeasonRun = (
  id: string,
  body: {
    structureId: string;
    structureVersion: number;
    version: number;
    /** Medicoach sync: consent to orphan the synced fixtures of released series. */
    allowResync?: true;
  },
) =>
  request<SeasonRun & { warnings?: string[]; orphanedRefs?: string[] }>(
    `/season-runs/${id}/rebase`,
    {
      method: 'POST',
      body,
    },
  );
/**
 * Generate one stage of a season run ON THE SERVER (ADR 0014): it materialises the stage
 * with the shared engine and writes one series per group through the same gates as
 * `POST`/`PATCH /series`, then records the series on the run. `version` is the run version
 * the caller read. Overwriting a released series needs `confirmReleasedOverwrite: true`;
 * without it the server answers 409 `released_overwrite`, surfaced here as
 * `ReleasedOverwriteError` naming the series. A clash-gate refusal stays an `ApiError`
 * with `code: 'venue_clash'` and the clashes on `details`.
 */
export interface GenerateStageRequest {
  version: number;
  confirmReleasedOverwrite?: true;
  /** Medicoach sync: consent to orphan the synced refs of released series (operator call). */
  allowResync?: true;
}
export interface GenerateStageResponse {
  run: SeasonRun;
  series: Series[];
  /** Caveats on a generate that still succeeded, e.g. a pool pairing drawn as a seeded bracket. */
  warnings?: string[];
  /** With `allowResync`: the medicoach fixture refs this regenerate orphaned. */
  orphanedRefs?: string[];
}
/** The generate would replace released series and the caller did not confirm it. */
export class ReleasedOverwriteError extends ApiError {
  seriesIds: string[];
  constructor(err: ApiError) {
    super(err.status, err.message, err.code, err.details);
    this.name = 'ReleasedOverwriteError';
    const ids = err.details?.seriesIds;
    this.seriesIds = Array.isArray(ids)
      ? ids.filter((x): x is string => typeof x === 'string')
      : [];
  }
}
export const generateStage = (runId: string, specId: string, body: GenerateStageRequest) =>
  request<GenerateStageResponse>(`/season-runs/${runId}/stages/${specId}/generate`, {
    method: 'POST',
    body,
  }).catch((err) => {
    if (err instanceof ApiError && err.status === 409 && err.code === 'released_overwrite')
      throw new ReleasedOverwriteError(err);
    throw err;
  });

// ── Umpires ──
// Admins get the full registry (contacts included); club members get id + name only.
export const getUmpires = () => request<Umpire[]>('/umpires');
export const createUmpire = (body: Partial<Umpire>) =>
  request<Umpire>('/umpires', { method: 'POST', body });
export const patchUmpire = (id: string, body: Partial<Umpire>) =>
  request<Umpire>(`/umpires/${encodeURIComponent(id)}`, { method: 'PATCH', body });
export const mergeUmpire = (id: string, targetId: string) =>
  request<{ target: Umpire; source: Umpire; repointed: number }>(
    `/umpires/${encodeURIComponent(id)}/merge`,
    { method: 'POST', body: { targetId } },
  );
// ── Upload appointments (admin) ── the CLI's parser/matcher behind a preview → confirm pair.
export interface AppointmentPreviewRow {
  sheetRow: number;
  section: string;
  date: string;
  time?: string;
  home: string;
  away: string;
  venue: string;
  umpires: string[];
  referee?: string;
}
export interface AppointmentPreview {
  sheet: string;
  problems: string[];
  summary: {
    rows: number;
    matched: number;
    notMatched: number;
    new: number;
    changed: number;
    unchanged: number;
    skipped: number;
    toCreate: number;
    doubleBookings: number;
  };
  rows: Array<
    AppointmentPreviewRow & {
      seriesId: string;
      seriesName: string;
      fixtureId: string;
      fixture: { date: string; time?: string };
      action: 'new' | 'changed' | 'unchanged' | 'skipped';
      appointed?: string[];
      previous?: string[];
      skipReason?: string;
      differences: Array<{ field: 'time' | 'venue'; sheet: string; fixture: string }>;
      tieBroken: boolean;
    }
  >;
  unmatched: Array<
    AppointmentPreviewRow & {
      kind: 'unknown-team' | 'no-fixture' | 'ambiguous' | 'duplicate';
      reason: string;
    }
  >;
  unknownUmpires: string[];
  toCreate: Array<{ id: string; displayName: string }>;
  doubleBookings: Array<{
    umpireId: string;
    date: string;
    a: { venue: string; time?: string };
    b: { venue: string; time?: string };
  }>;
  planHash: string;
}
export const previewUmpireAppointments = async (file: File, createUmpires: boolean) =>
  request<AppointmentPreview>('/umpires/appointments/preview', {
    method: 'POST',
    body: { filename: file.name, dataBase64: await fileToBase64(file), createUmpires },
  });
/** 409 `plan_changed` carries the fresh preview on `details.preview`. */
export const confirmUmpireAppointments = async (
  file: File,
  createUmpires: boolean,
  planHash: string,
) =>
  request<{ written: number; created: number }>('/umpires/appointments/confirm', {
    method: 'POST',
    body: { filename: file.name, dataBase64: await fileToBase64(file), createUmpires, planHash },
  });

// A fixture's umpires (max two). Stored apart from the series, so it never bumps the
// series version, withdraws approval or runs the clash gate. `[]` clears the fixture.
export const putFixtureOfficials = (seriesId: string, fixtureId: string, umpireIds: string[]) =>
  request<FixtureOfficials & { seriesId: string; fixtureId: string }>(
    `/series/${encodeURIComponent(seriesId)}/fixtures/${encodeURIComponent(fixtureId)}/officials`,
    { method: 'PUT', body: { umpires: umpireIds.map((umpireId) => ({ umpireId })) } },
  );

// A fixture's scorers (scorer + backup, max two). Same officials item as the umpires, but
// only the `scorers` part is sent, so the umpires (and any referee) are kept as stored.
export const putFixtureScorers = (seriesId: string, fixtureId: string, scorerIds: string[]) =>
  request<FixtureOfficials & { seriesId: string; fixtureId: string }>(
    `/series/${encodeURIComponent(seriesId)}/fixtures/${encodeURIComponent(fixtureId)}/officials`,
    { method: 'PUT', body: { scorers: scorerIds.map((scorerId) => ({ scorerId })) } },
  );

// ── Scorer register (admin) ──
export const getScorers = () => request<Scorer[]>('/scorers');
export const createScorer = (body: Partial<Scorer>) =>
  request<Scorer>('/scorers', { method: 'POST', body });
export const patchScorer = (id: string, body: Partial<Scorer>) =>
  request<Scorer>(`/scorers/${encodeURIComponent(id)}`, { method: 'PATCH', body });
export const mergeScorer = (id: string, targetId: string) =>
  request<{ target: Scorer; source: Scorer; repointed: number }>(
    `/scorers/${encodeURIComponent(id)}/merge`,
    { method: 'POST', body: { targetId } },
  );

// ── Officials: erase + self-registration (docs/api/officials.md) ──
export type OfficialRole = 'umpire' | 'scorer';
const officialPath = (role: OfficialRole, id: string, suffix = '') =>
  `/${role === 'umpire' ? 'umpires' : 'scorers'}/${encodeURIComponent(id)}${suffix}`;
export interface PossibleMatch {
  id: string;
  displayName: string;
  reason: 'phone' | 'name' | 'surname-initial';
}
/** Admin list rows: erased stubs are flagged; pending rows carry ranked merge candidates. */
/** Another pending registration of the same role with the same cell number. */
export interface PendingDuplicate {
  id: string;
  displayName: string;
  submittedAt?: string;
}
export type OfficialListExtras = {
  erased?: true;
  possibleMatches?: PossibleMatch[];
  pendingDuplicates?: PendingDuplicate[];
};
export interface OfficialVacatedFixture {
  seriesId: string;
  fixtureId: string;
  date?: string;
  label: string;
}
export const getOfficialErasePreview = (role: OfficialRole, id: string) =>
  request<{
    vacated: OfficialVacatedFixture[];
    counts: { today: number; upcoming: number; played: number };
  }>(officialPath(role, id, '/erase-preview'));
/** Erase (or, for an unreferenced pending record, Reject = hard delete). */
export const eraseOfficial = (role: OfficialRole, id: string) =>
  request<{ erased: string[]; hardDeleted: boolean; vacated: OfficialVacatedFixture[] }>(
    officialPath(role, id),
    { method: 'DELETE' },
  );
/**
 * `submittedAt` is the pending record's as the admin saw it; a change to the record since answers 409
 * `registration_changed` and nothing is written.
 */
export const approveOfficial = <T = Umpire | Scorer>(
  role: OfficialRole,
  id: string,
  submittedAt: string,
) => request<T>(officialPath(role, id, '/approve'), { method: 'POST', body: { submittedAt } });
export type ContactChoice = Partial<Record<'phone' | 'email', 'source' | 'target'>>;
/**
 * Merge a PENDING record into an active one. 409 `contact_choice_required` carries
 * `details.conflicts: [{field, source, target}]`; 409 `registration_changed` means the
 * registrant resubmitted since `submittedAt`; an umpire target can also answer 409
 * `umpire_alias_taken` (`umpireId`, `displayName`).
 */
export const mergePendingOfficial = <T = Umpire | Scorer>(
  role: OfficialRole,
  id: string,
  targetId: string,
  submittedAt: string,
  contact?: ContactChoice,
) =>
  request<{ target: T; previous: { phone: string | null; email: string | null }; repointed: 0 }>(
    officialPath(role, id, '/merge'),
    { method: 'POST', body: { targetId, submittedAt, ...(contact ? { contact } : {}) } },
  );
/** Whether the role has a link, since when and until when. Never the URL: copy it at click time. */
export const getOfficialSignupLink = (role: OfficialRole) =>
  request<{ active: boolean; createdAt?: string; expiresAt?: string }>(
    `/admin/official-signup-link/${role}`,
  );
/** The role's live link, fetched when the admin copies it (audited as a link copy). */
export const copyOfficialSignupLink = (role: OfficialRole) =>
  request<{ url: string; createdAt: string; expiresAt?: string }>(
    `/admin/official-signup-link/${role}/copy`,
    { method: 'POST' },
  );
export const createOfficialSignupLink = (role: OfficialRole) =>
  request<{ url: string; createdAt: string; expiresAt?: string }>(
    `/admin/official-signup-link/${role}`,
    {
      method: 'POST',
    },
  );
export const revokeOfficialSignupLink = (role: OfficialRole) =>
  request<{ ok: true }>(`/admin/official-signup-link/${role}`, { method: 'DELETE' });
export const getOfficialSignup = (token: string) =>
  request<{ role: OfficialRole; tenantName: string }>('/official-signup', {
    auth: false,
    query: { t: token },
  });
export interface OfficialSignupBody {
  firstNames: string;
  surname: string;
  phone: string;
  email?: string;
  consent: true;
  /** Scorers only. */
  idNumber?: string;
  emergencyPhone?: string;
  address?: string;
}
// The token travels in the body, not the URL (security plan Task 1.2); `turnstileToken` is the
// bot-check answer (absent when the deployment has no Turnstile site key).
export const submitOfficialSignup = (
  token: string,
  body: OfficialSignupBody,
  turnstileToken?: string,
) =>
  request<{ ok: true }>('/official-signup', {
    method: 'POST',
    auth: false,
    body: { ...body, token, ...(turnstileToken ? { turnstileToken } : {}) },
  });

// ── Result confirmation (the office's "checked and validated") ──
// `recordedAt` is the result the admin looked at: a newer one from medicoach answers 409
// `result_changed` (with the current result in the error details).
export const confirmResult = (
  seriesId: string,
  fixtureId: string,
  recordedAt: string,
  note?: string,
) =>
  request<{ confirmedAt: string; confirmedBy: string; confirmedByLabel: string }>(
    `/series/${encodeURIComponent(seriesId)}/fixtures/${encodeURIComponent(fixtureId)}/result/confirm`,
    { method: 'POST', body: { recordedAt, ...(note ? { note } : {}) } },
  );
export const unconfirmResult = (seriesId: string, fixtureId: string) =>
  request<{ ok: true }>(
    `/series/${encodeURIComponent(seriesId)}/fixtures/${encodeURIComponent(fixtureId)}/result/confirm`,
    { method: 'DELETE' },
  );

// ── Result correction (contract §9) ── the office corrects a recent result with medicoach's
// summary scorecard. GET: medicoach's prefill; POST: the confirmed card (medicoach's refusals
// pass through as ApiError with their code: CRICKET_SUMMARY_UNBALANCED carries `reconcile`,
// CRICKET_SUMMARY_INVALID `problems`, CRICKET_SUMMARY_REV_CONFLICT `rev`/`liveRev`).
const correctionPath = (seriesId: string, fixtureId: string) =>
  `/series/${encodeURIComponent(seriesId)}/fixtures/${encodeURIComponent(fixtureId)}/result/correction`;
/** The fixture's stored result, narrowly (null when none): what a correction's poll reads. */
export const getFixtureResultStamp = (seriesId: string, fixtureId: string) =>
  request<{ recordedAt: string; summary: string | null } | null>(
    `/series/${encodeURIComponent(seriesId)}/fixtures/${encodeURIComponent(fixtureId)}/result`,
  );
export const getResultCorrection = (seriesId: string, fixtureId: string) =>
  request<ResultCorrectionPrefill>(correctionPath(seriesId, fixtureId));
export const submitResultCorrection = (
  seriesId: string,
  fixtureId: string,
  body: ResultCorrectionSubmitBody,
) =>
  request<ResultCorrectionResponse>(correctionPath(seriesId, fixtureId), {
    method: 'POST',
    body,
  });

// ── Leagues & tournaments (ADR 0022) ── generated server-side; drafts via the series path.
export type CompetitionSpecBody = Omit<CompetitionSpec, 'id'> & { id?: string };
export interface CompetitionPreview {
  id: string;
  series: Series[];
  summary: { rounds: number; fixtures: number; firstDate: string; lastDate: string };
  warnings: string[];
  /** Ground double-bookings against what is already scheduled (release refuses them). */
  clashes: string[];
}
export const previewCompetition = (body: CompetitionSpecBody) =>
  request<CompetitionPreview>('/competitions/preview', { method: 'POST', body });
export const createCompetition = (body: CompetitionSpecBody) =>
  request<CompetitionPreview>('/competitions', { method: 'POST', body });
export const regenerateCompetition = (id: string, body: CompetitionSpecBody) =>
  request<CompetitionPreview>(`/competitions/${encodeURIComponent(id)}/regenerate`, {
    method: 'POST',
    body,
  });
export const patchCompetition = (
  id: string,
  /** `points: null` drops the competition's own points: its tables follow the league's again. */
  body: { name?: string; points?: CompetitionSpec['points'] | null },
) =>
  request<{ id: string; series: Series[] }>(`/competitions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
  });
export const deleteCompetition = (id: string) =>
  request<{ ok: true; deleted: string[] }>(`/competitions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
export const advanceCompetition = (id: string, allowIncomplete = false) =>
  request<{ filled: number; waiting: string[] }>(
    `/competitions/${encodeURIComponent(id)}/advance`,
    { method: 'POST', body: { allowIncomplete } },
  );

// Appointment-notice status per official for one series (admin only; badges in the editor).
export interface OfficialsNotifyStatusRow {
  fixtureId: string;
  role: 'umpire' | 'referee' | 'scorer';
  /** The registry id for the role: an umpire id for umpire/referee, a scorer id for scorer. */
  umpireId: string;
  status: 'queued' | 'completed' | 'exhausted';
  attempts: number;
  /** Completed WITHOUT a send: 'backfill' (pre-feature) or 'expired' (match already played). */
  reason?: 'backfill' | 'expired';
  completedAt?: string;
}
export const getOfficialsNotifyStatus = (seriesId: string) =>
  request<{ rows: OfficialsNotifyStatusRow[] }>(
    `/series/${encodeURIComponent(seriesId)}/officials/notify-status`,
  );

// ── Medicoach sync (ADR 0016) ── admin only; visible when `features.medicoachSync` is on.
export interface MedicoachSyncSchedule {
  scheduledTime: string | null;
  timeTbc: boolean;
  dateTbc: boolean;
  venue: string | null;
  postponed: boolean;
  cancelled: boolean;
  changedAt: string;
}
export interface MedicoachSyncConflict {
  ref: string;
  seriesId: string;
  fixtureId: string;
  seriesName?: string;
  matchLine?: string;
  current: { date?: string; time?: string; venue?: string; status?: string; dateTbc?: boolean };
  proposed: MedicoachSyncSchedule;
  proposedText: string;
  /** `proposed` in the same parts as `current`, for the side-by-side view. */
  proposedParts?: MedicoachSchedulePartsView;
  fields: string[];
  reason: 'venue-unresolved' | 'clash';
  detail: string[];
  detectedAt: string;
  notifiedAt?: string;
}
export interface MedicoachSyncLog {
  id: string;
  at: string;
  trigger: 'cron' | 'manual' | 'write' | 'cli';
  kind?: 'pull' | 'push' | 'new-fixtures' | 'player-push';
  /** Refs of fixtures added in smart club that medicoach does not have (`new-fixtures`). */
  newFixtureRefs?: string[];
  outcome: 'ok' | 'error';
  pages: number;
  fixtures: number;
  counts: Record<string, number | undefined>;
  push?: Record<string, number>;
  /** Player push outcome counts (`player-push` rows, ADR 0019). */
  playerPush?: Record<string, number>;
  /** Technical failure text (shown under "Details"). */
  error?: string;
  /** The failure in plain language. */
  message?: string;
}
/** The schedule parts the conflict inbox compares (same shape on both sides). */
export interface MedicoachSchedulePartsView {
  date?: string;
  time?: string;
  venue?: string;
  status?: string;
  dateTbc?: boolean;
}
export interface MedicoachSyncStatus {
  enabled: boolean;
  dryRun?: boolean;
  cursor?: { cursor: string; updatedAt?: string } | null;
  /** When the sync last worked / last failed (a quiet run leaves no log row). */
  health?: {
    lastAttemptAt?: string;
    lastSuccessAt?: string;
    lastErrorAt?: string;
    lastError?: string;
    lastErrorText?: string;
  } | null;
  logs?: MedicoachSyncLog[];
  outbox?: {
    count: number;
    /** Kept back while the series withholds venue/time from clubs; sent once revealed. */
    held?: Array<{
      ref: string;
      seriesId: string;
      fixtureId: string;
      enqueuedAt: string;
      proposed: string;
    }>;
    failures: Array<{
      ref: string;
      seriesId: string;
      fixtureId: string;
      attempts: number;
      /** Failed 5+ pushes: still retried, but the page offers Retry and Drop. */
      stuck?: boolean;
      lastError: string | null;
      lastErrorText?: string;
      lastAttemptAt: string | null;
      enqueuedAt: string;
      proposed: string;
    }>;
  };
  conflicts?: MedicoachSyncConflict[];
  pendingReports?: number;
  /** Captain's-report notices that failed on every channel and are waiting on a retry. */
  noticesFailed?: number;
  /** The player sync (ADR 0019) — counts only. */
  players?: MedicoachPlayerSyncStatus;
  /** What needs an admin: held schedule changes, player reviews, players waiting for a team. */
  attention?: {
    conflicts: number;
    playerReviews: number;
    playersParked: number;
    /** Parked for an operator (sync key / ref alias refusal); absent from older APIs. */
    playersBlocked?: number;
    total: number;
  };
}
export type MedicoachPlayerSyncStatus =
  | { enabled: false }
  | {
      enabled: true;
      /** People waiting to be sent (not parked). */
      pending: number;
      /** Of those, re-queued by an admin (retry / a review decision) and not sent yet. */
      queued?: number;
      /** Waiting on a team medicoach doesn't have yet (bundle top-up), not resent every run. */
      parked: number;
      /** Failed 5+ pushes; still retried every run. */
      stuck: number;
      /** Held for an admin decision. */
      reviews: number;
      /** Never sent to medicoach at their request (e.g. deleted their Match Centre account). */
      optedOut?: number;
      /** The medicoach team refs parked players need (no personal data). */
      missingTeamRefs: string[];
      lastError?: string;
      lastErrorText?: string;
      /**
       * Parked until an operator acts: medicoach refused this union's sync key for their
       * change, or refused the player's v2 ref alias. Not resent by themselves.
       */
      blocked?: number;
      blockedError?: string;
      blockedErrorText?: string;
    };
/**
 * Read-time detail about one smart-club registration on a review card. Never the full ID:
 * the last four characters, and whether an SA ID passes its checksum (null for passports).
 */
export interface MedicoachReviewIdentity {
  idLast4: string | null;
  idValid: boolean | null;
  registeredAt: string | null;
  /** Keyed by an older scheme (an email-era registration), not by the ID number. */
  legacyKey: boolean;
}
/** One held player (PERSONAL DATA — admin only). */
export interface MedicoachPlayerReview {
  naturalKey: string;
  reason: 'medicoach-needs-review' | 'smartclub-possible-duplicate';
  message?: string;
  detectedAt: string;
  playerName: string;
  dob: string | null;
  clubName: string | null;
  /** The held registration itself (absent from older API builds). */
  subject?: MedicoachReviewIdentity;
  candidates: Array<
    {
      playerId?: string;
      name: string;
      dob: string | null;
      institutionName: string | null;
    } & Partial<MedicoachReviewIdentity> & {
        /** Same ID number as the held player once spaces and dashes are ignored. */
        sameIdIgnoringSpaces?: boolean;
        /** Fields that differ from the held player: `name`, `dob`, `club`, `id` (`id-spacing` when
         *  the IDs differ only in spaces/dashes — not counted as `id`). */
        diff?: string[];
      }
  >;
}
/** A person never sent to medicoach at their request (PERSONAL DATA — admin only). */
export interface MedicoachPlayerOptOut {
  name: string | null;
  club: string | null;
  reason: 'medicoach-account-deleted' | 'other';
  note: string | null;
  by: string;
  at: string;
}
/**
 * A person whose ref alias medicoach refused (contract §11.2) — PERSONAL DATA, admin only.
 * `own-row` can be sent with the v2 ref only (`canSendV2Only`); `conflict` / `ref-not-v1` need
 * a medicoach operator.
 */
export interface MedicoachPlayerAliasRefused {
  naturalKey: string;
  name: string | null;
  club: string | null;
  op: 'erase' | 'change';
  reason: 'own-row' | 'conflict' | 'ref-not-v1';
  canSendV2Only: boolean;
  parkedAt: string | null;
  /** A newer change arrived while held; it goes out once released. Absent from older APIs. */
  newerChangeWaiting?: boolean;
}
export type MedicoachPlayerResolution =
  | { action: 'link'; medicoachPlayerId: string }
  | { action: 'create'; acknowledgedCandidates: string[] }
  | { action: 'distinct' }
  | { action: 'dismiss' };
export const getMedicoachSyncStatus = () =>
  request<MedicoachSyncStatus>('/integrations/medicoach/status');

/** One innings as medicoach's live scoring holds it. */
export interface LiveInnings {
  number: number;
  battingSide: 'home' | 'away' | null;
  runs: number;
  wickets: number;
  /** Cricket overs, e.g. "12.4". */
  overs: string;
  startedAt: string | null;
  endedAt: string | null;
}
/** A long gap between two balls of one innings, ending on the ball `over`. */
export interface LiveGap {
  innings: number;
  over: string;
  at: string;
  gapSec: number;
  /** A break the scorer recorded inside the gap; null = unexplained. */
  reason: 'drinks' | 'interruption' | null;
}
/** A fixture's live-scoring state in medicoach (contract v1 `/integrations/smartclub/live`). */
export interface LiveMatch {
  ref: string;
  status: 'not_started' | 'in_progress' | 'innings_break' | 'completed' | 'abandoned';
  startedAt: string | null;
  endedAt: string | null;
  lastInputAt: string | null;
  oversPerSide: number | null;
  innings: LiveInnings[];
  deliveries: number;
  medianGapSec: number | null;
  longGaps: LiveGap[];
  /** Times the scorer undid a ball; null when the scoring app doesn't report it. */
  undoCount: number | null;
  /**
   * true: an exact count stamped by the scoring app; false: medicoach's server-side estimate
   * (shown as "~N"); null/absent when undoCount is null.
   */
  undoCountExact?: boolean | null;
  /** The scorer's recorded reason for an abandonment (≤ 200 chars); null/absent otherwise. */
  abandonReason?: string | null;
  /** Why the overs were shortened; null/absent when never changed or no reason was recorded. */
  oversChangeReason?: 'rain' | 'agreed' | 'correction' | null;
  /** Each side's players, checked against the club rosters. */
  players: MonitorPlayer[];
  medicoachMatchUrl: string | null;
}
/** What the club roster says about a player who appeared in a live match. */
export type PlayerCheck =
  | 'registered'
  | 'name-match'
  | 'not-active'
  | 'other-club'
  | 'unregistered'
  | 'unchecked';
export interface MonitorPlayer {
  side: 'home' | 'away';
  name: string;
  /** Added by the scorer with "add player" during the match (not on the team sheet). */
  addedDuringMatch: boolean;
  addedAt: string | null;
  check: PlayerCheck;
  otherClub?: string;
}
/** A smart club fixture on the monitored day, joined to its medicoach live state. */
export interface MonitorMatch {
  ref: string;
  seriesId: string;
  seriesName: string;
  fixtureId: string;
  home: string;
  away: string;
  homeClubId?: string;
  awayClubId?: string;
  venue?: string;
  date: string;
  time?: string;
  fixtureStatus: 'scheduled' | 'postponed' | 'cancelled' | 'completed';
  /** medicoach has no match for this fixture yet (it awaits an operator carry). */
  notInMedicoach?: boolean;
  /** The result smart club holds; `manual` when an administrator set or overrode it. */
  result?: { summary: string; manual: boolean };
  /** null: medicoach has no live match for this fixture (or wasn't reached). */
  live: LiveMatch | null;
}
export interface MatchMonitorResponse {
  date: string;
  generatedAt: string;
  dryRun: boolean;
  /** False when medicoach couldn't be reached; `error` says why in plain language. */
  reachable: boolean;
  error?: string;
  /** The technical failure text, for the page's "Details". */
  technical?: string;
  matches: MonitorMatch[];
  /** Live matches medicoach reported for refs smart club has no fixture for on this day. */
  unmatched: number;
  /** Live matches medicoach sent that failed the contract and were left out. */
  parseFailures?: number;
}
export const getMatchMonitor = (date: string) =>
  request<MatchMonitorResponse>(`/integrations/medicoach/live?date=${encodeURIComponent(date)}`);
/**
 * Run the Medicoach sync now. `window` (the Results posts page's weekend) makes the scorecard
 * sweep fetch that weekend's cards first; without it the body is empty, as before.
 */
export const medicoachSyncNow = (weekend?: { from: string; to: string }) =>
  request<{
    status: string;
    counts?: Record<string, number>;
    /** The player push: "Sync now" sends a first slice; `deferred` wait for the next sync. */
    playerPush?: { status: string; deferred?: number; counts?: Record<string, number> };
    /** Set before 20:00 SAST when captain's reports were queued instead of sent. */
    reportsMessage?: string;
  }>('/integrations/medicoach/sync-now', {
    method: 'POST',
    ...(weekend ? { body: { from: weekend.from, to: weekend.to } } : {}),
    timeoutMs: SYNC_NOW_TIMEOUT_MS,
  });
export const applyMedicoachConflict = (ref: string) =>
  request<{ status: string }>('/integrations/medicoach/conflicts/apply', {
    method: 'POST',
    body: { ref },
  });
export const discardMedicoachConflict = (ref: string) =>
  request<{ status: string }>('/integrations/medicoach/conflicts/discard', {
    method: 'POST',
    body: { ref },
  });
/** Retry a stuck outbox row now: `sent`, `failed` (with why), `held`, `queued` or `dry-run`. */
export const retryMedicoachOutbox = (ref: string) =>
  request<{ status: string; lastErrorText?: string }>('/integrations/medicoach/outbox/retry', {
    method: 'POST',
    body: { ref },
  });
/** Stop sending one smart-club change; medicoach keeps its version. */
export const dropMedicoachOutbox = (ref: string) =>
  request<{ status: string }>('/integrations/medicoach/outbox/drop', {
    method: 'POST',
    body: { ref },
  });

/**
 * What a review decision did: link/create/distinct are sent to medicoach at once — `sent`,
 * `queued` (goes out on the next sync) or `review` (medicoach needs another decision);
 * dismiss answers `dismissed`.
 */
export interface MedicoachResolveResult {
  status: 'sent' | 'queued' | 'review' | 'dismissed';
  sent?: number;
  queued?: number;
  review?: number;
}
export const getMedicoachPlayerReviews = () =>
  request<MedicoachPlayerReview[]>('/integrations/medicoach/player-reviews');
export const getMedicoachPlayerOptOuts = () =>
  request<MedicoachPlayerOptOut[]>('/integrations/medicoach/player-opt-outs');
export const resolveMedicoachPlayerReview = (
  naturalKey: string,
  resolution: MedicoachPlayerResolution,
) =>
  request<MedicoachResolveResult>(
    `/integrations/medicoach/player-reviews/${encodeURIComponent(naturalKey)}/resolve`,
    { method: 'POST', body: resolution },
  );
export const getMedicoachPlayersAliasRefused = () =>
  request<MedicoachPlayerAliasRefused[]>('/integrations/medicoach/players/alias-refused');
/** "Send with v2 ref only" for one own-row person (contract §11.2); sent at once if it can be. */
export const sendMedicoachPlayerV2Only = (naturalKey: string) =>
  request<MedicoachResolveResult>(
    `/integrations/medicoach/players/${encodeURIComponent(naturalKey)}/send-v2-only`,
    { method: 'POST' },
  );
/** Un-park / restart player rows so the next sync sends them again. */
export const retryMedicoachPlayers = (scope: 'parked' | 'stuck' | 'all') =>
  request<{ requeued: number }>('/integrations/medicoach/players/retry', {
    method: 'POST',
    body: { scope },
  });

// ── Captain's reports (ADR 0016) ──
// Club routes are own-club only. `submit: true` files the report (first submit wins → 409);
// without it the body is saved as a draft.
const reportPath = (id: string) => `/club/captains-reports/${encodeURIComponent(id)}`;
export const getClubCaptainsReports = (clubId: string) =>
  request<CaptainsReport[]>('/club/captains-reports', { query: { clubId } });
/** One report for the form: the view plus its match scorecard context (detail only). */
export const getClubCaptainsReport = (id: string) =>
  request<ClubCaptainsReportDetail>(reportPath(id));
export const putClubCaptainsReport = (
  id: string,
  body: CaptainsReportFields & { submit?: boolean },
) => request<CaptainsReport>(reportPath(id), { method: 'PUT', body });
export const createClubCaptainsReport = (
  body: CaptainsReportFields & { seriesId: string; fixtureId: string; clubId: string },
) => request<CaptainsReport>('/club/captains-reports', { method: 'POST', body });
export const getCaptainsReports = (query: { status?: string; from?: string; to?: string } = {}) =>
  request<CaptainsReport[]>('/captains-reports', { query });
/** The report's current fillable link, signed on demand (never cache it). 409 once void/submitted/expired. */
export const getCaptainsReportLink = (id: string) =>
  request<{ url: string }>(`/captains-reports/${encodeURIComponent(id)}/link`);
/** Clubs a report notice cannot reach (no chair email or cell) — sync tenants only. */
export const getCaptainsReportContactGaps = () =>
  request<{ enabled: boolean; clubs: Array<{ id: string; name: string }> }>(
    '/captains-reports/contact-gaps',
  );
/** Attribute a free-text umpire on a filed report to a registry umpire. */
export const attributeCaptainsReportUmpire = (
  id: string,
  index: number,
  body: { umpireId: string; action: 'registered' | 'linked' },
) =>
  request<CaptainsReport>(
    `/captains-reports/${encodeURIComponent(id)}/umpires/${index}/attribute`,
    { method: 'POST', body },
  );
/** "Send to captain": who the report can go to (names + opaque ids), and how many sends remain. */
export interface ForwardCandidates {
  candidates: Array<{ id: string; name: string }>;
  remaining: number;
}
export const getClubReportForwardCandidates = (id: string) =>
  request<ForwardCandidates>(`${reportPath(id)}/forward-candidates`);
export const forwardClubCaptainsReport = (id: string, candidateId: string) =>
  request<CaptainsReport>(`${reportPath(id)}/forward`, { method: 'POST', body: { candidateId } });
/** File a report for a match that is not in the fixture list (created submitted). */
export const createUnlistedCaptainsReport = (
  body: CaptainsReportFields & {
    clubId: string;
    opponentName: string;
    matchDate: string;
    competition: string;
    venue: string;
  },
) => request<CaptainsReport>('/club/captains-reports/unlisted', { method: 'POST', body });
// The public submit-once link: no auth, the token is the capability.
export const getLinkedCaptainsReport = (token: string) =>
  request<LinkedCaptainsReport>(`/captains-report-link/${encodeURIComponent(token)}`, {
    auth: false,
  });
export const putLinkedCaptainsReport = (
  token: string,
  body: CaptainsReportFields & { submit?: boolean },
) =>
  request<LinkedCaptainsReport>(`/captains-report-link/${encodeURIComponent(token)}`, {
    method: 'PUT',
    body,
    auth: false,
  });
/** The chair's link only: who the report can be sent on to. */
export const getLinkedForwardCandidates = (token: string) =>
  request<ForwardCandidates>(
    `/captains-report-link/${encodeURIComponent(token)}/forward-candidates`,
    { auth: false },
  );
export const forwardLinkedCaptainsReport = (token: string, candidateId: string) =>
  request<LinkedCaptainsReport>(`/captains-report-link/${encodeURIComponent(token)}/forward`, {
    method: 'POST',
    body: { candidateId },
    auth: false,
  });

// Pre-match captain squad links (/sq/<token>): no auth, the token is the capability. Unlike the
// captain's report a submitted squad stays editable until expiry; every PUT carries the
// `expectedModified` it rendered (409 to a stale tab).
const squadLinkPath = (token: string) => `/squad-link/${encodeURIComponent(token)}`;
export const getLinkedSquadRequest = (token: string) =>
  request<LinkedSquadRequest>(squadLinkPath(token), { auth: false });
export const putLinkedSquadRequest = (token: string, body: SquadSaveBody) =>
  request<LinkedSquadRequest>(squadLinkPath(token), { method: 'PUT', body, auth: false });
/** The chair's link only: who the squad link can be sent on to. */
export const getSquadForwardCandidates = (token: string) =>
  request<ForwardCandidates>(`${squadLinkPath(token)}/forward-candidates`, { auth: false });
export const forwardLinkedSquadRequest = (token: string, candidateId: string) =>
  request<LinkedSquadRequest>(`${squadLinkPath(token)}/forward`, {
    method: 'POST',
    body: { candidateId },
    auth: false,
  });
// Player document requests. The admin send + the indicator list are authed; the /d/<token>
// page's calls carry no auth (the token is the capability).
export const sendDocRequests = (body: {
  players: Array<{ clubId: string; naturalKey: string }>;
  docKey: string;
  idempotencyKey: string;
}) => request<{ results: DocRequestSendResult[] }>('/admin/doc-requests', { method: 'POST', body });
export const mintDocRequestCopyLink = (body: {
  clubId: string;
  naturalKey: string;
  docKey: string;
}) =>
  request<{ url: string; linkExpiresAt: string }>('/admin/doc-requests/link', {
    method: 'POST',
    body,
  });
export const getDocRequests = () => request<DocRequestSummary[]>('/admin/doc-requests');
const docLinkPath = (token: string) => `/doc-request-link/${encodeURIComponent(token)}`;
export const getLinkedDocRequest = (token: string) =>
  request<LinkedDocRequest>(docLinkPath(token), { auth: false });
// Token-scoped presigned POST for the requested document (no auth). Submit the file via
// uploadPresignedPost (S3 refuses one over the size cap or of another type), then complete with
// the objectKey; the server HEADs the stored object before it accepts it.
export const getDocRequestUploadUrl = (token: string, contentType: string) =>
  request<{ objectKey: string; contentType: string; post: PresignedPost }>(
    `${docLinkPath(token)}/upload-url`,
    { method: 'POST', body: { contentType }, auth: false },
  );
export const completeLinkedDocRequest = (token: string, objectKey: string) =>
  request<{ state: 'completed' }>(`${docLinkPath(token)}/complete`, {
    method: 'POST',
    body: { objectKey },
    auth: false,
  });
/** A club team's designated captains, one per competition it plays in (`teamId` = the club
 *  id or one of its `tm_` sides). */
export const getTeamCaptain = (clubId: string, teamId: string) =>
  request<TeamCaptainResponse>(
    `/clubs/${encodeURIComponent(clubId)}/teams/${encodeURIComponent(teamId)}/captain`,
  );
/** Who the team's captain can be (own players + veterans affiliates; opaque ids only). */
export const getCaptainCandidates = (clubId: string, teamId: string) =>
  request<CaptainCandidatesResponse>(
    `/clubs/${encodeURIComponent(clubId)}/teams/${encodeURIComponent(teamId)}/captain-candidates`,
  );
/** Set (`candidateId`) or clear (`null`) the team's designated captain in one competition. */
export const putTeamCaptain = (
  clubId: string,
  teamId: string,
  scope: string,
  candidateId: string | null,
) =>
  request<TeamCaptainPutResponse>(
    `/clubs/${encodeURIComponent(clubId)}/teams/${encodeURIComponent(teamId)}/captain`,
    { method: 'PUT', body: { scope, candidateId } },
  );
/**
 * Union office: one weekend's results posts (docs/api/result-posts.md) — built from the latest
 * synced data on every call, never cached. `from`/`to` are YYYY-MM-DD, at most 14 days apart.
 */
export const getResultPosts = (query: { from: string; to: string }) =>
  request<ResultPostsResponse>('/admin/result-posts', { query, timeoutMs: REQUEST_TIMEOUT_MS });
/** What changed since this weekend's latest download (docs/api/result-posts.md). */
export interface ResultPostsSinceDownload {
  downloadedAt: string;
  /** The latest downloader: their current display name when set, else their email. */
  by: { email?: string; name?: string };
  changes: PostChange[];
  affectedSlides: string[];
  signature: string;
  watchUntil: string;
  /** No longer watched (7 days after the weekend); still diffed. */
  final: boolean;
  /** An admin marked exactly these changes as handled. */
  handled: boolean;
}
/** One slide's shared edit. Absent fields are automatic (the engine's text, slide shown). */
export interface ResultPostsSlideEdit {
  hidden?: true;
  title?: string;
  highlight?: string;
}
/** The weekend's shared slide edits (docs/api/result-posts.md, "Shared slide edits"). */
export interface ResultPostsEdits {
  /** By stable slide id. Ids the current posts no longer have are kept; the page ignores them. */
  overrides: Record<string, ResultPostsSlideEdit>;
  updatedAt: string;
  /** The latest editor: their display name when set, else their email. */
  updatedBy: { name?: string; email?: string };
  /** Bumps on every write; send it back so a write over someone else's edit is refused. */
  rev: number;
}
export type ResultPostsResponse = WeekendPosts & {
  /** Null (or absent from an older API): this weekend was never downloaded. */
  sinceDownload?: ResultPostsSinceDownload | null;
  /** Null (or absent from an older API): nobody has edited this weekend's slides. */
  edits?: ResultPostsEdits | null;
};
/**
 * Change one slide's shared edit. `title`/`highlight` null or empty ⇒ back to automatic;
 * `hidden: false` ⇒ shown. 409 `rp-edit-conflict` (details.edits: the current edits) when `rev`
 * is not the stored one; 400 `rp-validation` for text that is too long.
 */
export const putResultPostsEdit = (
  body: {
    from: string;
    slideId: string;
    patch: { hidden?: boolean; title?: string | null; highlight?: string | null };
    rev?: number;
  },
  opts: { keepalive?: boolean } = {},
) =>
  request<ResultPostsEdits>('/admin/result-posts/edits', {
    method: 'PUT',
    body,
    keepalive: opts.keepalive,
  });
/** Record a download so later changes can be flagged. The server stores its own fingerprint. */
export const recordResultPostsDownload = (body: {
  from: string;
  to: string;
  fingerprint: PostsFingerprint;
}) =>
  request<{
    from: string;
    to: string;
    downloadedAt: string;
    watchUntil: string;
    final: boolean;
    fingerprintMatched: boolean;
  }>('/admin/result-posts/downloads', { method: 'POST', body });
/** One watched weekend with changes nobody has handled yet. */
export interface ResultPostsAlert {
  from: string;
  to: string;
  count: number;
  lines: string[];
  watchUntil: string;
}
/** Watched weekends with unhandled changes (reads stored items only; drives the nav dot). */
export const getResultPostsAlerts = () =>
  request<ResultPostsAlert[]>('/admin/result-posts/alerts', { timeoutMs: REQUEST_TIMEOUT_MS });
/** Mark the weekend's current changes as handled (clears the dot until something else changes). */
export const markResultPostsHandled = (from: string) =>
  request<{ from: string; handledSignature: string; count: number }>(
    '/admin/result-posts/handled',
    { method: 'POST', body: { from } },
  );
/** Union office: every squad request (names only, never keys or contacts). */
export const getSquadRequests = (query: { status?: string; from?: string; to?: string } = {}) =>
  request<SquadRequestView[]>('/admin/squad-requests', { query });
const adminSquadPath = (id: string) => `/admin/squad-requests/${encodeURIComponent(id)}`;
/** Re-send a PENDING request's notice on a fresh link (older links stop working). */
export const resendSquadRequest = (id: string) =>
  request<{ request: SquadRequestView; notice: string }>(`${adminSquadPath(id)}/resend`, {
    method: 'POST',
  });
/** A PENDING request's current link, signed on demand (never cache it; dies on the next Resend). */
export const getSquadRequestLink = (id: string) =>
  request<{ url: string }>(`${adminSquadPath(id)}/link`);
/** Void a request; a submitted squad is also withdrawn from medicoach. */
export const voidSquadRequest = (id: string) =>
  request<{ request: SquadRequestView; voidPushQueued: boolean }>(`${adminSquadPath(id)}/void`, {
    method: 'POST',
  });

/** Operator console: scorecard answers in captains reports across every tenant. */
export const listPlatformCaptainsReportScorecards = (
  days: number,
  status: ScorecardConsoleFilter,
  tenant?: string,
) =>
  request<ScorecardConsolePayload>('/platform/captains-report-scorecards', {
    query: { days, status, tenant: tenant || undefined },
  });

// ── Venues (ADR 0008 phase 2) ──
// The master ground list fixture allocation draws on. Admin-managed: ground availability
// changes week to week and the union office is who knows about it.
export const getVenues = () => request<Venue[]>('/venues');

// The tenant's own config for signed-in users. Carries the admin-only setup data that
// deliberately isn't on the unauthenticated GET /tenant — structures in particular.
export const getTenantConfig = () => request<TenantConfig>('/tenant/config');
export const putVenue = (id: string, venue: unknown) =>
  request<Venue>(`/venues/${id}`, { method: 'PUT', body: venue });
export const deleteVenueReq = (id: string) => request(`/venues/${id}`, { method: 'DELETE' });

// ── Users (admin) ──
// List every tenant user with role, club scope and sign-in status.
export const getUsers = () => request<TenantUser[]>('/admin/users');
/**
 * Provision an admin/rep for this tenant. The body carries { email, role, clubIds?, channels?,
 * link? } — channels selects email/WhatsApp sends and link is the tenant-origin login URL used
 * in the notification (and echoed back). Resolves to { sub, email, loginUrl, results? }.
 */
export const inviteUser = (body: unknown) =>
  request<{ sub: string; email: string; loginUrl: string; results?: SendResult[] }>(
    '/admin/users',
    { method: 'POST', body },
  );
export const patchUser = (sub: string, body: unknown) =>
  request(`/admin/users/${sub}`, { method: 'PATCH', body });
export const removeUser = (sub: string) => request(`/admin/users/${sub}`, { method: 'DELETE' });
export const resendInvite = (sub: string) =>
  request(`/admin/users/${sub}/resend`, { method: 'POST' });
// Correct a mistyped email for a not-yet-signed-in member, then re-send the invite.
// Resolves to { sub, email, status, results? } — results carries the auto-resend outcome.
export const changeUserEmail = (sub: string, email: string) =>
  request<{ sub: string; email: string; status: string; results?: SendResult[] }>(
    `/admin/users/${sub}/email`,
    { method: 'PATCH', body: { email } },
  );

// ── Audit trail (ADR 0023; docs/api/audit.md) ──
// Feed filters. `actor` is an actor key (a sub, or `link:…`) or an email; `type` a record
// type; `from` / `to` ISO dates (inclusive). `limit` bounds the rows READ, so a page can come
// back short or empty while a `cursor` remains — keep following it.
// `kind`: `change` hides views of personal information (read entries), `read` shows only them;
// omitted, both.
export interface AuditFeedQuery {
  from?: string;
  to?: string;
  actor?: string;
  type?: string;
  kind?: 'read' | 'change';
  cursor?: string;
  limit?: number;
}
const auditPath = (type: string, id: string) =>
  `${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
const auditEntryPath = (at: string, id: string) =>
  `${encodeURIComponent(at)}/${encodeURIComponent(id)}`;
type AuditPageQuery = Pick<AuditFeedQuery, 'cursor' | 'limit' | 'kind'>;

/** The union's activity feed (union admins; union-visible entries only). */
export const getAuditFeed = (query: AuditFeedQuery = {}) =>
  request<AuditPage>('/admin/audit', { query: { ...query } });
/** One record's history. Composite ids (series `s1` + fixture `f1`) are `s1#f1`. */
export const getAuditEntity = (type: string, id: string, query: AuditPageQuery = {}) =>
  request<AuditPage>(`/admin/audit/entity/${auditPath(type, id)}`, { query: { ...query } });
/** One entry with its field changes; `at` is the entry's own `at`. */
export const getAuditEntry = (at: string, id: string) =>
  request<AuditEntryWithDetail>(`/admin/audit/entry/${auditEntryPath(at, id)}`);

// ── Club self-registration link (admin) ──
// One tenant-wide link clubs use to register themselves (/signup?t=<token>).
// Generating replaces any prior token — the old link stops working immediately.
// The GET says only whether a link is active (and since when); the token comes from the copy
// route, called when the admin copies or shares the link (each call is audited as a copy).
export const getClubSignupLink = () =>
  request<{ clubSignupLink: ClubSignupLinkState | null }>('/admin/club-signup-link');
export const copyClubSignupLink = () =>
  request<{ clubSignupLink: ClubSignupLink }>('/admin/club-signup-link/copy', { method: 'POST' });
export const generateClubSignupLink = () =>
  request<{ clubSignupLink: ClubSignupLink }>('/admin/club-signup-link', { method: 'POST' });
export const revokeClubSignupLink = () => request('/admin/club-signup-link', { method: 'DELETE' });

// ── Pending club signups (admin) ──
// A self-signup files a pending row; the club and the rep's access exist only once approved.
// Approve answers 409 `email_unconfirmed` until the rep has signed in once with the emailed code.
export const listClubSignups = () => request<PendingClubSignup[]>('/admin/club-signups');
export const approveClubSignup = (clubId: string) =>
  request<{ clubId: string; status: 'approved'; replayed?: boolean }>(
    `/admin/club-signups/${encodeURIComponent(clubId)}/approve`,
    { method: 'POST' },
  );
export const rejectClubSignup = (clubId: string) =>
  request<{ clubId: string; status: 'rejected'; replayed?: boolean }>(
    `/admin/club-signups/${encodeURIComponent(clubId)}/reject`,
    { method: 'POST' },
  );

// ── Veterans squad-selection requests (admin, ADR 0013) ──
// Every veterans request in the tenant, listed once via the canonical gsi1 (public shape —
// the PII natural key is stripped server-side). Drives the union-admin oversight console.
export const getAllVeteransRequests = () =>
  request<VeteransRequestPublic[]>('/admin/veterans-requests');
// Admin OVERRIDE of a veterans request. `action` picks the terminal route; the body carries
// `primaryClubId` (to rebuild the canonical key), an optional `reason` (decline only) and an
// optional `version` for optimistic-concurrency. Accept re-validates against the live player
// row and calls `setPlayerVeteransClub`; both surfaces email the two chairs.
export const adminResolveVeteransRequest = (
  rid: string,
  action: 'accept' | 'decline',
  body: { primaryClubId: string; reason?: string; version?: number },
) =>
  request<VeteransRequestPublic>(`/admin/veterans-requests/${rid}/${action}`, {
    method: 'POST',
    body,
  });

// ── Public registration ──
// `clubs` = sibling clubs for the previous-club dropdown (absent on older backends —
// the page falls back to a free-text field). Entries with `directory: true` are
// operator-entered clubs not yet on the system: valid as a PREVIOUS club (a pick opens
// a clearance for the union office), never as a current/joining club.
export const getRegistration = (clubId: string, token: string) =>
  request<{
    tenant: string;
    clubId: string;
    clubName: string;
    leagues: League[];
    // Tenant district list for the form's picker (absent on older backends —
    // the page falls back to the shared constant).
    districts?: string[];
    clubs?: { id: string; name: string; directory?: boolean }[];
  }>(`/register/${clubId}`, { auth: false, query: { t: token } });
// `clearance` present ⇔ the registration opened a transfer from the named previous club
// (the player lands on the joining club's roster as clearance-pending until that club or
// the union office approves). Outside every registration window the server answers 409 with
// `transferWindow: { closed, nextWindow? }` on ApiError.details — nothing is recorded. Body may
// include `currentClubId` to register into a club other than the one whose link was used — no
// consent from that club is required.
export const submitRegistration = (
  clubId: string,
  token: string,
  body: Record<string, unknown>,
  turnstileToken?: string,
) =>
  request<{
    ok: boolean;
    /** A clearance was opened. The server never names the club it comes from. */
    clearanceRequired?: boolean;
  }>(`/register/${clubId}`, {
    method: 'POST',
    auth: false,
    // The token travels in the body, not the URL (security plan Task 4.3).
    body: { ...body, token, ...(turnstileToken ? { turnstileToken } : {}) },
  });
/** A presigned S3 POST grant: submit `fields` then the file as multipart form data to `url`. */
export interface PresignedPost {
  url: string;
  fields: Record<string, string>;
}
// Token-scoped presign for the self-registering player's ID document (no auth). Returns
// { objectKey, contentType, post }; submit the file via uploadPresignedPost (S3 refuses one over
// 5 MB or of another type), then send { objectKey, size, contentType } as idDocMeta on
// submitRegistration. The server HEADs the object before it accepts that meta.
export const getRegistrationIdDocUploadUrl = (clubId: string, token: string, contentType: string) =>
  request<{ objectKey: string; contentType: string; post: PresignedPost }>(
    `/register/${clubId}/id-doc/upload-url`,
    {
      method: 'POST',
      auth: false,
      body: { contentType, token },
    },
  );

// ── Public club signup (the tenant-wide self-registration link) ──
export const getClubSignup = (token: string) =>
  request<ClubSignupInfo>('/club-signup', { auth: false, query: { t: token } });
// 202 { clubId, clubName, email, status: 'pending' }: the signup waits for the office to approve
// it. A 200 replay carries { clubId, replayed, status }. The token travels in the body, not the
// URL; `turnstileToken` is the bot-check answer (absent with no Turnstile site key).
export const submitClubSignup = (
  token: string,
  body: Record<string, unknown>,
  turnstileToken?: string,
) =>
  request<ClubSignupResult>('/club-signup', {
    method: 'POST',
    auth: false,
    body: { ...body, token, ...(turnstileToken ? { turnstileToken } : {}) },
  });

// ── Platform operator portal (/platform/*) ──
// Operator-only routes (membership {tenantId:'*', role:'operator'}); tenant-independent,
// so :slug names the target tenant explicitly. All errors are { error: string }.
export const platformListTenants = () => request<TenantSummary[]>('/platform/tenants');
export const platformCreateTenant = (body: {
  slug: string;
  branding: Partial<TenantBranding> & { name: string };
  submissionDeadline: string;
  features?: Record<string, boolean>;
  sport?: TenantConfig['sport'];
  seasonLabel?: string;
}) => request<TenantConfig>('/platform/tenants', { method: 'POST', body });
/**
 * `liveUrl` is response-only: the client's canonical club-site URL (the SetupCard's hand-off
 * links). Computed per read, never stored, and absent from PUT responses; null in the
 * dormant pre-wildcard state.
 */
export type PlatformTenant = TenantConfig & { liveUrl?: string | null } & Partial<PublicAddress>;
export const platformGetTenant = (slug: string) =>
  request<PlatformTenant>(`/platform/tenants/${encodeURIComponent(slug)}`);
/**
 * A client's public web address (ADR 0024), response-only on the platform reads.
 * `publicSlug` is the effective label (the slug until changed); `publicSlugHistory` the
 * labels it has retired, oldest first, never the current one.
 */
export interface PublicAddress {
  publicSlug: string;
  publicSlugHistory: string[];
  liveUrl: string | null;
}
/**
 * Change a client's public web address. The old label is retired at once and never
 * reissued. Errors carry `code`: 400 `unchanged`; 409 `label-active`, `label-retired`,
 * `label-is-tenant`, `stale` (refetch and retry); 409 with no code for a client with its
 * own domain (set in infrastructure).
 */
export const platformSetTenantAddress = (
  slug: string,
  body: { publicSlug: string; expectedCurrent: string },
) =>
  request<PublicAddress>(`/platform/tenants/${encodeURIComponent(slug)}/address`, {
    method: 'PUT',
    body,
  });
// PUT merge-patches only branding / features / submissionDeadline; each key present
// REPLACES that key wholesale (same shallow merge as PUT /tenant/config), so callers
// must send the full branding object, not a fragment.
//
// `warnings` is informational-only (ADR 0008 phase 1 gap 4): present only when a
// calendar edit lands on blocks a series' schedule still references — the save always
// succeeds regardless, this is never a rejection.
export const platformUpdateTenant = (slug: string, patch: Partial<TenantConfig>) =>
  request<TenantConfig & { warnings?: string[] }>(`/platform/tenants/${encodeURIComponent(slug)}`, {
    method: 'PUT',
    body: patch,
  });
// Audit trail, operator side: any union's feed (every visibility) and the platform-level feed.
export const platformGetAuditFeed = (slug: string, query: AuditFeedQuery = {}) =>
  request<AuditPage>(`/platform/tenants/${encodeURIComponent(slug)}/audit`, {
    query: { ...query },
  });
export const platformGetAuditEntity = (
  slug: string,
  type: string,
  id: string,
  query: AuditPageQuery = {},
) =>
  request<AuditPage>(
    `/platform/tenants/${encodeURIComponent(slug)}/audit/entity/${auditPath(type, id)}`,
    { query: { ...query } },
  );
export const platformGetAuditEntry = (slug: string, at: string, id: string) =>
  request<AuditEntryWithDetail>(
    `/platform/tenants/${encodeURIComponent(slug)}/audit/entry/${auditEntryPath(at, id)}`,
  );
/** Platform-level entries (no union): the feed and one entry's detail. */
export const platformGetPlatformAuditFeed = (query: AuditFeedQuery = {}) =>
  request<AuditPage>('/platform/audit', { query: { ...query } });
export const platformGetPlatformAuditEntry = (at: string, id: string) =>
  request<AuditEntryWithDetail>(`/platform/audit/entry/${auditEntryPath(at, id)}`);
/** The platform partition's slug, used only to key the platform feed's query cache. */
export const PLATFORM_AUDIT_SLUG = '*';

// Idempotent per email: re-granting an existing admin succeeds with the same sub.
export const platformAddAdmin = (slug: string, email: string) =>
  request<{ tenant: string; email: string; sub: string; adminCount: number }>(
    `/platform/tenants/${encodeURIComponent(slug)}/admins`,
    { method: 'POST', body: { email } },
  );
// Presigned-POST grant for a branding asset (300s expiry). kind 'logo' (default):
// png/svg/webp ≤ 1 MB, persisted as branding.logoUrl. kind 'hero': jpeg/png/webp
// ≤ 4 MB, persisted as a url('…') value in the --hero-image colour token. Submit
// via uploadLogoToS3, then save publicUrl through platformUpdateTenant.
export const platformLogoUploadUrl = (slug: string, contentType: string, kind?: 'logo' | 'hero') =>
  request<LogoUploadPost>(`/platform/tenants/${encodeURIComponent(slug)}/logo-upload`, {
    method: 'POST',
    body: { contentType, kind },
  });
// Upload grant for an operator-managed tutorial video/poster (300s expiry, same shape
// family as the branding logo grant, but discriminated on `mode`: a presigned POST for
// a poster or a video ≤ 100 MiB, or a multipart grant for anything larger. Submit via
// uploadPostToS3 / uploadMultipartToS3, then save the resulting publicUrl through
// platformUpdateTenant's `tutorials` array (never persisted here — an unsaved upload
// orphans the S3 object, same rule the logo flow follows).
export const platformTutorialUploadUrl = (
  slug: string,
  body: { kind: 'video' | 'poster'; contentType: string; sizeBytes: number; fileName?: string },
) =>
  request<TutorialUploadGrant>(`/platform/tenants/${encodeURIComponent(slug)}/tutorial-upload`, {
    method: 'POST',
    body,
  });
// Finishes a multipart tutorial-video upload — CompleteMultipartUpload on the S3 side.
// `parts` must be sorted by partNumber; the backend passes each etag through verbatim
// (quoted or not), so uploadMultipartToS3's raw ETag header value is fine as-is.
export const platformTutorialUploadComplete = (
  slug: string,
  body: { objectKey: string; uploadId: string; parts: { partNumber: number; etag: string }[] },
) =>
  request<{ publicUrl: string }>(
    `/platform/tenants/${encodeURIComponent(slug)}/tutorial-upload/complete`,
    { method: 'POST', body },
  );
// Aborts an in-progress multipart tutorial-video upload (operator cancelled, or the
// upload failed partway) — releases the uploaded parts on S3. No-op to call twice.
export const platformTutorialUploadAbort = (
  slug: string,
  body: { objectKey: string; uploadId: string },
) =>
  request<{ ok: boolean }>(`/platform/tenants/${encodeURIComponent(slug)}/tutorial-upload/abort`, {
    method: 'POST',
    body,
  });
// Operator "setup complete" milestone (D6) — informational, reversible. Returns the
// updated config (setupCompletedAt present ⇒ done; DELETE clears it, reopening setup).
export const platformCompleteSetup = (slug: string) =>
  request<TenantConfig>(`/platform/tenants/${encodeURIComponent(slug)}/setup-complete`, {
    method: 'POST',
  });
export const platformReopenSetup = (slug: string) =>
  request<TenantConfig>(`/platform/tenants/${encodeURIComponent(slug)}/setup-complete`, {
    method: 'DELETE',
  });
// Read-only breakdown payload for the per-client overview page. Clubs are the
// sanitized InsightsClub projection — never the full Club records.
export const platformTenantOverview = (slug: string) =>
  request<TenantOverview>(`/platform/tenants/${encodeURIComponent(slug)}/overview`);
// Match Centre connection console (ADR 0020 phase 1) — read-only visibility. The stage is
// inferred from config; awaiting-carry rows come from the reconciliation against the
// Match Centre, never from the absence of write events. `reconcile` ("Check now") runs a
// reconciliation for this client and answers the refreshed connection.
export const platformMedicoachConnection = (slug: string) =>
  request<MedicoachConnection>(
    `/platform/tenants/${encodeURIComponent(slug)}/medicoach/connection`,
  );
export const platformMedicoachOverview = () =>
  request<{ tenants: MedicoachOverviewRow[] }>('/platform/medicoach/overview');
export const platformMedicoachReconcile = (slug: string) =>
  request<MedicoachConnection>(
    `/platform/tenants/${encodeURIComponent(slug)}/medicoach/reconcile`,
    { method: 'POST' },
  );
// Scouting & Talent ID (ADR 0025), operator-only and per client. Every route 404s an unknown
// client and 403s (code `scouting_disabled`) while the client's `scouting` flag is off.
// Uploads: presign → PUT the CSV via uploadToPresigned (text/csv) → commit with the summary the
// browser parsed; the server recomputes the checksum and answers 409 (code `duplicate`) for a
// file it already holds (any other 409 is a concurrent conflict: retry). The presigned PUT is
// bound to the `bytes` given at presign — send exactly that many. A delete whose stored object
// couldn't be removed is a 5xx and keeps the manifest row.
const scoutingPath = (slug: string) => `/platform/tenants/${encodeURIComponent(slug)}/scouting`;
export const platformScoutingSource = <T = unknown>(
  slug: string,
  part: SourcePart,
  cursor?: string,
) => request<SourcePage<T>>(`${scoutingPath(slug)}/source`, { query: { part, cursor } });
export const platformScoutingFiles = (slug: string) =>
  request<{ files: ScoutFileWithUrl[] }>(`${scoutingPath(slug)}/files`);
export const platformScoutingPresign = (slug: string, body: ScoutPresignRequest) =>
  request<ScoutPresignResponse>(`${scoutingPath(slug)}/files/presign`, {
    method: 'POST',
    body,
  });
export const platformScoutingCommit = (slug: string, body: ScoutCommitRequest) =>
  request<ScoutFile>(`${scoutingPath(slug)}/files`, { method: 'POST', body });
export const platformScoutingDeleteFile = (slug: string, fileId: string) =>
  request<{ ok: true }>(`${scoutingPath(slug)}/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
  });
// Settings carry a `version`; a save with `ifVersion` that another operator's save has overtaken
// is a 409 `settings_conflict`.
export const platformScoutingSettings = (slug: string) =>
  request<ScoutSettingsResponse>(`${scoutingPath(slug)}/settings`);
export const platformSaveScoutingSettings = (slug: string, body: ScoutSettingsUpdate) =>
  request<ScoutSettingsResponse>(`${scoutingPath(slug)}/settings`, { method: 'PUT', body });
// Shared lists (watch list, shortlist, pro tracking), every operator's for the client. One
// change per POST (add / update a tracking status, or remove one key) so two operators never
// overwrite each other; answers the stored entry or { removed: key }. A change that lost a race
// with another operator's is a 409 `list_conflict`.
export const platformScoutingLists = (slug: string) =>
  request<ScoutLists>(`${scoutingPath(slug)}/lists`);
export const platformScoutingChangeList = (
  slug: string,
  list: ScoutListName,
  change: ScoutListChange,
) =>
  request<ScoutListEntry | { removed: string }>(
    `${scoutingPath(slug)}/lists/${encodeURIComponent(list)}`,
    { method: 'POST', body: change },
  );
/**
 * The text of a stored scouting CSV from its download URL (GET …/files). A presigned S3 URL is
 * absolute; the dev:local sink's URL is absolute too (the API's own origin), but a relative one
 * is resolved against the API base like every other request. No credentials: the URL is the
 * grant.
 */
export async function fetchScoutingFileText(url: string): Promise<string> {
  const abs = /^https?:\/\//i.test(url)
    ? url
    : new URL(BASE + url, BASE || window.location.origin).toString();
  const res = await fetch(abs);
  if (!res.ok) throw new ApiError(res.status, `download failed (${res.statusText || res.status})`);
  return res.text();
}
// Bulk document-intake (operator uploads compliance docs for many clubs at once).
// Mint presigned PUTs for a batch (max 100 rows); `items` is POSITIONAL — index i
// of the response corresponds to index i of the request, and a bad row fails only
// that row (never a whole-batch 400). PUT each ok:true row's file to its
// uploadUrl via uploadToPresigned, then commit the successful rows.
export const platformDocIntakePresign = (slug: string, items: DocIntakePresignItem[]) =>
  request<{ items: DocIntakePresignResult[] }>(
    `/platform/tenants/${encodeURIComponent(slug)}/doc-intake/presign`,
    { method: 'POST', body: { items } },
  );
// Record a batch of already-uploaded files (from platformDocIntakePresign) against
// clubs' doc records. Grouped server-side by clubId into one write per club, so
// the response is per-CLUB (not per-item, and not index-aligned with the request):
// one club failing (a bad row, or a version-conflict retry that still lost) never
// blocks the other clubs in the same commit.
export const platformDocIntakeCommit = (slug: string, items: DocIntakeCommitItem[]) =>
  request<{ clubs: DocIntakeCommitClubResult[] }>(
    `/platform/tenants/${encodeURIComponent(slug)}/doc-intake/commit`,
    { method: 'POST', body: { items } },
  );
// Operator-created shell club — seeded like a self-signup (same collision guard,
// docs seeded from the tenant's active catalogue) but with NO chair/membership/
// Cognito provisioning; the bulk doc-intake flow needs a club to attach uploads to
// before its chair has ever signed up. The chair attaches later via the normal
// club-signup link or an admin invite.
export const platformCreateClub = (slug: string, body: { name: string; district: string }) =>
  request<Club>(`/platform/tenants/${encodeURIComponent(slug)}/clubs`, { method: 'POST', body });

// ── Self-serve onboarding suite (ADR 0010) ──

// Roster intake: parse one club's stored member database (server-side, from S3 — no
// re-upload) into review rows, then commit a flat, operator-reviewed batch.
export const platformRosterIntakeParse = (slug: string, body: RosterIntakeParseRequest) =>
  request<RosterIntakeParseResponse>(
    `/platform/tenants/${encodeURIComponent(slug)}/roster-intake/parse`,
    { method: 'POST', body },
  );
export const platformRosterIntakeCommit = (slug: string, items: RosterIntakeCommitItem[]) =>
  request<RosterIntakeCommitResponse>(
    `/platform/tenants/${encodeURIComponent(slug)}/roster-intake/commit`,
    { method: 'POST', body: { items } },
  );

/**
 * File → base64 for the structure-intake parse body. Workbooks in scope are small
 * (30–500KB, capped at 2MB) so this stays a plain in-memory conversion — no
 * presigned upload, no S3 round-trip. `String.fromCharCode(...bytes)` on the WHOLE
 * buffer would blow the engine's max-arguments ceiling on anything but a tiny file,
 * so this chunks the conversion instead.
 */
async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const CHUNK = 8192;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
export const platformStructureIntakeParse = async (slug: string, file: File) =>
  request<StructureIntakeParseResponse>(
    `/platform/tenants/${encodeURIComponent(slug)}/structure-intake/parse`,
    { method: 'POST', body: { filename: file.name, dataBase64: await fileToBase64(file) } },
  );
export const platformStructureIntakeCommit = (slug: string, body: StructureIntakeCommitRequest) =>
  request<StructureIntakeCommitResponse>(
    `/platform/tenants/${encodeURIComponent(slug)}/structure-intake/commit`,
    { method: 'POST', body },
  );

// ── Fixture amendments (operator) ── the union's weekly "Reminder Fixtures" workbook, through
// the reminder-fixtures CLI's parser/matcher/planner behind a preview → confirm pair. Shapes
// mirror packages/api/src/reminder-fixtures.ts (ReminderPreview, SeriesWriteResult, …).
export type AmendmentRowOutcome =
  | 'matched-change'
  | 'matched-no-change'
  | 'unmatched'
  | 'ambiguous'
  | 'venue-unknown'
  | 'blocked'
  | 'competition-unknown';
export interface AmendmentRowChange {
  field: 'date' | 'time' | 'venue' | 'status';
  before: string;
  after: string;
}
export interface AmendmentPreviewRow {
  /** `<sheet>:<row>` — the key of the per-row skip toggle. */
  rowId: string;
  sheetRow: number;
  competition: string;
  group?: string;
  sheet: { home: string; away: string; date: string; time?: string; venue: string };
  outcome: AmendmentRowOutcome;
  reason?: string;
  warnings: string[];
  skipped: boolean;
  seriesId?: string;
  seriesName?: string;
  fixtureId?: string;
  fixture?: {
    home: string;
    away: string;
    date: string;
    time: string;
    venue: string;
    status: string;
    released: boolean;
  };
  changes?: AmendmentRowChange[];
}
/** One double-booked slot: `fixture` is the side the sheet amends, `with` the ground-holder. */
export interface AmendmentClash {
  date: string;
  time?: string;
  ground: string;
  fixture: string;
  with: string;
  /** The ground-holder is a DRAFT fixture — draft relocation could clear the clash. */
  holderDraft: boolean;
  /** Pair key — sent back in `overriddenClashKeys` to apply an introduced clash anyway. */
  key: string;
}
export interface AmendmentGate {
  /** No plan errors. Introduced clashes block separately, until each is overridden. */
  ok: boolean;
  errors: string[];
  introduced: AmendmentClash[];
  /** Pre-existing clashes on the sheet dates — reported, never blocking. */
  preExisting: AmendmentClash[];
}
/** How one sheet of the workbook read (also on a 400 `no_rows`, as `details.sheets`). */
export interface AmendmentSheetReport {
  sheet: string;
  status: 'ok' | 'empty' | 'refused';
  reason?: string;
  fixtureRows: number;
  unrecognisedRows: number;
  vColumn?: number;
}
export interface AmendmentPreview {
  planHash: string;
  sheets: Array<
    AmendmentSheetReport & {
      competitions: Array<{ competition: string; seriesIds: string[] }>;
      rows: AmendmentPreviewRow[];
      alreadyCorrect: number;
      alreadyCorrectRows: Array<{
        rowId: string;
        sheetRow: number;
        home: string;
        away: string;
        date: string;
      }>;
    }
  >;
  skippedRows: Array<{ sheet: string; sheetRow: number; text: string; reason: string }>;
  counts: Record<AmendmentRowOutcome, number> & { applicable: number; applied: number };
  moves: Array<{
    seriesId: string;
    seriesName: string;
    fixtureId: string;
    date: string;
    home: string;
    away: string;
    from: string;
    to: string;
    takenBy: string[];
    registryMiss: boolean;
  }>;
  gate: AmendmentGate;
  touchedSeries: Array<{ id: string; name: string; version: number }>;
  officials?: Array<{ seriesId: string; fixtureId: string; umpires: string[]; referee?: string }>;
}
export interface AmendmentOptions {
  skipRowIds: string[];
  relocateDraftClashes: boolean;
}
export interface AmendmentConfirmResult {
  backupKey: string;
  fixturesAmended: number;
  draftMoves: number;
  /** Introduced clashes the operator applied anyway. */
  clashesOverridden?: number;
  series: Array<{
    seriesId: string;
    seriesName: string;
    status: 'written' | 'drifted';
    version?: number;
    fixtureIds: string[];
  }>;
  /** A written fixture sits on a slot a drifted series' fixture still holds: re-upload now. */
  splitSlotRisks: Array<{
    written: { seriesId: string; fixtureId: string };
    stranded: { seriesId: string; fixtureId: string };
    ground: string;
    date: string;
    time?: string;
  }>;
  medicoachSync: boolean;
  clubsNotified: false;
}
export const platformFixtureAmendmentsPreview = async (
  slug: string,
  file: File,
  opts: AmendmentOptions,
) =>
  request<AmendmentPreview>(
    `/platform/tenants/${encodeURIComponent(slug)}/fixture-amendments/preview`,
    {
      method: 'POST',
      body: { filename: file.name, dataBase64: await fileToBase64(file), ...opts },
    },
  );
/** 409 `plan_changed` carries the fresh preview on `details.preview`; 409 `clash_gate` the
 * gate on `details.details`; 409 `plan_errors` the list on `details.errors`. */
export const platformFixtureAmendmentsConfirm = async (
  slug: string,
  file: File,
  opts: AmendmentOptions,
  planHash: string,
  overriddenClashKeys: string[],
) =>
  request<AmendmentConfirmResult>(
    `/platform/tenants/${encodeURIComponent(slug)}/fixture-amendments/confirm`,
    {
      method: 'POST',
      body: {
        filename: file.name,
        dataBase64: await fileToBase64(file),
        ...opts,
        planHash,
        overriddenClashKeys,
      },
    },
  );

// Rep invites: coverage read + a tightened mirror of /admin/users pinned to role:'rep'.
export const platformTenantReps = (slug: string) =>
  request<TenantRepsResponse>(`/platform/tenants/${encodeURIComponent(slug)}/reps`);
export const platformInviteRep = (slug: string, body: InviteRepRequest) =>
  request<InviteRepResponse>(`/platform/tenants/${encodeURIComponent(slug)}/reps`, {
    method: 'POST',
    body,
  });
// Best-effort committee-doc → candidate exco rows for the reps page's prefill. Never
// invites on its own — the operator still confirms/edits before sending.
export const platformCommitteeExtract = (slug: string, clubId: string) =>
  request<CommitteeExtractResponse>(
    `/platform/tenants/${encodeURIComponent(slug)}/clubs/${encodeURIComponent(clubId)}/committee-extract`,
    { method: 'POST' },
  );
// Operator twin of getDocViewUrl (same on-record objectKey gate) — lets the reps page
// show a committee PDF beside the manual invite form.
export const platformDocViewUrl = (slug: string, clubId: string, key: string) =>
  request<PlatformDocViewUrlResponse>(
    `/platform/tenants/${encodeURIComponent(slug)}/clubs/${encodeURIComponent(clubId)}/docs/${encodeURIComponent(key)}/view-url`,
    { method: 'POST' },
  );

/**
 * Submit a branding asset (logo or hero image) to S3 via the presigned POST grant
 * (not the API — plain fetch, no auth headers). Policy fields must all ride along
 * and the file part must be LAST: S3 ignores form fields after the file, so a
 * trailing file is the only valid order.
 */
export async function uploadLogoToS3(post: LogoUploadPost, file: Blob) {
  const form = new FormData();
  for (const [k, v] of Object.entries(post.fields)) form.append(k, v);
  form.append('file', file);
  const res = await fetch(post.url, { method: 'POST', body: form });
  // S3 POST errors are XML, not JSON — log the raw body for debugging (best-effort)
  // and surface a stable message with the status.
  if (!res.ok) {
    try {
      console.error('logo upload failed', res.status, await res.text());
    } catch {
      // body unreadable — the status alone will have to do
    }
    throw new ApiError(res.status, `logo upload failed (${res.statusText || res.status})`);
  }
}

/**
 * Submit a file to a presigned S3 POST grant (not the API; no auth headers). Policy fields ride
 * first and the file part LAST: S3 ignores form fields after the file. A file over the grant's
 * `content-length-range`, or of another Content-Type, is refused by S3 with a 4xx.
 */
export async function uploadPresignedPost(post: PresignedPost, file: Blob) {
  const form = new FormData();
  for (const [k, v] of Object.entries(post.fields)) form.append(k, v);
  form.append('file', file);
  const res = await fetch(post.url, { method: 'POST', body: form });
  if (!res.ok) throw new ApiError(res.status, 'upload failed');
}

/**
 * Upload a file directly to a presigned S3 URL (not the API). The content-type must
 * match what the URL was signed with — compliance docs and player ID docs both sign
 * with the file's own type, so pass the contentType echoed by the upload-url route.
 */
export async function uploadToPresigned(
  uploadUrl: string,
  file: Blob,
  contentType = 'application/pdf',
) {
  const res = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': contentType },
    body: file,
  });
  if (!res.ok) throw new ApiError(res.status, 'upload failed');
}

/**
 * Submit a presigned-POST grant (tutorial video/poster, same policy shape as the
 * branding logo grant) to S3 via XHR rather than fetch — fetch has no upload-progress
 * event, and a 2 GiB video needs one. Fields ride first, the file part LAST (S3 ignores
 * form fields after the file). `onProgress` receives a 0–1 fraction of bytes sent.
 * `signal` aborts the in-flight request and rejects with UploadAbortedError — same
 * cancel contract as uploadMultipartToS3, though there's nothing to abort server-side
 * for a single POST (at worst the object lands in S3 and stays unreferenced until the
 * caller doesn't save it, same as any other unsaved upload).
 */
export function uploadPostToS3(
  post: { url: string; fields: Record<string, string> },
  file: Blob,
  { onProgress, signal }: { onProgress?: (fraction: number) => void; signal?: AbortSignal } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new UploadAbortedError());
    const form = new FormData();
    for (const [k, v] of Object.entries(post.fields)) form.append(k, v);
    form.append('file', file);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', post.url);
    if (onProgress) {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded / e.total);
      };
    }
    const onAbort = () => xhr.abort();
    signal?.addEventListener('abort', onAbort);
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(1);
        resolve();
      } else {
        // S3 POST errors are XML, not JSON — log the raw body for debugging
        // (best-effort) and surface a stable message with the status.
        console.error('tutorial upload failed', xhr.status, xhr.responseText);
        reject(new ApiError(xhr.status, `upload failed (${xhr.statusText || xhr.status})`));
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(new ApiError(0, 'upload failed — network error'));
    };
    // xhr.abort() (from the AbortSignal listener above) fires `abort`, not `load` or
    // `error` — without this the promise would never settle on cancel.
    xhr.onabort = () => {
      cleanup();
      reject(new UploadAbortedError());
    };
    xhr.send(form);
  });
}

/** Distinguishes an operator-cancelled multipart upload from a genuine failure. */
export class UploadAbortedError extends Error {
  constructor() {
    super('upload aborted');
    this.name = 'UploadAborted';
  }
}

/**
 * Uploads a large tutorial video via S3 multipart: slices `file` into
 * `grant.partSizeBytes` blobs and PUTs each to its presigned part URL (XHR, not
 * fetch — same upload-progress requirement as uploadPostToS3), reading the ETag
 * response header S3 requires back for CompleteMultipartUpload. Up to 3 concurrent
 * parts, up to 3 attempts each with a short backoff. `signal` aborts the whole
 * upload and rejects with UploadAbortedError so the caller can call the abort route;
 * the caller is responsible for actually invoking it (this helper only stops sending).
 * Resolves to the completed parts, sorted by partNumber as platformTutorialUploadComplete expects.
 */
export async function uploadMultipartToS3(
  grant: Extract<TutorialUploadGrant, { mode: 'multipart' }>,
  file: Blob,
  { onProgress, signal }: { onProgress?: (fraction: number) => void; signal?: AbortSignal } = {},
): Promise<{ partNumber: number; etag: string }[]> {
  if (signal?.aborted) throw new UploadAbortedError();
  const total = file.size || 1;
  const loadedByPart = new Map<number, number>();
  const report = () => {
    if (!onProgress) return;
    let loaded = 0;
    for (const v of loadedByPart.values()) loaded += v;
    onProgress(Math.min(1, loaded / total));
  };
  // A part that exhausts its retries is a genuine failure, not a cancel — but the
  // other parts are still in flight and would otherwise keep uploading (and retrying)
  // for a part set that's already doomed. This internal controller stops them; it's
  // wired into the same xhr.abort() path as the caller's `signal`, so onabort still
  // fires for them, but the ORIGINAL ApiError (rejected first, below) is what
  // Promise.all settles on — the aborted siblings' UploadAbortedError rejections lose
  // the race because they're queued after it.
  const internalAbort = new AbortController();

  function uploadPart(
    partNumber: number,
    url: string,
  ): Promise<{ partNumber: number; etag: string }> {
    const start = (partNumber - 1) * grant.partSizeBytes;
    const blob = file.slice(start, Math.min(start + grant.partSizeBytes, file.size));
    const attempt = (n: number): Promise<{ partNumber: number; etag: string }> =>
      new Promise((resolve, reject) => {
        if (signal?.aborted || internalAbort.signal.aborted)
          return reject(new UploadAbortedError());
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', url);
        const onAbort = () => xhr.abort();
        signal?.addEventListener('abort', onAbort);
        internalAbort.signal.addEventListener('abort', onAbort);
        const cleanup = () => {
          signal?.removeEventListener('abort', onAbort);
          internalAbort.signal.removeEventListener('abort', onAbort);
        };
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            loadedByPart.set(partNumber, e.loaded);
            report();
          }
        };
        xhr.onload = () => {
          cleanup();
          if (xhr.status >= 200 && xhr.status < 300) {
            const etag = xhr.getResponseHeader('ETag');
            if (etag == null) {
              reject(
                new ApiError(
                  0,
                  `part ${partNumber} returned no ETag — check the bucket CORS exposeHeaders deployment`,
                ),
              );
              internalAbort.abort();
              return;
            }
            loadedByPart.set(partNumber, blob.size);
            report();
            resolve({ partNumber, etag });
          } else if (n < 3) {
            setTimeout(() => attempt(n + 1).then(resolve, reject), 300 * n);
          } else {
            reject(new ApiError(xhr.status, `part ${partNumber} upload failed`));
            internalAbort.abort();
          }
        };
        xhr.onerror = () => {
          cleanup();
          if (signal?.aborted) return reject(new UploadAbortedError());
          if (n < 3) setTimeout(() => attempt(n + 1).then(resolve, reject), 300 * n);
          else {
            reject(new ApiError(0, `part ${partNumber} upload failed — network error`));
            internalAbort.abort();
          }
        };
        // xhr.abort() (from the AbortSignal listeners above) fires `abort`, not `load`
        // or `error` — without this the in-flight part's promise would never settle
        // and a cancelled/aborted-sibling upload would hang instead of rejecting.
        xhr.onabort = () => {
          cleanup();
          reject(new UploadAbortedError());
        };
        xhr.send(blob);
      });
    return attempt(1);
  }

  const queue = [...grant.partUrls];
  const results: { partNumber: number; etag: string }[] = [];
  async function worker() {
    for (;;) {
      if (signal?.aborted) throw new UploadAbortedError();
      const next = queue.shift();
      if (!next) return;
      results.push(await uploadPart(next.partNumber, next.url));
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, grant.partUrls.length) }, () => worker()));
  results.sort((a, b) => a.partNumber - b.partNumber);
  return results;
}
