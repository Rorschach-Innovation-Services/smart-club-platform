/**
 * Smart Club Platform API — Hono on Lambda.
 *
 * One app behind the API Gateway $default route. Public routes (/tenant,
 * /register) need no token; everything else runs through authenticate +
 * requireTenantMembership so the caller is scoped to one tenant. Admin-only
 * routes add requireAdmin; club routes assert per-club access for reps.
 *
 * All persistence goes through ./repo (tenant-scoped keys). Computation
 * (dashboards, scoring, fixtures) stays in the browser — this layer is thin CRUD.
 * See docs/architecture/0004 and docs/api/.
 */
import './instrument.js'; // MUST be first — inits Sentry before any client is built
import { Sentry } from './instrument.js';
import { assertApiRuntimeSafe } from './runtime-guard.js';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { handle } from 'hono/aws-lambda';
import dayjs from 'dayjs';
import dayjsUtc from 'dayjs/plugin/utc.js';
import dayjsCustomParseFormat from 'dayjs/plugin/customParseFormat.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import {
  ensurePasswordlessUserDetailed,
  cognitoEmailVerified,
  adminUpdateCognitoUserEmail,
  adminGlobalSignOut,
  adminDeleteCognitoUser,
  cognitoUserExists,
} from './cognito-users.js';
import { reconcileTenantAdmins } from './reconcile.js';
import {
  authenticate,
  requireTenantMembership,
  refuseWriteWhileErasing,
  requireAdmin,
  requirePlatformOperator,
  assertClubAccess,
  resolveTenant,
  resolveLabel,
  HttpError,
  type HonoEnv,
  type RequestAuth,
} from './auth.js';
import * as repo from './repo.js';
import {
  SCOUT_FILE_KINDS,
  SCOUT_LIST_MAX_ENTRIES,
  SCOUT_LIST_NAMES,
  SOURCE_PARTS,
  ScoutValidationError,
  decodeSourceCursor,
  encodeSourceCursor,
  isScoutListName,
  openOutboundClearances,
  pageInMemory,
  parseScoutFileSummary,
  parseScoutListChange,
  parseScoutSettings,
  sameScoutSettings,
  sourcePageBytes,
  toScoutFile,
  toScoutListEntry,
  toSourceClearance,
  toSourceClient,
  toSourceClub,
  toSourceFixtures,
  toSourceRegister,
  toSourceScorecard,
  type ScoutCommitRequest,
  type ScoutFileKind,
  type ScoutFileSummary,
  type ScoutFileWithUrl,
  type ScoutListChange,
  type ScoutListEntry,
  type ScoutLists,
  type ScoutPresignRequest,
  type ScoutPresignResponse,
  type ScoutSettings,
  type ScoutSettingsResponse,
  type SourcePart,
  type SourceRegisterEntry,
  type StoredScoutFile,
} from './scouting-source.js';
import { auditMiddleware, auditStartedMiddleware } from './audit-middleware.js';
import {
  auditKnown,
  auditLabel,
  auditMention,
  auditNoChange,
  auditOnlyRead,
  auditSet,
  auditTarget,
  auditTargetRoom,
  currentAuditScope,
  diffFields,
  runUnaudited,
  safeAudit,
  type AuditUnknown,
} from './audit.js';
import {
  TENANT_CONFIG_ADMIN_FIELDS,
  TENANT_CONFIG_OPERATOR_FIELDS,
  captainsReportChanges,
  clearanceChanges,
  clubAuditView,
  clubChanges,
  competitionChanges,
  competitionTeams,
  competitionViewOfSeries,
  fixtureChanges,
  matchLabel,
  membershipChanges,
  playerChanges,
  playerLabel,
  postponementChanges,
  recipientForwardChanges,
  registrationReviewChanges,
  seasonRunAuditView,
  scoutFileChanges,
  scoutListChanges,
  scoutSettingsChanges,
  seasonRunChanges,
  seriesChanges,
  seriesPatchAction,
  seriesTeamClub,
  seriesTeamName,
  squadRequestChanges,
  teamCaptainChange,
  tenantConfigChanges,
  umpireAttributionChanges,
  venueChanges,
  veteransRequestChanges,
  type CompetitionAuditView,
} from './audit-records.js';
import { PLATFORM_TENANT } from './types.js';
import {
  FORMER_STAFF_LABEL,
  UNRESOLVED_CONFIRMER_LABEL,
  confirmerIds,
  confirmerLabel,
  joinFixtureResults,
  seriesIsSyncMapped,
  stripResponseOnlyFixtureFields,
  toResultView,
} from './medicoach-sync/series-results.js';
import { MedicoachSyncError } from './medicoach-sync/puller.js';
import {
  correctionWindow,
  getCorrectionPrefill,
  MedicoachCorrectionAuthError,
  MedicoachCorrectionError,
  MedicoachCorrectionUnavailableError,
  submitCorrection,
} from './medicoach-sync/summary-correction.js';
import { CORRECTION_AUDIT_ACTION } from './medicoach-sync/correction-audit.js';
import { recordAppliedCorrection } from './medicoach-sync/correction-record.js';
import { queueTenantSync } from './medicoach-sync/sync-trigger.js';
import type {
  ResultCorrectionOutcome,
  ResultCorrectionPrefill,
  ResultCorrectionResponse,
  ResultCorrectionSubmitBody,
} from './result-correction-types.js';
import { runTenantSync } from './medicoach-sync/run.js';
import {
  buildMatchMonitor,
  fixtureLiveInMedicoach,
  recordLiveHealth,
} from './medicoach-sync/live.js';
import { isReconcileBusy, reconcileAwaitingCarry } from './medicoach-sync/reconcile.js';
import { buildConnectionView, buildOverviewRow } from './medicoach-sync/connection.js';
import {
  INTERACTIVE_PUSH_TIMEOUT_MS,
  flushPlayerOutbox,
  isPlayerRowBlocked,
  playerSyncCoverageProbe,
  reportV2OnlyByAdmin,
} from './medicoach-sync/players.js';
import { enrichPlayerReview, rowLoader } from './medicoach-sync/player-review-detail.js';
import { playerSyncEnabled } from './medicoach-sync/player-placement.js';
import { explainSyncError } from './medicoach-sync/explain.js';
import { carrySyncOwnedFields, fixtureSyncRef, type IdentityFixture } from './fixture-identity.js';
import {
  buildInboundFixture,
  deleteSeriesWithSync as deleteSeriesWithSyncFor,
  pendingOnce as pendingOnceFor,
  queueSeriesDeletes as queueSeriesDeletesFor,
  describeSchedule,
  fixtureSchedule,
  flushScheduleOutbox,
  scheduleParts,
  STUCK_ATTEMPTS,
  fixturesEditRecallsApproval,
  recordScheduleDiff,
  requeueRevealedSeries,
  sameMatch,
  seriesMappedForSync,
  seriesHoldsSchedule,
  type ScheduleFixture,
} from './medicoach-sync/schedule.js';
import {
  captainsReportLinkBase,
  captainsReportLinkSecret,
  isLoopbackLinkHost,
  sstStage,
  medicoachResolveTimeoutMs,
  medicoachSyncDryRun,
  medicoachSyncSecret,
  medicoachSyncUrl,
  medicoachCorrectionTimeoutMs,
} from './env.js';
import { VersionConflictError, LastAdminError } from './repo.js';
import { clubIdFromName } from './club-id.js';
import { postedSignupToken, signupLinkExpired, signupLinkExpiry } from './signup-links.js';
import { regLinkExpired, regLinkExpiry, regLinkNeedsMint } from './reg-links.js';
import { unexpiringRefusedAfterMs } from './link-legacy.js';
import { sourceIpOf, verifyTurnstile } from './turnstile.js';
import { notePlayersRead } from './read-breadth.js';
import { takeDailyAllowance } from './user-rate-limit.js';
import { playerResponse, toOutboundClearance, toPlayerListRow } from './player-projection.js';
import {
  playerNaturalKey,
  resolvePlayerDob,
  normalizeId,
  compactIdNumber,
  computeIsMinor,
  dobFromSaId,
} from './player-identity.js';
import {
  findClashes,
  clashKey,
  formatClash,
  formatClashForHumans,
  introducedClashes,
  venueAliasesFor,
  withSlotFillsResolved,
  type Clash,
} from './venue-clash.js';
import {
  normaliseWithheld,
  projectSeriesForClub,
  withLegacyParticipants,
  isWithheld,
} from './series-projection.js';
import {
  applyUmpireInput,
  findAliasConflict,
  fixtureClubIds,
  indexOfficials,
  joinOfficials,
  parseOfficialsInput,
  parseUmpireInput,
  stripJoinedOfficials,
  umpireIdFor,
} from './umpires.js';
import {
  applyScorerInput,
  findScorerNameClash,
  parseScorerInput,
  scorerIdFor,
  type ScorerInput,
} from './scorers.js';
import {
  applySlidePatch,
  editsView,
  loadWeekendPosts,
  parseResultPostsWindow,
  resultPostsWatchUntil,
  sinceDownloadOf,
} from './result-posts.js';
import {
  checkResultPostsChanges,
  createResultPostsWaitGate,
  markResultPostsConfirmationDue,
  resultPostsConfirmWaitMs,
} from './result-posts-watch.js';
import { resultPostsNow } from './local-harness.js';
import {
  diffPosts,
  fingerprintPosts,
  isPostsFingerprint,
  POSTS_FINGERPRINT_LIMITS,
} from '../../engine/src/resultPostsDiff.js';
import {
  advanceCompetition,
  competitionSeriesName,
  parseCompetitionBody,
  seriesOfCompetition,
  seriesTable,
  type LeagueContext,
  withResults,
} from './competitions.js';
import {
  planCompetition,
  type CompetitionMeta,
  type CompetitionSpec,
} from '../../engine/src/competition.js';
import {
  validateCalendars,
  validateStructures,
  validateSetups,
  validateRequiredDocs,
  assertValidCadence,
  assertValidTimeSlots,
  validateCompetitionDefaults,
  KNOCKOUT_PAIRINGS,
} from './config-validation.js';
import {
  findByKey,
  isAffiliated,
  isFixturesOnlyLeague,
  leagueParticipants,
} from '../../engine/src/leagues.js';
import { generateStage, stagesAfterGenerate } from '../../engine/src/generate.js';
import { rebaseTargetFor } from '../../engine/src/run.js';
import { uncoveredBlocksAcross } from '../../engine/src/structure.js';
import { describeUncoveredBlockAggregate } from '../../engine/src/narrative.js';
import { demographicsByLeague, summarizeDemographics } from './demographics.js';
import {
  validateClubPatch,
  resolveDistricts,
  resolveRequiredDocs,
  activeRequiredDocs,
  acceptedMimes,
  multiFileLimits,
  normalizeDocMeta,
  roleSourceFile,
  roleFileParseable,
  unavailableDeclared,
  docMetaValue,
  docKeyForRole,
  OVERARCHING_DISTRICT,
  DOC_FORMAT_MIME,
} from './catalogue.js';
import ExcelJS from 'exceljs';
import {
  parseRosterSheet,
  findCrossClubDuplicates,
  rosterParseRowCapError,
} from './roster-parse.js';
import {
  registerPlayerForClub,
  resolveDeclaredPreviousClubId,
  buildCrossClubIndex,
  buildNameDobIndex,
  addToNameDobIndex,
  possibleExistingRegistrations,
  addToIdIndex,
  buildIdNumberIndex,
  legacyKeyMessage,
  legacyKeyShortMessage,
  legacyKeyHit,
  type IdNumberIndex,
  type NameDobIndex,
  type ClearanceOpenedNotifier,
  type RegisterPlayerOutcome,
  isPublicRegUploadKey,
  isPublicRegFinalKey,
  publicRegFinalKey,
  PUBLIC_UPLOAD_STAGING_PREFIX,
} from './register-player.js';
import { luhnValid, normalizeGender, normalizeRace } from './roster-normalize.js';
import {
  canarySendDecision,
  canarySendRefused,
  detectCanaryLookup,
  excludeCanaryPlayers,
  rosterForCaller,
} from './canary.js';
import { METRICS, emitMetric } from './metrics.js';
import { parseStructureWorkbookAllSheets } from './structure-parse.js';
import { deriveTeamPlanCounts } from './team-plan.js';
import { readUploadObject } from './uploads.js';
import {
  SCOUT_PRESIGN_SECONDS,
  TUTORIAL_PART_URL_SECONDS,
  UPLOAD_URL_MAX_SECONDS,
} from './upload-limits.js';
import { isLegacyXlsBuffer, parseCommitteeWorkbookAllSheets } from './committee-parse.js';
import { checkWorkbookZip } from './workbook-zip-guard.js';
import {
  sendClubFixtures,
  sendStaffInvite,
  sendChairOnboarding,
  sendClearanceNotice,
  sendClearanceResolvedNotice,
  sendClearanceReopenedNotice,
  sendClearanceDestNotice,
  sendClearanceAdminNotice,
  sendClearanceAdminSummaryNotice,
  sendVeteransRequestNotice,
  sendVeteransRequestResolvedNotice,
  notifyPostponementOpened,
  notifyPostponementCountered,
  notifyPostponementResolved,
  sendDocRequestNotice,
  TEMPLATE_PENDING,
  type Channel,
  type SendResult,
} from './notify/index.js';
import { playerDocRequestTemplateReady, toE164 } from './notify/whatsapp.js';
import { toSaCellE164 } from './notify/e164.js';
import {
  DOC_REQUEST_DOCS,
  DOC_REQUEST_LINK_DAYS,
  DOC_REQUEST_UPLOADS_PER_HOUR,
  aggregateDocRequestStatus,
  completeDocRequestUpload,
  DOC_REQUEST_STAGING_PREFIX,
  docRequestLinkPayload,
  docRequestSkipReason,
  fmtDocRequestExpiry,
  loadLinkedDocRequest,
  signDocRequestLinkToken,
  type DocRequestSendStatus,
} from './doc-requests.js';
import { findTeamBusy, type TeamBusyHit } from './team-busy.js';
import { isSlotRef } from '../../engine/src/formats.js';
import { DEFAULT_CRICKET_POINTS } from '../../engine/src/standings.js';
import {
  clubFixturedInVeterans,
  veteransLeagueKeysForClub,
  candidateHandle,
  isVeteransLeagueKey,
} from './veterans.js';
import type {
  AuditActor,
  AuditChange,
  AuditEntry,
  AuditMention,
  CaptainsReport,
  Club,
  PendingClubSignup,
  FixtureOfficials,
  ClubCommEvent,
  ClubSpec,
  CompetitionStructure,
  DirectoryClub,
  League,
  RequiredDoc,
  Membership,
  SeasonCalendar,
  SeasonRun,
  StageRun,
  StageSpec,
  Series,
  SeriesSchedule,
  Venue,
  TenantConfig,
  TenantPublicAddress,
  PendingScheduleSync,
  TutorialVideo,
  UserProfile,
  PlayerRegistration,
  VeteransAffiliatePublic,
  VeteransRequest,
  VeteransRequestPublic,
  VeteransCandidate,
  PostponementProposal,
  PostponementRequest,
  PlayerClearance,
  SquadRequest,
  AdminClearanceView,
  CertificateMeta,
  WithheldField,
  ScheduleChangeOrigin,
  SyncConflict,
  PendingPlayerSync,
  PlayerSyncReview,
  Umpire,
  Scorer,
  FixtureResultView,
} from './types.js';
import { displayNameProblem, normalizeDisplayName } from './display-name.js';
import { teamIdsForClub, resolveTeam } from './teams.js';
import { applySetSide, orphanSides, parseSetSide } from './set-side.js';
import { orgCopy } from './branding.js';
import { chairContactOf } from './club-contacts.js';
import {
  attachScorecardContext,
  captainsReportId,
  checkUmpireIds,
  draftScorecardAnswer,
  forwardCandidates,
  forwardReport,
  hasContact,
  loadLinkedReport,
  reportExpirySeconds,
  reportLink,
  MAX_FORWARDS,
  NOTICE_FAILED_ERROR,
  notifyOperatorsOfCorrection,
  parseCaptainsReportId,
  parseReportFields,
  ReportFlowError,
  ReportInputError,
  reportFixtureLine,
  reportView,
  stampScorecardAnswer,
  UNLISTED_SERIES_ID,
  CONSOLE_DAYS_DEFAULT,
  CONSOLE_DAYS_MAX,
  CONSOLE_STATUSES,
  type ConsoleStatusFilter,
  loadScorecardConsole,
} from './captains-reports.js';
import {
  createWithFreshId,
  MAX_PENDING_OFFICIALS,
  OFFICIAL_SIGNUPS_PER_HOUR,
  isSignupRole,
  parseContactChoice,
  planPendingMerge,
  signupBodyFrom,
  type SignupRole,
} from './official-signup.js';
import { findPendingDuplicates, findPossibleMatches } from '../../engine/src/officialMatches.js';
import {
  ERASED_PLACEHOLDER,
  eraseOfficial,
  previewOfficialErase,
  OfficialNotFoundError,
  type OfficialRoleKind,
} from './official-erase.js';
import {
  adminVoidSquadRequest,
  forwardSquadRequest,
  loadLinkedSquadRequest,
  parseSquadRequestId,
  resendSquadRequest,
  saveSquad,
  squadForwardCandidates,
  captainCandidates,
  captainCandidateId,
  teamCaptainCompetitions,
  squadLinkPayload,
  squadRequestView,
  SquadFlowError,
  squadLink,
  squadLinkExpired,
  expirySeconds as squadExpirySeconds,
} from './squad-requests.js';
import { isCaptainScope } from './captain-scope.js';
import { flushSquadOutbox } from './medicoach-sync/squads.js';
import { applyWhatsAppStatuses, parseStatuses } from './notify/whatsapp-status.js';
import {
  CorrectionIdempotencyKeySchema,
  SYNC_SIGNATURE_HEADER,
  SYNC_TIMESTAMP_HEADER,
  isoInstant,
  refAliasRefusedReason,
  UnsafePathSegmentError,
  verifySignature as verifySyncSignature,
} from './medicoach-sync-contract.js';
import { personSyncRefV2Key, SYNC_REF_V2_KEY_PATTERN, syncRefPepper } from './sync-ref-v2.js';
import { SCORECARD_ANSWER_PROBLEM, submissionProblems } from '../../engine/src/captainsReport.js';
import { hasFeature, hasModule } from './features.js';
import {
  resolveVertical,
  seasonLabel as tenantSeasonLabel,
  type ModuleKey,
  type Sport,
} from './vertical.js';
import { buildTenantConfig, type TenantBrandingInput } from './seed-core.js';
import {
  validateTenantSlug,
  validateSport,
  validateSeasonLabel,
  isSeasonLabelClear,
} from './tenant-validation.js';
import { grantTenantAdmin, addAdminMembership } from './tenant-admin.js';
import {
  originAllowed,
  originAllowedForTenant,
  canonicalWebOrigin,
  hasVanityWebOrigin,
  tenantWebOrigin,
} from './origins.js';
import { publicLabelFor } from './public-address.js';
import {
  clearanceAdminLink,
  clearanceChairLink,
  clearancesAdminListLink,
} from './clearance-links.js';
import {
  issueCertificate,
  ensureCertificateRecord,
  isCertifiable,
  CertificateNotIssuableError,
} from './certificates/issue.js';
import { normaliseSerial } from './certificates/serial.js';
import { purgePlayerCertificates as purgePlayerCertificatesShared } from './player-certificate-purge.js';
import { activeVerifyKeys, certSigner, type VerifyKey } from './certificates/signer.js';
import { validateCertTemplate, validateOrgContact } from './certificates/config.js';
import { validateFixtureReminders } from './fixture-reminders-config.js';
import {
  validateOfficialsContactLine,
  validateScorecardCorrectionRecipients,
} from './notices-config.js';
import { TENANT_UTC_OFFSET_MINUTES, tenantDate } from './tenant-time.js';
import {
  RegistrationClosedError,
  assertRegistrationOpen,
  servedTransferWindowStatus,
  validateTransferWindows,
} from './transfer-windows.js';
import { adminEmailsProvider, type AdminEmailsProvider } from './notify/admin-emails.js';
import { clearanceReminderClaimKey, clearanceReminderCommEvents } from './clearance-reminder.js';

// Strict date-only parsing for calendar validation — dayjs's lenient default would roll
// '2026-02-31' into March and store a date the operator never entered.
dayjs.extend(dayjsUtc);
dayjs.extend(dayjsCustomParseFormat);

const s3 = new S3Client({});

/**
 * Shared fallback set of how-to-use-the-app tutorial videos, used when a tenant has
 * no `tutorials` override on its config (so existing tenant rows need no migration).
 * `url`s are absolute public-S3 links built from TUTORIALS_BASE_URL (the TutorialAssets
 * bucket's HTTPS REST endpoint, set in sst.config) — the matching MP4s live under the
 * `tutorials/` key prefix, uploaded out-of-band (see docs/guides/tutorial-videos.md),
 * NOT shipped in the web build. Surfaced on the public /tutorials page and linked in the
 * chair onboarding email; `absUrl` passes these absolute URLs through unchanged. Order =
 * the on-screen numbering ({i+1}.).
 */
const TUTORIALS_BASE_URL = process.env.TUTORIALS_BASE_URL ?? '';
const tutorialUrl = (file: string) => `${TUTORIALS_BASE_URL}/tutorials/${file}`;
const DEFAULT_TUTORIALS: TutorialVideo[] = [
  { title: 'Creating your account', url: tutorialUrl('01-creating-account.mp4') },
  { title: 'Completing the affiliation form', url: tutorialUrl('02-affiliation.mp4') },
  { title: 'Uploading compliance forms', url: tutorialUrl('03-compliance-forms.mp4') },
  { title: 'Completing the CQI', url: tutorialUrl('04-cqi.mp4') },
  { title: 'Onboarding players', url: tutorialUrl('05-onboarding-players.mp4') },
  { title: 'Player clearances', url: tutorialUrl('06-clearances.mp4') },
  { title: 'Full walkthrough (all six steps)', url: tutorialUrl('00-full-walkthrough.mp4') },
];

/**
 * A tenant's tutorial videos. Falls back to the shared default set UNLESS the
 * tenant opted out via `tutorialsNoFallback` (see TenantConfig), in which case an
 * empty/absent override serves NO videos instead.
 */
const tutorialsFor = (config: TenantConfig | null): TutorialVideo[] =>
  config?.tutorials?.length
    ? config.tutorials
    : config?.tutorialsNoFallback
      ? []
      : DEFAULT_TUTORIALS;
const cognito = new CognitoIdentityProviderClient({});
const UPLOADS_BUCKET = process.env.UPLOADS_BUCKET!;
// Public TutorialAssets bucket (also hosts tenant logos under branding/<slug>/ —
// the login page shows logos unauthenticated, so the private Uploads bucket is
// wrong for them). Set in sst.config.ts; '' offline (logo upload is cloud-only).
const TUTORIALS_BUCKET = process.env.TUTORIALS_BUCKET ?? '';
const USER_POOL_ID = process.env.USER_POOL_ID!;
const MAX_DOC_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * Ceiling for EVERY signed-in presigned PUT (owner decision, Dec 2026): 15 MB. A presigned PUT
 * has no policy, so the size is bounded by signing the declared byte length as the request's
 * Content-Length (S3 refuses a body of any other size, the scouting presign's pattern): the
 * client sends `size`, {@link signedPutSize} checks it against the route's own cap (never above
 * this ceiling) and the presign pins it. The record routes (PATCH) keep their own size checks.
 */
export const SIGNED_IN_UPLOAD_MAX_BYTES = 15 * 1024 * 1024;

/** The declared upload size for a signed-in presigned PUT, or a typed 400. */
function signedPutSize(raw: unknown, routeMaxBytes: number): number {
  const max = Math.min(routeMaxBytes, SIGNED_IN_UPLOAD_MAX_BYTES);
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0)
    throw new HttpError(
      400,
      'the file size is missing — reload the page and attach the file again',
      { code: 'UPLOAD_SIZE_REQUIRED' },
    );
  if (raw > max)
    throw new HttpError(400, `the file must be ${max / (1024 * 1024)} MB or smaller`, {
      code: 'UPLOAD_TOO_LARGE',
      maxBytes: max,
    });
  return raw;
}

/**
 * Dev-only local upload sink (self-serve onboarding): true only for `dev:local`
 * (STAGE=local + LOCAL_UPLOADS_DIR set by src/local/server.ts, or an int test that
 * sets both directly). Every behavior change gated on this stays byte-identical to
 * prod otherwise — see the /local-uploads/* routes and the doc-intake presign /
 * view-url branches below.
 */
const isLocalUploadsMode = (): boolean =>
  process.env.STAGE === 'local' && !!process.env.LOCAL_UPLOADS_DIR;

/**
 * Provision a passwordless invite/signup user, translating Cognito's email-format
 * rejection into a clean 400. The pool is `usernames:['email']`, so AdminCreateUser
 * requires an email-format Username; an address that passes EMAIL_RE but Cognito rejects
 * (e.g. leading/trailing/double dots) throws InvalidParameterException — which must read
 * as "fix the address", not surface as an opaque 500 (see Sentry DOLPHINS-API-1 / -WEB-1).
 */
async function provisionInviteUser(
  email: string,
  opts: { emailVerified?: boolean } = {},
): Promise<string> {
  return (await provisionInviteLogin(email, opts)).sub;
}

/** {@link provisionInviteUser}, also saying whether the login was created by this call. */
async function provisionInviteLogin(
  email: string,
  opts: { emailVerified?: boolean } = {},
): Promise<{ sub: string; created: boolean }> {
  try {
    return await ensurePasswordlessUserDetailed(cognito, USER_POOL_ID, email, opts);
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'InvalidParameterException')
      throw new HttpError(400, 'enter a valid email address');
    throw err;
  }
}

/**
 * Doc-key gate for NEW uploads: the key must be an active (non-archived), non-form
 * entry in the tenant's resolved catalogue. Rejecting here (before any S3 or record
 * work) is what stops a stale pre-deploy SPA tab writing retired or arbitrary keys —
 * the orphaned-PII state cleanup-club-inventory exists to remove (ADR 0009).
 */
function requireUploadableDoc(cfg: TenantConfig | null, key: string): RequiredDoc {
  const doc = activeRequiredDocs(cfg).find((d) => d.key === key);
  if (!doc || doc.kind === 'form') throw new HttpError(400, `unknown document key "${key}"`);
  return doc;
}

/**
 * Doc-key gate for operations on EXISTING records (view/replace/delete): the
 * tenant's catalogue ∪ keys already stored on the club, so a since-removed or
 * archived key's file stays viewable and deletable — that IS the cleanup path the
 * catalogue's referrer delete guard points operators at. Returns undefined for a
 * stored-only key (callers then derive behavior from the stored meta shape).
 */
function requireStoredOrCatalogueDoc(
  cfg: TenantConfig | null,
  key: string,
  club: Club,
  opts?: {
    /**
     * Reject a form-satisfied doc. Set by the RECORD path: a form doc is satisfiable
     * only by its on-platform form, so accepting a file record against one would let a
     * rep presign under some other key, PUT a file, then record it as `exco` and flip
     * the flag without ever completing the committee form — the exact bypass the
     * kind==='form' gate on POST /clubs/:id/exco exists to prevent. `assertOwnObjectKey`
     * does not help here: it binds the tenant/club prefix, not the docKey segment.
     */
    rejectForm?: boolean;
  },
): RequiredDoc | undefined {
  const doc = resolveRequiredDocs(cfg).find((d) => d.key === key);
  if (doc) {
    if (opts?.rejectForm && doc.kind === 'form') {
      throw new HttpError(400, `"${key}" is completed on the platform, not by uploading a file`);
    }
    return doc;
  }
  const stored =
    (club.docs && key in club.docs) || (club.docMeta && key in (club.docMeta as object));
  if (!stored) throw new HttpError(400, `unknown document key "${key}"`);
  return undefined;
}

/**
 * Whether a doc behaves as multi-file. A catalogue entry answers directly; a retired
 * key answers off its stored meta shape (a files[] array only ever comes from the
 * multi-file path, so the shape is authoritative).
 */
function isMultiFileDoc(doc: RequiredDoc | undefined, storedMeta: unknown): boolean {
  if (doc) return !!doc.multiFile;
  return Array.isArray((storedMeta as { files?: unknown } | null)?.files);
}

/**
 * A recorded objectKey must live under this club's own S3 prefix. view-url and
 * the safeguarding DELETE presign/delete whatever is on record, so record
 * integrity IS their security gate — without this check a rep could record a
 * foreign club's key and then read (or S3-delete) that club's PII through their
 * own record. `local/` is the no-S3 local-dev sentinel.
 */
function assertOwnObjectKey(tenant: string, clubId: string, objectKey: string): void {
  if (objectKey.startsWith('local/')) return;
  if (!objectKey.startsWith(`${tenant}/${clubId}/`)) {
    throw new HttpError(400, 'objectKey does not belong to this club');
  }
}

/** Apply assertOwnObjectKey to every file reference inside a docMeta patch. */
function assertDocMetaObjectKeys(
  tenant: string,
  clubId: string,
  docMeta: Record<string, unknown>,
): void {
  for (const value of Object.values(docMeta)) {
    const m = value as { objectKey?: unknown; files?: unknown } | null;
    if (typeof m?.objectKey === 'string') assertOwnObjectKey(tenant, clubId, m.objectKey);
    if (Array.isArray(m?.files)) {
      for (const f of m.files as { objectKey?: unknown }[]) {
        if (typeof f?.objectKey === 'string') assertOwnObjectKey(tenant, clubId, f.objectKey);
      }
    }
  }
}

// docMeta normalization lives in catalogue.ts so the import CLIs (which write through
// repo and cannot import this module) share ONE definition — a hand-copied replica would
// drift and silently corrupt stored compliance records. Aliased to the historical names
// used throughout the routes below.
const safeguardingMeta = normalizeDocMeta;
const safeguardingValue = docMetaValue;

// Fail the Lambda's init, not a request, when a dev-only trust path is switched on where it must
// never be (LOCAL_AUTH on prod or a Lambda; no STAGE on a Lambda). See runtime-guard.ts.
assertApiRuntimeSafe();

const app = new Hono<HonoEnv>();

// CORS trust (localhost, *.cloudfront.net, enumerated vanity hosts, and the wildcard
// suffix once armed) lives in ./origins. Link/anti-phishing validation uses the
// stricter originAllowedForTenant there — see docs/architecture/0007.
app.use(
  '*',
  cors({
    origin: (origin) => (origin && originAllowed(origin) ? origin : undefined),
    // x-dev-auth is the local-dev identity header, needed only by the offline stack (the API
    // trusts it only when LOCAL_AUTH=1 — see auth.ts), so prod does not advertise it. x-tenant
    // stays: the SPA sends it on every stage and prod simply ignores it. This middleware is the
    // ONLY CORS answer: gateway CORS is off (owner decision, Dec 2026; API_GATEWAY_CORS in
    // infra/security-headers.ts), so preflights for every route land here, before auth
    // (test/cors-preflight.int.test.ts).
    allowHeaders:
      process.env.STAGE === 'prod'
        ? ['content-type', 'authorization', 'x-tenant']
        : ['content-type', 'authorization', 'x-tenant', 'x-dev-auth'],
    maxAge: 3600,
  }),
);

// Audit trail (ADR 0023): one entry per change, written after the handler. Right after CORS so
// every route runs inside the request's audit scope. See audit-middleware.ts.
app.use('*', auditMiddleware);

const now = () => new Date().toISOString();

/**
 * The audit actor of a public link (ADR 0023): the link kind and, where the link was addressed
 * to someone, their opaque member id — never the token. A self-registration link has no
 * recipient (`…:shared`).
 */
function linkActor(
  via: string,
  recipient: { kind?: string; id?: string } = {},
  keyId?: string,
): AuditActor {
  return {
    kind: 'link',
    key: `link:${via}:${keyId ?? recipient.id ?? 'shared'}`,
    via,
    ...(recipient.kind ? { recipientKind: recipient.kind } : {}),
    ...(recipient.id ? { recipientId: recipient.id } : {}),
  };
}

/** Record a person-triggered send's outcome counts on the request's audit entry. */
function auditSendCounts(results: ReadonlyArray<{ status: string }>): void {
  safeAudit(() => {
    const n = (s: string) => results.filter((r) => r.status === s).length;
    auditSet({ counts: { sent: n('sent'), failed: n('failed'), skipped: n('skipped') } });
  });
}

/**
 * Record what a registration created: the player row (label: their name; the registered fields
 * from nothing, identity and contacts masked — audit-records.ts), and the clearance or review it
 * opened with its fields (each naming the player by a `player` mention, so erasure finds it).
 */
function auditRegistration(clubId: string, result: RegisterPlayerOutcome): void {
  safeAudit(() => {
    if (
      result.outcome !== 'created' &&
      result.outcome !== 'review-opened' &&
      result.outcome !== 'clearance-opened'
    )
      return;
    auditPlayer(clubId, null, result.player, 'create');
    if (result.outcome === 'clearance-opened')
      auditClearance(null, result.clearance, 'create', { clubId });
    if (result.outcome === 'review-opened')
      auditTarget({
        type: 'registration-review',
        id: result.reviewId,
        clubId,
        op: 'create',
        changes: registrationReviewChanges(null, result.review),
        mentions: [playerMention(result.player.naturalKey, playerLabel(result.player), clubId)],
      });
  });
}

/**
 * A `player` mention (natural key + name): puts the entry in the player's history. `clubId` is
 * the player's club at that moment, so deleting that club strips the name (audit.redactAuditClub).
 */
const playerMention = (naturalKey: string, name: string | undefined, clubId: string) => ({
  type: 'player',
  id: naturalKey,
  ...(name ? { label: name } : {}),
  clubId,
});

/**
 * The club whose roster a clearance's player sits on: the destination when a registration
 * opened it (the row was created there) or once it resolved in the destination's favour, else
 * the source club (a rep's request names a player still on the source roster).
 */
const clearancePlayerClubId = (c: PlayerClearance): string =>
  c.origin === 'registration' || c.status === 'approved' || c.status === 'admin-override'
    ? c.toClubId
    : c.fromClubId;

/**
 * Record a player row as a target of its club (label: the name), with its field changes
 * (`before` null ⇒ registered, `after` null ⇒ removed). See audit-records.ts `playerChanges`.
 */
function auditPlayer(
  clubId: string,
  /** AUDIT_UNKNOWN (a failed audit-only read): the target is recorded with no diff. */
  before: PlayerRegistration | null | AuditUnknown,
  after: PlayerRegistration | null,
  op: string,
): void {
  safeAudit(() => {
    const known = auditKnown(before);
    const row = after ?? (known ? before : null);
    if (!row) return;
    // Past the target cap (a large roster commit) the row is only counted as truncated: no
    // label or diff is built for it.
    if (!auditTargetRoom('player', row.naturalKey)) {
      auditTarget({ type: 'player', id: row.naturalKey, op });
      return;
    }
    auditTarget({
      type: 'player',
      id: row.naturalKey,
      clubId,
      label: playerLabel(row),
      op,
      changes: known ? playerChanges(before, after) : [],
    });
  });
}

/**
 * Record a clearance (no label: the player is named only by the `player` mention, which erasure
 * scrubs), its changes (status, both clubs with `ref`s, reasons masked), and mentions of the
 * player and both clubs — so the entry sits in the player's and both clubs' histories.
 */
function auditClearance(
  before: PlayerClearance | null,
  after: PlayerClearance,
  op: string,
  opts: { clubId?: string; changes?: AuditChange[] } = {},
): void {
  safeAudit(() => {
    auditTarget({
      type: 'clearance',
      id: after.id,
      clubId: opts.clubId ?? after.fromClubId,
      op,
      // Past the target cap the target is only counted: skip building its diff.
      changes: auditTargetRoom('clearance', after.id)
        ? [...clearanceChanges(before, after), ...(opts.changes ?? [])]
        : [],
      mentions: [
        playerMention(after.playerNaturalKey, after.playerName, clearancePlayerClubId(after)),
        { type: 'club', id: after.fromClubId, label: after.fromClubName },
        { type: 'club', id: after.toClubId, label: after.toClubName },
      ],
    });
  });
}

/**
 * An accepted veterans request: the request and the player row's veterans club, each before
 * (as the repo read them) → after, on the primary club.
 */
function auditVeteransAccept(accepted: {
  request: VeteransRequest;
  player: PlayerRegistration;
  previous: { request: VeteransRequest; player: PlayerRegistration };
}): void {
  const { request, player, previous } = accepted;
  auditVeteransRequest(previous.request, request, 'accept', request.primaryClubId);
  safeAudit(() =>
    auditTarget({
      type: 'player',
      id: player.naturalKey,
      clubId: request.primaryClubId,
      label: playerLabel(player),
      op: 'update',
      changes: playerChanges(previous.player, player),
    }),
  );
}

/** Record a veterans request (status, both clubs, note / reason masked) and its player. */
function auditVeteransRequest(
  before: VeteransRequest | null,
  after: VeteransRequest,
  op: string,
  clubId: string,
): void {
  safeAudit(() => {
    auditTarget({
      type: 'veterans-request',
      id: after.id,
      clubId,
      op,
      changes: veteransRequestChanges(before, after),
      mentions: [
        ...(after.playerNaturalKey
          ? [playerMention(after.playerNaturalKey, after.playerName, after.primaryClubId)]
          : []),
        { type: 'club', id: after.primaryClubId, label: after.primaryClubName },
        { type: 'club', id: after.veteransClubId, label: after.veteransClubName },
      ],
    });
  });
}

/**
 * The TENANT's calendar day, not the Lambda's. Lambda runs UTC and the union is UTC+2,
 * so a plain `dayjs()` here is still on yesterday until 02:00 local — long enough for a
 * chair to see fixtures in the portal (which reads the browser's local day) while the
 * broadcast, and the club-facing `GET /series` projection, refuse them, on the one
 * morning that matters. Shared by both so the two read gates can never disagree.
 */
const tenantToday = () => dayjs().utcOffset(TENANT_UTC_OFFSET_MINUTES).format('YYYY-MM-DD');

/** The player registration link as a club read shows it: whether one is live, never the token. */
type PlayerRegLinkState = { createdAt: string; expiresAt?: string };

/** A club record as the API hands it out: the reg-link token replaced by its presence. */
type ClientClub = Omit<Club, 'playerRegLink' | 'commLog'> & {
  playerRegLink?: PlayerRegLinkState;
  commLog?: Array<Omit<ClubCommEvent, 'idempotencyKey'>>;
};

/**
 * Every club record the API returns goes through here. It surfaces the denormalized player
 * count as `players` (no N+1 COUNT) and strips the player registration link's token: a club
 * read says only whether a link is live and since when. The token itself leaves the server
 * only from the mint and the audited copy route (POST /clubs/:id/reg-link[/copy]).
 */
function clientClub(club: Club): ClientClub {
  const { playerRegLink: link, commLog, ...base } = club;
  // A send's idempotency key is server bookkeeping, and stored reg-link events (written before
  // the key was hashed) embed the live token in it: no comm-log event carries it out.
  const rest = commLog
    ? { ...base, commLog: commLog.map(({ idempotencyKey: _key, ...e }) => e) }
    : base;
  const players = (club as { playerCount?: number }).playerCount ?? 0;
  if (!link) return { ...rest, players };
  const expiresAt = (link as { expiresAt?: string }).expiresAt;
  return {
    ...rest,
    players,
    playerRegLink: { createdAt: link.createdAt, ...(expiresAt ? { expiresAt } : {}) },
  };
}

/**
 * The resolved doc catalogue with operator-only tooling fields stripped: matchHints
 * feed the operator bulk-intake classifier and have no business on a tenant-facing
 * (let alone unauthenticated) payload. Archived entries ride along — the SPA needs
 * them to render already-stored files — flagged so counts exclude them.
 */
function publicRequiredDocs(cfg: TenantConfig | null): Omit<RequiredDoc, 'matchHints'>[] {
  return resolveRequiredDocs(cfg).map(({ matchHints: _hints, ...rest }) => rest);
}

// ─────────────── Local-only upload sink (dev:local; 404 elsewhere) ───────────────

/**
 * `local/`-key bytes only. `..` and anything outside this charset is rejected before
 * touching the filesystem — this route has no auth (it's the local PUT/GET twin of a
 * presigned URL, and the local server only ever binds localhost).
 */
const LOCAL_UPLOAD_KEY_RE = /^[A-Za-z0-9._/-]+$/;

/** Screen and resolve a `/local-uploads/local/...` request path to its on-disk file. */
function localUploadFilePath(reqPath: string): string {
  const key = reqPath.slice('/local-uploads/'.length); // 'local/<slug>/<clubId>/<file>'
  if (key.includes('..') || !LOCAL_UPLOAD_KEY_RE.test(key)) {
    throw new HttpError(400, 'invalid upload path');
  }
  return path.join(process.env.LOCAL_UPLOADS_DIR!, key.slice('local/'.length));
}

/** Cheap hardening on the no-auth local PUT sink — a real S3 presigned PUT is bounded
 *  by the size the presign call itself declared; this dev-only twin has no such
 *  server-side check otherwise, so an oversized body could exhaust local disk. Set well
 *  above every real MAX_*_BYTES cap in this file (10MB docs / 2MB structure workbooks)
 *  so it never blocks a legitimate local upload, only a runaway one. */
const LOCAL_UPLOAD_PUT_MAX_BYTES = 12 * 1024 * 1024; // 12 MB

/** The `ct` query param on the local GET twin is client-supplied (it stands in for the
 *  Content-Type an S3 presigned GET would carry) — allowlisted to the platform's known
 *  document/spreadsheet/image mime set rather than echoed verbatim, so it can't be used
 *  to make a browser render arbitrary stored bytes as e.g. `text/html`. Anything outside
 *  this set falls back to `application/octet-stream` (forces a download, never inline
 *  script execution). The DOC_FORMAT_MIME spread already covers image/jpeg + image/png
 *  (compliance docs accept phone photos/scans via `accepts`), so the explicit pair below
 *  is redundant today; it stays because those are also ID_DOC_TYPES' values (declared
 *  further down this file, so not importable here without a forward reference), and ID
 *  uploads must keep resolving even if a future format edit drops images from the
 *  compliance map. text/csv is the roster-intake workbook type. */
const LOCAL_UPLOAD_ALLOWED_CONTENT_TYPES = new Set<string>([
  ...Object.values(DOC_FORMAT_MIME),
  'image/jpeg',
  'image/png',
  'text/csv',
]);

/** No-auth local twin of an S3 presigned PUT — dev:local only (see isLocalUploadsMode). */
app.put('/local-uploads/local/*', async (c) => {
  if (!isLocalUploadsMode()) throw new HttpError(404, 'not found');
  const filePath = localUploadFilePath(c.req.path);
  const body = Buffer.from(await c.req.arrayBuffer());
  if (body.length > LOCAL_UPLOAD_PUT_MAX_BYTES) {
    throw new HttpError(
      400,
      `upload exceeds the ${LOCAL_UPLOAD_PUT_MAX_BYTES / (1024 * 1024)}MB local sink limit`,
    );
  }
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, body);
  return c.json({ ok: true });
});

/**
 * No-auth local twin of an S3 presigned POST — dev:local only (see isLocalUploadsMode). Takes
 * the multipart form the SPA sends to a POST grant and stores its `file` part. Same size cap as
 * the PUT twin; the real size/type bound is the submit's HEAD check.
 */
app.post('/local-uploads/local/*', async (c) => {
  if (!isLocalUploadsMode()) throw new HttpError(404, 'not found');
  const filePath = localUploadFilePath(c.req.path);
  const form = await c.req.parseBody();
  const file = form['file'];
  if (!(file instanceof Blob)) throw new HttpError(400, 'missing file part');
  if (file.size > LOCAL_UPLOAD_PUT_MAX_BYTES) {
    throw new HttpError(
      400,
      `upload exceeds the ${LOCAL_UPLOAD_PUT_MAX_BYTES / (1024 * 1024)}MB local sink limit`,
    );
  }
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, Buffer.from(await file.arrayBuffer()));
  return c.body(null, 204);
});

/** No-auth local twin of an S3 presigned GET — dev:local only (see isLocalUploadsMode). */
app.get('/local-uploads/local/*', async (c) => {
  if (!isLocalUploadsMode()) throw new HttpError(404, 'not found');
  const filePath = localUploadFilePath(c.req.path);
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch {
    throw new HttpError(404, 'not found');
  }
  const requestedCt = c.req.query('ct');
  const ct =
    requestedCt && LOCAL_UPLOAD_ALLOWED_CONTENT_TYPES.has(requestedCt)
      ? requestedCt
      : 'application/octet-stream';
  c.header('Content-Type', ct);
  c.header('Content-Disposition', 'inline');
  return c.body(new Uint8Array(bytes));
});

// ───────────────────────── Public routes ─────────────────────────

/** Tenant branding by host (or ?tenant= / x-tenant in dev). No auth. */
app.get('/tenant', async (c) => {
  // Every presented label goes through the public-address lookup (ADR 0024): an unknown or
  // retired label is a 404 (the SPA shows "This club isn't available"); 400 only when the
  // request presented nothing at all.
  let resolved = await resolveTenant(c);
  const queryLabel = c.req.query('tenant');
  if (!resolved && queryLabel) resolved = await resolveLabel(queryLabel.toLowerCase());
  if (!resolved) throw new HttpError(400, 'unknown tenant');
  if (!resolved.tenant) throw new HttpError(404, 'tenant not found');
  const tenant = resolved.tenant;
  const config = await repo.getTenantConfig(tenant);
  if (!config) throw new HttpError(404, 'tenant not found');
  // Only branding + deadline + the catalogues are public; knownClubs gates behind
  // auth. Leagues are non-sensitive (names only) and the affiliation picker needs
  // them, so they ride the already-fetched tenant payload.
  return c.json({
    tenant: config.tenant,
    branding: config.branding,
    // The sport vertical + season label drive terminology and module gating on every
    // surface, public pages included. Absent sport ⇒ the client resolves cricket.
    sport: config.sport,
    seasonLabel: config.seasonLabel,
    submissionDeadline: config.submissionDeadline,
    leagues: config.leagues ?? [],
    // The compliance-doc catalogue (ADR 0009, reversing ADR 0005's omission): doc
    // names/flags are as public as league and district names — the rep portal reads
    // only this payload, and the tenant's requirements are published to clubs anyway.
    // matchHints (operator tooling) are stripped; legacy rows resolve to the defaults.
    requiredDocs: publicRequiredDocs(config),
    // District names are as public as league names — signup/affiliation pickers
    // need them. Legacy rows without the field resolve to the shared defaults.
    districts: resolveDistricts(config),
    // How-to-use-the-app videos for the public /tutorials page (non-sensitive; falls
    // back to the shared default set when the tenant has no override).
    tutorials: tutorialsFor(config),
    // Per-tenant feature flags (boolean map; defaults resolve client/server-side
    // via hasFeature/useFeature, so an empty map is a valid "all defaults" state).
    features: config.features ?? {},
    // Season calendars (ADR 0008). As public as league and district names — they are
    // the union's published playing dates, carry no personal data, and the admin
    // create-series form reads them off this already-fetched payload. Operator-only to
    // WRITE (stripped from PUT /tenant/config); public to read.
    calendars: config.calendars ?? [],
    // Which results-posts template the admin page draws with (a registry key, no personal
    // data). Operator-only to WRITE; absent ⇒ no template configured.
    ...(config.resultPosts ? { resultPosts: config.resultPosts } : {}),
    // No `competitionDefaults`: the three fields the anonymous payload used to allowlist
    // (matchFormats/matchDays/timeSlots) reverted to built-ins, and the two that survive —
    // travel cost and venue aliases — are operational detail nobody on a public page reads,
    // so they stay on the authenticated GET /tenant/config.
    // Transfer windows are published union dates (no personal data). The STATUS is computed
    // here, on the tenant's calendar day, so the public form never trusts the device clock at
    // a window boundary. Absent status ⇔ no windows ⇔ unrestricted.
    transferWindows: config.transferWindows ?? [],
    transferWindowStatus: servedTransferWindowStatus(config),
    // Structures are deliberately NOT here. They are only needed by the authenticated
    // "Start a season" flow, and GET /tenant is unauthenticated and hit on every public
    // page load — serving up to 50 structures × 20 stages of competition configuration
    // anonymously is payload nobody on that path reads. The admin console fetches them
    // from GET /tenant/config instead.
  });
});

/**
 * Public certificate verification (QR target). The serial is the capability: 100 random bits,
 * normalised the way people retype codes. Unknown (or malformed, or erased) ⇒ one uniform 404.
 * A VALID certificate returns its facts with the MASKED ID (never the full ID or DOB), the
 * tenant's branding for theming, and the signed payload + verifying key. A REVOKED one returns
 * status only — a revoked certificate's assertions must not stay publicly readable. The tenant
 * comes from the CERT# item, never the request host (the page is served on the platform host).
 */
app.get('/verify/:serial', async (c) => {
  c.header('Cache-Control', 'no-store');
  const serial = normaliseSerial(c.req.param('serial'));
  const record = serial ? await repo.getCertificateBySerial(serial) : null;
  if (!record) throw new HttpError(404, 'not found');
  // The read entry lands in the certificate's tenant (an anonymous public check).
  auditSet({ tenant: record.tenant });
  if (record.status === 'revoked') {
    return c.json({
      serial: record.serial,
      status: 'revoked',
      issuedAt: record.issuedAt,
      revokedAt: record.revokedAt,
    });
  }
  const cfg = await repo.getTenantConfig(record.tenant);
  // The verifying key travels with the record (rotation-safe). A record without one predates
  // that and shouldn't exist; fall back to the live key, reported so it gets noticed. A key
  // failure must not turn a valid certificate into an error page — the registry lookup is the
  // real proof — so the key is then simply omitted.
  let publicKeyPem: string | null = record.publicKeyPem ?? null;
  if (!publicKeyPem) {
    Sentry.captureMessage(`verify: CERT#${record.serial} has no stored publicKeyPem`);
    try {
      publicKeyPem = await certSigner().publicKeyPem();
    } catch (err) {
      Sentry.captureException(err);
      console.error('verify: public key unavailable', err);
    }
  }
  return c.json({
    serial: record.serial,
    status: 'valid',
    issuedAt: record.issuedAt,
    playerName: record.playerName,
    idNumberMasked: record.idNumberMasked,
    fromClubName: record.fromClubName,
    toClubName: record.toClubName,
    effectiveDate: record.effectiveDate,
    orgName: record.orgName,
    tenantBranding: {
      name: cfg ? orgCopy(cfg).name : record.orgName,
      logoUrl: cfg?.branding?.logoUrl ?? '',
      colors: cfg?.branding?.colors ?? {},
    },
    // sha256 of the stored PDF: lets the verify page check a PDF file the viewer holds.
    sha256: record.sha256,
    signedPayload: record.signedPayload,
    kid: record.kid,
    publicKeyPem,
  });
});

/**
 * Public key directory: the active certificate signing key(s) as { kid, publicKeyPem,
 * fingerprint } (SHA-256 of the DER SPKI, colon hex). Third parties pin the fingerprint once,
 * out of band, then verify signedPayload JWS offline without trusting per-request responses.
 * Fail-soft like /verify's key fallback: a key failure is an empty list + Sentry, not a 500.
 */
app.get('/verify-keys', async (c) => {
  let keys: VerifyKey[] = [];
  try {
    keys = await activeVerifyKeys();
  } catch (err) {
    Sentry.captureException(err);
    console.error('verify-keys: signing key unavailable', err);
  }
  return c.json(keys);
});

/**
 * The tenant's club directory with malformed entries dropped. The field is typed
 * DirectoryClub[] but rows can predate the feature or be hand-edited, so readers
 * never trust the shape.
 */
function directoryClubs(cfg: TenantConfig | null | undefined): DirectoryClub[] {
  if (!cfg || !Array.isArray(cfg.knownClubs)) return [];
  return cfg.knownClubs.filter(
    (e): e is DirectoryClub =>
      !!e &&
      typeof e === 'object' &&
      typeof (e as DirectoryClub).id === 'string' &&
      // The id becomes a clearance partition-key component — constrain stored values to
      // clubIdFromName's exact output alphabet so a hand-edited row can't inject key
      // structure (e.g. a '#' delimiter).
      /^[a-z0-9-]+$/.test((e as DirectoryClub).id) &&
      typeof (e as DirectoryClub).name === 'string' &&
      !!(e as DirectoryClub).name.trim(),
  );
}

/**
 * Validate an optional veterans second-club declaration (capture-only — the union polices
 * eligibility manually). Shared by public registration, admin player-create and the veterans-club
 * PUT so the guards can't drift apart: trims the raw id; treats an empty/absent value as "none"
 * (returns undefined); rejects the player's OWN club (400); requires an ON-SYSTEM club — a
 * directory (off-system) id has no club item and correctly fails `getClub` (400). The returned
 * name is DERIVED server-side from the validated club, never trusted from the client. Callers that
 * require a value (the PUT) enforce non-empty at their call site before calling this.
 */
async function resolveVeteransClub(
  tenant: string,
  raw: unknown,
  ownClubId: string,
): Promise<{ id: string; name: string } | undefined> {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id) return undefined;
  if (id === ownClubId) throw new HttpError(400, 'veterans club cannot be your own club');
  const vc = await repo.getClub(tenant, id);
  if (!vc) throw new HttpError(400, 'unknown veterans club');
  return { id: vc.id, name: vc.name };
}

/**
 * Resolve a player registration token for `clubId`, or refuse: 400 without a token, 404 for an
 * unknown token, one minted for another club (a club-signup token has no clubId, so it never
 * matches) or one that is not the club's current `playerRegLink` pointer, 410 `link_expired` once an expiring link is past its `expiresAt`. A legacy link
 * (no `expiresAt`) keeps working and is counted (reg-links.ts).
 */
async function resolveRegLink(
  token: string | undefined,
  clubId: string,
): Promise<{ tenant: string; clubId?: string; expiresAt?: number }> {
  if (!token) throw new HttpError(400, 'missing token');
  const resolved = await repo.getToken(token);
  if (!resolved || resolved.clubId !== clubId) {
    throw new HttpError(404, 'invalid registration link');
  }
  // The token must ALSO be the club's current link (resolveSignupTenant makes the same check).
  // A token row alone is not enough: two renewals racing, a pointer write that failed after the
  // token put, or an old token whose delete failed would otherwise stay live and unrevocable,
  // since "regenerate" deletes only the token the pointer names.
  const club = await repo.getClub(resolved.tenant, clubId);
  if (!club || club.playerRegLink?.token !== token) {
    throw new HttpError(404, 'invalid registration link');
  }
  const refused = regLinkExpired(
    resolved,
    Date.now(),
    await unexpiringRefusedAfterMs('registration', repo.getLinkLegacyConfig),
  );
  if (refused === 'retired') {
    // A legacy link (no expiresAt) past the stored cutoff (link-legacy.ts): the owner retired
    // every pre-expiry link. Same status and code as an expired link, so the page shows its
    // "ask for a new one" state; the message says why.
    throw new HttpError(
      410,
      'this registration link has been retired: ask your club for its new registration link',
      { code: 'link_expired', reason: 'retired' },
    );
  }
  if (refused) {
    throw new HttpError(410, 'this registration link has expired: ask your club for a new one', {
      code: 'link_expired',
    });
  }
  auditSet({ tenant: resolved.tenant, actor: linkActor('player-registration') });
  return resolved;
}

/**
 * Validate a registration link → returns the club name. Token self-describes tenant. The page
 * reads `?t=` on first load only; the POSTs carry the token in the body (reg-links.ts).
 */
app.get('/register/:clubId', async (c) => {
  const clubId = c.req.param('clubId');
  const resolved = await resolveRegLink(c.req.query('t'), clubId);
  const club = await repo.getClub(resolved.tenant, clubId);
  if (!club) throw new HttpError(404, 'club not found');
  // The tenant league catalogue rides along so the public Team dropdown can populate and
  // the POST handler can validate the chosen team against real keys (names only — same
  // non-sensitive set already exposed on /tenant).
  const cfg = await repo.getTenantConfig(resolved.tenant);
  // Sibling clubs for the "club for which last registered" dropdown, merged with
  // the operator-managed club directory (clubs that exist in the real world but
  // aren't on the system yet). Dedup by slug AND normalized name against ALL real
  // clubs — including the link club, which is its own dropdown option — so a
  // directory entry vanishes the moment the real club signs up. Public
  // (token-gated) exposure of id+name ONLY — the same projection reps get from
  // /clubs/directory; club names are non-sensitive here.
  const realClubs = await repo.listClubs(resolved.tenant);
  const takenIds = new Set(realClubs.map((cl) => cl.id));
  const takenNames = new Set(realClubs.map((cl) => cl.name.trim().toLowerCase()));
  const directory = directoryClubs(cfg).filter(
    (e) => !takenIds.has(e.id) && !takenNames.has(e.name.trim().toLowerCase()),
  );
  return c.json({
    tenant: resolved.tenant,
    clubId: club.id,
    clubName: club.name,
    leagues: cfg?.leagues ?? [],
    // District picker for the public registration form — same non-sensitive set
    // already exposed on /tenant.
    districts: resolveDistricts(cfg),
    clubs: [
      ...realClubs.filter((cl) => cl.id !== club.id).map((cl) => ({ id: cl.id, name: cl.name })),
      ...directory.map((e) => ({ id: e.id, name: e.name, directory: true as const })),
    ].sort((a, b) => a.name.localeCompare(b.name)),
  });
});

/** Submit a player registration. No auth; dedup + POPIA consent enforced. */
/**
 * The stored playing position for a registration: validated against the vertical's list for a
 * 'positions'-profile tenant (absent/blank is allowed), never stored for a cricket-profile one.
 */
function resolvePosition(cfg: TenantConfig | null, position: unknown): string | undefined {
  const profile = resolveVertical(cfg);
  if (profile.playerProfile !== 'positions') return undefined;
  if (position == null || (typeof position === 'string' && position.trim() === ''))
    return undefined;
  if (typeof position !== 'string' || !profile.positions.includes(position.trim())) {
    throw new HttpError(400, 'unknown position');
  }
  return position.trim();
}

app.post('/register/:clubId', async (c) => {
  const clubId = c.req.param('clubId');
  // The token rides in the body (`token`) from the current page, `?t=` from an older one.
  const posted: unknown = await c.req.json().catch(() => null);
  const token = postedSignupToken(posted, c.req.query('t'));
  const resolved = await resolveRegLink(token, clubId);
  await refuseWriteWhileErasing(c, resolved.tenant);
  // Same per-token cap as the presign route (shared counter). The submit is unauthenticated
  // and the previous-club path below is a write primitive aimed at a club the caller names:
  // it reveals whether an ID number is registered there, flips that player to
  // 'clearance-pending', and — since a DECLARED previous club now opens a clearance whether or
  // not it rosters the player — can put a pending item in ANY on-system club's queue for an
  // identity that club has never seen. None of that may be unthrottled.
  //
  // Three caps stack on this route: this per-token one, CLUB_INBOUND_PER_HOUR on the
  // DESTINATION club, and bumpClubSourceCounter on a named on-system PREVIOUS club (below) —
  // the last because naming a club now queues a clearance in its portal regardless of whether
  // it has ever rostered the player.
  //
  // The Turnstile bot check runs first (turnstile.ts), so a bot without a solved challenge
  // cannot even burn the link's hourly budget. Hono caches the parsed body, so the later
  // c.req.json() reads the same object.
  await verifyTurnstile(
    (posted as { turnstileToken?: unknown } | null)?.turnstileToken,
    'player-registration',
    sourceIpOf(c.env),
  );
  const allowed = await repo.bumpSignupTokenCounter(token!, now(), REGISTRATIONS_PER_HOUR);
  if (!allowed) throw new HttpError(429, 'too many registrations — please try again later');
  // cfg feeds the team/league validation below; the club read is the 404 check.
  const cfg = await repo.getTenantConfig(resolved.tenant);
  const regClub = await repo.getClub(resolved.tenant, clubId);
  if (!regClub) throw new HttpError(404, 'club not found');
  const body = await c.req.json<
    Partial<PlayerRegistration> & { lastClubId?: string; currentClubId?: string }
  >();
  // Full parity with the in-portal chair form (POST /clubs/:id/players): the public link
  // now captures the same Union field set, including an ID-document upload. `dob` is
  // derived server-side from the RSA ID, never trusted from the client.
  const required: Array<keyof PlayerRegistration> = [
    'firstName',
    'lastName',
    'idNumber',
    'race',
    'gender',
    'nationality',
    'cell',
    'team',
    'district',
  ];
  // Treat present-but-blank (whitespace-only) values as missing: a blank idNumber
  // would otherwise pass this gate and silently fall through to the name+dob key.
  const missing = required.filter((k) => {
    const v = body[k];
    return v == null || String(v).trim() === '';
  });
  if (missing.length) throw new HttpError(400, `missing required fields: ${missing.join(', ')}`);
  // SA citizens derive dob from the RSA ID; non-SA (passport) supply it directly.
  const dob = resolvePlayerDob(body);
  if (!dob) {
    throw new HttpError(
      400,
      'provide a valid 13-digit RSA ID, or a passport/visa number with date of birth',
    );
  }
  assertPlayerTeam(cfg, body.team!);
  const position = resolvePosition(cfg, body.position);
  const isMinor = computeIsMinor(dob);
  if (isMinor && !body.guardianName) {
    throw new HttpError(400, 'guardianName required for minors (POPIA)');
  }
  // The ID document is REQUIRED on the public path (full parity with the chair form, which
  // makes it mandatory client-side). Unlike the portal path there is no later authed step to
  // attach it, so it must ride on the submit. Validate it the same way the authed id-doc
  // record route does, and confirm the presigned objectKey was minted for this tenant/club.
  const idDocMeta = body.idDocMeta;
  if (!idDocMeta || !idDocMeta.objectKey) throw new HttpError(400, 'an ID document is required');
  if (
    typeof idDocMeta.size !== 'number' ||
    idDocMeta.size <= 0 ||
    idDocMeta.size > MAX_ID_DOC_BYTES
  ) {
    throw new HttpError(400, 'ID document must be a non-empty image/PDF under 5 MB');
  }
  if (idDocMeta.contentType && !ID_DOC_TYPES.has(idDocMeta.contentType)) {
    throw new HttpError(400, 'ID document must be an image or PDF');
  }
  // Only a key THIS link's presign minted: `staging/<tenant>/<clubId>/reg-<uuid>-id.<ext>`
  // (register-player.ts). Public uploads land under the top-level `staging/` prefix and are
  // copied to their final key below, so the browser never writes a key a row references, and
  // any other object (under the club prefix or elsewhere) is refused before the HEAD.
  if (!isPublicRegUploadKey(resolved.tenant, clubId, idDocMeta.objectKey)) {
    throw new HttpError(400, 'ID document upload not found — please attach it again');
  }
  const stagedKey = idDocMeta.objectKey;
  // The final key stays against the LINK club (`clubId`): that's where the presign minted the
  // objectKey, and the token authorizes writes under its prefix. The stored
  // idDocMeta.objectKey therefore lives under the link club's S3 prefix even when the
  // player lands on a DIFFERENT club below — safe because every delete/purge path keys
  // off the stored objectKey, never the club prefix, but non-obvious.
  const finalKey = publicRegFinalKey(resolved.tenant, clubId, stagedKey);
  assertOwnObjectKey(resolved.tenant, clubId, finalKey);
  // The size and type the form sent are only a claim: HEAD the stored object and keep ITS
  // size and type (the doc-request link's completeDocRequestUpload does the same). An object
  // that is missing, empty, over 5 MB or not an image/PDF is refused, and a bad one deleted.
  const storedDoc = await verifyPublicRegUpload(resolved.tenant, clubId, stagedKey);
  // Closed windows refuse before the club inbound/source caps are charged (the per-token counter
  // above already has been); the ID doc the form already uploaded is
  // referenced by nothing, so it is discarded (see discardPublicRegUpload).
  try {
    assertRegistrationOpen(cfg);
  } catch (err) {
    if (err instanceof RegistrationClosedError) {
      await discardPublicRegUpload(resolved.tenant, clubId, stagedKey);
    }
    throw err;
  }
  // Editable current/destination club: the player may register into a club OTHER than the
  // one whose public link they used. The link club (`clubId`) still owns the token, the
  // rate-limit counter, and the presigned ID-doc key; `destClubId` is only the roster the
  // player lands on. Registering into a different club needs no consent from that club — it
  // is the same registration path as the link club, just rate-limited per destination below.
  const currentClubId = typeof body.currentClubId === 'string' ? body.currentClubId.trim() : '';
  let destClubId = clubId;
  let destClub = regClub;
  if (currentClubId && currentClubId !== clubId) {
    const picked = await repo.getClub(resolved.tenant, currentClubId);
    if (!picked) throw new HttpError(400, 'unknown current club');
    destClubId = currentClubId;
    destClub = picked;
  }
  // Optional veterans second-club declaration (capture-only): the player may play veterans
  // cricket for another ON-SYSTEM club. No extra rate limit: this rides the existing registration
  // caps (an idempotent Put, no action queue, no third-party write primitive). With the veterans
  // module off the field is silently dropped (like `position` on a cricket tenant): no lookup,
  // no stored name/id, and therefore no VETAFFIL write below.
  const veteransClub = hasModule(cfg, 'veterans')
    ? await resolveVeteransClub(resolved.tenant, body.veteransClubId, destClubId)
    : undefined;
  // Names are unauthenticated free text that later rides into outbound messages (the
  // clearance chairman notice) — collapse whitespace runs and bound the length so a
  // hostile value can't carry payloads or break a WhatsApp template parameter.
  body.firstName = body.firstName!.replace(/\s+/g, ' ').trim().slice(0, 60);
  body.lastName = body.lastName!.replace(/\s+/g, ' ').trim().slice(0, 60);
  // The stored row's identity/provenance fields (naturalKey, dob, isMinor, idType, idNumber,
  // status, registeredVia, version, consentAt, createdAt) are stamped by registerPlayerForClub.
  const cricketProfile = resolveVertical(cfg).playerProfile !== 'positions';
  const fields: Partial<PlayerRegistration> = {
    firstName: body.firstName,
    lastName: body.lastName,
    dob,
    cell: body.cell,
    email: body.email,
    guardianName: body.guardianName,
    idType: body.idType ?? 'sa-id',
    idNumber: body.idNumber,
    nationality: body.nationality,
    race: body.race,
    gender: body.gender,
    postalAddress: body.postalAddress,
    postalCode: body.postalCode,
    team: body.team,
    district: body.district,
    lastClub: body.lastClub,
    // Veterans second-club affiliation — name derived server-side (above), never from the client.
    veteransClub: veteransClub?.name,
    veteransClubId: veteransClub?.id,
    // Cricket playing-profile fields only for a cricket-profile tenant; a 'positions' tenant
    // silently drops them (like `position` on a cricket tenant) so a crafted POST can't store them.
    ...(cricketProfile
      ? {
          battingHand: body.battingHand,
          bowlingHand: body.bowlingHand,
          battingType: body.battingType,
          bowlerType: body.bowlerType,
          isAllRounder: body.isAllRounder ?? false,
          isWk: body.isWk ?? false,
        }
      : {}),
    ...(position ? { position } : {}),
    idDocMeta: {
      objectKey: finalKey,
      size: storedDoc.size,
      contentType: storedDoc.contentType,
      uploadedAt: now(),
    },
  };

  // An EXACT on-system club name typed into "Other" is promoted to lastClubId HERE, before
  // anything keys on it, so the previous==current guard, the source-club cap, and the
  // clearance decision all see one flow (see resolveDeclaredPreviousClubId). Left as free text
  // it would register as a fresh signing with no clearance AND no off-system alert, which was
  // the one way a declared transfer could still slip through silently.
  const lastClubId = await resolveDeclaredPreviousClubId(
    resolved.tenant,
    body.lastClubId,
    body.lastClub,
  );
  // The previous club can't be the current club — a transfer to the club you're leaving is
  // meaningless — UNLESS both are the LINK club, which is a legitimate re-registration at the
  // same club (handled without a clearance in registerPlayerForClub). So only reject
  // previous == current when the current club isn't the link club.
  if (lastClubId && lastClubId === destClubId && destClubId !== clubId) {
    throw new HttpError(400, 'previous club cannot be your current club');
  }

  // Anti-spam: bound INBOUND self-registrations per destination club when the player picked a
  // club OTHER than the one whose link they used. A per-club link MAY register a player onto a
  // different club's roster — the joining club's consent is not required — so this cap is the
  // guard against a leaked link piling registrations onto a victim club, regardless of how many
  // links an attacker holds. (Same-club registrations go via their own link and skip this cap.)
  if (destClubId !== clubId) {
    const ok = await repo.bumpClubInboundCounter(
      resolved.tenant,
      destClubId,
      now(),
      CLUB_INBOUND_PER_HOUR,
    );
    if (!ok) {
      throw new HttpError(
        429,
        'that club is receiving too many registrations right now — please try again later',
      );
    }
  }

  // Anti-spam, the other direction: bound registrations that NAME a club as the previous one.
  // Since a declared previous club opens a clearance whether or not it rosters the player, this
  // is a write primitive pointed at a third party — an attacker with one link can queue junk
  // clearances in any on-system club's portal under fabricated identities, and the union's only
  // disposal is a manual two-step per item. The inbound cap above does not cover it: that one is
  // keyed on the DESTINATION and is skipped entirely when the player registers into the link
  // club's own roster, which is the cheapest way to run this attack. Only the on-system case is
  // capped — a directory slug has no club item to hold a counter, and no rep to spam.
  //
  // CHECK here, CHARGE only once a clearance is actually opened (below). Charging on attempt
  // would hand out a cheaper attack than the one being prevented: replaying one fabricated
  // identity 409s after the first, and if every replay spent a slot then ~CLUB_SOURCE_PER_HOUR
  // requests would exhaust the quota and start refusing GENUINE players naming that club.
  const clearancesOn = hasModule(cfg, 'clearances');
  const namedSourceOnSystem =
    clearancesOn &&
    !!lastClubId &&
    lastClubId !== destClubId &&
    !!(await repo.getClub(resolved.tenant, lastClubId));
  if (
    namedSourceOnSystem &&
    (await repo.isClubSourceCapped(resolved.tenant, lastClubId, now(), CLUB_SOURCE_PER_HOUR))
  ) {
    throw new HttpError(
      429,
      'that previous club is receiving too many clearance requests right now — please try again later',
    );
  }

  // ── Register into the chosen club ── (the link club, or a DIFFERENT joining club the player
  // picked on the form). Opens a registration-origin clearance to the previous club when the
  // player is found there; otherwise a plain active row on the chosen club's roster (plus a
  // best-effort off-system review when a free-text "Other" club survived promotion — by
  // construction NOT an exact on-system match, so it deserves the alert).
  // Promote the staged upload to its final key now, just before the write that references it:
  // the copy is pinned to the ETag the HEAD saw, so a re-POST through a replayed grant between
  // the HEAD and here fails the copy instead of storing bytes nobody checked. Any refusal above
  // leaves only the staged object, which the `staging/` lifecycle rule expires.
  await promotePublicRegUpload(stagedKey, finalKey, storedDoc.etag);
  let result: RegisterPlayerOutcome;
  try {
    result = await registerPlayerForClub(resolved.tenant, destClub, fields, {
      registeredVia: 'link',
      tenantConfig: cfg,
      lastClubId,
      typedPreviousClub: typeof body.lastClub === 'string' ? body.lastClub : undefined,
      linkClub: { id: clubId, name: regClub.name },
      directory: directoryClubs(cfg),
      notifyClearanceOpened,
    });
  } catch (err: unknown) {
    // Nothing references the promoted copy when the write fails: discard it (a window that
    // closed between the check above and the write, a destination club gone, any other fault).
    await discardPublicRegUpload(resolved.tenant, clubId, finalKey);
    if (err instanceof repo.DestinationClubGoneError) throw new HttpError(409, err.message);
    throw err;
  }
  // Deliberately ONE message for every conflict shape: an anonymous caller must not be
  // able to distinguish "registered at the destination" from "mid-clearance at the
  // source" and use this endpoint as a status oracle.
  // The legacy-key refusal folds into the same answer — the matched club is never revealed here.
  if (
    result.outcome === 'duplicate' ||
    result.outcome === 'clearance-already-open' ||
    result.outcome === 'existing-registration-under-legacy-key'
  ) {
    // No row took the promoted copy: discard it, or no erasure path could ever find it.
    await discardPublicRegUpload(resolved.tenant, clubId, finalKey);
    throw new HttpError(409, 'already registered or a transfer is already in progress');
  }
  auditRegistration(destClub.id, result);
  if (result.outcome === 'clearance-opened') {
    // CHARGE the source club's quota only now, having actually put a clearance in its queue.
    // Best-effort: the clearance is already committed, so a counter failure must not turn a
    // successful registration into an error — worst case the cap is briefly under-counted.
    if (namedSourceOnSystem) {
      await repo
        .bumpClubSourceCounter(resolved.tenant, lastClubId, now(), CLUB_SOURCE_PER_HOUR)
        .catch((err) => console.error('source-club counter bump failed', err));
    }
    // "Clearance required", and nothing more (security plan Task 2.2): the club the lookup found
    // this ID number at is never told to an anonymous link. The chair learns it once the source
    // club accepts.
    return c.json({ ok: true, clearanceRequired: true }, 201);
  }
  // Plain-active outcome (no clearance was opened): the player row is live on the joining
  // club's roster now, so materialize the veterans affiliation (write-on-activation).
  // Clearance-pending outcomes returned above — their record is written when the clearance
  // resolves (see repo hooks). Best-effort: the registration already committed.
  const player = result.player;
  if (player.veteransClubId) {
    try {
      await repo.putVeteransAffiliation(resolved.tenant, {
        naturalKey: player.naturalKey,
        playerName: `${player.firstName} ${player.lastName}`,
        veteransClubId: player.veteransClubId,
        primaryClubId: player.clubId,
        primaryClubName: destClub.name,
        createdAt: now(),
        source: 'registration',
      });
    } catch (err) {
      console.warn('failed to write veterans affiliation', err);
    }
  }
  return c.json({ ok: true }, 201);
});

/**
 * Delete a public-link ID upload left unreferenced by a refused (window-closed) registration —
 * otherwise no row or snapshot names it and no erasure path could ever find it. The key is
 * caller-supplied on an anonymous route, so only keys shaped like this link club's own presign
 * output are touched (never a delete-anything primitive). Best effort: never throws.
 */
/** HEAD of an uploaded object; replaced only by tests (S3 is an external service there). */
type UploadHead = (
  objectKey: string,
) => Promise<{ size: number; contentType: string; etag?: string } | null>;
let uploadHeadOverride: UploadHead | null = null;

/** Tests only: answer upload HEADs without S3. Pass null to restore the real HEAD. */
export function setUploadHeadForTests(fn: UploadHead | null): void {
  uploadHeadOverride = fn;
}

/** Copy of a staged public upload to its final key; replaced only by tests. */
type UploadPromote = (stagedKey: string, finalKey: string, etag?: string) => Promise<void>;
let uploadPromoteOverride: UploadPromote | null = null;

/**
 * Tests only: record (or fail) the staged-upload copy without S3. Pass null to restore the
 * real copy. While a HEAD override is installed and no promote override is, the copy is a
 * no-op: those suites have no S3 and reference objects that were never uploaded.
 */
export function setUploadPromoteForTests(fn: UploadPromote | null): void {
  uploadPromoteOverride = fn;
}

/**
 * Copy a staged public registration upload (`staging/…`) to its final key and delete the staged
 * object. S3: CopyObject pinned to the HEAD's ETag (CopySourceIfMatch), so bytes rewritten
 * after the check fail the copy (a 412, surfaced as "attach it again"); local: a file copy.
 * The staged delete is best effort: the `staging/` lifecycle rule (infra/uploads.ts) expires it.
 */
async function promotePublicRegUpload(
  stagedKey: string,
  finalKey: string,
  etag: string | undefined,
): Promise<void> {
  if (!uploadPromoteOverride && uploadHeadOverride) return;
  try {
    if (uploadPromoteOverride) {
      await uploadPromoteOverride(stagedKey, finalKey, etag);
      return;
    }
    if (stagedKey.startsWith('local/')) {
      const target = localUploadPathForKey(finalKey);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(localUploadPathForKey(stagedKey), target);
    } else {
      await s3.send(
        new CopyObjectCommand({
          Bucket: UPLOADS_BUCKET,
          Key: finalKey,
          CopySource: `${UPLOADS_BUCKET}/${stagedKey}`,
          ...(etag ? { CopySourceIfMatch: etag } : {}),
        }),
      );
    }
  } catch (err) {
    const name = (err as { name?: string })?.name;
    const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (
      name === 'PreconditionFailed' ||
      status === 412 ||
      name === 'NoSuchKey' ||
      code === 'ENOENT'
    ) {
      throw new HttpError(400, 'ID document upload changed or vanished — please attach it again');
    }
    throw err;
  }
  await repo.deleteUploadObjects([stagedKey]);
}

/**
 * The public registration's ID document as S3 stored it, or a 400. Missing ⇒ "upload not
 * found"; empty, over MAX_ID_DOC_BYTES or not an ID_DOC_TYPES type ⇒ the object is deleted and
 * the submit refused. The presigned POST already bounds size and type at S3; this catches an
 * object put any other way (an older page's PUT, a replayed grant).
 */
async function verifyPublicRegUpload(
  tenant: string,
  linkClubId: string,
  objectKey: string,
): Promise<{ size: number; contentType: string; etag?: string }> {
  const head = await (uploadHeadOverride ?? headUploadedObject)(objectKey);
  if (!head) throw new HttpError(400, 'ID document upload not found — please attach it again');
  if (head.size <= 0 || head.size > MAX_ID_DOC_BYTES || !ID_DOC_TYPES.has(head.contentType)) {
    await discardPublicRegUpload(tenant, linkClubId, objectKey);
    throw new HttpError(400, 'ID document must be a non-empty image/PDF under 5 MB');
  }
  return head;
}

async function discardPublicRegUpload(
  tenant: string,
  linkClubId: string,
  objectKey: string,
): Promise<void> {
  // Only a staged key this link's presign minted, or the final key the submit promoted it to.
  if (
    !isPublicRegUploadKey(tenant, linkClubId, objectKey) &&
    !isPublicRegFinalKey(tenant, linkClubId, objectKey)
  )
    return;
  try {
    await repo.deleteUploadObjects([objectKey]);
  } catch (err) {
    console.warn('registration closed: could not discard the uploaded ID document', err);
  }
}

// Per-reg-token hourly cap shared by the presign AND submit handlers (one counter per
// token — a normal registration spends two: presign + submit). High enough for a club's
// full roster to self-register in one onboarding window, low enough to bound anonymous
// probing/state-flipping via the previous-club path on the submit route.
const REGISTRATIONS_PER_HOUR = 240;

// Per-destination-club hourly cap on INBOUND self-registrations that chose a club OTHER than
// the one whose link was used (link club ≠ current club). Deliberately far tighter than the
// per-link cap: registering onto another club's roster needs no consent from that club, so
// this bounds how fast a leaked link can pile registrations onto any one victim club
// regardless of how many links the attacker holds.
const CLUB_INBOUND_PER_HOUR = 30;

// Per-SOURCE-club hourly cap on registrations NAMING a club as the previous one. A separate
// constant from the inbound cap, not a reuse: the two bound different distributions. Inbound is
// "how many people join THIS club" — naturally small. Source is "how many people leave it",
// summed across every destination in the union, and a real end-of-season exodus concentrates
// hard (the 29 Jul backfill found 9 players moving Harlequins → Forest Hills alone). Sized so a
// genuine cluster never trips it while an attacker still cannot bury one club's queue.
const CLUB_SOURCE_PER_HOUR = 60;

/**
 * Mint a presigned POST for a self-registering player's ID document (image or PDF). Token-
 * scoped + unauthenticated like the other /register/:clubId handlers — the token (body
 * `token`, else `?t=` from an older page) must resolve to this club. The objectKey lands under
 * the tenant/club prefix so the submit handler's own-object-key check accepts it.
 *
 * The POST policy pins the object's size (1 byte to 5 MB, `content-length-range`) and its
 * Content-Type, so S3 itself refuses an oversized or retyped upload; the submit then HEADs the
 * object anyway (verifyPublicRegUpload). Response: `{ objectKey, contentType, post: { url,
 * fields } }`. The old presigned PUT (`uploadUrl`, no size bound) is gone: the SPA that
 * ships with this API posts the form instead (security plan Task 4.3).
 */
app.post('/register/:clubId/id-doc/upload-url', async (c) => {
  const clubId = c.req.param('clubId');
  const posted = (await c.req.json().catch(() => null)) as { contentType?: unknown } | null;
  const token = postedSignupToken(posted, c.req.query('t'));
  const resolved = await resolveRegLink(token, clubId);
  await refuseWriteWhileErasing(c, resolved.tenant);
  // Rate-limit the presigned-POST minting per reg token: the link is shared + long-lived, and
  // this endpoint is unauthenticated, so cap it to bound S3 write/cost amplification from a
  // leaked link. Generous enough for a club's whole roster to register in an onboarding window.
  // No upload while registration is closed: the submit would be refused and orphan the object.
  // Checked before the counter so retries against a closed window don't burn the hourly quota.
  assertRegistrationOpen(await repo.getTenantConfig(resolved.tenant));
  const allowed = await repo.bumpSignupTokenCounter(token!, now(), REGISTRATIONS_PER_HOUR);
  if (!allowed) throw new HttpError(429, 'too many registration uploads — please try again later');
  const contentType = typeof posted?.contentType === 'string' ? posted.contentType : undefined;
  const ct = contentType && ID_DOC_TYPES.has(contentType) ? contentType : 'application/pdf';
  const ext = ct === 'image/jpeg' ? 'jpg' : ct === 'image/png' ? 'png' : 'pdf';
  // The grant writes only under the top-level `staging/` prefix (register-player.ts
  // PUBLIC_UPLOAD_STAGING_PREFIX); the submit copies the checked bytes to the final key.
  const stagedKey = `${PUBLIC_UPLOAD_STAGING_PREFIX}${resolved.tenant}/${clubId}/reg-${randomUUID()}-id.${ext}`;
  // Local mode has no S3 bucket: mint a `local/` key and point the "presigned" POST at this
  // server's own /local-uploads sink.
  if (isLocalUploadsMode()) {
    const localKey = `local/${stagedKey}`;
    const url = `${new URL(c.req.url).origin}/local-uploads/${localKey}`;
    return c.json({
      objectKey: localKey,
      contentType: ct,
      post: { url, fields: { 'Content-Type': ct } },
    });
  }
  const objectKey = stagedKey;
  const post = await createPresignedPost(s3, {
    Bucket: UPLOADS_BUCKET,
    Key: objectKey,
    Conditions: [
      ['content-length-range', 1, MAX_ID_DOC_BYTES],
      ['eq', '$Content-Type', ct],
    ],
    Fields: { 'Content-Type': ct },
    Expires: UPLOAD_URL_MAX_SECONDS,
  });
  return c.json({ objectKey, contentType: ct, post: { url: post.url, fields: post.fields } });
});

// ───────────────────── Club self-registration (public) ─────────────────────

const SIGNUPS_PER_HOUR = 30;
/**
 * Club signups one link may file per 24 h. Unproven signups do not count toward the queue cap
 * (MAX_PENDING_SIGNUPS), so this bounds the junk a leaked link can file. There is no per-IP
 * limiter in this API to use instead.
 */
const SIGNUPS_PER_DAY = 20;
const SIGNUP_NAME_MAX = 80;
const SIGNUP_CELL_MAX = 20;

/**
 * Normalize a South African cell number to the canonical stored form `0XXXXXXXXX`
 * (what the admin contact modal and the WhatsApp `toE164` conversion expect), or
 * null when it isn't one. Kept identical to src/api.js (the form validates with
 * the same rule before submitting — EMAIL_RE precedent). The `[6-8]` range is a
 * deliberate permissive SUPERSET of real mobile prefixes (it admits 080x/086/087
 * non-cell ranges) — don't "tighten" it: WhatsApp sends already skip undeliverable
 * numbers, and a false reject here locks a real chair out of signup.
 */
function normalizeZaCell(raw: string): string | null {
  const digits = raw.replace(/[\s\-().]/g, '');
  const m = /^(?:\+?27|0)([6-8]\d{8})$/.exec(digits);
  return m ? `0${m[1]}` : null;
}

/**
 * Resolve a club-signup token to its tenant config, or 404. Requires
 * `kind === 'club-signup'` (a player reg-link token never opens signup), a live
 * config — an erased tenant's signup token must die with it even if the TOKEN#
 * item somehow survived erasure — AND that the token matches the config's
 * `clubSignupLink` pointer. The pointer match makes the pointer the single
 * source of validity: a TOKEN# item orphaned by a partial rotation/revoke
 * failure (put succeeded, pointer write didn't) is inert rather than a live,
 * invisible, irrevocable signup credential.
 */
async function resolveSignupTenant(token: string | undefined): Promise<TenantConfig> {
  if (!token) throw new HttpError(400, 'missing token');
  const resolved = await repo.getToken(token);
  if (!resolved || resolved.kind !== 'club-signup') {
    throw new HttpError(404, 'invalid signup link');
  }
  const cfg = await repo.getTenantConfig(resolved.tenant);
  if (!cfg || cfg.clubSignupLink?.token !== token) {
    throw new HttpError(404, 'invalid signup link');
  }
  if (
    signupLinkExpired(
      resolved,
      'club-signup',
      Date.now(),
      await unexpiringRefusedAfterMs('club-signup', repo.getLinkLegacyConfig),
    )
  )
    throw expiredSignupLink();
  auditSet({ tenant: cfg.tenant, actor: linkActor('club-signup') });
  return cfg;
}

/** A signup link past its expiry (signup-links.ts): 410, so the page can say "ask for a new one". */
const expiredSignupLink = () =>
  new HttpError(410, 'this sign-up link has expired: ask the office for a new one', {
    code: 'link_expired',
  });

/**
 * Resolve an official self-registration token to its tenant + role, or 404 (same rules as
 * resolveSignupTenant: kind-tagged token, live config, and equal to that role's pointer, so
 * a rotated or revoked link is dead). The role comes from the TOKEN, never the body.
 */
async function resolveOfficialSignup(
  token: string | undefined,
): Promise<{ cfg: TenantConfig; role: SignupRole }> {
  if (!token) throw new HttpError(400, 'missing token');
  const resolved = await repo.getToken(token);
  if (!resolved || resolved.kind !== 'official-signup' || !isSignupRole(resolved.role))
    throw new HttpError(404, 'invalid signup link');
  const cfg = await repo.getTenantConfig(resolved.tenant);
  if (!cfg || cfg.officialSignupLinks?.[resolved.role]?.token !== token)
    throw new HttpError(404, 'invalid signup link');
  if (
    signupLinkExpired(
      resolved,
      'official-signup',
      Date.now(),
      await unexpiringRefusedAfterMs('official-signup', repo.getLinkLegacyConfig),
    )
  )
    throw expiredSignupLink();
  auditSet({ tenant: cfg.tenant, actor: linkActor('official-signup') });
  return { cfg, role: resolved.role };
}

/** Validate an official self-registration link → which register + the org name. */
app.get('/official-signup', async (c) => {
  const { cfg, role } = await resolveOfficialSignup(c.req.query('t'));
  return c.json({ role, tenantName: orgCopy(cfg).name }, 200, { 'Cache-Control': 'no-store' });
});

/**
 * Official self-registration: files a PENDING, inactive record (an admin approves or merges
 * it before it can be appointed). A pending record with the same cell is updated in place
 * (latest wins). One generic `{ ok: true }` for every accepted submission, so the response
 * never says whether the person is already on the register.
 */
/** createWithFreshId bound to the registers' id-collision errors. */
const createOfficialWithFreshId = (
  stem: string,
  taken: Set<string>,
  create: (id: string) => Promise<unknown>,
) =>
  createWithFreshId(
    stem,
    taken,
    create,
    (err) => err instanceof repo.UmpireExistsError || err instanceof repo.ScorerExistsError,
  );

app.post('/official-signup', async (c) => {
  // The token rides in the body (the SPA moves it out of the address bar); `?t=` is the
  // fallback for an older page (signup-links.ts).
  const raw: unknown = await c.req.json().catch(() => null);
  const token = postedSignupToken(raw, c.req.query('t'));
  const { cfg, role } = await resolveOfficialSignup(token);
  const tenant = cfg.tenant;
  await refuseWriteWhileErasing(c, tenant);
  const body = signupBodyFrom(raw, role, normalizeZaCell);
  // The register's own validation (lengths, email) — create mode, like the admin Add.
  const input =
    role === 'umpire' ? parseUmpireInput(body, 'create') : parseScorerInput(body, 'create');
  // Bot check after the cheap validation, before the rate counter and any write.
  await verifyTurnstile(
    (raw as { turnstileToken?: unknown } | null)?.turnstileToken,
    'official-signup',
    sourceIpOf(c.env),
  );
  const allowed = await repo.bumpSignupTokenCounter(token!, now(), OFFICIAL_SIGNUPS_PER_HOUR);
  if (!allowed) throw new HttpError(429, 'too many registrations — please try again later');
  const at = now();
  const stamp = { active: false, pending: true as const, source: 'self-registration' as const };
  const tooMany = () => new HttpError(429, 'too many registrations — please try again later');
  const overCap = (register: Array<Umpire | Scorer>) =>
    register.filter((r) => r.pending && !r.erasedAt).length >= MAX_PENDING_OFFICIALS;
  // Every submission files its OWN pending record: a public link must never let one
  // submission overwrite another (same-cell entries are surfaced as pendingDuplicates).
  let filed: Umpire | Scorer | undefined;
  if (role === 'umpire') {
    const existing = await repo.listUmpires(tenant);
    if (overCap(existing)) throw tooMany();
    const stem = umpireIdFor(input.displayName!);
    const taken = new Set(existing.map((u) => u.id));
    await createOfficialWithFreshId(stem, taken, async (id) => {
      const umpire = applyUmpireInput(undefined, input, id, at);
      const record: Umpire = { ...umpire, ...stamp, submittedAt: at, consentAt: at };
      await repo.createUmpire(tenant, record);
      filed = record;
    });
  } else {
    const existing = await repo.listScorers(tenant);
    if (overCap(existing)) throw tooMany();
    const stem = scorerIdFor(input.displayName!);
    const taken = new Set(existing.map((x) => x.id));
    await createOfficialWithFreshId(stem, taken, async (id) => {
      const scorer = applyScorerInput(undefined, input as ScorerInput, id, at);
      const record: Scorer = { ...scorer, ...stamp, submittedAt: at, consentAt: at };
      await repo.createScorer(tenant, record);
      filed = record;
    });
  }
  // Revoked mid-request (a tenant erasure revokes the links first and may already have
  // listed the register): remove the record this request filed. See POST /club-signup.
  let live: boolean;
  try {
    live = await signupLinkLive(token!, 'official-signup');
  } catch (err) {
    // The record is filed but the re-check could not be read: its entry closes as failed.
    if (filed) auditOfficial(role, null, filed, 'create');
    throw err;
  }
  if (!live) {
    if (filed && role === 'umpire') await repo.deleteUmpire(tenant, filed.id);
    else if (filed) await repo.deleteScorer(tenant, filed.id);
    throw new HttpError(410, 'this sign-up link is no longer valid');
  }
  if (filed) auditOfficial(role, null, filed, 'create');
  console.info(`[official-signup] ${tenant} ${role}: submission accepted`);
  return c.json({ ok: true });
});

/** Validate a club signup link → org name + the district choices for the form. */
app.get('/club-signup', async (c) => {
  const cfg = await resolveSignupTenant(c.req.query('t'));
  return c.json({
    tenant: cfg.tenant,
    // resolveSignupTenant already fetched this config — resolve locally, no second read.
    orgName: orgCopy(cfg).name,
    // Per-tenant list; a freshly created client (districts: []) renders no options
    // and ClubSignupPage shows its "signup isn't open yet" notice.
    districts: resolveDistricts(cfg),
  });
});

/**
 * Club self-registration (security plan Task 1.2). One POST files a PENDING signup: the club
 * the form describes, and the rep's login (a Cognito account with no membership, so it can read
 * nothing). The club and the rep's `rep` membership are written only when a tenant admin
 * approves it (POST /admin/club-signups/:clubId/approve), and Approve waits until the rep has
 * signed in once with the emailed code, which proves the address is theirs.
 *
 * The unguessable, admin-revocable, expiring token is the first gate; the Turnstile check,
 * the hourly cap on the token item and the cap on undecided signups per tenant back it up.
 * Validation (and the name/slug pre-check) runs BEFORE provisioning so junk-name spam never
 * mints Cognito accounts.
 */
app.post('/club-signup', async (c) => {
  const raw: unknown = await c.req.json().catch(() => null);
  const token = postedSignupToken(raw, c.req.query('t'));
  const cfg = await resolveSignupTenant(token);
  const tenant = cfg.tenant;
  await refuseWriteWhileErasing(c, tenant);

  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new HttpError(400, 'invalid request body');
  const body = raw as {
    clubName?: string;
    district?: string;
    repName?: string;
    repEmail?: string;
    repCell?: string;
    turnstileToken?: unknown;
  };
  const clubName = (body.clubName ?? '').trim();
  const repName = (body.repName ?? '').trim();
  const repCell = (body.repCell ?? '').trim();
  const district = body.district ?? '';
  const email = (body.repEmail ?? '').trim().toLowerCase();
  if (!clubName || !district || !repName || !email) {
    throw new HttpError(400, 'clubName, district, repName and repEmail are required');
  }
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'valid repEmail required');
  if (!resolveDistricts(cfg).includes(district))
    throw new HttpError(400, `unknown district: ${district}`);
  if (clubName.length > SIGNUP_NAME_MAX || repName.length > SIGNUP_NAME_MAX) {
    throw new HttpError(400, `names must be ${SIGNUP_NAME_MAX} characters or fewer`);
  }
  if (repCell.length > SIGNUP_CELL_MAX) throw new HttpError(400, 'repCell too long');
  // Optional field, but a present cell must normalize: the stored chair cell feeds
  // WhatsApp sends and the admin contact modal, which expect the 0XXXXXXXXX form.
  const repCellNorm = repCell ? normalizeZaCell(repCell) : undefined;
  if (repCell && !repCellNorm) {
    throw new HttpError(400, 'repCell must be a valid South African cell number');
  }
  // The slug becomes the club id; a name like "!!!" slugs to '' and must not fall
  // through to buildClubFromSpec's defaults (public input never gets fallbacks).
  const slug = clubIdFromName(clubName);
  if (!slug) throw new HttpError(400, 'club name must contain letters or numbers');

  // Bot check after the cheap validation, before the rate counter and any write.
  await verifyTurnstile(body.turnstileToken, 'club-signup', sourceIpOf(c.env));

  const allowed = await repo.bumpSignupTokenCounter(token!, now(), SIGNUPS_PER_HOUR);
  if (!allowed) throw new HttpError(429, 'too many signups — please try again later');
  if (!(await repo.bumpSignupTokenDailyCounter(token!, now(), SIGNUPS_PER_DAY))) {
    emitMetric('ClubSignupDailyCapped');
    throw new HttpError(
      429,
      'too many signups through this link today — please try again tomorrow',
    );
  }

  const { collision, proven } = await findSignupCollision(tenant, slug, clubName);
  if (collision) return signupReplayOr409(c, collision, email);
  // The queue cap counts only email-proven signups: junk filed with addresses nobody proves
  // cannot fill it, and expires after 72 h (sweepExpiredSignups).
  if (proven >= MAX_PENDING_SIGNUPS)
    throw new HttpError(
      429,
      'the office has too many club signups waiting already — please try again later',
    );

  // No `email_verified` stamp: nobody has proved the address yet (cognito-users.ts).
  const { sub, created } = await provisionInviteLogin(email, { emailVerified: false });
  const rec: PendingClubSignup = {
    tenant,
    clubId: slug,
    status: 'pending',
    sub,
    clubName,
    district,
    repName,
    repEmail: email,
    ...(repCellNorm ? { repCell: repCellNorm } : {}),
    // Only a login this signup created may ever be deleted with it (cleanupSignupLogin).
    createdBySignup: created,
    // Also the club's implied POPIA consent time: submitting the form, which carries a
    // notice that the union stores these details, is the consent (see popia-compliance.md).
    submittedAt: now(),
  };
  try {
    await repo.createPendingSignup(rec);
  } catch (err) {
    if (err instanceof repo.PendingSignupWriteFailedError) {
      // Nothing was filed and the pointer is gone: drop the login this request provisioned if
      // nothing else needs it, then fail as before.
      await cleanupSignupLogin(rec, 'write-failed').catch(() => {});
      throw err.cause;
    }
    if (!(err instanceof repo.PendingSignupExistsError)) throw err;
    // A concurrent signup won the id between our pre-check and this put: answer against it,
    // and drop the login this request provisioned if nothing else needs it.
    const winner = (await findSignupCollision(tenant, slug, clubName)).collision;
    await cleanupSignupLogin(rec, 'lost-race');
    if (winner) return signupReplayOr409(c, winner, email);
    throw err;
  }
  // The link may have been revoked (a tenant erasure revokes it first) after
  // resolveSignupTenant passed: undo what this request wrote rather than leave the rep's
  // details behind. Checked before the audit record so a refused signup writes no audit row;
  // a re-check that cannot be read still records the signup it filed.
  let live: boolean;
  try {
    live = await signupLinkLive(token!, 'club-signup');
  } catch (err) {
    auditPendingSignup(rec);
    throw err;
  }
  if (!live) {
    await repo.deletePendingSignup(tenant, slug, sub);
    await cleanupSignupLogin(rec, 'link-revoked');
    throw new HttpError(410, 'this sign-up link is no longer valid');
  }
  auditPendingSignup(rec);
  // Counted for the ClubSignupBurst alarm (sst.config.ts): a farmed link shows up as a burst.
  emitMetric('ClubSignupFiled');
  console.info(`[club-signup] ${tenant}: signup filed, awaiting approval`);
  return c.json({ clubId: slug, clubName, email, status: 'pending' }, 202);
});

/** Undecided signups one tenant may hold at once. */
const MAX_PENDING_SIGNUPS = 50;

/** What a new signup's club id or name collides with. */
type SignupCollision = { kind: 'club'; club: Club } | { kind: 'signup'; signup: PendingClubSignup };

/**
 * An undecided signup: pending, or approved with its approval not finished yet (the row still
 * holds the login). Decided tombstones are not.
 */
const isUndecidedSignup = (r: PendingClubSignup) =>
  r.status === 'pending' || (r.status === 'approved' && !!r.sub);

/**
 * An expired signup: still pending and never proven, filed {@link repo.SIGNUP_UNPROVEN_MS}
 * (72 h) or more ago. It no longer counts, collides or shows in the queue, and cannot be
 * proven any more (repo.markSignupEmailProven).
 */
const isExpiredSignup = (r: PendingClubSignup, nowMs: number) =>
  r.status === 'pending' &&
  !r.emailProvenAt &&
  Date.parse(r.submittedAt) + repo.SIGNUP_UNPROVEN_MS <= nowMs;

/** Queue depth for the ClubSignupQueueNearCap alarm (sst.config.ts): email-proven signups. */
const QUEUE_DEPTH_METRIC = 'ClubSignupQueueDepth';

/**
 * A tenant's live undecided signups, after lazily removing the expired ones: their rows and
 * pointers go by a conditional delete, and so does each login one of them created and nothing
 * else needs (cleanupSignupLogin). Runs on the next signup or queue read, off the tenant Query
 * those already make; no scan, no schedule. DynamoDB TTL is only the backstop. A failed removal
 * is logged and counted, and the row is left out of the answer either way.
 */
async function liveUndecidedSignups(tenant: string): Promise<PendingClubSignup[]> {
  const nowIso = now();
  const nowMs = Date.parse(nowIso);
  const cutoff = new Date(nowMs - repo.SIGNUP_UNPROVEN_MS).toISOString();
  const live: PendingClubSignup[] = [];
  for (const r of (await repo.listPendingSignups(tenant)).filter(isUndecidedSignup)) {
    if (!isExpiredSignup(r, nowMs)) {
      live.push(r);
      continue;
    }
    try {
      if (await repo.deleteExpiredPendingSignup(tenant, r.clubId, r.sub, cutoff)) {
        emitMetric('ClubSignupExpired');
        await cleanupSignupLogin(r, 'expired');
      }
    } catch (err) {
      emitMetric('ClubSignupSweepFailed');
      console.warn(
        `[club-signup] ${tenant}: could not remove expired signup ${r.clubId}:`,
        (err as Error).message,
      );
    }
  }
  return live;
}

/**
 * Name AND slug collision check against the tenant's clubs and its live undecided signups:
 * "Kingsmead-CC" vs "Kingsmead CC" differ as names but collide on id. Also returns how many
 * of those signups are email-proven (the queue cap), and reports that depth as a metric.
 */
async function findSignupCollision(
  tenant: string,
  slug: string,
  clubName: string,
): Promise<{ collision: SignupCollision | null; proven: number }> {
  const nameKey = clubName.trim().toLowerCase();
  const club = (await repo.listClubs(tenant)).find(
    (cl) => cl.id === slug || cl.name.trim().toLowerCase() === nameKey,
  );
  const undecided = await liveUndecidedSignups(tenant);
  const proven = undecided.filter((r) => !!r.emailProvenAt).length;
  emitMetric(QUEUE_DEPTH_METRIC, {}, proven);
  if (club) return { collision: { kind: 'club', club }, proven };
  const signup = undecided.find(
    (r) => r.clubId === slug || (r.clubName ?? '').trim().toLowerCase() === nameKey,
  );
  return { collision: signup ? { kind: 'signup', signup } : null, proven };
}

/** Audit trail: the signup names the club it proposes (no club record exists yet). */
function auditPendingSignup(rec: PendingClubSignup): void {
  auditTarget({ type: 'club', id: rec.clubId, label: rec.clubName, op: 'signup' });
}

/**
 * Delete the login a signup provisioned, when the signup goes (reject, expiry, a lost race or a
 * revoked link) and ONLY when all of these hold:
 *   - the signup created it (`createdBySignup === true`; a row without the field never deletes):
 *     anyone can file a signup with somebody else's address, and that person may already have
 *     a login;
 *   - there is no USER# record (so no membership anywhere);
 *   - no other undecided signup points at it;
 *   - Cognito does not show `email_verified=true`: nobody has proved the address, so nobody has
 *     used the login. Any error reading it keeps the login (cognitoEmailVerified fails safe).
 * Otherwise the login is kept and counted (`SignupLoginKept`, by reason). Best-effort on the
 * Cognito side (adminDeleteCognitoUser logs a failure). The caller removes this signup's own
 * pointer first.
 */
async function cleanupSignupLogin(
  rec: Pick<PendingClubSignup, 'sub' | 'repEmail' | 'createdBySignup'>,
  why: 'rejected' | 'expired' | 'lost-race' | 'link-revoked' | 'write-failed',
): Promise<void> {
  const keep = (reason: string) => emitMetric('SignupLoginKept', { Reason: reason, Why: why });
  if (!rec.repEmail) return;
  if (rec.createdBySignup !== true) return keep('not-created');
  if (await repo.getUser(rec.sub)) return keep('user-record');
  if ((await repo.listSignupPointers(rec.sub)).length) return keep('other-signup');
  if (await cognitoEmailVerified(cognito, USER_POOL_ID, rec.repEmail))
    return keep('email-verified');
  await adminDeleteCognitoUser(cognito, USER_POOL_ID, rec.repEmail);
  emitMetric('SignupLoginDeleted', { Why: why });
}

/**
 * Whether a signup token still exists (and is still that kind of link). The routes re-check
 * this after their writes; see POST /club-signup.
 */
async function signupLinkLive(
  token: string,
  kind: 'club-signup' | 'official-signup',
): Promise<boolean> {
  return (await repo.getToken(token))?.kind === kind;
}

/**
 * Replay vs name-taken. A resubmit by the SAME person (the colliding club's chair email, or
 * the colliding signup's rep email, equals the submitted email) is a replay: 200 with the
 * club id and nothing written, so a double click or a lost-response retry converges. A
 * replay never grants anything: a club that already exists keeps its memberships as the
 * office left them, and a pending signup still waits for approval. Anyone else gets a 409
 * carrying `code: 'name_taken'`, which the SPA shows as "choose a different name". The email
 * oracle this implies is mild, token-gated, and accepted.
 */
function signupReplayOr409(
  c: Context<HonoEnv>,
  collision: SignupCollision,
  email: string,
): Response {
  if (collision.kind === 'club') {
    const exco = (collision.club.exco ?? {}) as { chair?: { email?: string } };
    const chairEmail = (exco.chair?.email ?? '').trim().toLowerCase();
    if (chairEmail && chairEmail === email)
      return c.json({ clubId: collision.club.id, replayed: true, status: 'active' });
  } else if ((collision.signup.repEmail ?? '').trim().toLowerCase() === email) {
    return c.json({ clubId: collision.signup.clubId, replayed: true, status: 'pending' });
  }
  return c.json(
    {
      error: 'a club with that name is already registered — choose a different name',
      code: 'name_taken',
    },
    409,
  );
}

/**
 * What ensureSignupMembership wrote: nothing; this club appended to an existing membership
 * in the tenant; a new membership on an existing USER# record; or a new USER# record.
 */
type SignupMembershipWrite = 'unchanged' | 'added-club' | 'created-membership' | 'created-user';

/**
 * Idempotently ensure the signing-up rep can see their club: an existing admin
 * membership in the tenant is left untouched (admins see every club), an existing
 * rep membership gains the clubId only if absent, and a brand-new user gets a rep
 * membership stamped 'self-signup'. Filter-then-reattach so memberships in OTHER
 * tenants are preserved (same rule as the admin user-management routes).
 *
 * The write is conditional on the memberships it read (repo.putUserIfMembershipsUnchanged)
 * and retried on a conflict, so two approvals for one rep (two clubs) both keep their club:
 * nothing replays an approval later to repair a lost append. An unconditional Team & Access
 * write racing it can still win; that path is the admin's own edit.
 */
async function ensureSignupMembership(
  tenant: string,
  sub: string,
  email: string,
  clubId: string,
): Promise<SignupMembershipWrite> {
  for (let attempt = 0; ; attempt++) {
    const wrote = await tryEnsureSignupMembership(tenant, sub, email, clubId);
    if (wrote) return wrote;
    if (attempt >= 4) throw new HttpError(503, 'the rep account is busy: approve again');
  }
}

/** One attempt of {@link ensureSignupMembership}; null when another write got there first. */
async function tryEnsureSignupMembership(
  tenant: string,
  sub: string,
  email: string,
  clubId: string,
): Promise<SignupMembershipWrite | null> {
  // Strongly consistent: a retry after a conflict must see the write that beat it.
  const existing = await repo.getUser(sub, { consistent: true });
  const current = existing?.memberships.find((m) => m.tenantId === tenant);
  if (current?.role === 'admin') return 'unchanged';
  if (current?.clubIds.includes(clubId)) return 'unchanged';
  const others = (existing?.memberships ?? []).filter((m) => m.tenantId !== tenant);
  const membership: Membership = current
    ? { ...current, clubIds: [...current.clubIds, clubId] }
    : {
        tenantId: tenant,
        role: 'rep',
        clubIds: [clubId],
        invitedAt: now(),
        invitedBy: 'self-signup',
      };
  const next: UserProfile = {
    // The rest of the profile (displayName, lastLoginAt …) is kept as it was.
    ...existing,
    sub,
    email: existing?.email ?? email,
    memberships: [...others, membership],
    onboardingSeen: existing?.onboardingSeen ?? {},
  };
  // adminDelta is always 0 here (a rep membership), so no CONFIG.adminCount write is needed.
  if (!(await repo.putUserIfMembershipsUnchanged(next, existing))) return null;
  if (!existing) return 'created-user';
  return current ? 'added-club' : 'created-membership';
}

const MAX_ID_DOC_BYTES = 5 * 1024 * 1024; // 5 MB — ID photos/scans
const ID_DOC_TYPES = new Set(['image/jpeg', 'image/png', 'application/pdf']);

/**
 * Find a club's player by normalized ID number (no GSI on idNumber — a linear scan of
 * that one club's roster, same matching the clearance-request route uses). Passports
 * are alphanumeric and prone to case/space variance, so both sides normalise.
 */
async function findPlayerByIdNumber(
  tenant: string,
  clubId: string,
  idNumber: string | undefined,
): Promise<PlayerRegistration | null> {
  const roster = await repo.listPlayers(tenant, clubId);
  const wanted = normalizeId(idNumber);
  return roster.find((p) => normalizeId(p.idNumber) === wanted) ?? null;
}

const CLEARANCE_NOTICES_PER_DAY = 3;
const CAP_REACHED = 'daily clearance-notice cap reached';

/** Today's (UTC) comm-log rows matching `pred` — the read half of the notice caps below. */
function countToday(log: ClubCommEvent[] | undefined, pred: (e: ClubCommEvent) => boolean): number {
  const today = now().slice(0, 10);
  return (log ?? []).filter((e) => e.at.slice(0, 10) === today && pred(e)).length;
}

interface ClearanceOpenedNotifyOpts {
  /** Authenticated admin reassign: deliberate union action, not the abuse the cap exists for. */
  bypassCap?: boolean;
  /** This request's memoised admin list; absent ⇒ a fresh one (one listing per notice). */
  adminEmails?: AdminEmailsProvider;
  /**
   * Chair bulk routes: collect the clearance here instead of emailing admins per creation — the
   * route sends ONE summary per request (notifyClearanceAdminSummary). Collected even when the
   * cap fires: the summary is a single email per authenticated request, so the bound the cap
   * provides is already met, and the union office still learns about every clearance.
   */
  adminBatch?: PlayerClearance[];
}

/** What the destination chair's email may name, mirroring toOutboundClearance's redaction. */
function destinationNoticeFields(clearance: PlayerClearance): {
  fromClubName?: string;
  playerName?: string;
} {
  if (clearance.origin === 'registration') return { playerName: clearance.playerName };
  return { fromClubName: clearance.fromClubName };
}
/**
 * Best-effort notices for a newly opened clearance. Never throws — a notify fault must not fail
 * the clearance write that already committed. There is deliberately no claim/idempotency
 * machinery here — every creation site 409s a duplicate pending clearance before a second notice
 * could exist, and the clearance id is minted fresh per request so it could never key a retry
 * dedupe anyway.
 *
 * Fan-out:
 *  - SOURCE chair (on-system source only — `fromClub` null means a directory source, which has
 *    no club record and no chair): email + WhatsApp, comm-log kind `clearance` on the source.
 *  - DESTINATION chair: email-only heads-up, comm-log kind `clearance-inbound` on the destination.
 *  - Every tenant ADMIN: one email each (not comm-logged) — or, on the chair bulk routes, the
 *    clearance is collected into `opts.adminBatch` for one summary email per request.
 *
 * Daily cap (CLEARANCE_NOTICES_PER_DAY), because the public register route can open clearances
 * anonymously. When it fires every recipient's row is recorded `skipped` (`CAP_REACHED`), so the
 * comm log still shows the clearance arrived silently, and no admin email goes out:
 *  - On-system source: counted per SOURCE club — today's `clearance` email rows on it.
 *  - Directory source: there is no source counter, so it is counted per DESTINATION club —
 *    today's directory-source `clearance-inbound` email rows on it (keyed
 *    `clearance-<id>-inbound-directory-email`, so on-system inbound notices never consume it and
 *    a busy day of ordinary transfers can't silence the clearances only the union can resolve).
 *    A failed destination read fails CLOSED here (no destination or admin notice; Sentry).
 * Email is attempted on every notice, so counting email rows counts notices — including capped
 * ones, which keeps the gate shut for the rest of the day. Read-then-append with no transaction:
 * parallel creates can briefly overshoot the cap. Fine for an anti-abuse bound; not a quota.
 *
 * Each notice carries a deep link to the clearance (source/destination chair: their own club
 * portal; admins: the console) built from tenantWebOrigin ONLY — this fires from the anonymous
 * register route, so a request Origin must never steer the link host (see clearance-links.ts).
 * No canonical origin (dev stages) ⇒ no link, and the notices render exactly as before.
 */
async function notifyClearanceOpened(
  tenant: string,
  tenantConfig: TenantConfig | null,
  fromClub: Club | null,
  clearance: PlayerClearance,
  by: string,
  opts: ClearanceOpenedNotifyOpts = {},
): Promise<void> {
  // Canary players are never messaged about (security plan 0.2; fails closed).
  if (await canarySendRefused(tenant, clearance.playerNaturalKey)) return;
  // Best-effort like the sends: a failed label read means link-less notices, never a failure.
  const linkOrigin = await tenantWebOrigin(tenant).catch((err: unknown) => {
    console.error(`clearance notice: web origin lookup failed for ${tenant}`, err);
    return null;
  });
  let capped = false;
  if (fromClub) {
    try {
      const channels: Channel[] = hasFeature(tenantConfig, 'whatsappInvites', true)
        ? ['email', 'whatsapp']
        : ['email'];
      const noticesToday = countToday(
        fromClub.commLog,
        (e) => e.kind === 'clearance' && e.channel === 'email',
      );
      capped = !opts.bypassCap && noticesToday >= CLEARANCE_NOTICES_PER_DAY;
      const portalLink = clearanceChairLink(linkOrigin, fromClub.id, clearance.id);
      const results: SendResult[] = capped
        ? channels.map((channel) => ({
            channel,
            status: 'skipped' as const,
            error: CAP_REACHED,
          }))
        : (
            await sendClearanceNotice({
              chair: chairContactOf(fromClub),
              fromClubName: fromClub.name,
              playerName: clearance.playerName,
              toClubName: clearance.toClubName,
              ...(portalLink ? { portalLink } : {}),
              channels,
            })
          ).results;
      await repo.appendClubCommEvents(
        tenant,
        fromClub.id,
        results.map((r) => ({
          id: randomUUID(),
          channel: r.channel,
          ...(r.to ? { to: r.to } : {}),
          status: r.status,
          ...(r.messageId ? { messageId: r.messageId } : {}),
          ...(r.error ? { error: r.error } : {}),
          at: now(),
          by,
          idempotencyKey: `clearance-${clearance.id}-${r.channel}`,
          kind: 'clearance' as const,
        })),
      );
    } catch (err) {
      console.error('clearance notice failed', err);
    }
  }
  // Directory-source rows carry a distinct key segment so the directory cap counts only them.
  const inboundKey = fromClub ? 'inbound' : 'inbound-directory';
  try {
    const toClub = await repo.getClub(tenant, clearance.toClubId);
    if (!fromClub) {
      capped =
        !opts.bypassCap &&
        countToday(
          toClub?.commLog,
          (e) =>
            e.kind === 'clearance-inbound' &&
            e.channel === 'email' &&
            e.idempotencyKey.includes('-inbound-directory-'),
        ) >= CLEARANCE_NOTICES_PER_DAY;
    }
    if (toClub) {
      const portalLink = clearanceChairLink(linkOrigin, toClub.id, clearance.id);
      const { results } = capped
        ? {
            results: [
              { channel: 'email' as const, status: 'skipped' as const, error: CAP_REACHED },
            ],
          }
        : await sendClearanceDestNotice({
            chair: chairContactOf(toClub),
            // The destination chair hears only what its redacted outbound view shows (security
            // plan Task 2.2, player-projection.ts): the source club for a request it made, the
            // typed name for a registration, never the source roster's name or a looked-up club.
            ...destinationNoticeFields(clearance),
            toClubName: clearance.toClubName,
            ...(portalLink ? { portalLink } : {}),
          });
      await repo.appendClubCommEvents(
        tenant,
        toClub.id,
        results.map((r: SendResult) => ({
          id: randomUUID(),
          channel: r.channel,
          ...(r.to ? { to: r.to } : {}),
          status: r.status,
          ...(r.messageId ? { messageId: r.messageId } : {}),
          ...(r.error ? { error: r.error } : {}),
          at: now(),
          by,
          idempotencyKey: `clearance-${clearance.id}-${inboundKey}-${r.channel}`,
          kind: 'clearance-inbound' as const,
        })),
      );
    }
  } catch (err) {
    if (!fromClub) {
      // The directory cap could not be checked: fail closed (the clearance itself stands, and
      // the reminder digest still surfaces it to admins).
      capped = true;
    }
    Sentry.captureException(err);
    console.error('clearance destination notice failed', err);
  }
  if (opts.adminBatch) {
    opts.adminBatch.push(clearance);
    return;
  }
  if (capped) return;
  try {
    const admins = await (opts.adminEmails ?? adminEmailsProvider(repo, tenant))();
    if (admins.length > 0) {
      const adminLink = clearanceAdminLink(linkOrigin, clearance.id);
      await sendClearanceAdminNotice({
        to: admins,
        fromClubName: clearance.fromClubName,
        playerName: clearance.playerName,
        toClubName: clearance.toClubName,
        ...(clearance.fromClubDirectory ? { fromClubDirectory: true } : {}),
        ...(adminLink ? { adminLink } : {}),
      });
    }
  } catch (err) {
    console.error('clearance admin notice failed', err);
  }
}

/**
 * The chair bulk routes' single admin email: every clearance one request opened, collected via
 * notifyClearanceOpened's `adminBatch`. Never throws; a no-op for an empty batch.
 */
async function notifyClearanceAdminSummary(
  tenant: string,
  toClubName: string,
  opened: PlayerClearance[],
  adminEmails: AdminEmailsProvider,
): Promise<void> {
  // Canary players are never messaged about (security plan 0.2; fails closed).
  const kept: PlayerClearance[] = [];
  for (const x of opened) if (!(await canarySendRefused(tenant, x.playerNaturalKey))) kept.push(x);
  opened = kept;
  if (opened.length === 0) return;
  try {
    const admins = await adminEmails();
    if (admins.length === 0) return;
    // Canonical origin only — the chair bulk routes are not admin actions.
    const adminLink = clearancesAdminListLink(await tenantWebOrigin(tenant));
    await sendClearanceAdminSummaryNotice({
      to: admins,
      toClubName,
      clearances: opened.map((x) => ({
        playerName: x.playerName,
        fromClubName: x.fromClubName,
        ...(x.fromClubDirectory ? { fromClubDirectory: true } : {}),
      })),
      ...(adminLink ? { adminLink } : {}),
    });
  } catch (err) {
    console.error(`clearance admin summary failed for ${tenant}`, err);
  }
}

/**
 * Notify BOTH clubs' chairmen that the union office has RESOLVED a clearance — issued it
 * (override → 'approved') or declined it (reject → 'rejected'). Mirrors notifyClearanceOpened,
 * with three deliberate differences:
 *
 *  - Both the source (from) and destination (to) clubs are notified, not just the source: a
 *    resolution changes where the player is registered, which both clubs' offices care about.
 *    A club that has no record on the system (a directory source) is simply skipped.
 *  - No daily cap. The pending notice is capped because the PUBLIC register route can open
 *    clearances anonymously; a resolution is always a deliberate authenticated admin action,
 *    so there is nothing to rate-limit.
 *  - The destination CHAIR (from exco.chair, falling back to the club.chair name) is notified —
 *    the same recipient the pending notice targets — not the rep who requested the transfer, for
 *    consistency. A club with no chair contact on file gets a `skipped` row, exactly as the
 *    pending notice does.
 *
 * The resolved notice is EMAIL ONLY (unlike the pending notice, which also goes over WhatsApp) —
 * see sendClearanceResolvedNotice for the reasoning. The two clubs run under Promise.all so
 * worst-case latency is one club's send, not the sum, and a timeout AFTER the reject/override
 * already committed would re-create the retry → 409 loop this whole feature exists to kill.
 * A REJECTED notice's email copy is driven by the clearance's `rejectOutcome` (reject now cancels
 * the move — see clearanceResolvedEmailContent — rather than flagging a terminal destination row).
 * Each club's results are appended to THAT club's comm log with kind `clearance-${outcome}` and a
 * VERSION-suffixed idempotencyKey `clearance-${id}-${outcome}-v${version}-${channel}` — so a
 * re-reject after a reopen (which bumps the version) is a distinct send. The whole thing is
 * best-effort: any
 * fault is logged and swallowed, never failing the request. A partial send (the Lambda dies
 * between the two clubs) is NOT replayed — the resolved clearance 409s on any retry — which is
 * accepted: at worst one club's chair is not messaged, and the resolution itself stands.
 *
 * Each chair's email links to the clearance in THEIR OWN club portal, built from `linkOrigin`.
 * It defaults to tenantWebOrigin (the safe origin for any non-request caller), and only the
 * authenticated reject/override routes pass adminClearanceLinkOrigin (which may fall back to
 * the request Origin on dev stages). A thunk, so its lookup runs inside the best-effort try.
 * No origin ⇒ no link.
 */
async function notifyClearanceResolved(
  tenant: string,
  clearance: PlayerClearance,
  outcome: 'approved' | 'rejected',
  by: string,
  linkOrigin: () => Promise<string | null> = () => tenantWebOrigin(tenant),
): Promise<void> {
  // Canary players are never messaged about (security plan 0.2; fails closed).
  if (await canarySendRefused(tenant, clearance.playerNaturalKey)) return;
  try {
    // A failed label read means link-less notices, not a skipped notice.
    const origin = await linkOrigin().catch((err: unknown) => {
      console.error(`clearance resolved notice: web origin lookup failed for ${tenant}`, err);
      return null;
    });
    const [fromClub, toClub] = await Promise.all([
      repo.getClub(tenant, clearance.fromClubId),
      repo.getClub(tenant, clearance.toClubId),
    ]);
    const notifyClub = async (club: Club | null): Promise<void> => {
      if (!club) return; // directory source (or a club since deleted): nothing to notify
      const reason = outcome === 'rejected' ? clearance.rejectReason : clearance.overrideReason;
      const portalLink = clearanceChairLink(origin, club.id, clearance.id);
      const { results } = await sendClearanceResolvedNotice({
        chair: chairContactOf(club),
        fromClubName: clearance.fromClubName,
        playerName: clearance.playerName,
        toClubName: clearance.toClubName,
        outcome,
        ...(reason ? { reason } : {}),
        ...(clearance.rejectOutcome ? { rejectOutcome: clearance.rejectOutcome } : {}),
        ...(portalLink ? { portalLink } : {}),
      });
      await repo.appendClubCommEvents(
        tenant,
        club.id,
        results.map((r) => ({
          id: randomUUID(),
          channel: r.channel,
          ...(r.to ? { to: r.to } : {}),
          status: r.status,
          ...(r.messageId ? { messageId: r.messageId } : {}),
          ...(r.error ? { error: r.error } : {}),
          at: now(),
          by,
          // Version-suffixed like the reopen key: reject → reopen → re-reject bumps the version
          // each time, so a re-reject after a reopen is a DISTINCT send, not a dedupe collision.
          idempotencyKey: `clearance-${clearance.id}-${outcome}-v${clearance.version}-${r.channel}`,
          kind: `clearance-${outcome}` as const,
        })),
      );
    };
    await Promise.all([notifyClub(fromClub), notifyClub(toClub)]);
  } catch (err) {
    console.error('clearance resolved notice failed', err);
  }
}

/**
 * Notify BOTH clubs' chairmen that the union office has REOPENED a rejected clearance (rejected →
 * pending). Mirrors notifyClearanceResolved's shape (both clubs, no daily cap, directory/deleted
 * clubs skipped, best-effort) with one difference: the two chairs get DIFFERENT content. The
 * pending copy — "your club must decide" — is true only for the SOURCE, so the source chair gets
 * the pending email (with a reopen preamble) plus the pending WhatsApp template, while the
 * destination chair gets an email-only heads-up and its WhatsApp channel is recorded `skipped`
 * (there is no destination reopen template). Kind `clearance-reopened`; idempotencyKey
 * `clearance-${id}-reopened-v${version}-${channel}` (version-suffixed so repeated reject→reopen
 * cycles never collide). The cap is bypassed for the same reason a resolution bypasses it — a
 * reopen is a deliberate authenticated admin action, not the anonymous abuse the cap guards.
 * Each chair's notice links to the clearance in their own club portal, built from `linkOrigin`
 * (the reopen route passes adminClearanceLinkOrigin; a thunk, resolved inside the try); no
 * origin ⇒ no link.
 */
async function notifyClearanceReopened(
  tenant: string,
  tenantConfig: TenantConfig | null,
  clearance: PlayerClearance,
  by: string,
  linkOrigin: () => Promise<string | null> = () => tenantWebOrigin(tenant),
): Promise<void> {
  // Canary players are never messaged about (security plan 0.2; fails closed).
  if (await canarySendRefused(tenant, clearance.playerNaturalKey)) return;
  try {
    // A failed label read means link-less notices, not a skipped notice.
    const origin = await linkOrigin().catch((err: unknown) => {
      console.error(`clearance reopened notice: web origin lookup failed for ${tenant}`, err);
      return null;
    });
    const channels: Channel[] = hasFeature(tenantConfig, 'whatsappInvites', true)
      ? ['email', 'whatsapp']
      : ['email'];
    const [fromClub, toClub] = await Promise.all([
      repo.getClub(tenant, clearance.fromClubId),
      repo.getClub(tenant, clearance.toClubId),
    ]);
    const notifyClub = async (club: Club | null, side: 'source' | 'destination'): Promise<void> => {
      if (!club) return; // directory source (or a club since deleted): nothing to notify
      const portalLink = clearanceChairLink(origin, club.id, clearance.id);
      const { results } = await sendClearanceReopenedNotice({
        side,
        chair: chairContactOf(club),
        fromClubName: clearance.fromClubName,
        playerName: clearance.playerName,
        toClubName: clearance.toClubName,
        ...(portalLink ? { portalLink } : {}),
        channels,
      });
      await repo.appendClubCommEvents(
        tenant,
        club.id,
        results.map((r) => ({
          id: randomUUID(),
          channel: r.channel,
          ...(r.to ? { to: r.to } : {}),
          status: r.status,
          ...(r.messageId ? { messageId: r.messageId } : {}),
          ...(r.error ? { error: r.error } : {}),
          at: now(),
          by,
          idempotencyKey: `clearance-${clearance.id}-reopened-v${clearance.version}-${r.channel}`,
          kind: 'clearance-reopened' as const,
        })),
      );
    };
    await Promise.all([notifyClub(fromClub, 'source'), notifyClub(toClub, 'destination')]);
  } catch (err) {
    console.error('clearance reopened notice failed', err);
  }
}

/* ─── WhatsApp delivery statuses (public, sync-signed) ───
   Smart club sends through medicoach's Meta app, whose ONE webhook callback is medicoach's,
   so medicoach FORWARDS the raw Meta `statuses[]` for smart club's sending number here,
   signed with the medicoach sync scheme (X-Sync-Timestamp / X-Sync-Signature, the
   MedicoachSyncSecret — see medicoach-sync-contract.ts). Registered before the
   authenticated `/integrations/*` middleware. Fails closed with the secret empty. See
   notify/whatsapp-status.ts. */
app.post('/integrations/whatsapp/status', async (c) => {
  const raw = await c.req.text();
  const url = new URL(c.req.url);
  const check = verifySyncSignature({
    secret: medicoachSyncSecret(),
    method: 'POST',
    pathAndQuery: `${url.pathname}${url.search}`,
    body: raw,
    timestampHeader: c.req.header(SYNC_TIMESTAMP_HEADER),
    signatureHeader: c.req.header(SYNC_SIGNATURE_HEADER),
  });
  if (!check.ok) return c.json({ error: 'invalid signature' }, 401);
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return c.json({ error: 'invalid JSON' }, 400);
  }
  // Unknown message ids are acknowledged and ignored (no retry storm); a repo failure
  // answers 500 so the forwarder may retry — applying a status is idempotent.
  const summary = await applyWhatsAppStatuses(repo, parseStatuses(payload));
  if (summary.matched)
    console.log(`[whatsapp-status] matched ${summary.matched}, unknown ${summary.unknown}`);
  return c.json(summary);
});

// ───────────────────── Authenticated routes ─────────────────────

app.use('/me', authenticate);
app.use('/me/*', authenticate);
app.get('/me', async (c) => {
  const auth = c.get('auth')!;
  const user = await repo.getUser(auth.sub);
  return c.json(
    user ?? { sub: auth.sub, email: auth.email, memberships: auth.memberships, onboardingSeen: {} },
  );
});
/** Most walkthrough keys `PATCH /me` stores, and the longest key, in characters. */
const ONBOARDING_MAX_KEYS = 500;
const ONBOARDING_KEY_MAX = 200;

/**
 * PATCH /me — merge the caller's walkthrough "seen" flags (`{onboardingSeen: {key: bool}}`)
 * into their OWN existing profile. Writes only `onboardingSeen`: memberships, cell, name and
 * the tenant markers are never touched. 404 `profile-missing` when there is no profile: one
 * that was removed or erased is never recreated from the token's claims (profiles are created
 * by an invite, or locally by local/dev-profile.ts). 400 `onboarding-invalid` unless the value
 * is an object of at most 500 booleans with keys of at most 200 characters.
 */
app.patch('/me', async (c) => {
  const auth = c.get('auth')!;
  const body = await c.req.json<{ onboardingSeen?: unknown }>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'Send a JSON object.', { code: 'onboarding-invalid' });
  const seen = body.onboardingSeen;
  if (seen === undefined) {
    const existing = await repo.getUser(auth.sub);
    if (!existing) throw profileMissing();
    return c.json(existing);
  }
  const entries =
    seen && typeof seen === 'object' && !Array.isArray(seen) ? Object.entries(seen) : null;
  if (
    !entries ||
    entries.length > ONBOARDING_MAX_KEYS ||
    entries.some(([k, v]) => typeof v !== 'boolean' || !k || k.length > ONBOARDING_KEY_MAX)
  )
    throw new HttpError(400, 'onboardingSeen must be an object of true/false flags.', {
      code: 'onboarding-invalid',
    });
  const user = await repo.mergeUserOnboardingSeen(
    auth.sub,
    Object.fromEntries(entries) as Record<string, boolean>,
  );
  if (!user) throw profileMissing();
  return c.json(user);
});

/**
 * PUT /me/cell — the caller sets (`{cell: "082 123 4567"}`) or clears (`{cell: null}`) their
 * OWN WhatsApp cell. Only a South African cell is accepted, stored as `+27…`; anything else is
 * a 400 with a plain message. Used only for results-posts change alerts (UserProfile.cell).
 * Updates an existing profile only: 404 `profile-missing` when there is none.
 * Audited as `user.cell.update` with the value masked (a phone number is personal data); the
 * entry goes to the request's union when the caller is a member of it, else the platform log.
 */
app.put('/me/cell', async (c) => {
  const auth = c.get('auth')!;
  const body = await c.req.json<{ cell?: unknown }>().catch(() => null);
  const raw = body && typeof body === 'object' ? body.cell : undefined;
  let cell: string | null;
  if (raw === null) cell = null;
  else if (typeof raw === 'string' && raw.trim()) {
    cell = toSaCellE164(raw);
    if (!cell)
      throw new HttpError(
        400,
        'Enter a South African cell number, like 082 123 4567 or +27 82 123 4567.',
      );
  } else throw new HttpError(400, 'Send a cell number, or null to remove it.');

  const existing = await repo.getUser(auth.sub);
  // Never recreate a deleted (erased) profile from the token's claims.
  if (!existing) throw profileMissing();
  const before = existing.cell;
  if (before !== (cell ?? undefined)) await repo.setUserCell(auth.sub, cell);
  const user: UserProfile = { ...existing };
  if (cell) user.cell = cell;
  else delete user.cell;

  await safeAudit(async () => {
    const resolved = await resolveTenant(c).catch(() => null);
    const tenant = resolved?.tenant;
    if (tenant && auth.memberships.some((m) => m.tenantId === tenant)) auditSet({ tenant });
    auditTarget({
      type: 'user',
      id: auth.sub,
      op: 'update',
      ...(user.email ? { label: user.email } : {}),
      changes: diffFields(
        { cell: before },
        { cell: user.cell },
        { fields: ['cell'], mask: ['cell'] },
      ),
    });
  });
  return c.json(user);
});

/**
 * 404 `profile-missing`: PATCH /me, PUT /me/cell and PUT /me/name only update an existing
 * profile; one that was deleted (removed or erased) is never recreated from the token's claims.
 */
const profileMissing = () =>
  new HttpError(404, "Your Smart Club profile wasn't found. Sign out and back in.", {
    code: 'profile-missing',
  });

/** Longest display name `PUT /me/name` accepts, in characters. */
const USER_NAME_MAX = 60;
// C0/C1 control characters (newlines and tabs included): a name is one plain line.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * PUT /me/name — the caller sets (`{name: "Alex Example"}`) or clears (`{name: null}`) their
 * OWN display name: trimmed, 1–60 characters, no control characters (400 `name-invalid` with a
 * plain message otherwise). Used to greet them in results-posts change notices and to name them
 * on the Results posts page. 404 `profile-missing` when the caller has no profile (it is never
 * recreated from the token). Audited as `user.name.update`, unmasked (a name is not a secret);
 * the entry goes to the request's union when the caller is a member of it, else the platform log.
 */
app.put('/me/name', async (c) => {
  const auth = c.get('auth')!;
  const body = await c.req.json<{ name?: unknown }>().catch(() => null);
  const raw = body && typeof body === 'object' ? body.name : undefined;
  const bad = (message: string) => new HttpError(400, message, { code: 'name-invalid' });
  let name: string | null;
  if (raw === null) name = null;
  else if (typeof raw === 'string') {
    name = raw.trim();
    if (!name) throw bad('Enter your name, or remove it.');
    if ([...name].length > USER_NAME_MAX)
      throw bad(`Your name can be at most ${USER_NAME_MAX} characters.`);
    if (CONTROL_CHARS.test(name)) throw bad('Your name must be a single line of plain text.');
  } else throw bad('Send your name, or null to remove it.');

  const existing = await repo.getUser(auth.sub);
  // Never recreate a deleted (erased) profile from the token's claims.
  if (!existing) throw profileMissing();
  const before = existing.name;
  if (before !== (name ?? undefined)) await repo.setUserName(auth.sub, name);
  const user: UserProfile = { ...existing };
  if (name) user.name = name;
  else delete user.name;

  await safeAudit(async () => {
    const resolved = await resolveTenant(c).catch(() => null);
    const tenant = resolved?.tenant;
    if (tenant && auth.memberships.some((m) => m.tenantId === tenant)) auditSet({ tenant });
    auditTarget({
      type: 'user',
      id: auth.sub,
      op: 'update',
      ...(user.email ? { label: user.email } : {}),
      changes: diffFields({ name: before }, { name: user.name }, { fields: ['name'] }),
    });
  });
  return c.json(user);
});

// All /clubs, /series, /season-runs, /tenant/config, /admin routes require a tenant
// membership. Both the bare path and the wildcard are registered for each: Hono's `/x/*`
// does NOT match `/x`, so omitting the bare form leaves the collection route
// unauthenticated (and then 403ing on the missing requestAuth) — the exact bug the
// season-run integration tests caught.
app.use('/clubs/*', authenticate, requireTenantMembership);
app.use('/clubs', authenticate, requireTenantMembership);
app.use('/series/*', authenticate, requireTenantMembership);
app.use('/series', authenticate, requireTenantMembership);
app.use('/season-runs/*', authenticate, requireTenantMembership);
app.use('/season-runs', authenticate, requireTenantMembership);
app.use('/venues/*', authenticate, requireTenantMembership);
app.use('/venues', authenticate, requireTenantMembership);
app.use('/umpires/*', authenticate, requireTenantMembership);
app.use('/umpires', authenticate, requireTenantMembership);
app.use('/scorers/*', authenticate, requireTenantMembership);
app.use('/competitions/*', authenticate, requireTenantMembership, requireAdmin);
app.use('/competitions', authenticate, requireTenantMembership, requireAdmin);
app.use('/scorers', authenticate, requireTenantMembership);
app.use('/club/*', authenticate, requireTenantMembership);
app.use('/captains-reports', authenticate, requireTenantMembership);
app.use('/captains-reports/*', authenticate, requireTenantMembership);
app.use('/tenant/config', authenticate, requireTenantMembership);
app.use('/tenant/support', authenticate, requireTenantMembership);
// Results posts answer every error as `{ error, code }` in plain words (registered first, so it
// also sees the auth middleware's 401/403).
app.use('/admin/result-posts', resultPostsErrorBody);
app.use('/admin/result-posts/*', resultPostsErrorBody);
app.use('/admin/*', authenticate, requireTenantMembership, requireAdmin);
app.use('/integrations/*', authenticate, requireTenantMembership, requireAdmin);
// Platform operator portal — tenant-INDEPENDENT (no requireTenantMembership /
// host resolution): the '*'/operator membership itself is the authorization.
app.use('/platform/*', authenticate, requirePlatformOperator);
// An operator's writes to a tenant being erased (new clubs, reps, imports, upload URLs) would
// race the erasure: refused like a member's (auth.ts refuseWriteWhileErasing). Reads and
// DELETEs go on.
for (const p of ['/platform/tenants/:slug', '/platform/tenants/:slug/*'])
  app.use(p, async (c, next) => {
    await refuseWriteWhileErasing(c, c.req.param('slug') ?? '');
    await next();
  });

/**
 * 403 a route family whose module (veterans / cqi / compliance / clearances) is off for the
 * tenant — `hasModule`: the `module.*` flag, else the sport vertical's default (cricket ⇒ on).
 * Registered after the membership middleware above, so `requestAuth` is set.
 */
function requireModule(module: ModuleKey): MiddlewareHandler<HonoEnv> {
  return async (c, next) => {
    const { tenant } = c.get('requestAuth')!;
    assertModule(await getTenantConfigCached(c, tenant), module);
    await next();
  };
}

/**
 * The tenant config, read at most once per request: memoised on the Hono context so a
 * module-gated handler doesn't repeat the read requireModule already made. Keyed on the
 * tenant so a memo can never serve another tenant's config. Only for read-only use — a
 * handler that writes the config must re-read it itself.
 */
async function getTenantConfigCached(
  c: Context<HonoEnv>,
  tenant: string,
): Promise<TenantConfig | null> {
  const memo = c.get('tenantCfg');
  if (memo && memo.tenant === tenant) return memo.cfg;
  const cfg = await repo.getTenantConfig(tenant);
  c.set('tenantCfg', { tenant, cfg });
  return cfg;
}

function assertModule(cfg: TenantConfig | null, module: ModuleKey): void {
  if (!hasModule(cfg, module)) {
    throw new HttpError(403, `the ${module} module is not enabled for this organisation`);
  }
}

// Both bare + wildcard forms, for the same reason as the membership block above.
for (const path of [
  '/clubs/:id/veterans-requests',
  '/clubs/:id/veterans-requests/*',
  '/admin/veterans-requests',
  '/admin/veterans-requests/*',
  '/clubs/:id/players/:nk/veterans-club',
  '/clubs/:id/veterans-affiliates',
  '/clubs/:id/veterans-candidates',
]) {
  app.use(path, requireModule('veterans'));
}
for (const path of [
  '/clubs/:id/clearances',
  '/clubs/:id/clearances/*',
  '/admin/clearances',
  '/admin/clearances/*',
  '/admin/registration-reviews',
  '/admin/registration-reviews/*',
]) {
  app.use(path, requireModule('clearances'));
}
app.use('/clubs/:id/docs/:key', requireModule('compliance'));
app.use('/clubs/:id/docs/:key/*', requireModule('compliance'));
// The "started" headline for bulk audit routes: after the auth middleware above (the caller is
// known), before every route below.
app.use('*', auditStartedMiddleware);

// ───────────────────────── Clubs ─────────────────────────

/** List all clubs in the tenant (admin) — with derived player counts. */
app.get('/clubs', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const clubs = await repo.listClubs(tenant);
  const withCounts = clubs.map((club) => clientClub(club));
  // Read audit (ADR 0023): the club list carries chair contact details. Counts only.
  safeAudit(() => auditSet({ counts: { clubs: withCounts.length } }));
  return c.json(withCounts);
});

/** Get one club (rep may only read their own). */
/**
 * Lightweight club directory for reps — {id, name} only. Reps need a list of sibling
 * clubs (for clearance from/to selection) but must NOT see the full Club record
 * (chair contact, cqi, docs). Admin-only `GET /clubs` returns everything; this is the
 * rep-safe projection. Registered before `/clubs/:id` so the static path wins.
 */
app.get('/clubs/directory', async (c) => {
  const ra = c.get('requestAuth')!;
  const clubs = await repo.listClubs(ra.tenant);
  return c.json(clubs.map((cl) => ({ id: cl.id, name: cl.name })));
});

app.get('/clubs/:id', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const club = await repo.getClub(ra.tenant, id);
  if (!club) throw new HttpError(404, 'club not found');
  return c.json(clientClub(club));
});

/**
 * Audit trail: record a club as the target (labelled with its name) with its field changes
 * (`before` null ⇒ a create). See audit-records.ts for what is diffed and masked.
 */
function auditClub(before: Club | null, after: Club, op: string): void {
  safeAudit(() => {
    auditTarget({
      type: 'club',
      id: after.id,
      label: after.name,
      op,
      changes: clubChanges(before, after),
    });
  });
}

/** Patch a club (affiliation, cqi+cqiAnswers, ground incl. lat/lon, leagues, coaches). */
app.patch('/clubs/:id', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const patch = await c.req.json<Partial<Club>>();
  // The player counter is server-owned and must never be written from a client patch.
  // `playerCount` is maintained only by the atomic registration/delete bumps
  // (repo.createPlayer / deletePlayer); `players` is derived on read by withPlayerCount.
  // Because updateClub PUTs the WHOLE club item, a stale `playerCount` round-tripped from
  // the client's last load (it's returned alongside `players`) would otherwise overwrite the
  // live counter and stick forever. Strip both before validation/merge. Drift from the
  // narrower read-to-PUT race is healed out-of-band by backfill-player-counts.
  // NOTE: this is the ONLY route that spreads a raw client body into updateClub — the other
  // applyClubPatch callers build their patch server-side. Any future route added over
  // updateClub that forwards a client body must repeat this strip.
  delete (patch as { playerCount?: unknown }).playerCount;
  delete (patch as { players?: unknown }).players;
  // The registration link and the comm log are server-owned too: the link is written only by
  // the mint paths (server-built patches) and the log only by list_append. A client PATCHing
  // its own read (the link's presence object, comm events without their keys) or an old cached
  // full object must never overwrite them: restoring an old token would defeat a regenerate.
  delete (patch as { playerRegLink?: unknown }).playerRegLink;
  delete (patch as { commLog?: unknown }).commLog;
  const current = await repo.getClub(ra.tenant, id);
  if (!current) throw new HttpError(404, 'club not found');
  const auditBefore = safeAudit(() => clubAuditView(current)) ?? {};
  // Rename handling: normalise, drop no-ops, and enforce the SAME name/slug uniqueness
  // the signup path guards — two clubs must never share a display name or collide on id
  // (length/emptiness is checked later by validateClubPatch). Applies to admin and rep.
  let renamed = false;
  if (patch.name !== undefined) {
    patch.name = patch.name.trim();
    if (patch.name === current.name) {
      delete patch.name; // no-op rename — don't flag, note, or write a spurious change
    } else {
      renamed = true;
    }
  }
  if (renamed) {
    const slug = clubIdFromName(patch.name!);
    // A name with no alphanumerics slugs to '' — reject it as signup does (index.ts ~540);
    // an empty slug is meaningless and would seed an empty-slug collision magnet.
    if (!slug) throw new HttpError(400, 'club name must contain letters or numbers');
    const nameKey = patch.name!.toLowerCase();
    const clash = (await repo.listClubs(ra.tenant)).find(
      (cl) => cl.id !== id && (cl.id === slug || cl.name.trim().toLowerCase() === nameKey),
    );
    if (clash) throw new HttpError(400, 'a club with this name already exists');
  }
  // The affiliation form is no longer hard-locked. A rep may correct an already-
  // submitted form, but any such edit re-flags the club for admin re-confirmation.
  // Only an admin may write `amendmentPending` (the re-confirm action sets it false);
  // a rep's own value is dropped first so it can't self-dismiss the flag with a bare
  // patch, then forced true when the rep actually touches affiliation fields. The
  // rename flag (`nameChangePending`/`previousName`) follows the same shape: a rep
  // rename applies live but is flagged for review; an admin rename is authoritative
  // and clears any pending flag it supersedes.
  if (ra.membership.role !== 'admin') {
    delete patch.amendmentPending;
    delete patch.nameChangePending;
    delete patch.previousName;
    if (current.affiliation === 'complete' && affiliationFieldsTouched(patch)) {
      patch.amendmentPending = true;
    }
    if (renamed) {
      patch.nameChangePending = true;
      patch.previousName = current.name;
    }
  } else if (renamed) {
    patch.nameChangePending = false;
    patch.previousName = '';
  }
  // Valid league keys = the tenant's catalogue plus keys already on the club (so an
  // admin can still remove a league that was later deleted from the catalogue).
  // Fixtures-only entries (League.fixturesOnly — a KO Cup) are not an affiliation pick:
  // a rep can never ADD one. An admin can — club.leagues is how a club becomes an entrant
  // (leagueParticipants), so that is the KO Cup's entrant list. A key already on the club
  // stays valid either way, so a rep's save that carries it through still passes.
  const cfg = await repo.getTenantConfig(ra.tenant);
  if (patch.cqi !== undefined || patch.cqiAnswers !== undefined) assertModule(cfg, 'cqi');
  const isAdmin = ra.membership.role === 'admin';
  const validLeagueKeys = new Set([
    ...(cfg?.leagues ?? []).filter((l) => isAdmin || !isFixturesOnlyLeague(l)).map((l) => l.key),
    ...(current.leagues ?? []),
  ]);
  // Same union for doc keys: the tenant's resolved catalogue plus keys already on the
  // club (pre-cleanup state) — a patch may carry/clear a retired key but can never
  // introduce one — e.g. a stale pre-deploy admin tab's "mark all compliant" must not
  // repopulate keys after cleanup.
  const requiredDocs = resolveRequiredDocs(cfg);
  const validDocKeys = new Set([
    ...requiredDocs.map((d) => d.key),
    ...Object.keys(current.docs ?? {}),
    ...Object.keys(current.docMeta ?? {}),
  ]);
  // Same union for districts: the tenant's resolved list plus the club's current
  // district, so a club whose district was since removed can still be saved
  // without changing it — but can never move to another unknown one.
  const validDistricts = new Set([
    ...resolveDistricts(cfg),
    ...(current.district ? [current.district] : []),
  ]);
  const invalid = validateClubPatch(
    patch,
    validLeagueKeys,
    validDocKeys,
    validDistricts,
    requiredDocs,
    current.docMeta,
    resolveVertical(cfg).sport,
  );
  if (invalid) throw new HttpError(400, invalid);
  if (patch.docMeta) assertDocMetaObjectKeys(ra.tenant, id, patch.docMeta);
  // Stale-client guard: docMeta is replaced wholesale (see repo.updateClub), so a
  // pre-multi-file client's "mark compliant" (bare sentinel) or revert (key omitted)
  // would erase a multi-file doc's files array — uploaded files must survive any
  // generic patch that touches docMeta. Runs per multi-file key: every catalogue
  // entry flagged multiFile, plus any stored key whose meta carries a files[] array
  // (covers retired keys after a catalogue change). Merge the stored files back in
  // and keep the docs flag consistent with the preserved minimum.
  if (patch.docMeta) {
    const multiKeys = new Set(requiredDocs.filter((d) => d.multiFile).map((d) => d.key));
    for (const [k, v] of Object.entries(current.docMeta ?? {})) {
      if (Array.isArray((v as { files?: unknown } | null)?.files)) multiKeys.add(k);
    }
    for (const k of multiKeys) {
      const docDef = requiredDocs.find((d) => d.key === k);
      const { min, max } = multiFileLimits(docDef?.multiFile ? docDef : undefined);
      const incoming = safeguardingMeta((patch.docMeta as Record<string, unknown>)[k]);
      // A client can also hand-craft an oversized files array straight into the
      // generic patch — the append route's cap must hold here too.
      if (incoming.files.length > max) {
        throw new HttpError(400, `no more than ${max} stored files for document "${k}"`);
      }
      const stored = safeguardingMeta(current.docMeta?.[k]);
      if (stored.files.length) {
        const have = new Set(incoming.files.map((f) => f.objectKey));
        const files = [...incoming.files, ...stored.files.filter((f) => !have.has(f.objectKey))];
        // Carry the course-booked flag/date from the INCOMING patch (not `stored`): this
        // generic PATCH is the channel a client uses to both set AND clear a booking, so it
        // carries the full intended doc state — preferring stored here would make a
        // clear impossible. (Append/delete derive from stored because they mutate one file,
        // not the booking.) All clients spread existing docMeta, so an unrelated patch keeps
        // the booking; re-deriving from files only is what would silently strip it.
        // `incoming` (the NormalizedDocMeta) is the extra: course booking AND the club's
        // unavailable declaration ride through, as the patch intends them.
        (patch.docMeta as Record<string, unknown>)[k] = safeguardingValue(
          files,
          incoming.markedCompliant,
          incoming.at,
          incoming,
        );
        const docs = patch.docs as Record<string, boolean> | undefined;
        // The doc stays satisfied at the file minimum, when a course is booked, or on a
        // still-permitted unavailable declaration — don't let the merge downgrade it.
        if (
          docs &&
          docs[k] === false &&
          (incoming.courseBooked || unavailableDeclared(incoming, docDef) || files.length >= min)
        ) {
          docs[k] = true;
        }
        // The merge is read-modify-write off `current`: without pinning that version,
        // an append landing between this read and the repo's own re-read would be
        // silently overwritten by the merged (stale) docMeta — the very loss this
        // guard exists to prevent. Pin so the race 409s and the client retries.
        patch.version ??= current.version;
      }
    }
  }
  // A club that saves affiliation-form data (exco/leagues/coaches/ground) without
  // explicitly submitting never reaches 'complete' — but it's no longer truly
  // 'not_started' either. Promote the first such save to 'in_progress' so the admin can
  // tell a draft-in-progress club apart from one that never started. Never overrides an
  // explicit affiliation in the patch (submit sends 'complete'), and only fires from
  // 'not_started', so 'complete' is never downgraded on a post-submission edit.
  if (
    current.affiliation === 'not_started' &&
    !('affiliation' in patch) &&
    affiliationFieldsTouched(patch)
  ) {
    patch.affiliation = 'in_progress';
  }
  let updated = await applyClubPatch(ra.tenant, id, patch, ra.email);
  // On the not-complete → complete edge ONLY (the client re-sends affiliation:'complete'
  // on every post-submission edit), mint a player-registration link if absent and deliver
  // the chair onboarding bundle (reg link + tutorials). Gated on the edge so corrections
  // never re-mint (which would revoke a shared token); the send itself is gated on a
  // fresh mint so re-confirmations don't re-blast (and re-bill) WhatsApp/email.
  const becameComplete = current.affiliation !== 'complete' && patch.affiliation === 'complete';
  if (becameComplete) {
    updated = await mintAndDeliverOnboarding(c, ra.tenant, ra.email, updated);
  }
  if (renamed) {
    // Durable audit of every rename (admin or rep) — survives multi-hop renames the
    // single `previousName` field can't. Genuinely best-effort: the rename is already
    // committed, so a note-append failure must not fail the request (mirrors the
    // onboarding comm-event append at ~1016) — log and return the renamed club as-is.
    try {
      updated = await repo.appendClubNote(ra.tenant, id, {
        id: randomUUID(),
        text: `Renamed "${current.name}" → "${updated.name}"`,
        author: ra.email,
        at: now(),
      });
    } catch (noteErr) {
      console.error('rename audit-note append failed (rename still applied)', noteErr);
    }
  }
  safeAudit(() =>
    auditTarget({
      type: 'club',
      id,
      label: updated.name,
      op: 'update',
      changes: clubChanges(null, updated, { beforeView: auditBefore }),
    }),
  );
  return c.json(clientClub(updated));
});

/**
 * The app base URL safe to put in an outbound (emailed/WhatsApped) link. Reuses
 * `resolveLoginUrl`'s trusted-origin logic, but refuses its `localhost` dev fallback in a
 * deployed stage — a dead `localhost` link in an approved WhatsApp template would hurt the
 * WABA's quality rating (and is useless to the chair). Returns null when no real host is
 * resolvable so the caller skips the auto-send (the chair can still be sent the link
 * manually from the shared modal). In local dev (STAGE 'local') a localhost base is fine.
 */
async function deliverableBaseUrl(c: Context<HonoEnv>, tenant: string): Promise<string | null> {
  const base = await resolveLoginUrl(c, tenant);
  try {
    if (new URL(base).hostname === 'localhost' && process.env.STAGE !== 'local') return null;
  } catch {
    return null;
  }
  return base;
}

/**
 * Mint the club's player-registration link (only if it has none) and deliver the chair
 * onboarding bundle — reg link + how-to-use-the-app tutorials — over email + WhatsApp.
 *
 * The send is gated on a FRESH mint (the link didn't exist before this call): on later
 * re-confirmations the chair already holds the link, so we don't re-blast (or re-bill) the
 * channels — manual resend lives on the shared RegLinkModal. Best-effort: a failed
 * send/append is logged + recorded, never failing the affiliation write. Returns the
 * latest club (with the link, if minted).
 */
async function mintAndDeliverOnboarding(
  c: Context<HonoEnv>,
  tenant: string,
  by: string,
  club: Club,
): Promise<Club> {
  let current = club;
  let justMinted = false;
  // No link yet, or an expired one (reg-links.ts): mint a fresh link rather than re-send a dead
  // one, and delete the expired token once the new pointer is stored.
  if (
    regLinkNeedsMint(
      current.playerRegLink,
      Date.now(),
      await unexpiringRefusedAfterMs('registration', repo.getLinkLegacyConfig),
    )
  ) {
    const token = randomUUID();
    const createdAt = now();
    const expiry = regLinkExpiry(Date.parse(createdAt));
    const expiredToken = current.playerRegLink?.token;
    try {
      await repo.putToken(token, tenant, current.id, createdAt, expiry.epochSeconds);
      current = await applyClubPatch(
        tenant,
        current.id,
        { playerRegLink: { token, createdAt, expiresAt: expiry.iso } },
        by,
      );
      justMinted = true;
      if (expiredToken) await repo.deleteToken(expiredToken);
    } catch (err) {
      console.error('reg-link mint failed on affiliation complete', err);
      return current;
    }
  }
  // Only auto-send on the first completion (fresh mint) — re-confirmations skip the blast.
  if (!justMinted || !current.playerRegLink) return current;

  // Best-effort: the base URL now reads the tenant's public label (ADR 0024). A failed read
  // must not fail the affiliation write (the mint already succeeded): treat it as no base URL.
  const base = await deliverableBaseUrl(c, tenant).catch((err: unknown) => {
    console.error('onboarding: base URL lookup failed, skipping the auto-send', err);
    return null;
  });
  if (!base) {
    console.warn('onboarding send skipped: no deliverable host (localhost in a deployed stage)');
    return current;
  }

  const token = current.playerRegLink.token;
  const regLink = `${base}/register/${current.id}?t=${token}`;
  // Best-effort like the rest of this path: a tenant-config read fault must not fail the
  // affiliation write (the mint already succeeded). Degrade to the default tutorial set.
  const tenantConfig = await repo.getTenantConfig(tenant).catch((err) => {
    console.error('onboarding: tenant-config read failed, using default tutorials', err);
    return null;
  });
  const tutorialsConfig = tutorialsFor(tenantConfig);
  const absUrl = (u: string) =>
    /^https?:\/\//i.test(u) ? u : `${base}${u.startsWith('/') ? '' : '/'}${u}`;
  const tutorials = {
    pageUrl: `${base}/tutorials`,
    videos: tutorialsConfig.map((v) => ({ title: v.title, url: absUrl(v.url) })),
  };
  const season = tenantSeasonLabel(tenantConfig);

  const { results } = await sendChairOnboarding({
    chair: chairContactOf(current),
    clubName: current.name,
    // WhatsApp rides a shared, dolphins-flavored WABA template — flag-gated (default
    // ON for existing tenants) so a new client can launch email-only.
    channels: hasFeature(tenantConfig, 'whatsappInvites', true)
      ? (['email', 'whatsapp'] as Channel[])
      : (['email'] as Channel[]),
    // The vertical's club noun ("club" / "school") rides the org copy into the body.
    org: { ...orgCopy(tenantConfig ?? { tenant }), club: resolveVertical(tenantConfig).terms.club },
    regLink,
    tutorials,
    season,
  });

  // Record each channel outcome truthfully. One auditable row per channel, keyed so a
  // future retry of the same token's send replaces rather than duplicates.
  try {
    await repo.appendClubCommEvents(
      tenant,
      current.id,
      results.map((r) => ({
        id: randomUUID(),
        channel: r.channel,
        ...(r.to ? { to: r.to } : {}),
        status: r.status,
        ...(r.messageId ? { messageId: r.messageId } : {}),
        ...(r.error ? { error: r.error } : {}),
        at: now(),
        by,
        // Keyed on a digest of the token, never the token: the comm log rides club records.
        idempotencyKey: `reglink-${createHash('sha256').update(token).digest('hex')}-${r.channel}`,
        kind: 'reglink' as const,
      })),
    );
  } catch (logErr) {
    console.error('onboarding comm-event append failed', logErr);
  }
  return current;
}

/**
 * DELETE /clubs/:id — admin-only club deletion (junk/abandoned signups, POPIA
 * erasure of the club's player data).
 *
 * The membership sweep runs BEFORE the data cascade so a crash leaves the club
 * intact and re-deletable (the sweep itself is idempotent), never a half-erased
 * club whose reps still hold access. It's a bounded N+1 over the tenant roster
 * (team-sized, same shape as GET /admin/users) because the markers don't carry
 * clubIds. Only rep memberships can reference a club (admins force clubIds: []),
 * so the last-admin guard never applies here. Re-delete (or unknown id) is a 404.
 */
app.delete('/clubs/:id', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const club = await repo.getClub(ra.tenant, id);
  if (!club) throw new HttpError(404, 'club not found');

  let users = 0;
  for (const entry of await repo.listTenantUsers(ra.tenant)) {
    const profile = await repo.getUser(entry.sub);
    const membership = profile?.memberships.find((m) => m.tenantId === ra.tenant);
    if (!profile || !membership || membership.role !== 'rep') continue;
    if (!membership.clubIds.includes(id)) continue;
    users++;

    const clubIds = membership.clubIds.filter((cid) => cid !== id);
    const others = profile.memberships.filter((m) => m.tenantId !== ra.tenant);
    if (clubIds.length > 0) {
      // Mere rescope: the rep keeps other clubs in this tenant. No sign-out — same as
      // a PATCH /admin/users scope edit (narrowing clubIds isn't a role change; the
      // next token refresh picks it up).
      await repo.putUser({ ...profile, memberships: [...others, { ...membership, clubIds }] });
      continue;
    }
    // Empty clubIds would violate the rep-≥1-club invariant — the membership goes.
    if (others.length === 0) {
      // Full offboard: same pieces as DELETE /admin/users/:sub. The sign-out AFTER the
      // Cognito delete is a guaranteed swallowed UserNotFoundException — kept in that
      // order so the refresh-token revoke still runs when the (best-effort, logged-not-
      // thrown) delete itself failed and the account survived.
      await repo.deleteUser(entry.sub);
      await adminDeleteCognitoUser(cognito, USER_POOL_ID, profile.email);
      await adminGlobalSignOut(cognito, USER_POOL_ID, profile.email);
    } else {
      // Memberships in OTHER tenants remain: keep the account, drop this tenant's
      // membership, and revoke refresh tokens so the removed access can't be re-minted.
      await repo.putUser({ ...profile, memberships: others });
      await adminGlobalSignOut(cognito, USER_POOL_ID, profile.email);
    }
  }

  const removed = await repo.eraseClubData(ra.tenant, club);
  // PII-free counts only: this entry is flushed after the club's redaction.
  auditSet({ counts: { ...removed, users } });
  return c.json({ ok: true, removed: { ...removed, users } });
});

/**
 * List a club's players (rep: own only; admin: any in tenant). The LIST projection only
 * (player-projection.ts, security plan Task 2.2): name, team, status and the roster table's
 * non-identifying fields. ID number, date of birth, contacts, address and guardian are on the
 * detail route below; a bulk download goes through the admin export route.
 */
app.get('/clubs/:id/players', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  // Canary detection on read (review of #40, item 1), then exclusion: canaries live in a decoy
  // tenant, so any read of a roster that holds one is someone working inside the decoy; and a
  // canary never reaches a roster screen (or an export built from it).
  const players = await rosterForCaller('roster-read', await repo.listPlayers(ra.tenant, id), {
    tenant: ra.tenant,
    actor: c.get('auth')?.sub,
  });
  // Read audit (ADR 0023): who read which club's players, and how many. No player values.
  safeAudit(() => auditSet({ counts: { players: players.length } }));
  await notePlayersRead(c, players);
  return c.json(players.map(toPlayerListRow));
});

/**
 * One player's full record (security plan Task 2.2): the only route that returns a player's ID
 * number, date of birth, contacts, address and guardian. Tenant admins, or a rep of the player's
 * own club (assertClubAccess on the path club, and the row is read under that club). A canary
 * player answers 404, like the list never shows one. A rep does not see where a mid-transfer
 * player is coming from until the source club accepts (toPlayerDetail).
 */
app.get('/clubs/:id/players/:nk', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const nk = c.req.param('nk');
  assertClubAccess(ra, id);
  // A read of a canary by key is the alarm (security plan 0.2); it then answers 404 like any
  // unknown player.
  await detectCanaryLookup('player-detail', [nk], { tenant: ra.tenant, actor: ra.sub });
  const row = await repo.getPlayer(ra.tenant, id, nk);
  const [player] = row ? await excludeCanaryPlayers(ra.tenant, [row]) : [];
  if (!player) throw new HttpError(404, 'player not found');
  await notePlayersRead(c, [player]);
  return c.json(playerResponse(player, ra.membership));
});

/**
 * A club name an ID-number or name+dob lookup found, for the response: kept for an admin, dropped
 * for anyone else (security plan Task 2.2). A rep who types an ID number or a name and date of
 * birth must not learn which club already holds that person.
 */
function clubNameForAdmin(ra: RequestAuth, clubName: string): string | undefined {
  return ra.membership.role === 'admin' ? clubName : undefined;
}

/** The soft duplicate warning (ADR 0019): the club names for an admin, a bare flag for a rep. */
function softDuplicateFor(
  ra: RequestAuth,
  at: string[],
): { possibleExistingAt: string[] } | { possibleExisting: true } | Record<string, never> {
  if (!at.length) return {};
  return ra.membership.role === 'admin' ? { possibleExistingAt: at } : { possibleExisting: true };
}

/**
 * Register a player directly from the club portal (chair-filled Union form). Unlike the
 * public token link, this is authenticated + club-scoped. Runs through the SAME
 * clearance-aware core as the public link (registerPlayerForClub, registeredVia 'portal'), so
 * a player already registered at another club opens a clearance from that club, a declared
 * previous club (`lastClubId`, or an exact on-system name typed into `lastClub`) opens a
 * sourceless one, and a free-text off-system club raises a registration review. Required
 * fields mirror the Union form (this route's contract, unchanged); `dob` is derived from the
 * 13-digit RSA ID. Responds with the stored row plus `outcome` (and `clearance` when one was
 * opened). An identity already on this roster → 409; one mid-transfer → 409.
 */
app.post('/clubs/:id/players', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  // cfg feeds the league-key validation below; the club read is the 404 check.
  const cfg = await repo.getTenantConfig(ra.tenant);
  const club = await repo.getClub(ra.tenant, id);
  if (!club) throw new HttpError(404, 'club not found');
  const body = await c.req.json<Partial<PlayerRegistration> & { lastClubId?: string }>();
  const required: Array<keyof PlayerRegistration> = [
    'firstName',
    'lastName',
    'idNumber',
    'race',
    'gender',
    'nationality',
    'cell',
    'team',
    'district',
  ];
  // Treat present-but-blank (whitespace-only) values as missing: a blank idNumber
  // would otherwise pass this gate and silently fall through to the name+dob key.
  const missing = required.filter((k) => {
    const v = body[k];
    return v == null || String(v).trim() === '';
  });
  if (missing.length) throw new HttpError(400, `missing required fields: ${missing.join(', ')}`);
  // SA citizens derive dob from the RSA ID; non-SA (passport) supply it directly.
  const dob = resolvePlayerDob(body);
  if (!dob) {
    throw new HttpError(
      400,
      'provide a valid 13-digit RSA ID, or a passport/visa number with date of birth',
    );
  }
  assertPlayerTeam(cfg, body.team!);
  const position = resolvePosition(cfg, body.position);
  const isMinor = computeIsMinor(dob);
  if (isMinor && !body.guardianName) {
    throw new HttpError(400, 'guardianName required for minors (POPIA)');
  }
  // Optional veterans second-club declaration (capture-only) — same guards as the public path,
  // including the silent drop when the veterans module is off.
  const veteransClub = hasModule(cfg, 'veterans')
    ? await resolveVeteransClub(ra.tenant, body.veteransClubId, id)
    : undefined;
  const fields: Partial<PlayerRegistration> = {
    firstName: body.firstName!,
    lastName: body.lastName!,
    dob,
    cell: body.cell,
    email: body.email,
    guardianName: body.guardianName,
    idType: body.idType ?? 'sa-id',
    idNumber: body.idNumber,
    nationality: body.nationality,
    race: body.race,
    gender: body.gender,
    postalAddress: body.postalAddress,
    postalCode: body.postalCode,
    team: body.team,
    district: body.district,
    lastClub: body.lastClub,
    // Veterans second-club affiliation — name derived server-side (above), never from the client.
    veteransClub: veteransClub?.name,
    veteransClubId: veteransClub?.id,
    // Same gate as public /register: a 'positions' tenant silently drops the cricket fields.
    ...(resolveVertical(cfg).playerProfile !== 'positions'
      ? {
          battingHand: body.battingHand,
          bowlingHand: body.bowlingHand,
          battingType: body.battingType,
          bowlerType: body.bowlerType,
          isAllRounder: body.isAllRounder ?? false,
          isWk: body.isWk ?? false,
        }
      : {}),
    ...(position ? { position } : {}),
  };
  const lastClubId = await resolveDeclaredPreviousClubId(ra.tenant, body.lastClubId, body.lastClub);
  let result: RegisterPlayerOutcome;
  try {
    result = await registerPlayerForClub(ra.tenant, club, fields, {
      registeredVia: 'portal',
      registeredBy: ra.email,
      tenantConfig: cfg,
      lastClubId,
      typedPreviousClub: typeof body.lastClub === 'string' ? body.lastClub : undefined,
      linkClub: { id, name: club.name },
      directory: directoryClubs(cfg),
      notifyClearanceOpened,
    });
  } catch (err: unknown) {
    if (err instanceof repo.DestinationClubGoneError) throw new HttpError(409, err.message);
    throw err;
  }
  if (result.outcome === 'duplicate') {
    throw new HttpError(409, 'a player with these details is already registered for this club');
  }
  if (result.outcome === 'clearance-already-open') {
    throw new HttpError(409, 'a clearance for this player is already in progress');
  }
  if (result.outcome === 'existing-registration-under-legacy-key') {
    throw new HttpError(409, legacyKeyMessage(clubNameForAdmin(ra, result.matchedClubName)));
  }
  auditRegistration(id, result);
  const player = result.player;
  // Soft duplicate warning (ADR 0019): the same name + dob under another identity elsewhere.
  const possibleExistingAt = playerSyncEnabled(cfg)
    ? possibleExistingRegistrations(
        await buildNameDobIndex(ra.tenant, await repo.listClubs(ra.tenant)),
        player,
      )
    : [];
  // Only an ACTIVE row materializes the veterans affiliation now (write-on-activation); a
  // clearance-pending row gets it when the clearance resolves (repo hooks). Best-effort.
  if (veteransClub && result.outcome !== 'clearance-opened') {
    try {
      await repo.putVeteransAffiliation(ra.tenant, {
        naturalKey: player.naturalKey,
        playerName: `${player.firstName} ${player.lastName}`,
        veteransClubId: veteransClub.id,
        primaryClubId: id,
        primaryClubName: club.name,
        createdAt: now(),
        source: 'portal',
      });
    } catch (err) {
      console.warn('failed to write veterans affiliation', err);
    }
  }
  // A rep is not told which club the cross-club lookup found this ID number at until that club
  // accepts the clearance (security plan Task 2.2): the clearance carries only its id, and the
  // row's `lastClub` is dropped while it is clearance-pending. Admins see both.
  const isAdmin = ra.membership.role === 'admin';
  return c.json(
    {
      ...playerResponse(player, ra.membership),
      outcome: result.outcome,
      ...softDuplicateFor(ra, possibleExistingAt),
      ...(result.outcome === 'clearance-opened'
        ? {
            clearance: isAdmin
              ? {
                  id: result.clearance.id,
                  fromClubId: result.clearance.fromClubId,
                  fromClubName: result.clearance.fromClubName,
                }
              : { id: result.clearance.id },
          }
        : {}),
    },
    201,
  );
});

// ───────────────────── Chair bulk registration (quick-add + spreadsheet) ─────────────────────
//
// Both bulk routes run every row through registerPlayerForClub, so a bulk-added player who is
// registered at another club opens a clearance exactly as a single registration would.
//
// REQUIRED-FIELD CONTRACT (deliberately relaxed vs. the single form): a bulk row needs only the
// identity minimum (first + last name, and a Luhn-valid 13-digit RSA ID — or, quick-add only, a
// passport/visa number + nationality + date of birth). Cell, nationality (for SA IDs),
// district, race, team and guardian name are NOT required — the same relaxation the operator
// roster intake applies, because a club's historical register structurally lacks them; the
// chair completes them per player afterwards. Supplied gender/race/team values are still
// validated against the canonical sets / tenant leagues.
//
// Per-row outcomes, never a whole-request abort for one bad row: created | clearance-opened |
// clearance-already-open | skipped-duplicate | error. Re-sending rows is idempotent (an
// identity already on the roster → skipped-duplicate; one whose transfer an earlier request
// opened → clearance-already-open). The club's playerCount is reconciled ONCE per request.

/** Max rows per quick-add batch request. */
const CHAIR_BATCH_MAX_ROWS = 25;
/** Max rows per spreadsheet-commit request. The client drives ≤50-row chunks sequentially: per
 *  row is a cross-club read + a write + possibly a clearance TransactWrite + a notice, so one
 *  500-row synchronous call would blow the API Gateway timeout. */
const CHAIR_ROSTER_COMMIT_MAX_ROWS = 50;

type ChairBulkOutcome =
  | 'created'
  | 'clearance-opened'
  | 'clearance-already-open'
  | 'skipped-duplicate'
  | 'error';

interface ChairBulkResult {
  index: number;
  rowNumber?: number;
  sheet?: string;
  outcome: ChairBulkOutcome;
  naturalKey?: string;
  /** The club the opened clearance comes from. Admin callers only (security plan Task 2.2). */
  fromClubName?: string;
  /** Clubs where the same name + dob is registered under another identity (soft warning).
   *  Admin callers only; a rep gets `possibleExisting: true` instead (security plan Task 2.2). */
  possibleExistingAt?: string[];
  possibleExisting?: true;
  error?: string;
  /** A grid-cell-sized form of `error`, when one exists (the full text stays in `error`). */
  errorShort?: string;
}

/** A bulk row ready for the core (`fields`) or already rejected by validation (`error`). */
interface ChairBulkRow {
  index: number;
  rowNumber?: number;
  sheet?: string;
  fields?: Partial<PlayerRegistration>;
  error?: string;
}

/** League keys a player may register into — never a fixtures-only entry (see assertPlayerTeam). */
function playerLeagueKeys(cfg: TenantConfig | null): Set<string> {
  return new Set((cfg?.leagues ?? []).filter((l) => !isFixturesOnlyLeague(l)).map((l) => l.key));
}

/**
 * Run validated bulk rows through registerPlayerForClub sequentially (deterministic order — an
 * in-request duplicate resolves to skipped-duplicate on the later row), with one cross-club
 * index prefetched for the whole request, then reconcile the club's playerCount once.
 *
 * Clearance notices: source + destination chairs are notified per clearance as usual, but the
 * per-creation ADMIN email is collected and sent once per request as a summary (one email per
 * admin listing every clearance this request opened) — so a 30-transfer upload is one admin
 * email, not thirty, and the admin list is read once.
 */
async function registerChairRows(
  ra: RequestAuth,
  club: Club,
  cfg: TenantConfig | null,
  rows: ChairBulkRow[],
): Promise<{ results: ChairBulkResult[]; playerCount: number }> {
  const results: ChairBulkResult[] = [];
  const toRegister = rows.filter((r) => r.fields);
  // The soft duplicate warning (ADR 0019) rides the same roster reads: other clubs via the
  // cross-club index, this club's own roster read once more.
  const nameDob: NameDobIndex | undefined =
    toRegister.length && playerSyncEnabled(cfg) ? new Map() : undefined;
  // The ID-number dedup guard rides the same reads: other clubs via the cross-club index, this
  // club's own roster (projected to key + ID) once more.
  const idIndex: IdNumberIndex | undefined = toRegister.length ? new Map() : undefined;
  const crossClubIndex = toRegister.length
    ? await buildCrossClubIndex(ra.tenant, await repo.listClubs(ra.tenant), club.id, {
        ...(nameDob ? { nameDob } : {}),
        ...(idIndex ? { idIndex } : {}),
      })
    : undefined;
  if (idIndex) addToIdIndex(idIndex, club, await repo.listPlayerIdRows(ra.tenant, club.id));
  if (nameDob)
    addToNameDobIndex(nameDob, club.name, await repo.listPlayerNameDobRows(ra.tenant, club.id));
  const warnAt = (p: PlayerRegistration) => {
    const at = nameDob ? possibleExistingRegistrations(nameDob, p) : [];
    return softDuplicateFor(ra, at);
  };
  const adminEmails = adminEmailsProvider(repo, ra.tenant);
  const adminBatch: PlayerClearance[] = [];
  const notifyOpened: ClearanceOpenedNotifier = (tenant, tenantConfig, fromClub, clearance, by) =>
    notifyClearanceOpened(tenant, tenantConfig, fromClub, clearance, by, {
      adminEmails,
      adminBatch,
    });
  for (const row of rows) {
    const base = {
      index: row.index,
      ...(row.rowNumber !== undefined ? { rowNumber: row.rowNumber } : {}),
      ...(row.sheet ? { sheet: row.sheet } : {}),
    };
    if (!row.fields) {
      results.push({ ...base, outcome: 'error', error: row.error ?? 'invalid row' });
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop -- one row at a time, in submitted order
      const r = await registerPlayerForClub(ra.tenant, club, row.fields, {
        registeredVia: 'portal',
        registeredBy: ra.email,
        tenantConfig: cfg,
        notifyClearanceOpened: notifyOpened,
        prefetch: { crossClubIndex, idIndex },
      });
      auditRegistration(club.id, r);
      const naturalKey = r.player.naturalKey;
      if (r.outcome === 'clearance-opened') {
        results.push({
          ...base,
          outcome: 'clearance-opened',
          naturalKey,
          // Admins only: a rep learns the source club when it accepts (security plan Task 2.2).
          ...(ra.membership.role === 'admin' ? { fromClubName: r.clearance.fromClubName } : {}),
          ...warnAt(r.player),
        });
      } else if (r.outcome === 'clearance-already-open') {
        results.push({ ...base, outcome: 'clearance-already-open', naturalKey });
      } else if (r.outcome === 'duplicate') {
        results.push({ ...base, outcome: 'skipped-duplicate', naturalKey });
      } else if (r.outcome === 'existing-registration-under-legacy-key') {
        results.push({
          ...base,
          outcome: 'error',
          naturalKey,
          error: legacyKeyMessage(clubNameForAdmin(ra, r.matchedClubName)),
          errorShort: legacyKeyShortMessage(clubNameForAdmin(ra, r.matchedClubName)),
        });
      } else {
        results.push({ ...base, outcome: 'created', naturalKey, ...warnAt(r.player) });
        // An in-request later row with the same name + dob under another ID is warned too.
        if (nameDob) addToNameDobIndex(nameDob, club.name, [r.player]);
      }
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        results.push({ ...base, outcome: 'error', error: err.message });
      } else {
        console.error(`chair bulk registration: row ${row.index} failed`, err);
        results.push({ ...base, outcome: 'error', error: 'registration failed — please retry' });
      }
    }
  }
  safeAudit(() => auditSet({ counts: summarizeChairResults(results) }));
  await notifyClearanceAdminSummary(ra.tenant, club.name, adminBatch, adminEmails);
  const { actual } = await repo.reconcilePlayerCount(ra.tenant, club.id);
  return { results, playerCount: actual };
}

function summarizeChairResults(results: ChairBulkResult[]): Record<ChairBulkOutcome, number> {
  const summary: Record<ChairBulkOutcome, number> = {
    created: 0,
    'clearance-opened': 0,
    'clearance-already-open': 0,
    'skipped-duplicate': 0,
    error: 0,
  };
  for (const r of results) summary[r.outcome]++;
  return summary;
}

interface ChairBatchItem {
  firstName?: string;
  lastName?: string;
  idType?: 'sa-id' | 'passport';
  idNumber?: string;
  nationality?: string;
  dob?: string;
  gender?: string;
  race?: string;
  team?: string;
}

/** Validate one quick-add row; returns the core's input fields or an error string. */
function validateChairBatchItem(
  item: ChairBatchItem,
  leagueKeys: Set<string>,
): { fields: Partial<PlayerRegistration> } | { error: string } {
  if (!item || typeof item !== 'object') return { error: 'row must be an object' };
  const firstName = typeof item.firstName === 'string' ? collapseName(item.firstName) : '';
  const lastName = typeof item.lastName === 'string' ? collapseName(item.lastName) : '';
  if (!firstName || !lastName) return { error: 'firstName and lastName are required' };
  if (firstName.length > 80 || lastName.length > 80) {
    return { error: 'names must be 80 characters or fewer' };
  }
  const idType = item.idType === 'passport' ? 'passport' : 'sa-id';
  const idNumber =
    typeof item.idNumber === 'string' ? normalizeId(compactIdNumber(item.idNumber)) : '';
  if (!idNumber) return { error: 'an ID number (or passport number) is required' };
  let dob: string;
  if (idType === 'sa-id') {
    const derived = dobFromSaId(idNumber);
    if (!derived || !luhnValid(idNumber)) return { error: 'ID number is not a valid RSA ID' };
    dob = derived;
  } else {
    const nationality = typeof item.nationality === 'string' ? item.nationality.trim() : '';
    if (!nationality) return { error: 'nationality is required for a passport player' };
    const resolvedDob = resolvePlayerDob({ idType, idNumber, dob: item.dob });
    if (!resolvedDob || !isValidIsoDate(resolvedDob)) {
      return { error: 'a valid date of birth is required for a passport player' };
    }
    dob = resolvedDob;
  }
  const gender =
    item.gender !== undefined && item.gender !== ''
      ? normalizeGender(item.gender).value
      : undefined;
  if (item.gender !== undefined && item.gender !== '' && !gender) {
    return { error: `unrecognised gender "${item.gender}"` };
  }
  const race =
    item.race !== undefined && item.race !== '' ? normalizeRace(item.race).value : undefined;
  if (item.race !== undefined && item.race !== '' && !race) {
    return { error: `unrecognised race "${item.race}"` };
  }
  if (item.team !== undefined && item.team !== '' && !leagueKeys.has(item.team)) {
    return { error: `unknown team/league "${item.team}"` };
  }
  return {
    fields: {
      firstName,
      lastName,
      idType,
      idNumber,
      dob,
      ...(idType === 'passport' ? { nationality: item.nationality!.trim() } : {}),
      ...(gender ? { gender } : {}),
      ...(race ? { race } : {}),
      ...(item.team ? { team: item.team } : {}),
    },
  };
}

/** Collapse whitespace runs in a typed name (same normalisation the public form applies). */
function collapseName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/**
 * POST /clubs/:id/players/batch — the chair's quick-add grid: up to CHAIR_BATCH_MAX_ROWS rows
 * `{ rows: [{ firstName, lastName, idNumber | (idType:'passport', idNumber, nationality, dob),
 * gender?, race?, team? }] }`, each through the clearance-aware core. Responds 200 with per-row
 * `results` (in submitted order, `index` = position), a `summary` by outcome, and the club's
 * reconciled `playerCount`. See the bulk-contract comment above for the relaxed required set.
 */
app.post('/clubs/:id/players/batch', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const cfg = await repo.getTenantConfig(ra.tenant);
  const club = await repo.getClub(ra.tenant, id);
  if (!club) throw new HttpError(404, 'club not found');
  const body = await c.req
    .json<{ rows?: ChairBatchItem[] }>()
    .catch(() => ({}) as { rows?: ChairBatchItem[] });
  if (!Array.isArray(body.rows) || body.rows.length === 0) {
    throw new HttpError(400, 'rows must be a non-empty array');
  }
  if (body.rows.length > CHAIR_BATCH_MAX_ROWS) {
    throw new HttpError(400, `no more than ${CHAIR_BATCH_MAX_ROWS} rows per request`);
  }
  const leagueKeys = playerLeagueKeys(cfg);
  const rows: ChairBulkRow[] = body.rows.map((item, index) => {
    const v = validateChairBatchItem(item, leagueKeys);
    return 'error' in v ? { index, error: v.error } : { index, fields: v.fields };
  });
  const { results, playerCount } = await registerChairRows(ra, club, cfg, rows);
  return c.json({ results, summary: summarizeChairResults(results), playerCount }, 200, {
    'Cache-Control': 'no-store',
  });
});

/** Byte cap on a chair-uploaded roster workbook (a 500-row sheet is ~50 KB). */
const CHAIR_ROSTER_MAX_BYTES = 2 * 1024 * 1024;

const UNREADABLE_XLSX = 'unable to read the workbook — check the file is a valid .xlsx';

/**
 * Refuse a workbook whose zip would expand past the bound (decompression bomb) or holds an
 * absurd number of parts — 413 — BEFORE exceljs inflates it into memory; a file that is not
 * a readable zip gets the route's usual 400. See workbook-zip-guard.ts.
 */
function assertWorkbookZipBounded(bytes: Buffer): void {
  const check = checkWorkbookZip(bytes);
  if (check.ok) return;
  if (check.kind === 'unreadable') throw new HttpError(400, UNREADABLE_XLSX);
  throw new HttpError(413, check.message);
}

/**
 * Read the uploaded workbook from a chair roster-parse request. Primary transport is
 * multipart/form-data (`file` = the .xlsx, optional `ageGroupMap` = a JSON string); the JSON
 * `{ dataBase64, ageGroupMap? }` transport the structure-intake route uses is accepted too.
 */
async function readChairRosterUpload(
  c: Context<HonoEnv>,
): Promise<{ bytes: Buffer; ageGroupMap: Record<string, string> }> {
  const tooBig = () =>
    new HttpError(400, `workbook exceeds the ${CHAIR_ROSTER_MAX_BYTES / (1024 * 1024)}MB limit`);
  const parseMap = (raw: unknown): Record<string, string> => {
    let value = raw;
    if (typeof raw === 'string') {
      try {
        value = JSON.parse(raw);
      } catch {
        throw new HttpError(400, 'ageGroupMap must be a JSON object');
      }
    }
    if (value == null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new HttpError(400, 'ageGroupMap must be a JSON object');
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  };
  const contentType = c.req.header('content-type') ?? '';
  if (contentType.includes('multipart/form-data')) {
    const form = await c.req.parseBody().catch(() => {
      throw new HttpError(400, 'unable to read the upload');
    });
    const file = form['file'];
    if (!file || typeof file === 'string') throw new HttpError(400, 'file is required');
    if (file.size > CHAIR_ROSTER_MAX_BYTES) throw tooBig();
    return {
      bytes: Buffer.from(await file.arrayBuffer()),
      ageGroupMap: parseMap(form['ageGroupMap']),
    };
  }
  const body = await c.req
    .json<{ dataBase64?: string; ageGroupMap?: unknown }>()
    .catch(() => ({}) as { dataBase64?: string; ageGroupMap?: unknown });
  const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64 : '';
  if (!dataBase64) throw new HttpError(400, 'file is required');
  if (dataBase64.length > Math.ceil((CHAIR_ROSTER_MAX_BYTES * 4) / 3)) throw tooBig();
  return { bytes: Buffer.from(dataBase64, 'base64'), ageGroupMap: parseMap(body.ageGroupMap) };
}

/** Why a parsed row will not simply be created — drives the review table's conflict column. */
type ChairRosterConflict =
  | { type: 'in-club-duplicate' }
  | {
      type: 'cross-club';
      /** Admin callers only (security plan Task 2.2). */
      clubId?: string;
      clubName?: string;
      /** 'active' → committing opens a clearance from this club; 'clearance-pending' → a
       *  transfer is already in flight (commit reports clearance-already-open). */
      status: PlayerRegistration['status'];
    }
  | {
      /** The same ID number is already rostered under a DIFFERENT natural key (a legacy row):
       *  committing is refused (existing-registration-under-legacy-key), so the review shows it
       *  as a refusal up front instead of "new registration". */
      type: 'legacy-id';
      /** Admin callers only (security plan Task 2.2). */
      clubId?: string;
      clubName?: string;
      message: string;
      messageShort: string;
    };

/**
 * POST /clubs/:id/roster/parse — the chair's spreadsheet upload, parsed into draft rows for a
 * review step (nothing is written). Same parser as the operator roster intake
 * (parseRosterSheet), with the club FORCED to `:id` and junior league keys derived from the
 * tenant's own leagues; strict on identity (a row with no valid RSA ID is an exception, never
 * a dob-only row — the registration core's identity minimum) and a BLANK age-group cell on a
 * sheet with an Age Group column is a senior/team-less row rather than an exception (the
 * downloadable template carries that column for everyone). Every row is annotated with
 * `conflict` — already on this roster ("skipped"), or registered at another club ("will open
 * a clearance from X") — so the chair sees it before committing, unlike the operator flow's
 * silent skip. Response shape mirrors the operator parse (RosterIntakeParseResponse) plus
 * `conflict` per row. Carries PII — `Cache-Control: no-store`.
 */
app.post('/clubs/:id/roster/parse', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const cfg = await repo.getTenantConfig(ra.tenant);
  const club = await repo.getClub(ra.tenant, id);
  if (!club) throw new HttpError(404, 'club not found');
  const { bytes, ageGroupMap: requestedMap } = await readChairRosterUpload(c);
  if (isLegacyXlsBuffer(bytes)) {
    throw new HttpError(400, 'legacy .xls workbook — save it as .xlsx and upload it again');
  }
  assertWorkbookZipBounded(bytes);
  const wb = new ExcelJS.Workbook();
  try {
    // See the roster-intake parse route for why this cast is needed.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await wb.xlsx.load(bytes as any);
  } catch {
    throw new HttpError(400, 'unable to read the workbook — check the file is a valid .xlsx');
  }

  const juniorLeagueKeys = juniorLeagueKeysFor(cfg ?? ({} as TenantConfig));
  const ageGroupMap: Record<string, string> = {};
  for (const [raw, key] of Object.entries(requestedMap)) {
    if (juniorLeagueKeys.has(key)) ageGroupMap[raw] = key;
  }
  const runNow = now();
  const ageGroupRawsByRaw = new Map<string, string | null>();
  const parsed = wb.worksheets.map((ws) => ({
    ws,
    result: parseRosterSheet(ws, id, runNow, {
      allowMissingId: false,
      allowBlankAgeGroup: true,
      juniorLeagueKeys,
      ageGroupMap,
    }),
  }));
  // At most ROSTER_PARSE_MAX_ROWS data rows per request, refused before any roster read.
  const tooMany = rosterParseRowCapError(parsed.map((p) => p.result));
  if (tooMany) throw new HttpError(400, tooMany.message, tooMany.details);

  // Conflict annotation: this club's own roster (one query) + every other club's roster
  // indexed once (buildCrossClubIndex) — never a per-row × per-club read.
  const anyRows = parsed.some((p) => p.result && p.result.rows.length > 0);
  // The ID-number index mirrors the registration core's legacy-key guard (legacyKeyHit), so a
  // row the commit would refuse is flagged here rather than shown as a new registration.
  const ownRoster = anyRows ? await repo.listPlayers(ra.tenant, id) : [];
  const ownKeys = new Set(ownRoster.map((p) => p.naturalKey));
  const idIndex: IdNumberIndex = new Map();
  const crossClubIndex = anyRows
    ? await buildCrossClubIndex(ra.tenant, await repo.listClubs(ra.tenant), id, { idIndex })
    : new Map();
  if (anyRows) addToIdIndex(idIndex, club, ownRoster);
  const conflictFor = (
    player: Pick<PlayerRegistration, 'naturalKey' | 'idNumber' | 'idType' | 'nationality'>,
  ): ChairRosterConflict | undefined => {
    const { naturalKey } = player;
    if (ownKeys.has(naturalKey)) return { type: 'in-club-duplicate' };
    const legacy = legacyKeyHit(idIndex, player);
    if (legacy) {
      const named = clubNameForAdmin(ra, legacy.clubName);
      return {
        type: 'legacy-id',
        ...(named ? { clubId: legacy.clubId, clubName: named } : {}),
        message: legacyKeyMessage(named),
        messageShort: legacyKeyShortMessage(named),
      };
    }
    const hits = (crossClubIndex.get(naturalKey) ?? []) as Array<{
      clubId: string;
      clubName: string;
      status: PlayerRegistration['status'];
    }>;
    if (!hits.length) return undefined;
    const hit =
      hits.find((h) => h.status === 'clearance-pending') ??
      hits.find((h) => h.status === 'active') ??
      hits[0];
    // The club holding this ID is named to an admin only: for a rep the preview would otherwise be
    // an ID-number → club lookup (security plan Task 2.2). Commit still opens the clearance.
    return ra.membership.role === 'admin'
      ? { type: 'cross-club', clubId: hit.clubId, clubName: hit.clubName, status: hit.status }
      : { type: 'cross-club', status: hit.status };
  };

  // Every parsed row is an identity looked up against every club (review of #40, item 2): meter
  // the rows (RosterParseRows, alarmed in sst.config.ts), check them for canaries, and record a
  // read entry with counts only. The response itself is unchanged.
  const parsedPlayers = parsed.flatMap((p) => p.result?.rows.map((r) => r.player) ?? []);
  emitMetric(METRICS.rosterParseRows, { Route: 'chair' }, parsedPlayers.length);
  await detectCanaryLookup(
    'roster-parse',
    parsedPlayers.map((p) => p.naturalKey),
    { tenant: ra.tenant, actor: c.get('auth')?.sub },
  );
  let conflicts = 0;

  const sheets = parsed.map(({ ws, result }) => {
    if (!result) {
      return {
        name: ws.name,
        skipped: true,
        hasIdColumn: false,
        totalDataRows: 0,
        rows: [],
        exceptions: [],
        unknownGenderRaw: [],
        unknownRaceRaw: [],
      };
    }
    for (const { raw, leagueKey } of result.ageGroupRaws) {
      const existing = ageGroupRawsByRaw.get(raw);
      if (existing === undefined || (existing === null && leagueKey !== null)) {
        ageGroupRawsByRaw.set(raw, leagueKey);
      }
    }
    return {
      name: ws.name,
      skipped: false,
      hasIdColumn: result.hasIdColumn,
      totalDataRows: result.totalDataRows,
      rows: result.rows.map((r) => {
        const conflict = conflictFor(r.player);
        if (conflict && conflict.type !== 'in-club-duplicate') conflicts++;
        return {
          rowNumber: r.rowNumber,
          firstName: r.player.firstName,
          lastName: r.player.lastName,
          dob: r.player.dob,
          ...(r.player.idNumber ? { idNumber: r.player.idNumber } : {}),
          missingId: r.missingId,
          ...(r.player.gender ? { gender: r.player.gender } : {}),
          ...(r.player.race ? { race: r.player.race } : {}),
          ...(r.player.team ? { team: r.player.team } : {}),
          ...(conflict ? { conflict } : {}),
        };
      }),
      exceptions: result.exceptions,
      unknownGenderRaw: [...new Set(result.unknownGenderRaw)],
      unknownRaceRaw: [...new Set(result.unknownRaceRaw)],
    };
  });

  safeAudit(() =>
    auditSet({ counts: { rows: parsedPlayers.length, otherClubMatches: conflicts } }),
  );
  return c.json(
    {
      parseable: true,
      sheets,
      dobOnlyCount: 0,
      juniorLeagueKeys: [...juniorLeagueKeys],
      ageGroupRaws: [...ageGroupRawsByRaw].map(([raw, leagueKey]) => ({ raw, leagueKey })),
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

interface ChairRosterCommitItem extends RosterIntakeCommitItem {
  sheet?: string;
}

/**
 * POST /clubs/:id/roster/commit — commit ONE chunk (≤ CHAIR_ROSTER_COMMIT_MAX_ROWS) of reviewed
 * spreadsheet rows `{ items: [{ rowNumber, firstName, lastName, dob, idNumber, gender?, race?,
 * team?, sheet? }] }` into `:id` (any item clubId is ignored — the club is forced). The client
 * drives chunks sequentially with a progress bar, so a dropped connection loses at most one
 * chunk, and a re-commit is idempotent (skipped-duplicate / clearance-already-open, never a
 * 409). Each row is validated exactly like the operator intake (validateRosterIntakeItem) plus
 * the identity minimum (an RSA ID is required), then registered through the clearance-aware
 * core with a prefetched cross-club index — so, unlike the operator intake, a player already
 * registered at another club DOES open a clearance. Per-row results + summary + the club's
 * reconciled playerCount (once per chunk). See the bulk-contract comment above for the relaxed
 * required set. Carries PII — `Cache-Control: no-store`.
 */
app.post('/clubs/:id/roster/commit', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const cfg = await repo.getTenantConfig(ra.tenant);
  const club = await repo.getClub(ra.tenant, id);
  if (!club) throw new HttpError(404, 'club not found');
  const body = await c.req
    .json<{ items?: ChairRosterCommitItem[] }>()
    .catch(() => ({}) as { items?: ChairRosterCommitItem[] });
  if (!Array.isArray(body.items) || body.items.length === 0) {
    throw new HttpError(400, 'items must be a non-empty array');
  }
  if (body.items.length > CHAIR_ROSTER_COMMIT_MAX_ROWS) {
    throw new HttpError(
      400,
      `no more than ${CHAIR_ROSTER_COMMIT_MAX_ROWS} items per request — send the rows in chunks`,
    );
  }
  const leagueKeys = playerLeagueKeys(cfg);
  const clubIds = new Set([id]);
  const rows: ChairBulkRow[] = body.items.map((raw, index) => {
    const given: ChairRosterCommitItem = raw && typeof raw === 'object' ? raw : {};
    // Compacted before validation, storage and hashing (a spaced ID is the same person).
    const item: ChairRosterCommitItem = { ...given, idNumber: compactIdNumber(given.idNumber) };
    const base = {
      index,
      ...(typeof item.rowNumber === 'number' ? { rowNumber: item.rowNumber } : {}),
      ...(typeof item.sheet === 'string' && item.sheet ? { sheet: item.sheet } : {}),
    };
    const err = validateRosterIntakeItem({ ...item, clubId: id }, clubIds, leagueKeys, index);
    if (err) return { ...base, error: err };
    if (!item.idNumber) return { ...base, error: `item ${index}: idNumber is required` };
    const gender = item.gender !== undefined ? normalizeGender(item.gender).value : undefined;
    const race = item.race !== undefined ? normalizeRace(item.race).value : undefined;
    return {
      ...base,
      fields: {
        firstName: item.firstName!.trim(),
        lastName: item.lastName!.trim(),
        dob: item.dob!,
        idType: 'sa-id',
        idNumber: item.idNumber,
        ...(gender ? { gender } : {}),
        ...(race ? { race } : {}),
        ...(item.team ? { team: item.team } : {}),
      },
    };
  });
  const { results, playerCount } = await registerChairRows(ra, club, cfg, rows);
  return c.json({ results, summary: summarizeChairResults(results), playerCount }, 200, {
    'Cache-Control': 'no-store',
  });
});

/** Mint a presigned PUT for a player's ID document (image or PDF). */
app.post('/clubs/:id/players/:nk/id-doc/upload-url', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const { contentType, size } = await c.req
    .json<{ contentType?: string; size?: unknown }>()
    .catch(() => ({ contentType: undefined, size: undefined }));
  const bytes = signedPutSize(size, MAX_ID_DOC_BYTES);
  const ct = contentType && ID_DOC_TYPES.has(contentType) ? contentType : 'application/pdf';
  const ext = ct === 'image/jpeg' ? 'jpg' : ct === 'image/png' ? 'png' : 'pdf';
  // POPIA data-minimisation: the object key must not embed the natural key (now the
  // player's ID number). A random token is enough — nothing parses nk back out of it.
  const objectKey = `${ra.tenant}/${id}/player-id-${randomUUID()}.${ext}`;
  const url = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: UPLOADS_BUCKET,
      Key: objectKey,
      ContentType: ct,
      ContentLength: bytes,
    }),
    { expiresIn: UPLOAD_URL_MAX_SECONDS },
  );
  return c.json({ uploadUrl: url, objectKey, contentType: ct });
});

/** Record an uploaded ID document on the player (stores idDocMeta). */
app.patch('/clubs/:id/players/:nk/id-doc', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const nk = c.req.param('nk');
  assertClubAccess(ra, id);
  const meta = await c.req.json<{ objectKey: string; size: number; contentType?: string }>();
  if (!meta.objectKey) throw new HttpError(400, 'objectKey required');
  if (typeof meta.size !== 'number' || meta.size <= 0 || meta.size > MAX_ID_DOC_BYTES) {
    throw new HttpError(400, 'file must be a non-empty image/PDF under 5 MB');
  }
  const current = await repo.getPlayer(ra.tenant, id, nk);
  if (!current) throw new HttpError(404, 'player not found');
  // Best-effort delete of a replaced object (POPIA data-minimisation), never blocking.
  const prevKey = current.idDocMeta?.objectKey;
  if (prevKey && prevKey !== meta.objectKey && !prevKey.startsWith('local/')) {
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: UPLOADS_BUCKET, Key: prevKey }));
    } catch (err) {
      console.warn(`id-doc replace: failed to delete prior object ${prevKey}`, err);
    }
  }
  try {
    const updated = await repo.updatePlayer(ra.tenant, id, nk, {
      idDocMeta: {
        objectKey: meta.objectKey,
        size: meta.size,
        contentType: meta.contentType,
        uploadedAt: now(),
      },
      version: current.version,
    });
    auditPlayer(id, current, updated, 'update');
    // The document arrived by the console: any pending link request for it dies now.
    await repo.completeDocRequest(ra.tenant, nk, 'idDoc', { at: now(), via: 'console' });
    return c.json(playerResponse(updated, ra.membership));
  } catch (err) {
    if (err instanceof VersionConflictError) throw new HttpError(409, 'player changed; refetch');
    throw err;
  }
});

/** Mint a presigned GET so a rep or admin can preview a player's stored ID document. */
app.post('/clubs/:id/players/:nk/id-doc/view-url', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const nk = c.req.param('nk');
  assertClubAccess(ra, id);
  const player = await repo.getPlayer(ra.tenant, id, nk);
  const objectKey = player?.idDocMeta?.objectKey;
  if (!objectKey) throw new HttpError(404, 'no ID document on record');
  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: UPLOADS_BUCKET,
      Key: objectKey,
      ResponseContentType: player!.idDocMeta?.contentType ?? 'application/pdf',
      ResponseContentDisposition: 'inline',
    }),
    { expiresIn: 900 },
  );
  return c.json({ viewUrl: url });
});

/**
 * Remove a player from the roster (chair-facing). Scoped by assertClubAccess so a rep can
 * only delete players in their own club. Blocks a player who is mid-transfer: the source
 * status is set atomically by createClearance, and there is no cancel-clearance endpoint, so
 * an open clearance must be resolved by a Union admin before the player can be deleted. The
 * repo delete is additionally conditional (see deletePlayer) to close the create-clearance
 * race — a lost race surfaces here as a 409.
 */
app.delete('/clubs/:id/players/:nk', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const player = await repo.getPlayer(ra.tenant, id, c.req.param('nk'));
  if (!player) throw new HttpError(404, 'player not found');
  if (player.status === 'clearance-pending') {
    throw new HttpError(
      409,
      'this player has an open clearance — it must be resolved by a Union admin first',
    );
  }
  try {
    await repo.deletePlayer(ra.tenant, player);
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new HttpError(409, 'player is mid-transfer or already removed — refresh and try again');
    }
    throw err;
  }
  auditPlayer(id, player, null, 'remove');
  await purgePlayerCertificates(ra.tenant, id, player.naturalKey);
  return c.json({ ok: true });
});

/**
 * The disposal flow's second step (override, then DELETE the player): a deleted player's
 * transfer certificates carry their full ID/DOB, so each resolved clearance naming them at this
 * club — inbound (they moved here) or outgoing (they left) — loses its PDF, CERT# item and
 * pointers. The row is already gone, so a purge failure is reported rather than failing the
 * request; erasure's prefix purge remains the backstop. Shared with resolve-duplicate-players
 * (player-certificate-purge.ts).
 */
async function purgePlayerCertificates(tenant: string, clubId: string, naturalKey: string) {
  await purgePlayerCertificatesShared(repo, tenant, clubId, naturalKey, (err, id) => {
    Sentry.captureException(err);
    console.error(`certificate purge failed for clearance ${id}`, err);
  });
}

/**
 * Set (or change) a player's veterans second-club affiliation (admin or the player's own club
 * rep). Capture-only — the union polices eligibility manually. Same guards as registration: the
 * veterans club must be on-system and not the player's own club. `source` records who declared it
 * ('admin' for a union admin, 'portal' for a club rep). The affiliation record follows the row's
 * activation state inside the repo (write-on-activation). 409 on an OCC version conflict.
 */
app.put('/clubs/:id/players/:nk/veterans-club', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const nk = c.req.param('nk');
  assertClubAccess(ra, id);
  const body = await c.req.json<{ veteransClubId?: string }>();
  // The PUT requires a value (unlike the capture-only register paths); enforce non-empty here,
  // then share the own-club / on-system guards via the common helper.
  if (typeof body.veteransClubId !== 'string' || !body.veteransClubId.trim()) {
    throw new HttpError(400, 'veteransClubId is required');
  }
  const vet = await resolveVeteransClub(ra.tenant, body.veteransClubId, id);
  const source = ra.membership.role === 'admin' ? 'admin' : 'portal';
  // Audit "before", read only to record it: a failed read is reported and records no diff, never
  // fails the request (a missing player still 404s from the write below).
  const before = await auditOnlyRead(() => repo.getPlayer(ra.tenant, id, nk));
  try {
    const updated = await repo.setPlayerVeteransClub(ra.tenant, id, nk, vet!, source);
    auditPlayer(id, before, updated, 'set');
    return c.json(playerResponse(updated, ra.membership));
  } catch (err) {
    if (err instanceof Error && err.message === 'player not found') {
      throw new HttpError(404, 'player not found');
    }
    if (err instanceof VersionConflictError) throw new HttpError(409, 'player changed; refetch');
    throw err;
  }
});

/** Clear a player's veterans second-club affiliation (admin or the player's own club rep). */
app.delete('/clubs/:id/players/:nk/veterans-club', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const nk = c.req.param('nk');
  assertClubAccess(ra, id);
  const source = ra.membership.role === 'admin' ? 'admin' : 'portal';
  // Audit "before" (audit-only read: a failure is reported and records no diff, never fails the
  // request).
  const before = await auditOnlyRead(() => repo.getPlayer(ra.tenant, id, nk));
  try {
    const updated = await repo.setPlayerVeteransClub(ra.tenant, id, nk, null, source);
    auditPlayer(id, before, updated, 'remove');
    return c.json(playerResponse(updated, ra.membership));
  } catch (err) {
    if (err instanceof Error && err.message === 'player not found') {
      throw new HttpError(404, 'player not found');
    }
    if (err instanceof VersionConflictError) throw new HttpError(409, 'player changed; refetch');
    throw err;
  }
});

/**
 * List a veterans club's affiliates (players from OTHER clubs who play veterans cricket for it).
 * View-only for the club; removal of a bogus declaration stays with the union admin / primary
 * club. The projection deliberately OMITS `naturalKey` (the player's ID number): the veterans
 * club is not the player's own club and must not see that PII.
 */
app.get('/clubs/:id/veterans-affiliates', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const affiliates = await repo.listVeteransAffiliations(ra.tenant, id);
  const projected: VeteransAffiliatePublic[] = affiliates.map(
    ({ naturalKey: _naturalKey, ...rest }) => rest,
  );
  safeAudit(() => auditSet({ counts: { affiliates: projected.length } }));
  return c.json(projected);
});

// ── Veterans squad-selection requests (ADR 0013) ──

/** Strip the PII `playerNaturalKey` before a veterans request leaves the API (canonical or admin). */
function publicVeteransRequest(r: VeteransRequest): VeteransRequestPublic {
  const { playerNaturalKey: _omit, ...rest } = r;
  return rest;
}

const VETERANS_FINDER_CAP = 20;
const VETERANS_QUERY_MIN = 3;

/** Diacritics-insensitive, case-insensitive, whitespace-collapsed form for name matching. */
function normalizeForSearch(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

const veteransChairContact = (club: Club): { name: string; email?: string; cell?: string } =>
  chairContactOf(club);

/** Append the veterans-request comm events to a club's log (idempotency-keyed, version-suffixed). */
async function appendVeteransCommEvents(
  tenant: string,
  clubId: string,
  results: SendResult[],
  by: string,
  request: VeteransRequest,
  kind: 'veterans-request' | 'veterans-request-accepted' | 'veterans-request-declined',
): Promise<void> {
  await repo.appendClubCommEvents(
    tenant,
    clubId,
    results.map((r) => ({
      id: randomUUID(),
      channel: r.channel,
      ...(r.to ? { to: r.to } : {}),
      status: r.status,
      ...(r.messageId ? { messageId: r.messageId } : {}),
      ...(r.error ? { error: r.error } : {}),
      at: now(),
      by,
      idempotencyKey: `vetreq-${request.id}-${kind}-v${request.version}-email`,
      kind,
    })),
  );
}

/**
 * Best-effort heads-up to the PRIMARY club chairman that a veterans club has requested one of
 * their players. Email only, uncapped, never throws — a notify fault must not fail the request
 * write that already committed.
 */
async function notifyVeteransRequestOpened(
  tenant: string,
  request: VeteransRequest,
  by: string,
): Promise<void> {
  // Canary players are never messaged about (security plan 0.2; fails closed).
  if (await canarySendRefused(tenant, request.playerNaturalKey)) return;
  try {
    const primaryClub = await repo.getClub(tenant, request.primaryClubId);
    if (!primaryClub) return;
    const { results } = await sendVeteransRequestNotice({
      chair: veteransChairContact(primaryClub),
      veteransClubName: request.veteransClubName,
      playerName: request.playerName,
      primaryClubName: request.primaryClubName,
      ...(request.note ? { note: request.note } : {}),
    });
    await appendVeteransCommEvents(
      tenant,
      primaryClub.id,
      results,
      by,
      request,
      'veterans-request',
    );
  } catch (err) {
    console.error('veterans request opened notice failed', err);
  }
}

/**
 * Notify a veterans request's outcome — the VETERANS chair (who made the request) always, and the
 * PRIMARY chair too on an admin override (`opts.both`). Email only, best-effort. Each club's
 * results append to THAT club's comm log with a version-suffixed idempotency key.
 */
async function notifyVeteransRequestResolved(
  tenant: string,
  request: VeteransRequest,
  outcome: 'accepted' | 'declined',
  by: string,
  opts: { both?: boolean } = {},
): Promise<void> {
  // Canary players are never messaged about (security plan 0.2; fails closed).
  if (await canarySendRefused(tenant, request.playerNaturalKey)) return;
  try {
    const kind = outcome === 'accepted' ? 'veterans-request-accepted' : 'veterans-request-declined';
    const notifyClubChair = async (club: Club | null): Promise<void> => {
      if (!club) return;
      const { results } = await sendVeteransRequestResolvedNotice({
        chair: veteransChairContact(club),
        veteransClubName: request.veteransClubName,
        playerName: request.playerName,
        primaryClubName: request.primaryClubName,
        outcome,
        ...(request.declineReason ? { reason: request.declineReason } : {}),
      });
      await appendVeteransCommEvents(tenant, club.id, results, by, request, kind);
    };
    const [primaryClub, vetsClub] = await Promise.all([
      opts.both ? repo.getClub(tenant, request.primaryClubId) : Promise.resolve(null),
      repo.getClub(tenant, request.veteransClubId),
    ]);
    await Promise.all([
      notifyClubChair(vetsClub),
      opts.both ? notifyClubChair(primaryClub) : Promise.resolve(),
    ]);
  } catch (err) {
    console.error('veterans request resolved notice failed', err);
  }
}

/** Map the veterans-request repo errors to HTTP codes (throws; never returns). */
function throwVeteransRequestError(err: unknown): never {
  if (err instanceof VersionConflictError)
    throw new HttpError(409, 'veterans request changed; refetch');
  if (err instanceof repo.VeteransRequestConflictError) throw new HttpError(409, err.message);
  if (err instanceof repo.VeteransRequestNotFoundError)
    throw new HttpError(404, 'veterans request not found');
  throw err;
}

/**
 * Find players tenant-wide to request for veterans cricket. GATED on the club being fixtured in a
 * released veterans series (not self-grantable via club.leagues); 400 under 3 chars. Returns ONLY
 * an opaque `candidateId` HMAC handle + display name + primary club — never the natural key, ID
 * number, dob or contact. Excludes the club's own players, non-active rows, rows already
 * affiliated to a veterans club, and rows already registered in a veterans league. Every call is
 * logged (CloudWatch) for the enumeration-risk audit trail (see ADR 0013).
 */
app.get('/clubs/:id/veterans-candidates', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const q = (c.req.query('q') ?? '').trim();
  const needle = normalizeForSearch(q);
  if (needle.length < VETERANS_QUERY_MIN)
    throw new HttpError(400, 'search needs at least 3 characters');
  if (!(await clubFixturedInVeterans(ra.tenant, id)))
    throw new HttpError(403, 'club is not entered in a released veterans series');

  const [config, clubs] = await Promise.all([
    getTenantConfigCached(c, ra.tenant),
    repo.listClubs(ra.tenant),
  ]);
  const leagues = config?.leagues ?? [];
  const clubNameById = new Map(clubs.map((cl) => [cl.id, cl.name]));
  const otherClubIds = clubs.map((cl) => cl.id).filter((cid) => cid !== id);
  const rows = await rosterForCaller(
    'veterans-candidates',
    await repo.listPlayerFinderRows(ra.tenant, otherClubIds),
    { tenant: ra.tenant, actor: c.get('auth')?.sub },
  );

  const candidates: VeteransCandidate[] = [];
  // The finder shows players at OTHER clubs: the read-breadth meter's out-of-scope tier.
  const shown: Array<{ clubId: string; naturalKey: string }> = [];
  let truncated = false;
  for (const row of rows) {
    if (!repo.isActiveRow(row)) continue; // non-active roster row
    if (row.veteransClubId) continue; // already affiliated to a veterans club
    if (row.team && isVeteransLeagueKey(row.team, leagues)) continue; // already a veterans player
    const first = normalizeForSearch(row.firstName ?? '');
    const last = normalizeForSearch(row.lastName ?? '');
    if (!`${first} ${last}`.includes(needle) && !`${last} ${first}`.includes(needle)) continue;
    if (candidates.length >= VETERANS_FINDER_CAP) {
      truncated = true;
      break;
    }
    candidates.push({
      candidateId: candidateHandle(ra.tenant, row.clubId, row.naturalKey),
      playerName: `${row.firstName ?? ''} ${row.lastName ?? ''}`.trim(),
      primaryClubId: row.clubId,
      primaryClubName: clubNameById.get(row.clubId) ?? '',
    });
    shown.push({ clubId: row.clubId, naturalKey: row.naturalKey });
  }
  console.log(
    `[veterans-finder] tenant=${ra.tenant} club=${id} rep=${ra.email} qlen=${q.length} results=${candidates.length}`,
  );
  await notePlayersRead(c, shown);
  return c.json({ candidates, truncated });
});

/**
 * Open a veterans request (the VETERANS club initiates). Resolves the opaque candidateId back to a
 * player over the primary club's projected rows, re-runs the finder exclusions, and 409s a
 * duplicate pending request. 201 returns the public shape (no natural key); the primary chair is
 * emailed.
 */
app.post('/clubs/:id/veterans-requests', async (c) => {
  const ra = c.get('requestAuth')!;
  const vetsClubId = c.req.param('id');
  assertClubAccess(ra, vetsClubId);
  const body = await c.req.json<{
    primaryClubId?: string;
    candidateId?: string;
    leagueKey?: string;
    note?: string;
  }>();
  if (!body.primaryClubId || !body.candidateId)
    throw new HttpError(400, 'primaryClubId and candidateId are required');
  if (body.primaryClubId === vetsClubId)
    throw new HttpError(400, 'cannot request your own club’s player');
  if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 500)) {
    throw new HttpError(400, 'note must be a string of at most 500 characters');
  }
  const vetLeagueKeys = await veteransLeagueKeysForClub(ra.tenant, vetsClubId);
  if (vetLeagueKeys.size === 0)
    throw new HttpError(403, 'club is not entered in a released veterans series');

  const [primaryClub, vetsClub, config] = await Promise.all([
    repo.getClub(ra.tenant, body.primaryClubId),
    repo.getClub(ra.tenant, vetsClubId),
    getTenantConfigCached(c, ra.tenant),
  ]);
  if (!primaryClub || !vetsClub) throw new HttpError(404, 'club not found');
  const leagues = config?.leagues ?? [];
  if (body.leagueKey && !isVeteransLeagueKey(body.leagueKey, leagues))
    throw new HttpError(400, 'leagueKey is not a veterans league');
  // Not just A veterans league — one THIS club is actually fixtured in (parity with the finder gate).
  if (body.leagueKey && !vetLeagueKeys.has(body.leagueKey))
    throw new HttpError(400, 'leagueKey is not a veterans league your club is entered in');

  // Resolve the player by matching the HMAC handle over the primary club's projected rows.
  const rows = await rosterForCaller(
    'veterans-request',
    await repo.listPlayerFinderRows(ra.tenant, [body.primaryClubId]),
    { tenant: ra.tenant, actor: c.get('auth')?.sub },
  );
  const primaryClubId = body.primaryClubId;
  const row = rows.find(
    (r) => candidateHandle(ra.tenant, primaryClubId, r.naturalKey) === body.candidateId,
  );
  if (!row) throw new HttpError(404, 'player not found');
  if (
    !repo.isActiveRow(row) ||
    row.veteransClubId ||
    (row.team && isVeteransLeagueKey(row.team, leagues))
  ) {
    throw new HttpError(409, 'player is not eligible for a veterans request');
  }
  const existing = await repo.listVeteransRequestsForPrimary(ra.tenant, primaryClubId);
  if (existing.some((r) => r.playerNaturalKey === row.naturalKey && r.status === 'pending'))
    throw new HttpError(409, 'a veterans request for this player is already pending');

  const request: VeteransRequest = {
    id: randomUUID(),
    playerNaturalKey: row.naturalKey,
    candidateId: body.candidateId,
    playerName: `${row.firstName ?? ''} ${row.lastName ?? ''}`.trim(),
    primaryClubId,
    primaryClubName: primaryClub.name,
    veteransClubId: vetsClubId,
    veteransClubName: vetsClub.name,
    ...(body.leagueKey ? { leagueKey: body.leagueKey } : {}),
    ...(body.note ? { note: body.note } : {}),
    requestedAt: now(),
    requestedBy: ra.email,
    status: 'pending',
    version: 0,
  };
  await repo.createVeteransRequest(ra.tenant, request);
  auditVeteransRequest(null, request, 'create', vetsClubId);
  await notifyVeteransRequestOpened(ra.tenant, request, ra.email);
  return c.json(publicVeteransRequest(request), 201);
});

/** A club's veterans requests: inbound (canonical — it is the primary club) + outbound (mirror). */
app.get('/clubs/:id/veterans-requests', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const [inbound, outbound] = await Promise.all([
    repo.listVeteransRequestsForPrimary(ra.tenant, id),
    repo.listOutboundVeteransRequests(ra.tenant, id),
  ]);
  safeAudit(() => auditSet({ counts: { inbound: inbound.length, outbound: outbound.length } }));
  return c.json({
    // Inbound (canonical) rows keep `playerNaturalKey`: they live in THIS (primary) club's own
    // partition and the club already receives the natural key on its roster GET — no new exposure.
    // The frontend needs it to deep-link the accepted player. Outbound (mirror) + admin stay stripped.
    inbound,
    outbound: outbound.map(publicVeteransRequest),
  });
});

/** The PRIMARY club accepts a request — writes the affiliation, then flips the request. */
app.post('/clubs/:id/veterans-requests/:rid/accept', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const rid = c.req.param('rid');
  assertClubAccess(ra, id);
  const body = await c.req.json<{ version?: number }>().catch(() => ({}) as { version?: number });
  const via = ra.membership.role === 'admin' ? 'admin' : 'portal';
  try {
    const accepted = await repo.acceptVeteransRequest(ra.tenant, id, rid, {
      at: now(),
      by: ra.email,
      via,
      expectedVersion: body.version,
    });
    const { request } = accepted;
    auditVeteransAccept(accepted);
    await notifyVeteransRequestResolved(ra.tenant, request, 'accepted', ra.email, {
      both: via === 'admin',
    });
    return c.json(publicVeteransRequest(request));
  } catch (err) {
    throwVeteransRequestError(err);
  }
});

/** The PRIMARY club declines a request. */
app.post('/clubs/:id/veterans-requests/:rid/decline', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const rid = c.req.param('rid');
  assertClubAccess(ra, id);
  const body = await c.req
    .json<{ reason?: string; version?: number }>()
    .catch(() => ({}) as { reason?: string; version?: number });
  if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 500)) {
    throw new HttpError(400, 'reason must be a string of at most 500 characters');
  }
  const via = ra.membership.role === 'admin' ? 'admin' : 'portal';
  const current = await repo.getVeteransRequest(ra.tenant, id, rid);
  if (!current) throw new HttpError(404, 'veterans request not found');
  if (current.status !== 'pending') throw new HttpError(409, 'veterans request already resolved');
  try {
    const request = await repo.resolveVeteransRequest(ra.tenant, id, rid, {
      status: 'declined',
      at: now(),
      by: ra.email,
      via,
      ...(body.reason ? { declineReason: body.reason } : {}),
      expectedVersion: body.version,
    });
    auditVeteransRequest(current, request, 'decline', id);
    await notifyVeteransRequestResolved(ra.tenant, request, 'declined', ra.email, {
      both: via === 'admin',
    });
    return c.json(publicVeteransRequest(request));
  } catch (err) {
    throwVeteransRequestError(err);
  }
});

/** The VETERANS club withdraws its own pending request (reads the mirror for the primary club). */
app.post('/clubs/:id/veterans-requests/:rid/withdraw', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const rid = c.req.param('rid');
  assertClubAccess(ra, id);
  const body = await c.req.json<{ version?: number }>().catch(() => ({}) as { version?: number });
  const via = ra.membership.role === 'admin' ? 'admin' : 'portal';
  const mirror = await repo.getOutboundVeteransRequest(ra.tenant, id, rid);
  if (!mirror) throw new HttpError(404, 'veterans request not found');
  if (mirror.status !== 'pending') throw new HttpError(409, 'veterans request already resolved');
  try {
    const request = await repo.resolveVeteransRequest(ra.tenant, mirror.primaryClubId, rid, {
      status: 'withdrawn',
      at: now(),
      by: ra.email,
      via,
      expectedVersion: body.version,
    });
    auditVeteransRequest(mirror, request, 'withdraw', id);
    return c.json(publicVeteransRequest(request));
  } catch (err) {
    throwVeteransRequestError(err);
  }
});

// ── Player clearances (inter-club transfers) ──

/**
 * Clearance requests one person may file per day (security plan Task 2.2). A club files a few a
 * season; twenty a day is far above that and far below an ID-number sweep.
 */
const CLEARANCE_REQUESTS_PER_DAY = 20;

/**
 * Initiate a clearance request. The DESTINATION club initiates (it wants a player who
 * currently sits at another club). Because this is a deliberate cross-club write,
 * assertClubAccess(:id) alone is insufficient — it only proves the rep owns the path club.
 * We require the path club to be the destination and load the referenced player to confirm
 * it exists at fromClubId; we never read the rest of the source roster.
 */
app.post('/clubs/:id/clearances', async (c) => {
  const ra = c.get('requestAuth')!;
  const toClubId = c.req.param('id');
  // Volume signal (alarmed): every signed-in attempt, before validation, so a probe that
  // walks ID numbers and gets 404s still counts.
  emitMetric(METRICS.clearanceRequest);
  assertClubAccess(ra, toClubId);
  // Per-person daily cap (security plan Task 2.2), taken before any lookup so a probe that walks
  // ID numbers and gets 404s uses it up too. Fails open (user-rate-limit.ts).
  if (!(await takeDailyAllowance(ra.sub, 'CLEARANCE', CLEARANCE_REQUESTS_PER_DAY)))
    throw new HttpError(
      429,
      `You can request at most ${CLEARANCE_REQUESTS_PER_DAY} clearances a day. Try again tomorrow, or ask the union office.`,
      { code: 'clearance-daily-limit' },
    );
  const body = await c.req.json<{
    fromClubId?: string;
    playerNaturalKey?: string;
    idNumber?: string;
    note?: string;
  }>();
  // The destination rep identifies the player by ID number (they don't know the
  // source club's internal naturalKey); playerNaturalKey is also accepted directly.
  if (!body.fromClubId || (!body.playerNaturalKey && !body.idNumber)) {
    throw new HttpError(400, 'fromClubId and a player idNumber (or playerNaturalKey) are required');
  }
  if (body.fromClubId === toClubId)
    throw new HttpError(400, 'source and destination are the same club');
  // Canary detection (security plan 0.2): the lookup key as the caller gave it, before any
  // refusal, so a probe of a canary ID is caught even when it ends in a 404 or a closed window.
  // Fails open; the response is unchanged either way.
  await detectCanaryLookup(
    'clearance-request',
    // Only string fields: this optional check must never turn a malformed body into a 500.
    [
      typeof body.playerNaturalKey === 'string' ? body.playerNaturalKey : undefined,
      typeof body.idNumber === 'string' && normalizeId(body.idNumber)
        ? playerNaturalKey({ idNumber: compactIdNumber(body.idNumber) })
        : undefined,
    ],
    { tenant: ra.tenant, actor: c.get('auth')?.sub },
  );
  // Outside every transfer window no registration of any kind may start (ADR 0017, revised).
  assertRegistrationOpen(await getTenantConfigCached(c, ra.tenant));
  const [fromClub, toClub] = await Promise.all([
    repo.getClub(ra.tenant, body.fromClubId),
    repo.getClub(ra.tenant, toClubId),
  ]);
  if (!fromClub || !toClub) throw new HttpError(404, 'club not found');
  // Resolve the player at the source club — by naturalKey if given, else by ID number.
  // Only the matched player is read; the rest of the source roster is never exposed.
  const player = body.playerNaturalKey
    ? await repo.getPlayer(ra.tenant, body.fromClubId, body.playerNaturalKey)
    : await findPlayerByIdNumber(ra.tenant, body.fromClubId, body.idNumber);
  if (!player) throw new HttpError(404, 'player not found at source club');
  // Reject a duplicate active request for the same player (already pending elsewhere).
  const existing = await repo.listClearancesForSource(ra.tenant, body.fromClubId);
  if (existing.some((x) => x.playerNaturalKey === player.naturalKey && x.status === 'pending')) {
    throw new HttpError(409, 'a clearance request for this player is already pending');
  }
  const clearance = {
    id: randomUUID(),
    playerNaturalKey: player.naturalKey,
    playerName: `${player.firstName} ${player.lastName}`,
    idNumber: player.idNumber,
    team: player.team,
    fromClubId: body.fromClubId,
    toClubId,
    fromClubName: fromClub.name,
    toClubName: toClub.name,
    requestedAt: now(),
    requestedBy: ra.email,
    note: body.note,
    feesCleared: false,
    misconductCleared: false,
    status: 'pending' as const,
    clubApprovedAt: null,
    adminOverrideAt: null,
    version: 0,
  };
  try {
    await repo.createClearance(ra.tenant, clearance);
  } catch (err) {
    // Race-safe backstop for the TOCTOU window above: two concurrent creates for the
    // same player both pass the listClearancesForSource check; the atomic guard rejects
    // the loser.
    if (err instanceof repo.DuplicatePendingClearanceError) throw new HttpError(409, err.message);
    // Same shape for the getClub pre-checks: an admin club delete landing between them
    // and the write fails the destination existence check instead of orphaning a mirror.
    if (err instanceof repo.DestinationClubGoneError) throw new HttpError(409, err.message);
    throw err;
  }
  auditClearance(null, clearance, 'create', { clubId: toClubId });
  // Best-effort chairman heads-up (never throws). This route doesn't otherwise need the
  // tenant config — it's read only for the whatsappInvites gate, and a read fault just
  // degrades to the flag's default inside notifyClearanceOpened.
  const tenantConfig = await getTenantConfigCached(c, ra.tenant).catch(() => null);
  await notifyClearanceOpened(ra.tenant, tenantConfig, fromClub, clearance, ra.email);
  // Nothing about the matched player comes back (security plan Task 2.2): echoing the name, ID,
  // team or club of the source roster row would make this an ID-number lookup. The source club
  // sees the request in its own queue; the destination sees it, redacted, in its outbound list.
  return c.json({ status: 'requested' as const }, 201);
});

/** A club's clearances: ones it must action (source) + ones moving to it (destination). */
app.get('/clubs/:id/clearances', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const [incoming, outbound] = await Promise.all([
    repo.listClearancesForSource(ra.tenant, id),
    repo.listInboundForDest(ra.tenant, id),
  ]);
  // Read audit: clearance rows hold names and raw ID numbers. Counts only.
  safeAudit(() => auditSet({ counts: { incoming: incoming.length, outbound: outbound.length } }));
  // The destination's view of a transfer it is waiting on carries none of the source roster's
  // details until the source club accepts (player-projection.ts). Admins see the whole row.
  return c.json({
    incoming,
    outbound: ra.membership.role === 'admin' ? outbound : outbound.map(toOutboundClearance),
  });
});

/**
 * The source club acts on a clearance: toggle fees/misconduct, or (when both are
 * confirmed) issue it — which moves the player to the destination. Only the source
 * club may act. `action: 'issue'` requires both confirmations.
 */
app.patch('/clubs/:id/clearances/:cid', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const cid = c.req.param('cid');
  assertClubAccess(ra, id);
  const current = await repo.getClearance(ra.tenant, id, cid);
  if (!current) throw new HttpError(404, 'clearance not found');
  if (current.fromClubId !== id)
    throw new HttpError(403, 'only the source club may action this clearance');
  if (current.status !== 'pending') throw new HttpError(409, 'clearance already resolved');
  const body = await c.req.json<{
    feesCleared?: boolean;
    misconductCleared?: boolean;
    action?: 'issue';
    version?: number;
  }>();
  try {
    if (body.action === 'issue') {
      // Issuing completes the transfer: no transfer completion while windows are closed.
      assertRegistrationOpen(await getTenantConfigCached(c, ra.tenant));
      const fees = body.feesCleared ?? current.feesCleared;
      const misconduct = body.misconductCleared ?? current.misconductCleared;
      if (!fees || !misconduct)
        throw new HttpError(400, 'confirm fees and misconduct before issuing');
      const resolved = await repo.resolveClearance(ra.tenant, id, cid, {
        mode: 'club',
        at: now(),
        by: ra.email,
        expectedVersion: body.version,
      });
      auditClearance(current, resolved, 'issue');
      return c.json({ ...resolved, ...(await issueOnResolve(ra.tenant, resolved)) });
    }
    const updated = await repo.updateClearanceFlags(ra.tenant, id, cid, {
      feesCleared: body.feesCleared,
      misconductCleared: body.misconductCleared,
      expectedVersion: body.version,
    });
    auditClearance(current, updated, 'update');
    return c.json(updated);
  } catch (err) {
    if (err instanceof VersionConflictError) throw new HttpError(409, 'clearance changed; refetch');
    if (err instanceof repo.PlayerExistsAtDestinationError) throw new HttpError(409, err.message);
    if (err instanceof repo.DestinationClubGoneError) throw new HttpError(409, err.message);
    throw err;
  }
});

/**
 * Issue a resolved clearance's certificate inline (Lambda has no fire-and-forget). Never
 * throws: the approval already stands, so a failure is reported to Sentry and surfaced as
 * `certificatePending` — the first view lazily issues it (certificateViewUrl).
 */
async function issueOnResolve(
  tenant: string,
  clearance: PlayerClearance,
): Promise<{ certificateMeta: CertificateMeta } | { certificatePending: true }> {
  try {
    const { meta } = await issueCertificate(tenant, clearance.fromClubId, clearance.id);
    return { certificateMeta: meta };
  } catch (err) {
    Sentry.captureException(err);
    console.error(`certificate issue failed for clearance ${clearance.id}`, err);
    return { certificatePending: true };
  }
}

/**
 * Presign an inline view of a clearance's certificate PDF, issuing it first if the approve-time
 * issue failed. 409 unless approved/overridden (or the override declined a certificate); 410
 * (with revokedAt) once revoked.
 */
async function certificateViewUrl(
  c: Context<HonoEnv>,
  tenant: string,
  clearance: PlayerClearance,
): Promise<{ viewUrl: string; serial: string; template: string; generatedAt: string }> {
  if (!isCertifiable(clearance)) {
    throw new HttpError(409, 'this clearance has no certificate — it has not been approved');
  }
  if (clearance.certificateDeclined && !clearance.certificateMeta) {
    throw new HttpError(409, 'no certificate was issued for this clearance');
  }
  let meta = clearance.certificateMeta;
  if (meta) {
    // A crash between the pointer and registry writes leaves verify 404ing; heal it here. The
    // PDF itself is fine either way, so a failed heal is reported, not fatal to viewing.
    try {
      await ensureCertificateRecord(tenant, clearance);
    } catch (err) {
      Sentry.captureException(err);
      console.error(`certificate registry restore failed for ${meta.serial}`, err);
    }
  } else {
    try {
      meta = (await issueCertificate(tenant, clearance.fromClubId, clearance.id)).meta;
    } catch (err) {
      if (err instanceof CertificateNotIssuableError) throw new HttpError(409, err.message);
      Sentry.captureException(err);
      console.error(`certificate lazy issue failed for clearance ${clearance.id}`, err);
      throw new HttpError(503, 'the certificate could not be generated — try again shortly');
    }
    // The view-url routes are skipped in the audit registry (a view); a lazy issue is a write.
    auditSet({ action: 'clearance.certificate.issue' });
    auditTarget({
      type: 'clearance',
      id: clearance.id,
      clubId: clearance.fromClubId,
      op: 'issue',
    });
  }
  const revokedAt =
    meta.revokedAt ??
    (await repo
      .getCertificateBySerial(meta.serial)
      .then((r) => (r?.status === 'revoked' ? r.revokedAt : undefined)));
  if (revokedAt) throw new HttpError(410, 'certificate revoked', { revokedAt });
  const info = { serial: meta.serial, template: meta.template, generatedAt: meta.generatedAt };
  if (meta.objectKey.startsWith('local/') && isLocalUploadsMode()) {
    const viewUrl = `${new URL(c.req.url).origin}/local-uploads/${meta.objectKey}?ct=${encodeURIComponent(meta.contentType)}`;
    return { viewUrl, ...info };
  }
  const viewUrl = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: UPLOADS_BUCKET,
      Key: meta.objectKey,
      ResponseContentType: 'application/pdf',
      ResponseContentDisposition: 'inline',
    }),
    { expiresIn: 900 },
  );
  return { viewUrl, ...info };
}

/**
 * View a clearance's transfer certificate from either side: the SOURCE club reads its canonical,
 * the DESTINATION club its own INBOUND mirror (each club reads only its own partition).
 */
app.post('/clubs/:id/clearances/:cid/certificate/view-url', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const cid = c.req.param('cid');
  assertClubAccess(ra, id);
  const clearance =
    (await repo.getClearance(ra.tenant, id, cid)) ??
    (await repo.getInboundClearance(ra.tenant, id, cid));
  if (!clearance) throw new HttpError(404, 'clearance not found');
  return c.json(await certificateViewUrl(c, ra.tenant, clearance));
});

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Merge an incoming exco roster over the stored one, per role: a role object merges over
 * the stored role (so fields the client doesn't send — e.g. the chair's idNumber / term
 * dates — survive); a role sent as `null` is removed entirely (POPIA erasure of a departed
 * office bearer); anything else (the additionalMembers array) replaces; absent keys keep
 * the stored value.
 */
function mergeExco(
  stored: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(stored ?? {}) };
  for (const [k, v] of Object.entries(incoming)) {
    if (v === null) delete merged[k];
    else if (isPlainObject(v)) {
      const prev = merged[k];
      merged[k] = { ...(isPlainObject(prev) ? prev : {}), ...v };
    } else merged[k] = v;
  }
  return merged;
}

/** Save the exec committee; also flips docs.exco true when it is a form-satisfied doc. */
app.post('/clubs/:id/exco', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const incoming = await c.req.json<unknown>();
  if (!isPlainObject(incoming)) throw new HttpError(400, 'exco must be an object');
  const cfg = await repo.getTenantConfig(ra.tenant);
  const current = await repo.getClub(ra.tenant, id);
  if (!current) throw new HttpError(404, 'club not found');
  const roles = resolveVertical(cfg).leadershipRoles;
  for (const r of roles) {
    const v = incoming[r.key];
    if (v !== undefined && v !== null && !isPlainObject(v)) {
      throw new HttpError(400, `exco.${r.key} must be an object or null`);
    }
  }
  const exco = mergeExco(current.exco as Record<string, unknown> | undefined, incoming);
  // Required office bearers are enforced on the COMBINED stored+incoming roster, here only:
  // the general club PATCH stays only-when-supplied so legacy clubs aren't re-blocked.
  for (const r of roles.filter((role) => role.required)) {
    const m = exco[r.key];
    const ok =
      isPlainObject(m) && ['name', 'cell', 'email'].every((f) => String(m[f] ?? '').trim() !== '');
    if (!ok) throw new HttpError(400, `${r.label} name, cell and email are required`);
  }
  // The docs.exco flip is gated on the catalogue defining exco as a FORM doc — key
  // presence alone is not enough: a tenant whose catalogue has no exco entry (or a
  // file-based committee doc under another key) must not have a form save silently
  // satisfy a required upload (ADR 0009).
  const excoIsFormDoc = activeRequiredDocs(cfg).some((d) => d.key === 'exco' && d.kind === 'form');
  // Saving the exco is real affiliation-form progress: promote a not-yet-started club to
  // 'in_progress' (this path bypasses PATCH /clubs/:id, so it carries its own bump). Only
  // include the key when it changes — a 'complete' or already-'in_progress' club is left as-is.
  const updated = await applyClubPatch(
    ra.tenant,
    id,
    {
      exco,
      ...(excoIsFormDoc ? { docs: { ...current.docs, exco: true } } : {}),
      ...(current.affiliation === 'not_started' ? { affiliation: 'in_progress' as const } : {}),
    },
    ra.email,
  );
  auditClub(current, updated, 'update');
  return c.json(clientClub(updated));
});

/** Mint a presigned PUT for a compliance document (rep or admin). */
app.post('/clubs/:id/docs/:key/upload-url', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const key = c.req.param('key');
  const cfg = await getTenantConfigCached(c, ra.tenant);
  const docDef = requireUploadableDoc(cfg, key);
  assertClubAccess(ra, id);
  // Accepted types come from the doc's own definition (legacy default: PDF/Word —
  // Google Docs exports as .docx/.pdf; spreadsheet docs opt in via `accepts`). A
  // MISSING contentType falls back to PDF (legacy no-body clients); a
  // present-but-unaccepted one must 400 here — silently signing it as PDF would let
  // the upload through only for the record PATCH to reject it, orphaning the object
  // in S3. The presign locks the upload to the echoed type, so the client must PUT
  // with exactly this Content-Type.
  const mimes = acceptedMimes(docDef);
  const { contentType, size } = await c.req
    .json<{ contentType?: string; size?: unknown }>()
    .catch(() => ({ contentType: undefined, size: undefined }));
  if (contentType !== undefined && !mimes[contentType]) {
    throw new HttpError(400, 'file type not accepted for this document');
  }
  const ct = contentType ?? 'application/pdf';
  if (!mimes[ct]) throw new HttpError(400, 'file type not accepted for this document');
  const bytes = signedPutSize(size, MAX_DOC_BYTES);
  const objectKey = `${ra.tenant}/${id}/${key}-${randomUUID()}.${mimes[ct]}`;
  const url = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: UPLOADS_BUCKET,
      Key: objectKey,
      ContentType: ct,
      ContentLength: bytes,
    }),
    { expiresIn: UPLOAD_URL_MAX_SECONDS },
  );
  return c.json({ uploadUrl: url, objectKey, contentType: ct });
});

/** Mark a document uploaded with its stored object metadata. */
app.patch('/clubs/:id/docs/:key', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const key = c.req.param('key');
  assertClubAccess(ra, id);
  const meta = await c.req.json<{ objectKey: string; size: number; contentType?: string }>();
  if (!meta.objectKey) throw new HttpError(400, 'objectKey required');
  assertOwnObjectKey(ra.tenant, id, meta.objectKey);
  if (typeof meta.size !== 'number' || meta.size <= 0 || meta.size > MAX_DOC_BYTES) {
    throw new HttpError(400, 'file must be non-empty and under 10 MB');
  }
  const cfg = await getTenantConfigCached(c, ra.tenant);
  const current = await repo.getClub(ra.tenant, id);
  if (!current) throw new HttpError(404, 'club not found');
  // Catalogue ∪ stored keys: recording against a since-removed key is allowed (the
  // file was already minted/uploaded under it), but a never-known key still 400s — and
  // a form-satisfied key is rejected outright, matching the presign route.
  const docDef = requireStoredOrCatalogueDoc(cfg, key, current, { rejectForm: true });
  if (meta.contentType !== undefined && !acceptedMimes(docDef)[meta.contentType]) {
    throw new HttpError(400, 'file type not accepted for this document');
  }
  const docMeta = current.docMeta ?? {};
  // Admin on-behalf uploads carry who did it; club-rep uploads stay unstamped.
  const adminStamp =
    ra.membership.role === 'admin'
      ? { uploadedBy: ra.email, uploadedByRole: 'admin' as const }
      : {};
  if (isMultiFileDoc(docDef, docMeta[key])) {
    // Multi-file docs (safeguarding pattern) APPEND — files coexist (no
    // delete-previous), and the doc only completes at the definition's minimum.
    const { min, max } = multiFileLimits(docDef);
    const norm = safeguardingMeta(docMeta[key]);
    const exists = norm.files.some((f) => f.objectKey === meta.objectKey);
    if (!exists && norm.files.length >= max) {
      throw new HttpError(400, `no more than ${max} stored files for this document`);
    }
    const files = exists
      ? norm.files
      : [
          ...norm.files,
          {
            objectKey: meta.objectKey,
            size: meta.size,
            contentType: meta.contentType,
            uploadedAt: now(),
            ...adminStamp,
          },
        ];
    const updated = await applyClubPatch(
      ra.tenant,
      id,
      {
        docs: {
          ...current.docs,
          // A booked course keeps the doc satisfied independently of the file count, so
          // appending a (sub-minimum) file must not undo a course-booked club.
          [key]:
            norm.markedCompliant ||
            norm.courseBooked ||
            unavailableDeclared(norm, docDef) ||
            files.length >= min,
        },
        // Preserve any course-booked flag/date or unavailable declaration — uploading a
        // file must not strip the club's own declaration.
        docMeta: {
          ...docMeta,
          [key]: safeguardingValue(files, norm.markedCompliant, norm.at, norm),
        },
        // Append is read-modify-write: pin the version read above so a parallel
        // upload 409s (client retries) instead of silently dropping a file.
        version: current.version,
      },
      ra.email,
    );
    auditClub(current, updated, 'update');
    return c.json(clientClub(updated));
  }
  const prev = docMeta[key] as { objectKey?: string } | undefined;
  const prevKey = prev?.objectKey;
  const updated = await applyClubPatch(
    ra.tenant,
    id,
    {
      docs: { ...current.docs, [key]: true },
      // NAMED fields only — never `...meta`. The body is un-narrowed client JSON, and this
      // route bypasses validateClubPatch entirely, so a spread persisted whatever the
      // caller sent: a few hundred KB of junk here pushes the club item past DynamoDB's
      // 400 KB ceiling and bricks EVERY later write to that club, and an injected
      // `files: [{objectKey: '<other tenant>/…'}]` would forge exactly the record
      // integrity that view-url treats as its security gate (it deliberately has no
      // assertOwnObjectKey of its own).
      docMeta: {
        ...docMeta,
        [key]: {
          objectKey: meta.objectKey,
          size: meta.size,
          contentType: meta.contentType,
          uploadedAt: now(),
          ...adminStamp,
        },
      },
    },
    ra.email,
  );
  auditClub(current, updated, 'update');
  // Replacing a wrongly-uploaded file: best-effort delete the previous S3 object so a
  // stale PDF (PII) isn't orphaned in the bucket (POPIA data-minimisation). AFTER the
  // write lands — deleting first would strand a live docMeta pointer at a missing object
  // if the write then failed. A failed delete must never fail the replace, and we skip
  // non-S3 keys (e.g. local dev).
  if (prevKey && prevKey !== meta.objectKey && !prevKey.startsWith('local/')) {
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: UPLOADS_BUCKET, Key: prevKey }));
    } catch (err) {
      // Orphaned object is recoverable via a reconciliation sweep; don't block the replace.
      // Log once so accumulation is observable rather than silent.
      console.warn(`docs replace: failed to delete prior object ${prevKey}`, err);
    }
  }
  return c.json(clientClub(updated));
});

/**
 * Remove one stored file from a doc. Recomputes the docs flag from what remains; an
 * admin override or a booked course keeps the doc compliant.
 *
 * Handles BOTH shapes. Multi-file docs drop the named file from `files[]`. Single-file
 * docs drop the whole record — which is the only way to clear one: the upload path can
 * replace a file but never remove it. Without this an ARCHIVED single-file doc was a
 * dead end (ADR 0009 promises archived files stay "viewable/deletable", and the
 * catalogue's delete guard tells operators to clear each club's record first, which was
 * impossible for single-file keys — the object stayed in the bucket forever).
 */
app.delete('/clubs/:id/docs/:key/file', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const key = c.req.param('key');
  assertClubAccess(ra, id);
  const { objectKey } = await c.req.json<{ objectKey?: string }>().catch(() => ({}) as never);
  if (!objectKey) throw new HttpError(400, 'objectKey required');
  assertOwnObjectKey(ra.tenant, id, objectKey);
  const cfg = await getTenantConfigCached(c, ra.tenant);
  const current = await repo.getClub(ra.tenant, id);
  if (!current) throw new HttpError(404, 'club not found');
  const docMeta = current.docMeta ?? {};
  // Catalogue ∪ stored keys — a retired or archived key's files must stay deletable
  // (this route is the cleanup path the catalogue's delete guard points at).
  const docDef = requireStoredOrCatalogueDoc(cfg, key, current);
  if (!isMultiFileDoc(docDef, docMeta[key])) {
    // Single-file: the objectKey must be the one on record (same "must be ON RECORD"
    // gate as view-url — that check is what stops a rep S3-deleting an arbitrary key).
    const stored = docMeta[key] as { objectKey?: string } | undefined;
    if (!stored?.objectKey || stored.objectKey !== objectKey) {
      throw new HttpError(404, 'no such file on record for this document');
    }
    const norm1 = safeguardingMeta(docMeta[key]);
    const nextMeta = { ...docMeta };
    // Symmetric with the multi-file branch below: an admin override outlives the file it
    // was recorded alongside, so only a fully-empty state drops the key.
    // The club's unavailable declaration outlives it the same way.
    if (norm1.markedCompliant || norm1.unavailable) {
      nextMeta[key] = {
        ...(norm1.markedCompliant ? { markedCompliant: true } : {}),
        ...(norm1.unavailable ? { unavailable: true } : {}),
        at: norm1.at,
      };
    } else {
      delete nextMeta[key];
    }
    const updated = await applyClubPatch(
      ra.tenant,
      id,
      {
        docs: {
          ...current.docs,
          [key]: norm1.markedCompliant || unavailableDeclared(norm1, docDef),
        },
        docMeta: nextMeta,
        version: current.version,
      },
      ra.email,
    );
    auditClub(current, updated, 'delete-file');
    // Delete AFTER the write lands — a delete before a failed/409'd write would strand a
    // live docMeta pointer at a missing object. Best-effort; never fails the removal.
    if (!objectKey.startsWith('local/')) {
      try {
        await s3.send(new DeleteObjectCommand({ Bucket: UPLOADS_BUCKET, Key: objectKey }));
      } catch (err) {
        console.warn(`docs remove: failed to delete object ${objectKey}`, err);
      }
    }
    return c.json(clientClub(updated));
  }
  const norm = safeguardingMeta(docMeta[key]);
  if (!norm.files.some((f) => f.objectKey === objectKey)) {
    throw new HttpError(404, 'no such file on record for this document');
  }
  const files = norm.files.filter((f) => f.objectKey !== objectKey);
  const nextMeta = { ...docMeta };
  // Keep the record (and its course-booked flag/date) whenever any of files / override /
  // course-booked still holds — only a fully-empty state drops the key entirely.
  if (files.length || norm.markedCompliant || norm.courseBooked || norm.unavailable) {
    nextMeta[key] = safeguardingValue(files, norm.markedCompliant, norm.at, norm);
  } else {
    delete nextMeta[key];
  }
  const updated = await applyClubPatch(
    ra.tenant,
    id,
    {
      docs: {
        ...current.docs,
        [key]:
          norm.markedCompliant ||
          norm.courseBooked ||
          unavailableDeclared(norm, docDef) ||
          files.length >= multiFileLimits(docDef).min,
      },
      docMeta: nextMeta,
      // Same read-modify-write pinning as the append path.
      version: current.version,
    },
    ra.email,
  );
  auditClub(current, updated, 'delete-file');
  // Best-effort S3 delete (PII minimisation), AFTER the record write lands — deleting
  // first would strand the remaining docMeta entry at a missing object on a 409.
  if (!objectKey.startsWith('local/')) {
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: UPLOADS_BUCKET, Key: objectKey }));
    } catch (err) {
      console.warn(`docs remove: failed to delete object ${objectKey}`, err);
    }
  }
  return c.json(clientClub(updated));
});

/** Mint a presigned GET so a rep or admin can preview a stored compliance doc inline. */
app.post('/clubs/:id/docs/:key/view-url', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const key = c.req.param('key');
  assertClubAccess(ra, id);
  const { objectKey: requested } = await c.req
    .json<{ objectKey?: string }>()
    .catch(() => ({}) as { objectKey?: string });
  const cfg = await getTenantConfigCached(c, ra.tenant);
  const club = await repo.getClub(ra.tenant, id);
  if (!club) throw new HttpError(404, 'club not found');
  const docMeta = club.docMeta ?? {};
  // Catalogue ∪ stored keys — a retired/archived key's file stays viewable.
  const docDef = requireStoredOrCatalogueDoc(cfg, key, club);
  // Resolve the target file. The requested objectKey must be ON RECORD for this
  // doc — that check is the security gate against presigning arbitrary bucket
  // keys. Multi-file docs hold several files (default: first, for old clients);
  // single-file docs ignore a matching param and 404 a foreign one.
  let entry: { objectKey?: string; contentType?: string } | undefined;
  if (isMultiFileDoc(docDef, docMeta[key])) {
    const norm = safeguardingMeta(docMeta[key]);
    entry = requested ? norm.files.find((f) => f.objectKey === requested) : norm.files[0];
  } else {
    const meta = docMeta[key] as { objectKey?: string; contentType?: string } | undefined;
    // Only real uploads have an objectKey; admin "mark compliant" overrides do not.
    entry = meta?.objectKey && (!requested || requested === meta.objectKey) ? meta : undefined;
  }
  if (!entry?.objectKey) throw new HttpError(404, 'no file on record for this document');
  if (entry.objectKey.startsWith('local/') && isLocalUploadsMode()) {
    const url = `${new URL(c.req.url).origin}/local-uploads/${entry.objectKey}?ct=${encodeURIComponent(entry.contentType ?? 'application/pdf')}`;
    return c.json({ viewUrl: url });
  }
  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: UPLOADS_BUCKET,
      Key: entry.objectKey,
      ResponseContentType: entry.contentType ?? 'application/pdf',
      ResponseContentDisposition: 'inline',
    }),
    { expiresIn: 900 },
  );
  return c.json({ viewUrl: url });
});

/**
 * Generate a fresh player-registration link (admin or rep). Server-side token, expiring 30 days
 * out (reg-links.ts); the previous token dies.
 */
app.post('/clubs/:id/reg-link', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const current = await repo.getClub(ra.tenant, id);
  if (!current) throw new HttpError(404, 'club not found');
  const token = randomUUID();
  const createdAt = now();
  // Every new link expires (reg-links.ts); the portal calls this again to renew an expired one.
  const expiry = regLinkExpiry(Date.parse(createdAt));
  await repo.putToken(token, ra.tenant, id, createdAt, expiry.epochSeconds);
  // Revoke the previous link so regenerating truly invalidates the old one.
  const oldToken = current.playerRegLink?.token;
  if (oldToken && oldToken !== token) await repo.deleteToken(oldToken);
  const updated = await applyClubPatch(
    ra.tenant,
    id,
    { playerRegLink: { token, createdAt, expiresAt: expiry.iso } },
    ra.email,
  );
  return c.json({ playerRegLink: updated.playerRegLink });
});

/**
 * Copy the club's player registration link: the only read that returns the live token (the
 * SPA builds the /register/:id?t= URL). Club reads carry only its presence (clientClub). The
 * same callers as the mint (the tenant's admins, the club's own reps). Audited as `link.copy`;
 * the token is never recorded or logged. 404 when the club has no live link: none, one past its
 * `expiresAt`, or a legacy one past the stored cutoff (reg-links.ts), which the public page
 * would refuse anyway. The SPA renews an expired link with the mint above.
 */
app.post('/clubs/:id/reg-link/copy', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const club = await repo.getClub(ra.tenant, id);
  if (!club) throw new HttpError(404, 'club not found');
  const link = club.playerRegLink;
  if (
    !link?.token ||
    regLinkNeedsMint(
      link,
      Date.now(),
      await unexpiringRefusedAfterMs('registration', repo.getLinkLegacyConfig),
    )
  )
    throw new HttpError(404, 'no active registration link');
  return c.json(
    {
      playerRegLink: {
        token: link.token,
        createdAt: link.createdAt,
        ...(link.expiresAt ? { expiresAt: link.expiresAt } : {}),
      },
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

/** Append a note to the club's communication log (admin only) — audited. */
app.post('/clubs/:id/notes', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const { text } = await c.req.json<{ text?: string }>();
  if (!text || !text.trim()) throw new HttpError(400, 'note text required');
  const note = { id: randomUUID(), text: text.trim(), author: ra.email, at: now() };
  try {
    // appendClubNote's ConditionExpression (attribute_exists) is the existence
    // check — no separate read, so there's no delete-race window.
    const updated = await repo.appendClubNote(ra.tenant, id, note);
    // "Note added": free text, so recorded as changed with no value.
    auditTarget({
      type: 'club',
      id,
      label: updated.name,
      op: 'add',
      changes: [{ field: 'note', masked: true }],
    });
    return c.json(clientClub(updated));
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException')
      throw new HttpError(404, 'club not found');
    throw err;
  }
});

/**
 * Share the club's released fixtures with its registered players over email and/or
 * WhatsApp. Triggered by the club CHAIR (a rep), so guarded by assertClubAccess ONLY —
 * NOT requireAdmin, which would 403 the chair (its only user). Email carries the full
 * schedule (built server-side, never trusted from the client); WhatsApp sends a
 * pre-approved templated heads-up (no link — players aren't portal users and the portal
 * is auth-gated). Idempotency-keyed like send-invite. Minors are skipped (no guardian
 * contact on file). Per-recipient outcomes are summarized — the response and the comm
 * log carry PII-free aggregate counts only.
 */
app.post('/clubs/:id/send-fixtures', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const { channels, idempotencyKey } = await c.req.json<{
    channels?: Channel[];
    idempotencyKey?: string;
  }>();
  if (!Array.isArray(channels) || channels.length === 0)
    throw new HttpError(400, 'channels required');
  const unknown = channels.find((ch) => ch !== 'email' && ch !== 'whatsapp');
  if (unknown) throw new HttpError(400, `unknown channel: ${unknown}`);
  if (!idempotencyKey) throw new HttpError(400, 'idempotencyKey required');
  // Read once: feeds the whatsapp gate here and the schedule's season label below.
  const cfg = await repo.getTenantConfig(ra.tenant);
  // WhatsApp rides the shared, cricket-flavored club_fixtures_released template — gated on
  // the tenant's whatsappInvites flag (default ON) exactly like the invite/notice paths, so
  // an email-only tenant can't fire it by posting the channel directly.
  if (channels.includes('whatsapp') && !hasFeature(cfg, 'whatsappInvites', true))
    throw new HttpError(400, 'whatsapp is not enabled for this tenant');

  const club = await repo.getClub(ra.tenant, id);
  if (!club) throw new HttpError(404, 'club not found');

  // Claim the idempotency key FIRST so a lost-response retry replays the stored summary
  // even if the mutable state below has since changed (e.g. the admin un-released the
  // series). A prior/concurrent claim short-circuits before any re-derivation.
  const prior = await repo.claimInviteSend(ra.tenant, id, idempotencyKey, channels, 'fixtures');
  if (prior) return c.json({ results: prior.results, deduped: true, pending: prior.pending });

  // Build the schedule from THIS club's released series, server-side — never trust the
  // client for what gets broadcast. If there's nothing to share, release the just-claimed
  // marker so this 409 doesn't poison a legitimate retry once fixtures are released.
  const allSeries = await repo.listSeries(ra.tenant);
  // Same club-facing projection the portal's `GET /series` applies (ADR 0011): released +
  // activated series only, withheld venue/time stripped — the broadcast can never carry a
  // ground or kick-off the chair's own portal is hiding. `buildClubSchedule` reads each
  // series' `withheld` flag to print "Venue TBC" and drop the distance line.
  const today = tenantToday();
  const releasedSeries = allSeries
    .map((s) => projectSeriesForClub(s, today))
    .filter((s): s is Series => s !== null)
    // A multi-team club participates under its `tm_…` ids, not its clubId — match
    // against the club's resolved team set so its fixtures aren't missed.
    .filter((s) => {
      if (!Array.isArray(s.teams)) return false;
      const mine = new Set(teamIdsForClub(s, id));
      return s.teams.some((t) => mine.has(t));
    });
  if (releasedSeries.length === 0) {
    await repo.releaseInviteClaim(ra.tenant, id, idempotencyKey);
    throw new HttpError(409, 'no released fixtures to share');
  }
  const clubsById = new Map((await repo.listClubs(ra.tenant)).map((cl) => [cl.id, cl]));
  const { text: scheduleText, season } = buildClubSchedule(
    club,
    releasedSeries,
    clubsById,
    cfg?.seasonLabel,
  );

  // Canary players are never messaged (security plan 0.2; fails closed).
  const players = await excludeCanaryPlayers(ra.tenant, await repo.listPlayers(ra.tenant, id));

  const { results } = await sendClubFixtures({ club, players, channels, scheduleText, season });
  auditSendCounts(results);
  // Summarize per-recipient results into ≤2 PII-free per-channel rows. Per-recipient
  // outcomes never leave the request (POPIA minimisation); the chair only needs counts.
  const { summaryResults, commEvents } = summarizeFixtures(
    results,
    channels,
    ra.email,
    idempotencyKey,
  );
  try {
    await repo.appendClubCommEvents(ra.tenant, id, commEvents);
  } catch (err) {
    console.error('comm-log append failed after fixtures send', err);
  }
  await repo.completeInviteSend(ra.tenant, id, idempotencyKey, summaryResults);
  return c.json({ results: summaryResults }, 201);
});

// ───────────────────────── Series ─────────────────────────

/**
 * `Series.schedule` shape guard (ADR 0008): the calendar binding a create/regenerate
 * confirmed, so a later regenerate reproduces the same dates. Unlike a league's setup
 * (`validateSetups`), a series names a concrete BLOCK, not a position — it
 * is generated once against whatever calendar was current at the time, not resolved
 * through a structure. Checked against the calendars the series is ALLOWED to name, so a
 * dangling calendarId/blockId can never be written from either POST or PATCH — see
 * `seriesScheduleCalendars` for which calendars those are.
 */
function validateSeriesSchedule(
  schedule: unknown,
  calendars: SeasonCalendar[],
): asserts schedule is SeriesSchedule {
  const sched = schedule as Partial<SeriesSchedule> | undefined;
  if (!sched || typeof sched !== 'object')
    throw new HttpError(400, 'series schedule must be an object');
  if (typeof sched.calendarId !== 'string' || !sched.calendarId.trim())
    throw new HttpError(400, 'series schedule needs a calendarId');
  const calendar = calendars.find((cal) => cal.id === sched.calendarId);
  if (!calendar)
    throw new HttpError(400, `series schedule points at a calendar that doesn't exist`);
  if (typeof sched.blockId !== 'string' || !sched.blockId.trim())
    throw new HttpError(400, 'series schedule needs a blockId');
  if (!calendar.blocks.some((b) => b.id === sched.blockId))
    throw new HttpError(
      400,
      `series schedule points at a block that doesn't exist on that calendar`,
    );
  assertValidCadence(sched.cadence, 'series schedule');
  if (sched.slots !== undefined) assertValidTimeSlots(sched.slots, 'series schedule');
  if (sched.roundsPerDay !== undefined && ![1, 2].includes(sched.roundsPerDay))
    throw new HttpError(400, 'series schedule roundsPerDay must be 1 or 2');
  if (sched.roundsPerDay === 2 && (sched.slots ?? []).length !== 2)
    throw new HttpError(400, 'series schedule needs exactly two slots for two rounds per day');
}

/**
 * The calendars a series schedule may name. A season-run series is generated from the
 * run's frozen `calendarSnapshot` — which may exist nowhere in tenant config (a flat
 * season with custom dates synthesises `cal-flat-<league>`), and was already validated at
 * `POST /season-runs` — so it is checked against that snapshot alone. Every other series
 * binds to the tenant's live `config.calendars`.
 *
 * `runCalendar` is the generate route's freeze-point override: a run's FIRST generate
 * materialises against the live calendar and stores it on the run only after the series
 * are written, so those series are checked against that calendar rather than the stored
 * (about to be replaced) snapshot. Server-internal; no public route passes it.
 */
async function seriesScheduleCalendars(
  tenant: string,
  seasonRunId: unknown,
  runCalendar?: RunCalendarOverride,
): Promise<SeasonCalendar[]> {
  if (runCalendar && seasonRunId === runCalendar.runId) return [runCalendar.calendar];
  if (typeof seasonRunId === 'string') {
    const run = await repo.getSeasonRun(tenant, seasonRunId);
    if (!run) throw new HttpError(400, `series names a season run that doesn't exist`);
    return [run.calendarSnapshot];
  }
  const config = await repo.getTenantConfig(tenant);
  if (!config) throw new HttpError(404, 'tenant not found');
  return config.calendars ?? [];
}

app.get('/series', async (c) => {
  const ra = c.get('requestAuth')!;
  // Medicoach-owned results (ADR 0016) live in their own FIXRESULT# items and are joined
  // onto each fixture as a response-only `result` (scores + medicoach link, never captain
  // data); a fixture with a result reads as completed.
  // Officials live in their own per-fixture items; join them on the way out. One Query for
  // the registry (so a renamed/merged umpire shows its new name) and — only when the tenant
  // has umpires at all (they are never deleted, so none ⇒ no appointments) — one for the
  // appointments. The FIXRESULT# query runs only with the medicoach sync on: a tenant
  // without it has no results to join.
  const [all, config, umpires, scorers] = await Promise.all([
    repo.listSeries(ra.tenant),
    repo.getTenantConfig(ra.tenant),
    repo.listUmpires(ra.tenant),
    repo.listScorers(ra.tenant),
  ]);
  const isAdmin = ra.membership.role === 'admin';
  const syncOn = hasFeature(config, 'medicoachSync');
  const [results, officialRows, confirmations] = await Promise.all([
    syncOn ? repo.listFixtureResults(ra.tenant) : [],
    umpires.length || scorers.length ? repo.listFixtureOfficials(ra.tenant) : [],
    // The office's result confirmations are admin information.
    syncOn && isAdmin ? repo.listResultConfirmations(ra.tenant) : [],
  ]);
  // Admins get the raw list (drafts, unreleased venues/times, approval state). Everyone
  // else sees the club-facing projection: released + activated series only, with any
  // withheld fields stripped (ADR 0011). Release filtering used to be client-only, which
  // leaked every draft and all fields to reps.
  const officials = indexOfficials(officialRows);
  const namesById = new Map(umpires.map((u) => [u.id, u.displayName]));
  const scorerNames = new Map(scorers.map((x) => [x.id, x.displayName]));
  if (isAdmin) {
    // `syncMapped` marks the fixtures whose result medicoach owns, so the console locks
    // the manual "completed" status there (and only there). Resolved exactly as the outbox
    // and the generate gate resolve it (`seriesMappedForSync`): a season-run series carries
    // no `leagueKey`, so its run's league decides. Each run is read at most once.
    const runs = new Map<string, ReturnType<typeof repo.getSeasonRun>>();
    const runRepo = {
      getSeasonRun: (t: string, runId: string) => {
        if (!runs.has(runId)) runs.set(runId, repo.getSeasonRun(t, runId));
        return runs.get(runId)!;
      },
    };
    const mapped = new Set<string>();
    await Promise.all(
      all.map(async (s) => {
        if (await seriesMappedForSync(runRepo, ra.tenant, s, config)) mapped.add(s.id);
      }),
    );
    return c.json(
      joinFixtureResults(
        all.map((s) =>
          joinOfficials(s, officials, namesById, {
            include: () => true,
            audit: true,
            scorerNames,
          }),
        ),
        results,
        (s) => mapped.has(s.id),
        confirmations,
        // Confirmers are stored by opaque id (ADR 0027): labelled by their profiles' emails,
        // one BatchGet of the USER# rows (never a scan). If that read fails the results still
        // load, each id labelled with the neutral "Admin" (null).
        await repo.getUserDisplays(confirmerIds(confirmations)).catch((err: unknown) => {
          console.warn(
            `[series] confirmer labels unavailable: ${err instanceof Error ? err.name : 'error'}`,
          );
          return null;
        }),
      ),
    );
  }
  const today = tenantToday();
  const ownClubs = new Set(ra.membership.clubIds ?? []);
  // Legacy series (created before the `participants` snapshot existed) carry no team
  // identity, so a rep's client — which can't call the admin-only GET /clubs — renders
  // opponents as "Removed club". Synthesise participants from the tenant's clubs on the
  // read path (ADR 0011 §5) so the rep sees real names/grounds; a modern series already
  // has the snapshot and is left untouched. Clubs are loaded once per request.
  const clubsById = new Map((await repo.listClubs(ra.tenant)).map((cl) => [cl.id, cl]));
  return c.json(
    joinFixtureResults(
      all
        .map((s) => projectSeriesForClub(s, today))
        .filter((s): s is Series => s !== null)
        .map((s) => withLegacyParticipants(s, clubsById))
        // A club sees the umpires for ITS OWN fixtures only, and only once the venue is
        // visible to it — appointments follow the same reveal rule as the ground (ADR 0011).
        .map((s) =>
          isWithheld(s, 'venue')
            ? s
            : joinOfficials(s, officials, namesById, {
                include: (f) => fixtureClubIds(s, f).some((id) => ownClubs.has(id)),
                audit: false,
                scorerNames,
              }),
        ),
      results,
    ),
  );
});

app.post('/series', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const series = await createSeries(tenant, await c.req.json<Series>());
  safeAudit(() =>
    auditTarget({
      type: 'series',
      id: series.id,
      label: series.name,
      op: 'create',
      changes: seriesChanges(null, series),
    }),
  );
  auditSet({ counts: { fixturesAdded: (series.fixtures ?? []).length } });
  return c.json(series, 201);
});

/**
 * Audit trail for one series write (`applySeriesPatch`): the series target (label: its name)
 * with its top-level field changes, one `fixture` target per added / removed / changed fixture
 * (id `<seriesId>#<fixtureId>`, as fixture officials; the scope keeps the first 25 targets and
 * 40 changes each, the rest counted in `truncated`), and `counts` of the fixtures touched
 * (summed over every series one request writes). Returns the action a generic series PATCH
 * reads as (audit-records.ts `seriesPatchAction`). No-op outside a request scope.
 */
function auditSeriesWrite(
  before: Series,
  after: Series,
  kind: { reveal: boolean; setSide: boolean; fixtures: boolean },
): string | undefined {
  return safeAudit(() => {
    const scope = currentAuditScope();
    if (!scope) return undefined;
    auditTarget({
      type: 'series',
      id: String(after.id),
      label: after.name,
      op: 'update',
      changes: seriesChanges(before, after),
    });
    const fx = kind.fixtures
      ? fixtureChanges(before, after)
      : { fixtures: [], added: 0, removed: 0, changed: 0 };
    for (const f of fx.fixtures)
      auditTarget({
        type: 'fixture',
        id: `${after.id}#${f.id}`,
        ...(f.label ? { label: f.label, ...(f.clubIds ? { clubIds: f.clubIds } : {}) } : {}),
        op: f.op,
        changes: f.changes,
      });
    if (kind.fixtures) {
      const prev = scope.counts ?? {};
      auditSet({
        counts: {
          fixturesChanged: (prev.fixturesChanged ?? 0) + fx.changed,
          fixturesAdded: (prev.fixturesAdded ?? 0) + fx.added,
          fixturesRemoved: (prev.fixturesRemoved ?? 0) + fx.removed,
        },
      });
    }
    return seriesPatchAction(kind, before, after, fx.fixtures.length);
  });
}

/**
 * The whole of `POST /series`: validate, force the server-owned draft state, store. Shared
 * with `POST /season-runs/:id/stages/:specId/generate`, so a generated group's new series
 * passes exactly the checks (and draft forcing) a client-POSTed one does.
 */
/** See `seriesScheduleCalendars`: the calendar a run is being frozen onto mid-generate. */
interface RunCalendarOverride {
  runId: string;
  calendar: SeasonCalendar;
}

async function createSeries(
  tenant: string,
  series: Series,
  runCalendar?: RunCalendarOverride,
): Promise<Series> {
  // `startDate` is the gsi1 SORT KEY. An empty string is rejected outright by DynamoDB
  // for a key attribute — but dynalite accepts it, so this can only be caught here, and
  // a client that sent one would 500 mid-way through a multi-group generate having
  // already written the earlier series.
  if (typeof series?.startDate !== 'string' || !series.startDate.trim())
    throw new HttpError(400, 'a series needs a start date');
  // GET /series' response-only fixture keys (a joined result, `syncMapped`) never persist.
  if (series.fixtures !== undefined)
    series.fixtures = stripResponseOnlyFixtureFields(series.fixtures) as unknown[];
  // A POST must never overwrite an existing series. `putSeries` is an unconditional Put
  // and this body is built fresh with `released: false`, `releasedAt: null`, `version: 1`
  // — so a POST landing on a live id would recall a schedule clubs and players have
  // already been sent AND reset the optimistic-concurrency counter. Season-run generation
  // derives deterministic ids (`s-<run>-<stage>-<group>`), so a client working from a
  // stale series cache can pick the create branch for a series that already exists.
  // 409 rather than silent success: the caller refetches and PATCHes instead.
  if (await repo.getSeries(tenant, series.id))
    throw new HttpError(409, 'a series with that id already exists');
  // A schedule binding is optional (legacy series schedule from startDate/endDate), but
  // when present it must name a real calendarId/blockId with a valid cadence — regenerate
  // trusts it blindly, so a dangling reference here would only surface much later as a
  // silent no-op. "Real" means on the season run's calendar snapshot for a run-backed
  // series, else on THIS tenant's config (`seriesScheduleCalendars`). Unlike PATCH, `null`
  // is NOT a special case here — there is no stored binding on a brand-new series for it
  // to clear, so it just 400s through the same "must be an object" guard as any other
  // non-object.
  if (series.schedule !== undefined)
    validateSeriesSchedule(
      series.schedule,
      await seriesScheduleCalendars(tenant, series.seasonRunId, runCalendar),
    );
  // Fixtures are generated client-side and POSTed whole. `officials` is a read-only join
  // (FIXOFFICIALS# items), never stored on the series.
  series.fixtures = stripJoinedOfficials(series.fixtures);
  series.version = 1;
  // A brand-new series is a DRAFT (ADR 0011): release and approval are earned via PATCH,
  // never asserted at create. Force the server-owned state regardless of what the client
  // sent, so a POST can never mint a pre-released or pre-approved series.
  series.released = false;
  series.releasedAt = null;
  series.approved = false;
  series.approvedAt = null;
  // Withholding is chosen at release, never at create — a brand-new series is a draft
  // (ADR 0011). Drop any client-sent values so they can only be set by the release PATCH.
  delete series.withheld;
  delete series.revealedAt;
  await repo.putSeries(tenant, series);
  return series;
}

/** A series PATCH may also carry the `reveal` / `setSide` / `confirmRemoveSynced` ACTION keys — not stored fields. */
type SeriesPatch = Partial<Series> & {
  reveal?: unknown;
  setSide?: unknown;
  /** Action key: the admin confirmed removing fixtures medicoach already holds (orphans them). */
  confirmRemoveSynced?: unknown;
};

app.patch('/series/:id', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const patch = (await c.req.json()) as SeriesPatch;
  const out: SeriesPatchOutcome = {};
  const written = await applySeriesPatch(
    ra.tenant,
    c.req.param('id'),
    patch,
    ra.email ?? 'unknown',
    undefined,
    'admin',
    out,
  );
  // The generic series PATCH reads as what it did (release, approve, a fixtures edit …); the
  // routes that share applySeriesPatch keep their own, more specific action.
  if (out.auditAction) auditSet({ action: out.auditAction });
  // Response-only: fixtures this save added that medicoach can't be sent as creates (they
  // await a carry — the connection console). Absent when there are none / no sync.
  return c.json(
    out.awaitingCarry?.length ? { ...written, medicoachAwaitingCarry: out.awaitingCarry } : written,
  );
});

/** What a series write learned beyond the written series (response-only extras). */
interface SeriesPatchOutcome {
  /** Fixture ids queued as awaiting a medicoach carry (MCAWAIT#) by this write. */
  awaitingCarry?: string[];
  /** The audit action this write reads as (`series.release`, …); set inside a request only. */
  auditAction?: string;
}

/**
 * The whole of `PATCH /series/:id` — version pre-check, approval gate (a fixtures edit on a
 * draft recalls approval), release clash gate, in-season subset clash gate, server-owned
 * `releasedAt`/`withheld`/`revealedAt` — as one function, so the season-stage generate route
 * writes an existing series through the IDENTICAL gates rather than a copy of them. Throws
 * the same `HttpError`s (structured `venue_clash` bodies included) the route answers with.
 *
 * `actor` names who is writing; the series record keeps no per-write audit today, so it is
 * accepted for parity with the other shared write paths and not yet stored. Inside a request
 * the write is recorded on the audit trail (auditSeriesWrite: the series and every fixture it
 * touched; a season-stage generate records the series only).
 */
async function applySeriesPatch(
  tenant: string,
  id: string,
  patch: SeriesPatch,
  _actor: string,
  runCalendar?: RunCalendarOverride,
  /** Who is changing the schedule — stamped + queued for medicoach unless `medicoach`. */
  origin: ScheduleChangeOrigin = 'admin',
  out?: SeriesPatchOutcome,
): Promise<Series> {
  // Response-only (PATCH /series answer); an editor echoing it back never persists it.
  delete (patch as Record<string, unknown>).medicoachAwaitingCarry;
  const current = await repo.getSeries(tenant, id);
  if (!current) throw new HttpError(404, 'series not found');
  // Audit trail: what the caller asked for (the action keys are rewritten below) and the series
  // as stored. A season-stage generate records its series without per-fixture diffs.
  const auditKind = {
    reveal: patch.reveal !== undefined,
    setSide: patch.setSide !== undefined,
    fixtures:
      (patch.fixtures !== undefined || patch.setSide !== undefined) && origin !== 'generate',
  };
  const auditBefore = currentAuditScope()
    ? (safeAudit(() => structuredClone(current)) ?? current)
    : current;
  const audited = (written: Series): Series => {
    const action = auditSeriesWrite(auditBefore, written, auditKind);
    if (out && action) out.auditAction = action;
    return written;
  };
  // A whole-series PATCH echoes GET /series' response-only fixture keys (the joined
  // medicoach result, `syncMapped`, the FIXOFFICIALS# `officials` join); they never belong
  // in the series item (ADR 0016).
  if (patch.fixtures !== undefined)
    patch.fixtures = stripJoinedOfficials(
      stripResponseOnlyFixtureFields(patch.fixtures) as unknown[],
    );
  // Same gsi1-sort-key guard as POST. `updateSeries` rewrites `gsi1sk` from the patched
  // `startDate` on every write, so a blank one here is the identical DynamoDB failure,
  // with the identical property that dynalite won't catch it.
  if (
    patch.startDate !== undefined &&
    (typeof patch.startDate !== 'string' || !patch.startDate.trim())
  )
    throw new HttpError(400, 'a series needs a start date');
  // Same schedule-binding guard as POST — a PATCH can introduce or replace the
  // calendar/block a regenerate reproduces, so it needs the identical check. `null` is
  // the one exception: a PATCH (never POST — there is nothing to clear on a brand-new
  // series) may send it to CLEAR a stored binding, reverting the series to legacy
  // startDate/endDate scheduling. Anything else non-object still 400s via the guard.
  if (patch.schedule === null) {
    // Passed through as-is below; `updateSeries` spreads the patch over `current`, so
    // this null overwrites whatever binding was stored.
  } else if (patch.schedule !== undefined) {
    // Validate against the series as it will be STORED: the patch may carry its own
    // `seasonRunId`, otherwise the stored one decides snapshot-vs-config.
    const seasonRunId = 'seasonRunId' in patch ? patch.seasonRunId : current.seasonRunId;
    validateSeriesSchedule(
      patch.schedule,
      await seriesScheduleCalendars(tenant, seasonRunId, runCalendar),
    );
  }
  // ── Progressive release (ADR 0011) ──
  // `revealedAt` is server-owned audit; never accept it off the wire.
  delete patch.revealedAt;

  // `reveal` is an ACTION key, not a stored field: reveal one or both withheld fields on
  // an already-released series. It is computed entirely from `current` and stripped
  // before the write. A reveal cannot RE-approve or re-run the clash gate (it changes no
  // real data), and carrying `released` alongside it is a client bug, not two intents.
  if (patch.reveal !== undefined) {
    if (patch.released !== undefined)
      throw new HttpError(400, 'reveal cannot be combined with released');
    if (!Array.isArray(patch.reveal) || patch.reveal.length === 0)
      throw new HttpError(400, 'reveal must be a non-empty array of "venue" and/or "time"');
    for (const f of patch.reveal)
      if (f !== 'venue' && f !== 'time')
        throw new HttpError(400, 'reveal entries must be "venue" or "time"');
    if (!current.released) throw new HttpError(409, 'series is not released');
    const withheld = { ...(current.withheld ?? {}) };
    const revealedAt = { ...(current.revealedAt ?? {}) };
    const at = now();
    for (const f of patch.reveal as WithheldField[]) {
      if (!withheld[f]) throw new HttpError(409, `nothing withheld for ${f}`);
      delete withheld[f];
      revealedAt[f] = at;
    }
    // Reveal never bumps releasedAt — the schedule went out at release; this only
    // un-hides a field. Clearing the last withheld key drops the object entirely.
    // Narrow the write to exactly the reveal-owned keys plus the caller's version. Sibling
    // keys riding along on the patch (fixtures, approved, name…) are a client bug, not part
    // of the reveal intent, so they are ignored rather than persisted through this action.
    const revealWithheld = Object.keys(withheld).length ? withheld : undefined;
    // Medicoach sync (ADR 0016): fixtures of a withheld series were held back from medicoach's
    // public match centre. Once nothing is withheld any more, every fixture is re-queued with
    // its real schedule and its EXISTING changedAt (never re-stamped: a medicoach edit made
    // while it was withheld must still win) once the reveal landed.
    const requeue = await requeueRevealedSeries(repo, tenant, {
      ...current,
      withheld: revealWithheld,
    });
    let revealed: Series;
    try {
      revealed = await repo.updateSeries(tenant, id, {
        withheld: revealWithheld,
        revealedAt,
        version: patch.version,
      });
    } catch (err) {
      if (err instanceof VersionConflictError) throw new HttpError(409, 'series changed; refetch');
      throw err;
    }
    await requeue.enqueue();
    return audited(revealed);
  }

  // ── Version pre-check before ANY clash gate ──
  // A stale tab's whole-object PATCH carries every fixture as the tab loaded them; diffed
  // against a newer `current` it would be blamed for "introducing" a clash on a fixture the
  // admin never touched. The correct answer to a stale write is the plain concurrency 409,
  // not a venue-clash 409, so run the version check FIRST. `repo.updateSeries`' conditional
  // Put stays as the final guard against a race between here and the write.
  if (patch.version !== undefined && patch.version !== current.version)
    throw new HttpError(409, 'series changed; refetch');

  // Postponement bookkeeping before either clash gate runs: a postponed fixture moved to a new
  // date gets `originalDate` (and loses an undated postponement's `dateTbc`, so the gates see
  // its new slot); a reinstated one loses both.
  if (Array.isArray(patch.fixtures))
    patch.fixtures = stampRescheduledPostponements(current, patch.fixtures as PostponableFixture[]);

  // The tenant-wide series/clubs/venues lists both clash gates read, loaded at most once and
  // only when a gate actually runs — a draft fixture edit with no release transition pays no
  // list reads, and a release never loads them twice.
  let clashInputs: Promise<[Series[], Club[], Venue[], Record<string, string>]> | undefined;
  const loadClashInputs = () =>
    (clashInputs ??= Promise.all([
      repo.listSeries(tenant),
      repo.listClubs(tenant),
      repo.listVenues(tenant),
      // The tenant's configured ground-name aliases, merged over the code default.
      repo.getTenantConfig(tenant).then(venueAliasesFor),
    ]));

  // ── Knockout "Set team" (ADR 0018) ──
  // `setSide` is an ACTION key: put a real team into one fixture's placeholder side (or revert
  // it), computed entirely from `current`. Sibling keys are ignored, like `reveal`. It is gated
  // on a NEW ground clash for drafts AND released series alike (subset rule): a knockout side
  // usually has no venue, so setting the home team moves the fixture onto that team's ground.
  // A team already playing that day/slot (released series, the postponement check's rule) is
  // refused with `team_busy`. Any placeholder may be set, synced or not: a manual fill owns the
  // side (`slotsManual`, ADR 0022 §7). A revert is refused while the fixture has a stored
  // (non-cleared) result (409 `result_attached`). The narrowed write then runs the rest of this function
  // unchanged (approval recall on a draft, the in-season gate, the medicoach schedule diff).
  if (patch.setSide !== undefined) {
    const op = parseSetSide(patch.setSide);
    if (typeof patch.version !== 'number')
      throw new HttpError(400, 'setSide needs the series version');
    const [allSeries, clubs, venues, aliases] = await loadClashInputs();
    const hasResult =
      op.teamId === null
        ? !!(await repo.getFixtureResult(tenant, id, op.fixtureId).then((r) => r && !r.cleared))
        : false;
    const next = applySetSide(current, op, clubs, { hasResult });
    if (op.teamId !== null) {
      const f = (next.fixtures as Array<{ id?: string; date?: string; time?: string }>).find(
        (x) => x?.id === op.fixtureId,
      );
      const busy = f?.date
        ? findTeamBusy(
            allSeries.filter((s) => s.released === true),
            {
              seriesId: id,
              fixtureId: op.fixtureId,
              [op.side]: op.teamId,
            },
            f.date,
            f.time,
          )[op.side]
        : undefined;
      if (busy) {
        const clubsById = new Map(clubs.map((cl) => [cl.id, cl]));
        const other = allSeries.find((s) => s.id === busy.seriesId);
        const team = resolveTeam({ ...current, ...next } as Series, op.teamId, clubsById).name;
        throw new HttpError(
          409,
          `${team} already plays on ${busy.date}${busy.time ? ' ' + busy.time : ''} (${other?.name ?? busy.seriesId}) — pick another team, or move one of the fixtures`,
          {
            code: 'team_busy',
            teamBusy: [
              {
                side: op.side,
                team,
                date: busy.date,
                with: {
                  seriesId: busy.seriesId,
                  seriesName: other?.name,
                  fixtureId: busy.fixtureId,
                },
              },
            ],
          },
        );
      }
    }
    const refusal = inSeasonClashRefusal(
      current,
      { ...current, ...next, id } as Series,
      allSeries,
      clubs,
      venues,
      aliases,
    );
    if (refusal) throw refusal;
    patch = { ...next, version: patch.version };
  }

  // ── Removing fixtures medicoach already holds ──
  // Smart club owns fixture existence (contract §2 create/delete ops, 2026-10-18): a removed
  // fixture is queued as a delete and medicoach deletes its copy — even one with a recorded
  // result. That is destructive, so on a released, sync-mapped series the write is refused
  // (409 `synced_fixture_removed`) unless the admin explicitly confirmed it; the console offers
  // "Mark cancelled" (keeps the record) as the alternative. Removed fixtures' appointments are
  // cleaned up after the write either way (they would otherwise outlive the fixture, invisibly).
  const confirmRemoveSynced = patch.confirmRemoveSynced === true;
  delete patch.confirmRemoveSynced;
  let removedFixtureIds: string[] = [];
  if (patch.fixtures !== undefined && Array.isArray(patch.fixtures)) {
    const nextIds = new Set(
      (patch.fixtures as Array<{ id?: unknown }>).map((f) => f?.id).filter(Boolean),
    );
    removedFixtureIds = ((current.fixtures ?? []) as Array<{ id?: unknown }>)
      .map((f) => f?.id)
      .filter((fid): fid is string => typeof fid === 'string' && !nextIds.has(fid));
    if (
      removedFixtureIds.length &&
      current.released &&
      origin !== 'medicoach' &&
      !confirmRemoveSynced
    ) {
      const config = await repo.getTenantConfig(tenant);
      if (await seriesMappedForSync(repo, tenant, current, config))
        throw new HttpError(
          409,
          `${removedFixtureIds.length === 1 ? 'This fixture is' : `${removedFixtureIds.length} fixtures are`} already in medicoach. Removing ${removedFixtureIds.length === 1 ? 'it' : 'them'} also deletes the medicoach copy, including any recorded result. Mark it cancelled instead to keep the record — or confirm the removal.`,
          { code: 'synced_fixture_removed', fixtureIds: removedFixtureIds },
        );
    }
  }

  // Every fixture side must resolve: a series team / participant, a placeholder, or a side
  // filled from a stored placeholder (`slots`). Only NEW orphans are refused, so a series that
  // already carries one (old data) stays editable (risk R7).
  if (
    patch.fixtures !== undefined ||
    patch.participants !== undefined ||
    patch.teams !== undefined
  ) {
    // Both sides judged against the team set the write leaves, so a series that had none
    // (nothing to judge) isn't blamed for its old sides once a write adds teams.
    const after = { ...current, ...patch } as Series;
    const before = new Set(orphanSides(current, after));
    const introduced = orphanSides(after).filter((o) => !before.has(o));
    if (introduced.length)
      throw new HttpError(
        400,
        `fixture side(s) not in the series: ${introduced.slice(0, 5).join('; ')}${introduced.length > 5 ? ` … +${introduced.length - 5} more` : ''} — add the team to the series, or use Set team on a knockout placeholder`,
        { code: 'orphan_side', orphans: introduced },
      );
  }

  // Withheld fields are chosen ONLY on the false→true release transition, and only when
  // the patch actually carries a `withheld` key. Gating on the flag value alone would
  // wipe/rewrite it on the FIRST in-season fixture edit — `updateSeries` PATCHes the
  // whole object, `released: true` included — silently revealing everything. Any other
  // patch (including that whole-object edit) drops the key, so the stored value is kept.
  if (patch.released === true && !current.released && 'withheld' in patch)
    patch.withheld = normaliseWithheld(patch.withheld);
  else delete patch.withheld;
  // Recall clears both: a series pulled back to draft carries no withholding to re-apply
  // when it is next released.
  if (patch.released === false) {
    // Setting these to `undefined` deletes the attributes: `repo.updateSeries` spreads the
    // patch and the DocumentClient marshalls with `removeUndefinedValues: true` (repo.ts:94),
    // so an undefined value drops the key rather than storing a null.
    patch.withheld = undefined;
    patch.revealedAt = undefined;
  }

  // Approval gate. Approve/unapprove stamps approvedAt server-side. Editing the
  // fixtures of a DRAFT series recalls any prior approval (must re-approve before
  // release); a live series keeps its state so in-season edits still reach clubs.
  if (typeof patch.approved === 'boolean') {
    patch.approvedAt = patch.approved ? now() : null;
  } else if (patch.fixtures !== undefined && fixturesEditRecallsApproval(current)) {
    patch.approved = false;
    patch.approvedAt = null;
  }
  // A series can only be released once approved (in this patch or already on record).
  if (patch.released === true) {
    const approved = patch.approved ?? current.approved ?? false;
    if (!approved)
      throw new HttpError(400, 'fixtures must be approved before release', {
        code: 'not_approved',
      });
  }
  // Releasing publishes the schedule to clubs — a series carrying a known
  // ground/date/time double-booking must not go out. Checked against EVERY series in
  // the tenant (drafts included: a clash with a draft is still a double-booking the
  // season carries). 409 with the clash list so the console can show exactly what to
  // fix; recalls (released:false) are never blocked.
  //
  // Deliberately NO override flag. Product decision: a known double-booking must never
  // be released, full stop — there is no "release anyway" escape hatch here (contrast
  // the import script's --allow-clashes, which is a build-time authoring aid, not a
  // publish-time gate). This includes series that are themselves about to be
  // superseded: while the 4 old `s-planb-premier-*-t20-top6/-bottom6/top4/bottom4`
  // series still exist as unreleased drafts, their untimed fixtures still occupy whole
  // ground-days and will 409 a release of their replacements. That is correct — they
  // really do clash while both exist. The fix is operational (prune the superseded
  // series, or fix the clashing venues), never to bypass the gate; see the "Ordering
  // consequence" section of docs/runbooks/planb-fixtures-import.md.
  if (patch.released === true && !current.released) {
    const [allSeries, clubs, venues, aliases] = await loadClashInputs();
    const subject = { ...current, ...patch, id } as Series;
    const clashes = findClashes(subject, allSeries, clubs, venues, aliases);
    if (clashes.length) {
      const shown = clashes.slice(0, 3).map(formatClash).join('; ');
      // Keep the message string byte-identical (existing tests assert on it); the structured
      // `clashes`/`code` ride along in `details` so the release dialog can render the same
      // per-fixture panel the in-season gate uses.
      throw new HttpError(
        409,
        `Release blocked — ${clashes.length} venue clash(es): ${shown}${clashes.length > 3 ? ` … +${clashes.length - 3} more` : ''}. Fix the venues (or times), then release.`,
        { clashes, code: 'venue_clash' },
      );
    }
  }
  // ── In-season clash gate ──
  // A live series is edited freely by admins (operators via auto-admin) — that is a designed
  // capability — but a fixtures write to a RELEASED series must never introduce a NEW ground
  // double-booking, which would publish a clash the release gate exists to prevent. Unlike a
  // draft (gated only once, at release), a live series is gated on EVERY fixtures write:
  // regenerate and allocate both land here (a regenerate mints new fixture ids, so on a
  // series that already carries residual clashes it is refused until those are fixed —
  // accepted; regenerating a live schedule is destructive anyway). The rule is a SUBSET test,
  // not "any clash": a series already carrying residual clashes must stay fixable one fixture
  // at a time, so only clashes whose pair-on-ground identity (clashKey, no date/time) is
  // absent from the pre-edit set are refused. Recall (released:false) is never gated.
  // A knockout slot fill (advance: placeholder → team, kept in `slots`, nothing moved) is
  // judged like the medicoach puller's fills: never an introduced clash (ADR 0022 §7). A
  // manual Set team was already gated against the raw `current` in its own block above.
  if (current.released && patch.released !== false && patch.fixtures !== undefined) {
    const [allSeries, clubs, venues, aliases] = await loadClashInputs();
    const subject = { ...current, ...patch, id } as Series;
    const refusal = inSeasonClashRefusal(
      withSlotFillsResolved(current, subject),
      subject,
      allSeries,
      clubs,
      venues,
      aliases,
    );
    if (refusal) throw refusal;
  }
  // releasedAt is server-owned. Stamp it only on the false→true release transition and
  // clear it on recall. A whole-object edit of an already-released series carries
  // `released: true` but must NOT re-stamp the "Released · <date>" clubs already saw — so
  // drop the key and let the stored value stand (same keep-on-edit rule as `withheld`).
  if (patch.released === true && !current.released) patch.releasedAt = now();
  else if (patch.released === false) patch.releasedAt = null;
  else delete patch.releasedAt;
  // Medicoach sync (ADR 0016, Slice 4): a fixture whose schedule this write changes gets
  // `schedule.changedAt = now` in the same write, and its outbox row once the write landed.
  let scheduleSync: Awaited<ReturnType<typeof recordScheduleDiff>> | undefined;
  if (patch.fixtures !== undefined) {
    const after = { ...current, ...patch, id } as Series;
    scheduleSync = await recordScheduleDiff(repo, tenant, current, after, origin);
    patch.fixtures = after.fixtures;
  }
  // A draft's schedule was held back from medicoach (ADR 0016); the release of a series that
  // withholds nothing makes it public, so once this write landed every fixture is queued with
  // its real schedule and its EXISTING changedAt — never re-stamped, so a medicoach edit made
  // while it was a draft still wins. A release WITH withholding stays held until the reveal
  // of the last field (the reveal branch above).
  if (patch.released === true && !current.released) {
    const requeue = await requeueRevealedSeries(repo, tenant, {
      ...current,
      ...patch,
      id,
    } as Series);
    const edits = scheduleSync;
    scheduleSync = {
      refs: edits?.refs ?? [],
      newRefs: edits?.newRefs ?? [],
      enqueue: async () => (await edits?.enqueue(), requeue.enqueue()),
    };
  }
  let written: Series;
  try {
    written = await repo.updateSeries(tenant, id, patch);
  } catch (err) {
    if (err instanceof VersionConflictError) throw new HttpError(409, 'series changed; refetch');
    throw err;
  }
  await scheduleSync?.enqueue();
  if (out && scheduleSync?.newRefs.length) {
    const prefix = `smartclub:${tenant}:fixture:${id}:`;
    out.awaitingCarry = scheduleSync.newRefs.map((r) =>
      r.startsWith(prefix) ? r.slice(prefix.length) : r,
    );
  }
  if (removedFixtureIds.length) {
    // Best effort, after the write landed: a failure here leaves invisible rows, never a
    // wrong schedule, so it must not fail the edit the admin already made.
    await Promise.all([
      repo.deleteFixtureOfficialsFor(tenant, id, removedFixtureIds),
      ...removedFixtureIds.map((fid) => repo.deleteResultConfirmation(tenant, id, fid)),
    ]).catch((err) => console.warn(`[series] cleanup of removed fixtures in ${id} failed`, err));
  }
  return audited(written);
}

/**
 * The in-season clash gate's verdict for one write: `current` is the stored released series,
 * `subject` what it would become. Only clashes whose pair-on-ground identity (`clashKey`) is
 * absent from `current`'s own clash set are refused (the subset rule). Returns the 409 to
 * throw, or undefined when the write is allowed. Shared by `applySeriesPatch` and the stage
 * generate route's dry pass, so the dry pass can never disagree with the gate it predicts.
 */
function inSeasonClashRefusal(
  current: Series,
  subject: Series,
  allSeries: Series[],
  clubs: Club[],
  venues: Venue[],
  aliases: Record<string, string>,
): HttpError | undefined {
  const introduced = introducedClashes(current, subject, allSeries, clubs, venues, aliases);
  if (!introduced.length) return undefined;
  const shown = introduced.slice(0, 3).map(formatClashForHumans).join('; ');
  return new HttpError(
    409,
    `Change blocked — ${introduced.length} venue clash(es): ${shown}${introduced.length > 3 ? ` … +${introduced.length - 3} more` : ''}. Pick another ground or date/time, or move the other fixture, then save again.`,
    { clashes: introduced, code: 'venue_clash' },
  );
}

/**
 * Admin-only clash pre-check for the fixture editor: given candidate fixtures, report which
 * would clash and — crucially — which the save gate would REFUSE. A distinct POST segment, so
 * it never shadows (or is shadowed by) PATCH /series/:id. Pure read: no write, no version
 * check, works on drafts and released series alike.
 *
 * For each candidate the subject is `current` with the same-id fixture replaced (or the
 * candidate appended if new), so `introduced` is computed with the SAME clashKey subset logic
 * the in-season save gate uses — the editor's "will be refused on save" copy can therefore
 * never disagree with the server. Round-tripping to the server rather than a client ledger is
 * deliberate: ground-name normalisation and the venue aliases live only here, and the client
 * ledger is venueId-keyed, so a client copy would drift from the gate.
 *
 * Note: `findClashes` rebuilds the whole-tenant ledger once per candidate (up to 20×) — the
 * subject changes each time. That is fine at today's tenant sizes; revisit if a tenant's
 * fixture count makes 20 rebuilds per pre-check felt.
 */
/** "Sync now" stops draining captain's reports after this long (30 s gateway limit). */
const SYNC_NOW_REPORT_BUDGET_MS = 20_000;

/**
 * Admin "Sync now" (ADR 0016): run the medicoach puller for the caller's tenant right away,
 * instead of waiting for the 15-minute cron. Same code path as the cron; returns the run
 * summary (counts only — never a pulled payload). 409 when the tenant has no sync; 502 when
 * medicoach can't be reached or answers outside the contract (`error` in plain language,
 * `technical` the puller's own text). With the sync secrets unset
 * the run is a dry run (`status: 'dry-run'`, nothing requested).
 */
app.post('/integrations/medicoach/sync-now', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  // Optional `{ from, to }` (the Results posts page's weekend): that window's scorecards are
  // fetched first. Validated like the posts window (real dates, from ≤ to, ≤ 14 days apart).
  // No body (or an empty one) ⇒ the default run.
  const raw = await c.req.text();
  let scorecardPriority: { from: string; to: string } | undefined;
  if (raw.trim()) {
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new HttpError(
        400,
        'The sync request could not be read. Reload the page and try again.',
        {
          code: 'sync-validation',
        },
      );
    }
    const b = (body && typeof body === 'object' ? body : {}) as { from?: unknown; to?: unknown };
    if (b.from !== undefined || b.to !== undefined) {
      try {
        scorecardPriority = parseResultPostsWindow(
          typeof b.from === 'string' ? b.from : undefined,
          typeof b.to === 'string' ? b.to : undefined,
        );
      } catch (err) {
        if (err instanceof HttpError)
          throw new HttpError(400, `The weekend to sync first is not valid. ${err.message}`, {
            code: 'sync-validation',
          });
        throw err;
      }
    }
  }
  try {
    // Outbox first, then the pull, then pending captain's reports — the cron's sequence.
    // Outside the audit scope: this entry records only who triggered the sync; nothing the
    // sync itself writes is attributed to the admin (ADR 0023: syncs are not covered).
    const summary = await runUnaudited(() =>
      runTenantSync(tenant, 'manual', {
        repo,
        url: medicoachSyncUrl(),
        secret: medicoachSyncSecret(),
        // Behind the 30 s gateway limit: the report drain stops after ~20 s; the cron does the rest.
        deadlineMs: Date.now() + SYNC_NOW_REPORT_BUDGET_MS,
        ...(scorecardPriority ? { scorecardPriority } : {}),
      }),
    );
    if (summary.status === 'disabled')
      throw new HttpError(409, 'the medicoach sync is not enabled for this tenant');
    return c.json(summary);
  } catch (err) {
    // The admin reads the plain-language reason; the technical text rides along.
    if (err instanceof MedicoachSyncError)
      throw new HttpError(502, explainSyncError(err.message), {
        code: 'sync_failed',
        technical: err.message,
      });
    throw err;
  }
});

/**
 * Admin "Medicoach sync" page data (ADR 0016): whether the sync is on (and a dry run), the
 * pull cursor, recent SYNCLOG# rows (pull and push), the PENDINGSYNC# outbox (count + rows
 * that failed, with their last error) and the SYNCCONFLICT# inbox. Counts, fixture refs and
 * schedules only — no player data lives in any of these rows.
 */
app.get('/integrations/medicoach/status', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const config = await repo.getTenantConfig(tenant);
  const enabled = hasFeature(config, 'medicoachSync');
  if (!enabled) return c.json({ enabled: false });
  const playersOn = playerSyncEnabled(config);
  const [cursor, logs, pending, conflicts, markers, health, playerRows, playerReviews, optedOut] =
    await Promise.all([
      repo.getSyncCursorRow(tenant),
      repo.listSyncLogs(tenant, 20),
      repo.listPendingSync(tenant),
      repo.listSyncConflicts(tenant),
      repo.listReportOpenMarkers(tenant),
      repo.getSyncHealth(tenant),
      playersOn ? repo.listPendingPlayerSync(tenant) : Promise.resolve([]),
      playersOn ? repo.listPlayerReviews(tenant) : Promise.resolve([]),
      playersOn ? repo.listPlayerSyncOptOuts(tenant) : Promise.resolve(new Set<string>()),
    ]);
  return c.json({
    enabled: true,
    dryRun: medicoachSyncDryRun(),
    cursor,
    // When the sync last worked / last failed; `lastErrorText` is the failure in plain
    // language (the technical `lastError` stays for the page's "Details").
    health: health
      ? {
          ...health,
          ...(health.lastError ? { lastErrorText: explainSyncError(health.lastError) } : {}),
        }
      : null,
    // Rows written before SYNCLOG carried `message` are explained here.
    logs: logs.map((l) =>
      l.error && !l.message ? { ...l, message: explainSyncError(l.error) } : l,
    ),
    outbox: {
      count: pending.length,
      // Rows kept back because their series is a draft or still withholds venue/time
      // (ADR 0011): they go out when the series is released/revealed, never before.
      held: pending
        .filter((p) => p.heldUntilReveal)
        .sort((a, b) => a.enqueuedAt.localeCompare(b.enqueuedAt))
        .map((p) => ({
          ref: p.ref,
          seriesId: p.seriesId,
          fixtureId: p.fixtureId,
          enqueuedAt: p.enqueuedAt,
          proposed: describeSchedule(p.schedule),
        })),
      failures: pending
        .filter((p) => p.attempts > 0 && !p.heldUntilReveal)
        .sort((a, b) => a.enqueuedAt.localeCompare(b.enqueuedAt))
        .map((p) => ({
          ref: p.ref,
          seriesId: p.seriesId,
          fixtureId: p.fixtureId,
          attempts: p.attempts,
          // Still retried every run; flagged so the page offers Retry and Drop.
          stuck: p.attempts >= STUCK_ATTEMPTS,
          lastError: p.lastError ?? null,
          lastErrorText: explainSyncError(p.lastError),
          lastAttemptAt: p.lastAttemptAt ?? null,
          enqueuedAt: p.enqueuedAt,
          proposed: describeSchedule(p.schedule),
        })),
    },
    conflicts: conflicts
      .sort((a, b) => b.detectedAt.localeCompare(a.detectedAt))
      .map((x) => conflictView(x)),
    // The player sync (ADR 0019): counts only — outbox rows hold natural keys, never shown.
    players: playersOn
      ? playerSyncStatus(playerRows, playerReviews.length, optedOut.size)
      : { enabled: false },
    // What needs an admin, at a glance (the nav badge + the page header read this).
    attention: {
      conflicts: conflicts.length,
      playerReviews: playerReviews.length,
      // Waiting for a team only; rows parked for an operator (§10 / §11.2) are counted apart.
      playersParked: playerRows.filter((r) => r.parked && !isPlayerRowBlocked(r)).length,
      playersBlocked: playerRows.filter(isPlayerRowBlocked).length,
      total: conflicts.length + playerReviews.length + playerRows.filter((r) => r.parked).length,
    },
    pendingReports: markers.length,
    // Report notices that reached nobody (every channel failed) and are waiting on a retry.
    noticesFailed: markers.filter((m) => m.lastError?.startsWith(NOTICE_FAILED_ERROR)).length,
  });
});

/**
 * Admin "Match monitor" (Medicoach sync): one SAST day's fixtures (released series) joined to
 * their live-scoring state in medicoach: first ball, score and overs, last scoring input,
 * innings times, end, long gaps between balls, undo count, and each player checked against the
 * club rosters (status + name only; refs never leave the server). Read-through (the page
 * polls); nothing is stored. `date` defaults to today in SAST. A medicoach failure still
 * answers 200 with the fixtures, `reachable: false` and the reason in plain language.
 */
app.get('/integrations/medicoach/live', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const config = await repo.getTenantConfig(tenant);
  if (!hasFeature(config, 'medicoachSync'))
    throw new HttpError(409, 'the medicoach sync is not enabled for this tenant');
  const date = c.req.query('date') ?? tenantDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`)))
    throw new HttpError(400, 'date must be YYYY-MM-DD');
  const [series, clubs, awaiting] = await Promise.all([
    repo.listSeries(tenant),
    repo.listClubs(tenant),
    repo.listMcAwait(tenant),
  ]);
  return c.json(
    await buildMatchMonitor(
      tenant,
      date,
      { series, clubs, awaitingRefs: new Set(awaiting.flatMap((a) => a.refs)) },
      {
        url: medicoachSyncUrl(),
        secret: medicoachSyncSecret(),
        // Player names are served: through the one canary-safe roster read.
        listPlayers: async (t: string, clubId: string) =>
          rosterForCaller('match-monitor', await repo.listPlayers(t, clubId), {
            tenant: t,
            actor: c.get('auth')?.sub,
          }),
        getResult: (seriesId, fixtureId) => repo.getFixtureResult(tenant, seriesId, fixtureId),
        recordHealth: (patch) => recordLiveHealth(repo, tenant, patch),
      },
    ),
  );
});

/** A conflict as the inbox shows it: the stored row plus readable proposed text, and the
 * proposal in the same parts as `current` so the two read side by side. */
function conflictView(x: SyncConflict) {
  return {
    ...x,
    proposedText: describeSchedule(x.proposed),
    proposedParts: scheduleParts(x.proposed),
  };
}

app.get('/integrations/medicoach/conflicts', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const conflicts = await repo.listSyncConflicts(tenant);
  return c.json(
    conflicts.sort((a, b) => b.detectedAt.localeCompare(a.detectedAt)).map(conflictView),
  );
});

/**
 * Audit trail for an admin's Match Centre console decision on one held item (a schedule
 * conflict or an outbox row): the fixture it is about, with what was decided (`conflict` /
 * `outbox` → applied, discarded, unchanged, retried, dropped) and the item's ref. An applied
 * conflict also carries the fixture's own change (recorded by `applySeriesPatch`).
 */
function auditMedicoachDecision(
  item: { seriesId: string; fixtureId: string },
  kind: 'conflict' | 'outbox',
  ref: string,
  decision: string,
): void {
  safeAudit(() => {
    const id = `${item.seriesId}#${item.fixtureId}`;
    // An applied conflict's fixture is already a target (its `update`): keep that op.
    const existing = currentAuditScope()?.targets.find((t) => t.type === 'fixture' && t.id === id);
    auditTarget({
      type: 'fixture',
      id,
      op: existing?.op ?? (kind === 'conflict' ? 'medicoach-conflict' : 'medicoach-outbox'),
      changes: [
        { field: `medicoach.${kind}`, to: decision },
        { field: `medicoach.${kind}Ref`, to: ref },
      ],
    });
  });
}

/** The `ref` of a conflict action body (refs carry `:`, so they ride in the body). */
async function conflictRefOf(c: Context<HonoEnv>): Promise<string> {
  const body = await c.req.json<{ ref?: unknown }>().catch(() => ({}) as { ref?: unknown });
  if (typeof body?.ref !== 'string' || !body.ref) throw new HttpError(400, 'ref is required');
  return body.ref;
}

/**
 * Apply a held medicoach schedule change as an ADMIN EDIT: the proposal is written through
 * `applySeriesPatch`, so the clash gate runs again (409 `venue_clash` when it still clashes),
 * a draft's approval is recalled, and the change is stamped + queued back to medicoach like
 * any admin edit (medicoach answers `unchanged`). A venue that still doesn't resolve is 409
 * `venue_unresolved`. The conflict row is deleted once applied.
 */
app.post('/integrations/medicoach/conflicts/apply', async (c) => {
  const { tenant, email } = c.get('requestAuth')!;
  const ref = await conflictRefOf(c);
  const conflict = await repo.getSyncConflict(tenant, ref);
  if (!conflict) throw new HttpError(404, 'conflict not found');
  const [config, venues] = await Promise.all([
    repo.getTenantConfig(tenant),
    repo.listVenues(tenant),
  ]);
  for (let attempt = 0; attempt < 3; attempt++) {
    const series = await repo.getSeries(tenant, conflict.seriesId);
    const fixtures = (series?.fixtures as ScheduleFixture[] | undefined) ?? [];
    const i = fixtures.findIndex((f) => f?.id === conflict.fixtureId);
    if (!series || i < 0)
      throw new HttpError(404, 'that fixture no longer exists; discard the conflict');
    const built = buildInboundFixture(
      series,
      fixtures[i],
      conflict.proposed,
      venues,
      venueAliasesFor(config),
    );
    if (!built.ok)
      throw new HttpError(409, built.detail.join('; '), {
        code: 'venue_unresolved',
        detail: built.detail,
      });
    if (!built.changed.length) {
      await repo.deleteSyncConflict(tenant, ref);
      auditMedicoachDecision(conflict, 'conflict', ref, 'unchanged');
      return c.json({ status: 'unchanged' });
    }
    const next = fixtures.map((f, j) => (j === i ? built.fixture : f));
    try {
      const written = await applySeriesPatch(
        tenant,
        series.id,
        { fixtures: next, version: series.version },
        email ?? 'unknown',
      );
      await repo.deleteSyncConflict(tenant, ref);
      auditMedicoachDecision(conflict, 'conflict', ref, 'applied');
      return c.json({ status: 'applied', series: written });
    } catch (err) {
      // A concurrent edit: re-read and rebuild. Anything structured (a clash) is the answer.
      if (err instanceof HttpError && err.status === 409 && !err.details) continue;
      throw err;
    }
  }
  throw new HttpError(409, 'series changed; refetch');
});

/**
 * Discard a held change: smart club's schedule stands. The fixture's `schedule.changedAt` is
 * re-stamped and its current schedule queued for medicoach, so medicoach takes smart club's
 * version on the next push and the discarded proposal (now older) can never be re-applied.
 */
app.post('/integrations/medicoach/conflicts/discard', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const ref = await conflictRefOf(c);
  const conflict = await repo.getSyncConflict(tenant, ref);
  if (!conflict) throw new HttpError(404, 'conflict not found');
  const config = await repo.getTenantConfig(tenant);
  for (let attempt = 0; attempt < 3; attempt++) {
    const series = await repo.getSeries(tenant, conflict.seriesId);
    const fixtures = (series?.fixtures as ScheduleFixture[] | undefined) ?? [];
    const i = fixtures.findIndex((f) => f?.id === conflict.fixtureId);
    if (!series || i < 0) break;
    const at = now();
    const stamped: ScheduleFixture = {
      ...fixtures[i],
      schedule: { ...(fixtures[i].schedule ?? {}), changedAt: at },
    };
    try {
      await repo.updateSeries(tenant, series.id, {
        fixtures: fixtures.map((f, j) => (j === i ? stamped : f)),
        version: series.version,
      });
    } catch (err) {
      if (err instanceof VersionConflictError) continue;
      throw err;
    }
    if (await seriesMappedForSync(repo, tenant, series, config))
      await repo.putPendingSync(tenant, {
        ref,
        seriesId: series.id,
        fixtureId: conflict.fixtureId,
        schedule: fixtureSchedule(series, stamped, at),
        origin: 'admin',
        enqueuedAt: at,
        attempts: 0,
        ...(seriesHoldsSchedule(series) ? { heldUntilReveal: true } : {}),
      });
    break;
  }
  await repo.deleteSyncConflict(tenant, ref);
  auditMedicoachDecision(conflict, 'conflict', ref, 'discarded');
  return c.json({ status: 'discarded' });
});

/** The `ref` and live row of an outbox action body (404 when nothing is queued for it). */
async function outboxRowOf(c: Context<HonoEnv>, tenant: string) {
  const ref = await conflictRefOf(c);
  const row = (await repo.listPendingSync(tenant)).find((p) => p.ref === ref);
  if (!row) throw new HttpError(404, 'nothing is waiting to be sent for that fixture');
  return row;
}

/**
 * Retry an outbox row now (the admin page offers it on a stuck row, STUCK_ATTEMPTS+ failed
 * pushes): its attempt count restarts and the tenant's outbox is flushed right away — the
 * same flush the cron runs. Answers what became of THIS row: `sent` (medicoach answered a
 * success status), `failed` (with the new error, technical + plain), `held` (its series is a
 * draft or withholds venue/time) or `dry-run` (the sync secrets are unset).
 */
app.post('/integrations/medicoach/outbox/retry', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const row = await outboxRowOf(c, tenant);
  await repo.resetPendingSyncAttempts(tenant, row.ref, row.schedule.changedAt);
  auditMedicoachDecision(row, 'outbox', row.ref, 'retried');
  const flushed = await flushScheduleOutbox(tenant, 'manual', {
    repo,
    url: medicoachSyncUrl(),
    secret: medicoachSyncSecret(),
  });
  const after = (await repo.listPendingSync(tenant)).find((p) => p.ref === row.ref);
  if (!after) return c.json({ status: 'sent' });
  if (after.heldUntilReveal) return c.json({ status: 'held' });
  if (flushed.status === 'dry-run') return c.json({ status: 'dry-run' });
  if (after.schedule.changedAt !== row.schedule.changedAt || !after.attempts)
    return c.json({ status: 'queued' });
  return c.json({
    status: 'failed',
    attempts: after.attempts,
    lastError: after.lastError ?? null,
    lastErrorText: explainSyncError(after.lastError),
  });
});

/**
 * Drop an outbox row: this smart-club schedule change is never sent, and medicoach keeps its
 * own version until the fixture is next edited here. Only the snapshot the admin was shown is
 * dropped — an edit queued meanwhile replaced the row and still goes out (409).
 */
app.post('/integrations/medicoach/outbox/drop', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const row = await outboxRowOf(c, tenant);
  if (!(await repo.deletePendingSyncIfUnchanged(tenant, row.ref, row.schedule.changedAt)))
    throw new HttpError(409, 'a newer change for that fixture was queued meanwhile; refresh');
  auditMedicoachDecision(row, 'outbox', row.ref, 'dropped');
  return c.json({ status: 'dropped' });
});

/**
 * The admin page's Players panel numbers (ADR 0019): rows waiting, parked (medicoach lacks a
 * team — the refs it named, which carry no personal data, tell the operator what to top up),
 * stuck (STUCK_ATTEMPTS+ failed pushes, still retried) and reviews waiting on an admin.
 */
function playerSyncStatus(rows: PendingPlayerSync[], reviews: number, optedOut: number) {
  // Parked for an operator (contract §10 sync key, §11.2 ref alias): never resent by itself.
  const isBlocked = isPlayerRowBlocked;
  const blocked = rows.filter(isBlocked);
  const parked = rows.filter((r) => r.parked && !isBlocked(r));
  const live = rows.filter((r) => !r.parked);
  const blockedError = [...blocked].sort((a, b) =>
    String(b.lastAttemptAt ?? '').localeCompare(String(a.lastAttemptAt ?? '')),
  )[0]?.lastError;
  const stuck = live.filter((r) => r.attempts >= STUCK_ATTEMPTS);
  // Re-queued by an admin (retry / review resolution) and not sent yet.
  const queued = live.filter((r) => !!r.requeuedAt);
  const lastError = [...stuck].sort((a, b) =>
    String(b.lastAttemptAt ?? '').localeCompare(String(a.lastAttemptAt ?? '')),
  )[0]?.lastError;
  return {
    enabled: true,
    pending: live.length,
    queued: queued.length,
    parked: parked.length,
    stuck: stuck.length,
    reviews,
    // People never sent to medicoach (e.g. deleted their Match Centre account) — a count only.
    optedOut,
    missingTeamRefs: [...new Set(parked.flatMap((r) => r.missingTeamRefs ?? []))].sort(),
    ...(lastError ? { lastError, lastErrorText: explainSyncError(lastError) } : {}),
    blocked: blocked.length,
    ...(blockedError ? { blockedError, blockedErrorText: explainSyncError(blockedError) } : {}),
  };
}

async function requirePlayerSync(tenant: string): Promise<TenantConfig> {
  const config = await repo.getTenantConfig(tenant);
  if (!config || !playerSyncEnabled(config))
    throw new HttpError(409, 'the medicoach player sync is not enabled for this tenant');
  return config;
}

/**
 * Retry parked and/or stuck player rows (ADR 0019): their attempt count restarts and parked
 * rows are un-parked, so the next sync run (or "Sync now") sends them again — after a bundle
 * top-up added the missing teams, say. Body `{ scope?: 'parked' | 'stuck' | 'all' }`.
 */
app.post('/integrations/medicoach/players/retry', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  await requirePlayerSync(tenant);
  const body = await c.req.json<{ scope?: unknown }>().catch(() => ({}) as { scope?: unknown });
  const scope = body?.scope ?? 'all';
  if (scope !== 'parked' && scope !== 'stuck' && scope !== 'all')
    throw new HttpError(400, 'scope must be parked, stuck or all');
  let requeued = 0;
  for (const r of await repo.listPendingPlayerSync(tenant)) {
    // A §11.2 alias refusal: own-row has its own admin action (send with the v2 ref only; a
    // dual-write resend is only refused again), so Retry skips it. A conflict (or a refusal with
    // no known reason), once a medicoach operator repointed or deleted the alias, and a
    // ref-not-v1, once the Smart Club fix is out, are released by this Retry and resent in
    // dual-write form (the v1 ref as `ref`, `refV2`), whatever the acknowledgement says.
    const aliasHeld = r.parked === true && r.parkedReason === 'ref-alias-refused';
    if (aliasHeld && refAliasRefusedReason(r.lastError) === 'own-row') continue;
    const stuck = !r.parked && r.attempts >= STUCK_ATTEMPTS;
    if (scope === 'parked' && !r.parked) continue;
    if (scope === 'stuck' && !stuck) continue;
    if (scope === 'all' && !r.parked && !stuck) continue;
    if (await repo.retryPendingPlayerSync(tenant, r.naturalKey, { dualWrite: aliasHeld }))
      requeued++;
  }
  // Counts only: which people were re-queued is not named (bulk, operational).
  auditSet({ counts: { requeued } });
  return c.json({ requeued });
});

/**
 * The people whose ref alias medicoach refused (contract §11.2), one row each, for the admin
 * page: `own-row` may be sent with the v2 ref only (POST …/send-v2-only); `conflict` (and a
 * refusal with no known reason) needs a medicoach operator first, and `ref-not-v1` a Smart Club
 * fix; then the bulk Retry resends either, dual-write. Personal data (names): admins only, like
 * the rest of /integrations. The natural key is the person's handle for the action, as on the
 * review routes.
 */
app.get('/integrations/medicoach/players/alias-refused', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  await requirePlayerSync(tenant);
  const rows = (await repo.listPendingPlayerSync(tenant)).filter(
    (r) => r.parked && r.parkedReason === 'ref-alias-refused',
  );
  const load = rowLoader(repo, tenant);
  const clubs = rows.length ? await repo.listClubs(tenant) : [];
  const out = await Promise.all(
    rows.map(async (r) => {
      const row = await load(r.naturalKey, null);
      const reason = refAliasRefusedReason(r.lastError) ?? 'conflict';
      return {
        naturalKey: r.naturalKey,
        name: row ? `${row.firstName} ${row.lastName}`.trim() : null,
        club: clubs.find((cl) => cl.id === row?.clubId)?.name ?? null,
        op: r.op === 'erase' || r.eraseFirst ? 'erase' : 'change',
        reason,
        canSendV2Only: reason === 'own-row',
        parkedAt: r.parkedAt ?? null,
        // A newer change arrived while held; it goes out once the row is released.
        newerChangeWaiting: !!r.changedWhileParkedAt,
      };
    }),
  );
  safeAudit(() => auditSet({ counts: { people: out.length } }));
  return c.json(out.sort((a, b) => String(b.parkedAt).localeCompare(String(a.parkedAt))));
});

/**
 * "Send with v2 ref only" (contract §11.2 `own-row`): medicoach refused this person's alias
 * because their v2 ref has its own medicoach mapping, and the contract's answer is to send the v2
 * ref as `ref`, with no `refV2`, for every op of that person. This marks the person (who, when,
 * the v2 key) and un-parks the row, then sends it at once like a review resolution (a failure
 * leaves it queued for the cron). Refused for any other row: never automatic, never for a
 * `conflict` (the v2 ref is ANOTHER person's alias: a v2-only send would reach them) or
 * `ref-not-v1`. Loud: audit + Sentry warning (tenant and a count only).
 */
app.post('/integrations/medicoach/players/:nk/send-v2-only', async (c) => {
  const auth = c.get('requestAuth')!;
  const { tenant } = auth;
  const config = await requirePlayerSync(tenant);
  const nk = c.req.param('nk');
  const row = await repo.getPendingPlayerSync(tenant, nk);
  if (!row) throw new HttpError(404, 'no queued change for this player');
  const reason =
    row.parked && row.parkedReason === 'ref-alias-refused'
      ? refAliasRefusedReason(row.lastError)
      : null;
  if (reason !== 'own-row')
    throw new HttpError(
      409,
      reason
        ? `medicoach refused this player's ref alias (${reason}): a medicoach operator must ` +
            'look at it; it cannot be sent with the v2 ref only'
        : 'only a player medicoach refused with own-row can be sent with the v2 ref only',
    );
  // The key medicoach refused (stored at park time), else the person's key now (rows parked
  // before the key was stored).
  let key: string | null =
    row.refusedRefV2Key && SYNC_REF_V2_KEY_PATTERN.test(row.refusedRefV2Key)
      ? row.refusedRefV2Key
      : row.syncRefV2Key && SYNC_REF_V2_KEY_PATTERN.test(row.syncRefV2Key)
        ? row.syncRefV2Key
        : null;
  if (!key) {
    const person = await rowLoader(repo, tenant)(nk, null);
    key = person ? personSyncRefV2Key([person], syncRefPepper()) : null;
  }
  if (!key) throw new HttpError(409, "this player's v2 ref cannot be worked out here");
  const at = now();
  await repo.putPlayerSyncV2OnlyMark(tenant, {
    naturalKey: nk,
    syncRefV2Key: key,
    by: auth.email,
    at,
  });
  await repo.retryPendingPlayerSync(tenant, nk);
  auditTarget({
    type: 'player',
    id: nk,
    op: 'resolve',
    changes: [{ field: 'medicoach.refMode', from: 'dual-write', to: 'v2-only' }],
  });
  reportV2OnlyByAdmin(tenant);
  const delivered = await deliverResolvedPlayers(tenant, config, [nk]);
  auditSet({
    counts: { sent: delivered.sent, queued: delivered.queued, review: delivered.review },
  });
  return c.json(delivered);
});

/** A review as the page shows it. The other person's natural key never leaves the server. */
function playerReviewView<R extends PlayerSyncReview>(r: R) {
  return {
    ...r,
    candidates: r.candidates.map(({ naturalKey: _nk, ...rest }) => rest),
  };
}

/**
 * Player pushes held for an admin (ADR 0019): medicoach's `needs-review` (uncertain match —
 * pick a candidate or create) and smart club's own possible duplicates (same name + dob under
 * another ID). Personal data — admins only, like the rest of /integrations.
 */
app.get('/integrations/medicoach/player-reviews', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const reviews = await repo.listPlayerReviews(tenant);
  // Detail for the side-by-side card (last 4 of the ID, checksum, registered date, …) is read
  // from the registration rows now — targeted point reads, never a scan (player-review-detail).
  const load = rowLoader(repo, tenant);
  const enriched = await Promise.all(
    reviews
      .sort((a, b) => b.detectedAt.localeCompare(a.detectedAt))
      .map((r) => enrichPlayerReview(r, load)),
  );
  return c.json(enriched.map(playerReviewView));
});

/**
 * The people opted out of the player sync (ADR 0019) — who, why, by whom, when — so the
 * "not sent at their request" count can be opened. Personal data: admins only, like the rest
 * of /integrations. Opting back in stays a CLI step (player-sync-opt-out --remove).
 */
app.get('/integrations/medicoach/player-opt-outs', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const optOuts = await repo.listPlayerSyncOptOutRecords(tenant);
  const load = rowLoader(repo, tenant);
  const clubs = optOuts.length ? await repo.listClubs(tenant) : [];
  const clubName = (id: string | undefined) => clubs.find((cl) => cl.id === id)?.name ?? null;
  const out = await Promise.all(
    optOuts.map(async (o) => {
      const row = await load(o.naturalKey, null);
      return {
        name: row ? `${row.firstName} ${row.lastName}`.trim() : null,
        club: clubName(row?.clubId),
        reason: o.reason,
        note: o.note ?? null,
        by: o.by,
        at: o.at,
      };
    }),
  );
  return c.json(out.sort((a, b) => b.at.localeCompare(a.at)));
});

/**
 * Send the people an admin just resolved RIGHT AWAY (ADR 0019) through the normal flush,
 * restricted to their rows — the admin sees the outcome instead of waiting for the cron. A
 * dry run, a medicoach failure or a parked team leaves the row queued for the cron's retry
 * (never an error to the admin). Answers per the whole set:
 *  - `sent`: medicoach accepted every one (rows gone, no new review);
 *  - `review`: medicoach (or the duplicate guard) needs another decision for one of them;
 *  - `queued`: at least one is still waiting — it goes out on the next sync.
 */
async function deliverResolvedPlayers(
  tenant: string,
  config: TenantConfig,
  naturalKeys: string[],
): Promise<{ status: 'sent' | 'queued' | 'review'; sent: number; queued: number; review: number }> {
  try {
    await flushPlayerOutbox(tenant, 'manual', {
      repo,
      url: medicoachSyncUrl(),
      secret: medicoachSyncSecret(),
      config,
      only: naturalKeys,
      // Interactive: a short timeout so a slow medicoach degrades to `queued`, never a 504.
      timeoutMs: medicoachResolveTimeoutMs(INTERACTIVE_PUSH_TIMEOUT_MS),
    });
  } catch (err) {
    console.warn(
      `[medicoach-sync] ${tenant}: immediate player send failed — ${err instanceof Error ? err.name : 'error'}; left for the next sync`,
    );
  }
  let sent = 0;
  let queued = 0;
  let review = 0;
  for (const nk of naturalKeys) {
    if (await repo.getPendingPlayerSync(tenant, nk)) queued++;
    else if (await repo.getPlayerReview(tenant, nk)) review++;
    else sent++;
  }
  const status = queued ? 'queued' : review ? 'review' : 'sent';
  return { status, sent, queued, review };
}

/**
 * Resolve a held player (ADR 0019). Actions:
 *  - `link` `{ medicoachPlayerId }` — one of the review's medicoach candidates: the next push
 *    binds this person to that player;
 *  - `create` `{ acknowledgedCandidates }` — every candidate shown, explicitly: medicoach
 *    creates a new player (and refuses if new exact candidates appeared since);
 *  - `distinct` — a possible duplicate: these ARE different people; never flagged again for
 *    those pairs, and both are pushed;
 *  - `dismiss` — drop the review and the queued change, push nothing (until the next change).
 * The review row (medicoach candidates' personal data) is deleted in every case.
 */
app.post('/integrations/medicoach/player-reviews/:nk/resolve', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const nk = c.req.param('nk');
  const review = await repo.getPlayerReview(tenant, nk);
  if (!review) throw new HttpError(404, 'review not found');
  const body = await c.req
    .json<{ action?: unknown; medicoachPlayerId?: unknown; acknowledgedCandidates?: unknown }>()
    .catch(() => ({}) as Record<string, unknown>);
  const action = body?.action;
  const at = now();
  // Audit trail: the review's reason → what the admin chose, on the player (natural key).
  const audited = (decision: string, extra: AuditChange[] = []) =>
    auditTarget({
      type: 'player',
      id: nk,
      op: 'resolve',
      changes: [{ field: 'medicoach.review', from: review.reason, to: decision }, ...extra],
    });
  if (action === 'dismiss') {
    await repo.deletePlayerReview(tenant, nk);
    await repo.deletePendingPlayerSync(tenant, nk);
    audited('dismiss');
    return c.json({ status: 'dismissed' });
  }
  const config = await requirePlayerSync(tenant);
  if (action === 'link' || action === 'create') {
    if (review.reason !== 'medicoach-needs-review')
      throw new HttpError(400, `${action} answers a medicoach review; use distinct or dismiss`);
    const ids = review.candidates.map((x) => x.playerId).filter((x): x is string => !!x);
    if (action === 'link') {
      const playerId = body.medicoachPlayerId;
      if (typeof playerId !== 'string' || !ids.includes(playerId))
        throw new HttpError(400, 'medicoachPlayerId must be one of the review candidates');
      await repo.putPendingPlayerSync(tenant, nk, at, {
        resolution: { action: 'link', playerId },
      });
    } else {
      const acked = body.acknowledgedCandidates;
      if (
        !Array.isArray(acked) ||
        !acked.every((x) => typeof x === 'string') ||
        !ids.every((id) => acked.includes(id))
      )
        throw new HttpError(400, 'acknowledgedCandidates must list every candidate shown');
      await repo.putPendingPlayerSync(tenant, nk, at, {
        resolution: { action: 'create', acknowledgedCandidates: ids },
      });
    }
    await repo.deletePlayerReview(tenant, nk);
    audited(
      action,
      action === 'link'
        ? [{ field: 'medicoach.playerId', to: String(body.medicoachPlayerId) }]
        : [{ field: 'medicoach.candidatesAcknowledged', to: ids.length }],
    );
    const delivered = await deliverResolvedPlayers(tenant, config, [nk]);
    auditSet({
      counts: { sent: delivered.sent, queued: delivered.queued, review: delivered.review },
    });
    return c.json(delivered);
  }
  if (action === 'distinct') {
    if (review.reason !== 'smartclub-possible-duplicate')
      throw new HttpError(400, 'distinct answers a possible-duplicate review');
    const others = review.candidates.map((x) => x.naturalKey).filter((x): x is string => !!x);
    for (const other of others) await repo.putPlayerDistinct(tenant, nk, other);
    await repo.deletePlayerReview(tenant, nk);
    // The other side's review is settled too when every one of ITS candidates is now distinct.
    const distinct = await repo.listPlayerDistinctPairs(tenant);
    for (const other of others) {
      const theirs = await repo.getPlayerReview(tenant, other);
      if (
        theirs?.reason === 'smartclub-possible-duplicate' &&
        theirs.candidates.every(
          (x) => !x.naturalKey || distinct.has([other, x.naturalKey].sort().join('#')),
        )
      )
        await repo.deletePlayerReview(tenant, other);
    }
    for (const x of [nk, ...others])
      await repo.putPendingPlayerSync(tenant, x, at, { requeued: true });
    audited('distinct');
    // The other people in the pair, by natural key (erasure finds them); no names.
    for (const other of others) auditMention({ type: 'player', id: other });
    const delivered = await deliverResolvedPlayers(tenant, config, [nk, ...others]);
    auditSet({
      counts: { sent: delivered.sent, queued: delivered.queued, review: delivered.review },
    });
    return c.json(delivered);
  }
  throw new HttpError(400, 'action must be link, create, distinct or dismiss');
});

app.post('/series/:id/clash-check', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const id = c.req.param('id');
  const body = (await c.req.json()) as { candidates?: unknown };
  const candidates = body.candidates;
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 20)
    throw new HttpError(400, 'candidates must be an array of 1–20 fixtures');
  // Type every field the ledger reads, not just the id: an unchecked `venueOverride: 123`
  // (or any non-string here) reaches `normaliseName`/`resolveSide` and TypeErrors into a 500
  // where the caller deserves the 400 that names the offending field. Strings (or
  // undefined/null) for the text fields; a number (or undefined/null) for `round`.
  const STRING_FIELDS = [
    'date',
    'time',
    'venueOverride',
    'venueName',
    'home',
    'away',
    'status',
  ] as const;
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object' || typeof (cand as { id?: unknown }).id !== 'string')
      throw new HttpError(400, 'each candidate must be an object with a string id');
    const rec = cand as Record<string, unknown>;
    for (const field of STRING_FIELDS)
      if (rec[field] != null && typeof rec[field] !== 'string')
        throw new HttpError(400, `candidate ${field} must be a string`);
    if (rec.round != null && typeof rec.round !== 'number')
      throw new HttpError(400, 'candidate round must be a number');
  }
  const current = await repo.getSeries(tenant, id);
  if (!current) throw new HttpError(404, 'series not found');
  const [allSeries, clubs, venues, aliases] = await Promise.all([
    repo.listSeries(tenant),
    repo.listClubs(tenant),
    repo.listVenues(tenant),
    repo.getTenantConfig(tenant).then(venueAliasesFor),
  ]);
  const before = new Set(
    findClashes(current, allSeries, clubs, venues, aliases).map((cl) => clashKey(cl, aliases)),
  );
  const fixtures = (current.fixtures ?? []) as Array<{ id?: string }>;
  const results = (candidates as Array<{ id: string }>).map((cand) => {
    const replaced = fixtures.some((f) => f.id === cand.id)
      ? fixtures.map((f) => (f.id === cand.id ? cand : f))
      : [...fixtures, cand];
    const subject = { ...current, fixtures: replaced, id } as Series;
    // Only clashes the candidate itself is party to — as the subject fixture, or (when the
    // ledger booked it first) as the same-series partner another fixture now clashes into.
    // Editing one fixture changes only clashes involving it, so this set equals what the
    // whole-series save gate would compute for this candidate.
    const clashes = findClashes(subject, allSeries, clubs, venues, aliases).filter(
      (cl) =>
        cl.fixtureId === cand.id || (cl.with.seriesId === id && cl.with.fixtureId === cand.id),
    );
    const introduced = clashes.filter((cl) => !before.has(clashKey(cl, aliases)));
    return { clashes, introduced };
  });
  return c.json({ results });
});

// ───────────────────────── Fixture postponements (ADR 0015) ─────────────────────────
//
// A chair asks to move a released fixture; the clubs negotiate by counter-proposal; the agreed
// date auto-applies to the fixture through `applySeriesPatch` (the same version + in-season clash
// gates an admin edit passes). The union admin may override with a final date/time/venue at any
// point — even after a chair agreement applied — and the chairs acknowledge it.

const POSTPONEMENT_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const POSTPONEMENT_TEXT_MAX = 500;
/** Accept re-reads + re-checks + re-patches at most this many times on a series version race. */
const POSTPONEMENT_APPLY_ATTEMPTS = 3;

/** The embedded fixture fields the postponement flow reads/writes (fixtures are untyped). */
interface PostponableFixture {
  id?: string;
  round?: number;
  date?: string;
  time?: string;
  home?: string;
  away?: string;
  status?: string;
  originalDate?: string;
  /** With `status: 'postponed'`: an undated postponement (clash-exempt via dateTbc). */
  dateTbc?: boolean;
  postponementId?: string;
  [key: string]: unknown;
}

const fixturesOf = (series: Series): PostponableFixture[] =>
  (series.fixtures as PostponableFixture[]) ?? [];

/**
 * `next` with the postponement bookkeeping kept consistent with what `current` stores for each
 * fixture (matched by id):
 *  - a fixture that ends up `status: 'postponed'` on a NEW date (the admin editor's one-save
 *    "postpone to <date>", or a date change on an already-postponed fixture) gets
 *    `originalDate` stamped — the only-if-absent rule of `postponedFixture` (ADR 0015): an
 *    existing one (incoming, else stored) is kept, so a fixture moved twice keeps pointing at
 *    its first schedule — and an undated postponement's `dateTbc` is dropped, so it books its
 *    new slot;
 *  - a fixture that LEAVES `postponed` loses `originalDate`, and an undated postponement's
 *    `dateTbc`, so stale bookkeeping never resurfaces on a later postponement.
 * An undated postponement is `status: 'postponed'` + `dateTbc: true` (the reminder upload,
 * the patch engine). Only THAT `dateTbc` is cleared here — never the placeholder flag of a
 * fixture that was not postponed (a draft knockout awaiting its date).
 */
function stampRescheduledPostponements(
  current: Series,
  next: PostponableFixture[],
): PostponableFixture[] {
  const before = new Map(fixturesOf(current).map((f) => [f?.id, f]));
  return next.map((f) => {
    const prev = f?.id ? before.get(f.id) : undefined;
    if (!prev) return f;
    const tbcPostponement = prev.status === 'postponed' && prev.dateTbc === true;
    if (f.status !== 'postponed') {
      if (prev.status !== 'postponed') return f;
      // Reinstated (or cancelled): drop the postponement's bookkeeping.
      const out = { ...f };
      delete out.originalDate;
      if (tbcPostponement) delete out.dateTbc;
      return out;
    }
    if (!f.date || !prev.date || f.date === prev.date) return f;
    const out = { ...f, originalDate: f.originalDate ?? prev.originalDate ?? prev.date };
    if (tbcPostponement) delete out.dateTbc;
    return out;
  });
}

/** The club behind a fixture side: the participants snapshot, else (legacy) the id IS a clubId.
 * A knockout slot reference (`win:f3`) has no club yet. */
function clubIdForSide(series: Series, teamId: string | undefined): string | undefined {
  if (!teamId || isSlotRef(teamId)) return undefined;
  const parts = series.participants;
  if (Array.isArray(parts) && parts.length) return parts.find((p) => p.teamId === teamId)?.clubId;
  return teamId;
}

function postponementHttpError(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): HttpError {
  return new HttpError(status, message, { code, ...extra });
}

/**
 * A postponement that would move a game medicoach is scoring right now (today's or, for an
 * evening game past midnight, yesterday's) answers 409 `fixture_live_in_medicoach` until the
 * caller confirms (`confirmLive: true`). Advice only: with the sync off, unconfigured or
 * unreachable it says nothing.
 */
async function assertNotLiveInMedicoach(
  tenant: string,
  series: Series,
  fixture: PostponableFixture,
  confirmed: unknown,
): Promise<void> {
  if (confirmed === true || !fixture.date) return;
  const today = tenantToday();
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10);
  if (fixture.date !== today && fixture.date !== yesterday) return;
  if (!hasFeature(await repo.getTenantConfig(tenant), 'medicoachSync')) return;
  const live = await fixtureLiveInMedicoach(
    tenant,
    fixtureSyncRef(tenant, String(series.id), fixture),
    fixture.date,
    { url: medicoachSyncUrl(), secret: medicoachSyncSecret() },
  );
  if (live)
    throw postponementHttpError(
      409,
      'fixture_live_in_medicoach',
      'this game is being scored in medicoach right now — postponing it moves a game in play',
    );
}

/** Map the postponement repo errors to HTTP codes (throws; never returns). */
function throwPostponementError(err: unknown): never {
  if (err instanceof VersionConflictError)
    throw postponementHttpError(409, 'version_conflict', 'postponement request changed; refetch');
  if (err instanceof repo.PostponementTurnError)
    throw postponementHttpError(409, 'not_your_turn', err.message);
  if (err instanceof repo.PostponementClosedError)
    throw postponementHttpError(409, 'postponement_closed', err.message);
  if (err instanceof repo.PostponementNotFoundError)
    throw new HttpError(404, 'postponement request not found');
  throw err;
}

/** Optional free text (reason / note / decline reason): a string of at most 500 characters. */
function optionalPostponementText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > POSTPONEMENT_TEXT_MAX)
    throw new HttpError(400, `${field} must be a string of at most 500 characters`);
  return value.trim() || undefined;
}

/**
 * Validate a chair's proposed new date (+ optional kick-off). The date must be a real
 * YYYY-MM-DD strictly after the tenant's today. A time is accepted only while the series reveals
 * kick-off times to clubs (ADR 0011) — while withheld, chairs negotiate the date alone and the
 * fixture keeps its (hidden) time.
 */
function parsePostponementProposal(
  body: { proposedDate?: unknown; proposedTime?: unknown },
  opts: { timeRevealed: boolean; today: string },
): { date: string; time?: string } {
  if (!isValidIsoDate(body.proposedDate))
    throw new HttpError(400, 'proposedDate must be a valid YYYY-MM-DD date');
  if (body.proposedDate <= opts.today)
    throw new HttpError(400, 'proposedDate must be in the future');
  const time = body.proposedTime;
  if (time === undefined || time === null || time === '') return { date: body.proposedDate };
  if (typeof time !== 'string' || !POSTPONEMENT_TIME_RE.test(time))
    throw new HttpError(400, 'proposedTime must be HH:MM');
  if (!opts.timeRevealed)
    throw new HttpError(
      400,
      'kick-off times for this fixture have not been released yet — propose a date only',
    );
  return { date: body.proposedDate, time };
}

/**
 * A request as a CLUB may see it: the time snapshot + proposal times are dropped while the series
 * withholds kick-off times, and admin venue fields while it withholds venues (ADR 0011). A series
 * the club can no longer see at all (recalled / deleted) strips both.
 */
function projectPostponementForClub(
  r: PostponementRequest,
  series: Series | null,
  today: string,
): PostponementRequest {
  const visible = series ? projectSeriesForClub(series, today) : null;
  const hideTime = !visible || isWithheld(visible, 'time');
  const hideVenue = !visible || isWithheld(visible, 'venue');
  if (!hideTime && !hideVenue) return r;
  const out: PostponementRequest = {
    ...r,
    proposals: (r.proposals ?? []).map((p) => {
      const q: PostponementProposal = { ...p };
      if (hideTime) delete q.time;
      if (hideVenue) {
        delete q.venueId;
        delete q.venueName;
      }
      return q;
    }),
  };
  if (hideTime) delete out.originalTime;
  return out;
}

/** Project a batch of requests for a club, reading each referenced series once. */
async function projectPostponementsForClub(
  tenant: string,
  requests: PostponementRequest[],
): Promise<PostponementRequest[]> {
  const today = tenantToday();
  const ids = [...new Set(requests.map((r) => r.seriesId))];
  const seriesById = new Map(
    await Promise.all(ids.map(async (id) => [id, await repo.getSeries(tenant, id)] as const)),
  );
  return requests.map((r) =>
    projectPostponementForClub(r, seriesById.get(r.seriesId) ?? null, today),
  );
}

/**
 * Resolve a request for the acting club and say which side it is on. The canonical lives under
 * the OPPOSING club; the requesting club holds the mirror, which names where the canonical is.
 * The canonical is always returned (it is the source of truth).
 */
async function loadPostponementForClub(
  tenant: string,
  clubId: string,
  reqId: string,
): Promise<{ request: PostponementRequest; side: 'requesting' | 'opposing' }> {
  const canonical = await repo.getPostponement(tenant, clubId, reqId);
  if (canonical) return { request: canonical, side: 'opposing' };
  const mirror = await repo.getOutboundPostponement(tenant, clubId, reqId);
  if (!mirror) throw new HttpError(404, 'postponement request not found');
  const request = await repo.getPostponement(tenant, mirror.opposingClubId, reqId);
  if (!request) throw new HttpError(404, 'postponement request not found');
  return { request, side: 'requesting' };
}

type PostponementNoticeKind =
  | 'postponement-request'
  | 'postponement-counter'
  | 'postponement-agreed'
  | 'postponement-admin-final'
  | 'postponement-declined'
  | 'postponement-withdrawn';

/**
 * Best-effort chair notices for a postponement transition. Email only, never throws — a notify
 * fault must not fail the write that already committed. Copy only carries a kick-off time / venue
 * the series reveals to clubs (ADR 0011). Each recipient club's results append to THAT club's comm
 * log with a version-suffixed idempotency key.
 */
async function notifyPostponement(
  tenant: string,
  request: PostponementRequest,
  kind: PostponementNoticeKind,
  by: string,
  recipients: Array<'requesting' | 'opposing'>,
): Promise<void> {
  try {
    const [series, requestingClub, opposingClub] = await Promise.all([
      repo.getSeries(tenant, request.seriesId),
      repo.getClub(tenant, request.requestingClubId),
      repo.getClub(tenant, request.opposingClubId),
    ]);
    const clubsById = new Map(
      [requestingClub, opposingClub].filter((cl): cl is Club => !!cl).map((cl) => [cl.id, cl]),
    );
    const visible = series ? projectSeriesForClub(series, tenantToday()) : null;
    const showTime = !!visible && !isWithheld(visible, 'time');
    const showVenue = !!visible && !isWithheld(visible, 'venue');
    const fixture = series ? fixturesOf(series).find((f) => f.id === request.fixtureId) : undefined;
    const fixtureLabel =
      series && fixture
        ? `${resolveTeam(series, fixture.home ?? '', clubsById).name} v ${resolveTeam(series, fixture.away ?? '', clubsById).name} · ${series.name}`
        : 'your fixture';
    const t = (time: string | undefined) => (showTime ? time : undefined);
    const current = request.proposals[request.proposals.length - 1];
    const base = {
      fixtureLabel,
      originalDate: request.originalDate,
      originalTime: t(request.originalTime),
    };
    const nameOf = (side: 'requesting' | 'opposing') =>
      (side === 'requesting' ? requestingClub : opposingClub)?.name ?? 'The other club';
    for (const side of recipients) {
      const club = side === 'requesting' ? requestingClub : opposingClub;
      if (!club) continue;
      const chair = chairContactOf(club);
      let results: SendResult[];
      if (kind === 'postponement-request') {
        ({ results } = await notifyPostponementOpened({
          chair,
          ...base,
          requestingClubName: nameOf('requesting'),
          proposedDate: current.date,
          proposedTime: t(current.time),
          ...(request.reason ? { reason: request.reason } : {}),
        }));
      } else if (kind === 'postponement-counter') {
        ({ results } = await notifyPostponementCountered({
          chair,
          ...base,
          counteringClubName: nameOf(current.by === 'requesting' ? 'requesting' : 'opposing'),
          proposedDate: current.date,
          proposedTime: t(current.time),
          ...(current.note ? { note: current.note } : {}),
        }));
      } else if (kind === 'postponement-agreed' || kind === 'postponement-admin-final') {
        // The fixture was re-read AFTER the apply, so its time is the one now in force (a
        // proposal without a time kept the existing kick-off).
        const newTime = t(fixture?.time ?? current.time);
        ({ results } =
          kind === 'postponement-agreed'
            ? await notifyPostponementResolved({
                chair,
                outcome: 'agreed',
                ...base,
                newDate: current.date,
                newTime,
              })
            : await notifyPostponementResolved({
                chair,
                outcome: 'admin-final',
                ...base,
                newDate: current.date,
                newTime,
                ...(showVenue && current.venueName ? { venueName: current.venueName } : {}),
              }));
      } else {
        const outcome = kind === 'postponement-declined' ? 'declined' : 'withdrawn';
        ({ results } = await notifyPostponementResolved({
          chair,
          outcome,
          ...base,
          actingClubName: nameOf(outcome === 'declined' ? 'opposing' : 'requesting'),
          ...(request.declineReason ? { reason: request.declineReason } : {}),
        }));
      }
      await repo.appendClubCommEvents(
        tenant,
        club.id,
        results.map((r) => ({
          id: randomUUID(),
          channel: r.channel,
          ...(r.to ? { to: r.to } : {}),
          status: r.status,
          ...(r.messageId ? { messageId: r.messageId } : {}),
          ...(r.error ? { error: r.error } : {}),
          at: now(),
          by,
          idempotencyKey: `postpone-${request.id}-${kind}-v${request.version}-email`,
          kind,
        })),
      );
    }
  } catch (err) {
    console.error(`postponement ${kind} notice failed`, err);
  }
}

/**
 * The fixture as a postponement leaves it: new date (and time, when the proposal names one),
 * `status: 'postponed'`, the request id, and `originalDate` written ONLY IF ABSENT — a fixture
 * moved twice keeps pointing at its first schedule. Venue fields only on an admin ruling: a
 * registry venue sets the allocation (id/name/coords) and clears any free-text override; a
 * free-text ground clears the allocation and becomes the override — the same projection the
 * admin fixture editor writes.
 */
function postponedFixture(
  fixture: PostponableFixture,
  requestId: string,
  move: { date: string; time?: string; venue?: Venue; venueName?: string },
): PostponableFixture {
  const next: PostponableFixture = {
    ...fixture,
    date: move.date,
    ...(move.time ? { time: move.time } : {}),
    status: 'postponed',
    originalDate: fixture.originalDate ?? fixture.date,
    postponementId: requestId,
  };
  // An undated postponement (`dateTbc`) that gets its new date books its slot again.
  if (fixture.status === 'postponed' && fixture.dateTbc === true) delete next.dateTbc;
  if (move.venue) {
    next.venueId = move.venue.id;
    next.venueName = move.venue.name;
    next.venueLat = move.venue.lat;
    next.venueLon = move.venue.lon;
    next.venueOverride = '';
  } else if (move.venueName) {
    next.venueId = undefined;
    next.venueName = '';
    next.venueLat = undefined;
    next.venueLon = undefined;
    next.venueOverride = move.venueName;
  }
  return next;
}

/** True when the fixture already carries this request's agreed move (a prior accept's patch
 * landed but its terminalize did not) — accept then skips the patch and just terminalizes. */
function fixtureCarriesPostponement(
  fixture: PostponableFixture,
  requestId: string,
  proposal: PostponementProposal,
): boolean {
  return (
    fixture.postponementId === requestId &&
    fixture.status === 'postponed' &&
    fixture.date === proposal.date &&
    (proposal.time === undefined || fixture.time === proposal.time)
  );
}

/** A team-busy hit as the 409 body reports it: which side, plus the booking it collides with. */
interface TeamBusyConflict {
  side: 'home' | 'away';
  team: string;
  date: string;
  /** Absent in a club-facing body when the colliding series is not visible to clubs. */
  with?: { seriesId: string; seriesName?: string; fixtureId: string };
}

/**
 * The accept path's pre-apply checks for one moved fixture: introduced GROUND clashes (the same
 * subset rule + clash identity as the in-season gate and `clash-check`, restricted to clashes the
 * moved fixture is party to) and TEAM-BUSY (either side already plays that day/slot in any
 * released series — something no ground gate catches). Returns the raw findings; the caller
 * decides how much of them a club may see.
 */
async function postponementConflicts(
  tenant: string,
  series: Series,
  moved: PostponableFixture,
): Promise<{ clashes: Clash[]; teamBusy: TeamBusyConflict[]; allSeries: Series[] }> {
  const [allSeries, clubs, venues, aliases] = await Promise.all([
    repo.listSeries(tenant),
    repo.listClubs(tenant),
    repo.listVenues(tenant),
    repo.getTenantConfig(tenant).then(venueAliasesFor),
  ]);
  const subject = {
    ...series,
    fixtures: fixturesOf(series).map((f) => (f.id === moved.id ? moved : f)),
  } as Series;
  const before = new Set(
    findClashes(series, allSeries, clubs, venues, aliases).map((cl) => clashKey(cl, aliases)),
  );
  const clashes = findClashes(subject, allSeries, clubs, venues, aliases)
    .filter(
      (cl) =>
        cl.fixtureId === moved.id ||
        (cl.with.seriesId === series.id && cl.with.fixtureId === moved.id),
    )
    .filter((cl) => !before.has(clashKey(cl, aliases)));
  const released = allSeries.filter((s) => s.released === true);
  const busy = findTeamBusy(
    released,
    { seriesId: series.id, fixtureId: moved.id ?? '', home: moved.home, away: moved.away },
    moved.date!,
    moved.time,
  );
  const clubsById = new Map(clubs.map((cl) => [cl.id, cl]));
  const seriesById = new Map(allSeries.map((s) => [s.id, s]));
  const teamBusy: TeamBusyConflict[] = (
    [
      ['home', busy.home],
      ['away', busy.away],
    ] as Array<['home' | 'away', TeamBusyHit | undefined]>
  )
    .filter((entry): entry is ['home' | 'away', TeamBusyHit] => !!entry[1])
    .map(([side, hit]) => ({
      side,
      team: resolveTeam(series, hit.teamId, clubsById).name,
      date: hit.date,
      with: {
        seriesId: hit.seriesId,
        seriesName: seriesById.get(hit.seriesId)?.name,
        fixtureId: hit.fixtureId,
      },
    }));
  return { clashes, teamBusy, allSeries };
}

/**
 * What a CLUB may see of a ground clash: the date, and the other fixture only when its series is
 * visible to clubs; the ground only when neither side's venue is withheld; the time only when the
 * moved fixture's series reveals times. A clash against a draft / withheld booking still refuses
 * the move (the gate must hold) but names nothing the club cannot already see (ADR 0011).
 */
function clashesForClub(
  clashes: Clash[],
  series: Series,
  allSeries: Series[],
): Array<
  Pick<Clash, 'fixtureId' | 'date'> & {
    time?: string;
    ground?: string;
    with?: Clash['with'];
  }
> {
  const today = tenantToday();
  const visibleById = new Map(
    allSeries
      .map((s) => projectSeriesForClub(s, today))
      .filter((s): s is Series => s !== null)
      .map((s) => [s.id, s]),
  );
  const ownVenueShown = !isWithheld(series, 'venue');
  const ownTimeShown = !isWithheld(series, 'time');
  return clashes.map((cl) => {
    const other = visibleById.get(cl.with.seriesId);
    const otherVenueShown = !!other && !isWithheld(other, 'venue');
    return {
      fixtureId: cl.fixtureId,
      date: cl.date,
      ...(ownTimeShown && cl.time ? { time: cl.time } : {}),
      ...(ownVenueShown && otherVenueShown ? { ground: cl.ground } : {}),
      ...(other ? { with: cl.with } : {}),
    };
  });
}

/** Team-busy conflicts as a CLUB may see them: the colliding booking only when its series is
 * visible to clubs (a released-but-not-yet-active series stays unnamed). */
function teamBusyForClub(teamBusy: TeamBusyConflict[], allSeries: Series[]): TeamBusyConflict[] {
  const today = tenantToday();
  const visible = new Set(
    allSeries.filter((s) => projectSeriesForClub(s, today) !== null).map((s) => s.id),
  );
  return teamBusy.map((t) => {
    if (t.with && visible.has(t.with.seriesId)) return t;
    const { with: _hidden, ...rest } = t;
    return rest;
  });
}

/** `applySeriesPatch`'s plain concurrency 409 (as opposed to its structured clash 409). */
const isSeriesVersionConflict = (err: unknown): boolean =>
  err instanceof HttpError &&
  err.status === 409 &&
  err.details?.code === undefined &&
  err.message === 'series changed; refetch';

/**
 * Audit trail for one postponement request write (audit-records.ts `postponementChanges`): the
 * request (a target of `clubId`; no label) with its field changes, both clubs as mentions, and
 * the fixture + series as mentions unless the entry already targets them — an accept or a
 * ruling patches the fixture through `applySeriesPatch`, which records the fixture's own
 * change, so the one entry shows both. No-op outside a request scope (no club reads either).
 */
async function auditPostponement(
  tenant: string,
  before: PostponementRequest | null,
  after: PostponementRequest,
  op: string,
  clubId: string,
): Promise<void> {
  await safeAudit(async () => {
    const scope = currentAuditScope();
    if (!scope) return;
    const name = await auditClubNames(tenant, [], [after.requestingClubId, after.opposingClubId]);
    const targeted = (type: string, id: string) =>
      scope.targets.some((t) => t.type === type && t.id === id);
    const fixture = `${after.seriesId}#${after.fixtureId}`;
    auditTarget({
      type: 'postponement',
      id: after.id,
      clubId,
      op,
      changes: postponementChanges(before, after, name),
      mentions: [
        ...[after.requestingClubId, after.opposingClubId]
          .filter((id) => !targeted('club', id))
          .map((id) => ({ type: 'club', id, label: name(id) })),
        ...(targeted('fixture', fixture) ? [] : [{ type: 'fixture', id: fixture }]),
        ...(targeted('series', after.seriesId) ? [] : [{ type: 'series', id: after.seriesId }]),
      ],
    });
  });
}

/**
 * Apply a chair-agreed proposal to its fixture. Every attempt re-reads the series and re-runs
 * the full check chain before patching — never a stale patch:
 *  1. series still released + visible, fixture still present;
 *  2. idempotency: the fixture already carries this move → done (terminalize only);
 *  3. baseline: the fixture's date (and time, when it was snapshotted) still match the request's
 *     snapshot — else an admin edit / re-import superseded the request → 409 `fixture_changed`;
 *  4. introduced ground clash or team-busy → 409 `venue_clash` (the request stays open);
 *  5. patch via `applySeriesPatch` pinned to the version read in (1). A version 409 loops back to
 *     (1); a clash 409 from its own gate is re-shaped for the club and thrown.
 */
async function applyAgreedPostponement(
  tenant: string,
  request: PostponementRequest,
  proposal: PostponementProposal,
  actor: string,
  opts: { forClub: boolean },
): Promise<void> {
  for (let attempt = 0; attempt < POSTPONEMENT_APPLY_ATTEMPTS; attempt++) {
    const series = await repo.getSeries(tenant, request.seriesId);
    if (!series || !projectSeriesForClub(series, tenantToday()))
      throw postponementHttpError(
        409,
        'fixture_changed',
        'this fixture is no longer published — withdraw the request or ask the union office',
      );
    const fixture = fixturesOf(series).find((f) => f.id === request.fixtureId);
    if (!fixture)
      throw postponementHttpError(
        409,
        'fixture_changed',
        'this fixture no longer exists — withdraw the request or ask the union office',
      );
    if (fixtureCarriesPostponement(fixture, request.id, proposal)) return;
    if (
      fixture.date !== request.originalDate ||
      (request.originalTime !== undefined && fixture.time !== request.originalTime)
    )
      throw postponementHttpError(
        409,
        'fixture_changed',
        'the fixture was rescheduled since this request opened — withdraw it and open a new one',
      );
    const moved = postponedFixture(fixture, request.id, {
      date: proposal.date,
      ...(proposal.time ? { time: proposal.time } : {}),
    });
    const { clashes, teamBusy, allSeries } = await postponementConflicts(tenant, series, moved);
    if (clashes.length || teamBusy.length)
      throw postponementHttpError(
        409,
        'venue_clash',
        'that date clashes with another fixture — propose a different date, or ask the union office',
        opts.forClub
          ? {
              clashes: clashesForClub(clashes, series, allSeries),
              teamBusy: teamBusyForClub(teamBusy, allSeries),
            }
          : { clashes, teamBusy },
      );
    try {
      await applySeriesPatch(
        tenant,
        series.id,
        {
          fixtures: fixturesOf(series).map((f) => (f.id === moved.id ? moved : f)),
          version: series.version,
        },
        actor,
      );
      return;
    } catch (err) {
      if (isSeriesVersionConflict(err)) continue;
      if (err instanceof HttpError && err.details?.code === 'venue_clash' && opts.forClub) {
        throw postponementHttpError(409, 'venue_clash', err.message, {
          clashes: clashesForClub(
            (err.details.clashes as Clash[]) ?? [],
            series,
            await repo.listSeries(tenant),
          ),
          teamBusy: [],
        });
      }
      throw err;
    }
  }
  throw postponementHttpError(
    409,
    'version_conflict',
    'the fixture list kept changing while applying the new date — try again',
  );
}

/**
 * Open a postponement request. The requesting club must play in the fixture; the opposing club
 * is DERIVED from the fixture (never taken from the body). The series must be released and
 * active for clubs; the fixture must not be cancelled or already played. One open request per
 * fixture — checked in both clubs' partitions (409 `postponement_exists`).
 */
app.post('/clubs/:id/postponements', async (c) => {
  const ra = c.get('requestAuth')!;
  const clubId = c.req.param('id');
  assertClubAccess(ra, clubId);
  const body = await c.req.json<{
    seriesId?: unknown;
    fixtureId?: unknown;
    proposedDate?: unknown;
    proposedTime?: unknown;
    reason?: unknown;
  }>();
  if (typeof body.seriesId !== 'string' || !body.seriesId)
    throw new HttpError(400, 'seriesId is required');
  if (typeof body.fixtureId !== 'string' || !body.fixtureId)
    throw new HttpError(400, 'fixtureId is required');
  const reason = optionalPostponementText(body.reason, 'reason');
  const today = tenantToday();
  const series = await repo.getSeries(ra.tenant, body.seriesId);
  // Unreleased / not-yet-active series 404 exactly like a missing one — no existence leak.
  if (!series || !projectSeriesForClub(series, today))
    throw new HttpError(404, 'fixture not found');
  const fixture = fixturesOf(series).find((f) => f.id === body.fixtureId);
  if (!fixture) throw new HttpError(404, 'fixture not found');
  const homeClubId = clubIdForSide(series, fixture.home);
  const awayClubId = clubIdForSide(series, fixture.away);
  if (homeClubId !== clubId && awayClubId !== clubId)
    throw new HttpError(403, 'your club does not play in this fixture');
  const opposingClubId = homeClubId === clubId ? awayClubId : homeClubId;
  if (!opposingClubId || opposingClubId === clubId)
    throw new HttpError(400, 'this fixture has no opposing club to agree a new date with');
  if (fixture.status === 'cancelled')
    throw postponementHttpError(409, 'fixture_cancelled', 'this fixture has been cancelled');
  if (!fixture.date || fixture.date < today)
    throw postponementHttpError(409, 'fixture_past', 'only an upcoming fixture can be postponed');
  const timeRevealed = !isWithheld(series, 'time');
  const proposed = parsePostponementProposal(body, { timeRevealed, today });
  if (proposed.date === fixture.date && (proposed.time ?? fixture.time) === fixture.time)
    throw new HttpError(400, 'the proposed date is the fixture’s current date');

  const [mine, theirs] = await Promise.all([
    repo.listPostponementsForClub(ra.tenant, clubId),
    repo.listPostponementsForClub(ra.tenant, opposingClubId),
  ]);
  const open = [...mine.inbound, ...mine.outbound, ...theirs.inbound, ...theirs.outbound].some(
    (r) => r.status === 'open' && r.seriesId === series.id && r.fixtureId === fixture.id,
  );
  if (open)
    throw postponementHttpError(
      409,
      'postponement_exists',
      'a postponement request for this fixture is already open',
    );

  const at = now();
  const request: PostponementRequest = {
    id: randomUUID(),
    seriesId: series.id,
    fixtureId: body.fixtureId,
    requestingClubId: clubId,
    opposingClubId,
    originalDate: fixture.date,
    // Snapshot the kick-off only while it is visible to clubs — the request is club-facing.
    ...(timeRevealed && fixture.time ? { originalTime: fixture.time } : {}),
    ...(reason ? { reason } : {}),
    proposals: [
      {
        by: 'requesting',
        date: proposed.date,
        ...(proposed.time ? { time: proposed.time } : {}),
        at,
        byUser: ra.email,
      },
    ],
    awaiting: 'opposing',
    status: 'open',
    requestedAt: at,
    requestedBy: ra.email,
    version: 0,
  };
  await repo.createPostponementRequest(ra.tenant, request);
  await auditPostponement(ra.tenant, null, request, 'create', clubId);
  await notifyPostponement(ra.tenant, request, 'postponement-request', ra.email, ['opposing']);
  return c.json(projectPostponementForClub(request, series, today), 201);
});

/** A club's postponement requests: inbound (canonical — it is opposing) + outbound (mirror). */
app.get('/clubs/:id/postponements', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  assertClubAccess(ra, id);
  const { inbound, outbound } = await repo.listPostponementsForClub(ra.tenant, id);
  const [inboundOut, outboundOut] = await Promise.all([
    projectPostponementsForClub(ra.tenant, inbound),
    projectPostponementsForClub(ra.tenant, outbound),
  ]);
  return c.json({ inbound: inboundOut, outbound: outboundOut });
});

/** The awaited side proposes a different date (409 `not_your_turn` / `version_conflict`). */
app.post('/clubs/:id/postponements/:reqId/counter', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const reqId = c.req.param('reqId');
  assertClubAccess(ra, id);
  const body = await c.req.json<{
    proposedDate?: unknown;
    proposedTime?: unknown;
    note?: unknown;
    version?: number;
  }>();
  const note = optionalPostponementText(body.note, 'note');
  const { request, side } = await loadPostponementForClub(ra.tenant, id, reqId);
  if (request.status !== 'open')
    throw postponementHttpError(
      409,
      'postponement_closed',
      'postponement request is no longer open',
    );
  if (request.awaiting !== side)
    throw postponementHttpError(409, 'not_your_turn', 'it is not your turn to respond');
  const today = tenantToday();
  const series = await repo.getSeries(ra.tenant, request.seriesId);
  const proposed = parsePostponementProposal(body, {
    timeRevealed: !!series && !isWithheld(series, 'time'),
    today,
  });
  try {
    const updated = await repo.counterPostponement(ra.tenant, request.opposingClubId, reqId, {
      side,
      proposal: {
        by: side,
        date: proposed.date,
        ...(proposed.time ? { time: proposed.time } : {}),
        ...(note ? { note } : {}),
        at: now(),
        byUser: ra.email,
      },
      expectedVersion: body.version,
    });
    await auditPostponement(ra.tenant, request, updated, 'counter', id);
    await notifyPostponement(ra.tenant, updated, 'postponement-counter', ra.email, [
      side === 'requesting' ? 'opposing' : 'requesting',
    ]);
    return c.json(projectPostponementForClub(updated, series, today));
  } catch (err) {
    throwPostponementError(err);
  }
});

/**
 * The awaited side accepts the proposal on the table: the new date applies to the fixture
 * (`applyAgreedPostponement` — baseline, clash and team-busy checks, then `applySeriesPatch`) and
 * the request becomes `applied`. A clash keeps the request OPEN (409 `venue_clash`).
 */
app.post('/clubs/:id/postponements/:reqId/accept', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const reqId = c.req.param('reqId');
  assertClubAccess(ra, id);
  const body = await c.req
    .json<{ version?: number; confirmLive?: unknown }>()
    .catch(() => ({}) as { version?: number; confirmLive?: unknown });
  const { request, side } = await loadPostponementForClub(ra.tenant, id, reqId);
  if (request.status !== 'open')
    throw postponementHttpError(
      409,
      'postponement_closed',
      'postponement request is no longer open',
    );
  if (request.awaiting !== side)
    throw postponementHttpError(409, 'not_your_turn', 'it is not your turn to respond');
  // Pin the caller's view BEFORE touching the fixture: accepting a proposal the caller never saw
  // (the other side countered meanwhile) must not move the match.
  if (body.version !== undefined && body.version !== request.version)
    throw postponementHttpError(409, 'version_conflict', 'postponement request changed; refetch');
  const proposal = request.proposals[request.proposals.length - 1];
  const current = await repo.getSeries(ra.tenant, request.seriesId);
  const target = current && fixturesOf(current).find((f) => f.id === request.fixtureId);
  if (current && target)
    await assertNotLiveInMedicoach(ra.tenant, current, target, body.confirmLive);
  await applyAgreedPostponement(ra.tenant, request, proposal, ra.email, { forClub: true });
  try {
    const updated = await repo.resolvePostponement(ra.tenant, request.opposingClubId, reqId, {
      status: 'applied',
      at: now(),
      by: ra.email,
      via: ra.membership.role === 'admin' ? 'admin' : 'portal',
      expectedVersion: request.version,
    });
    await auditPostponement(ra.tenant, request, updated, 'accept', id);
    await notifyPostponement(ra.tenant, updated, 'postponement-agreed', ra.email, [
      'requesting',
      'opposing',
    ]);
    return c.json(
      projectPostponementForClub(
        updated,
        await repo.getSeries(ra.tenant, updated.seriesId),
        tenantToday(),
      ),
    );
  } catch (err) {
    throwPostponementError(err);
  }
});

/** Terminal decline (opposing side) / withdraw (requesting side); notifies the counterpart. */
async function closePostponement(
  c: Context<HonoEnv>,
  outcome: 'declined' | 'withdrawn',
): Promise<Response> {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id')!;
  const reqId = c.req.param('reqId')!;
  assertClubAccess(ra, id);
  const body = await c.req
    .json<{ declineReason?: unknown; version?: number }>()
    .catch(() => ({}) as { declineReason?: unknown; version?: number });
  const declineReason =
    outcome === 'declined'
      ? optionalPostponementText(body.declineReason, 'declineReason')
      : undefined;
  const { request, side } = await loadPostponementForClub(ra.tenant, id, reqId);
  const allowed = outcome === 'declined' ? 'opposing' : 'requesting';
  if (side !== allowed)
    throw new HttpError(
      403,
      outcome === 'declined'
        ? 'only the club asked to agree can decline a postponement'
        : 'only the club that opened a postponement can withdraw it',
    );
  if (request.status !== 'open')
    throw postponementHttpError(
      409,
      'postponement_closed',
      'postponement request is no longer open',
    );
  try {
    const updated = await repo.resolvePostponement(ra.tenant, request.opposingClubId, reqId, {
      status: outcome,
      at: now(),
      by: ra.email,
      via: ra.membership.role === 'admin' ? 'admin' : 'portal',
      ...(declineReason ? { declineReason } : {}),
      expectedVersion: body.version,
    });
    await auditPostponement(
      ra.tenant,
      request,
      updated,
      outcome === 'declined' ? 'decline' : 'withdraw',
      id,
    );
    await notifyPostponement(
      ra.tenant,
      updated,
      outcome === 'declined' ? 'postponement-declined' : 'postponement-withdrawn',
      ra.email,
      [outcome === 'declined' ? 'requesting' : 'opposing'],
    );
    return c.json(
      projectPostponementForClub(
        updated,
        await repo.getSeries(ra.tenant, updated.seriesId),
        tenantToday(),
      ),
    );
  } catch (err) {
    throwPostponementError(err);
  }
}

app.post('/clubs/:id/postponements/:reqId/withdraw', (c) => closePostponement(c, 'withdrawn'));
app.post('/clubs/:id/postponements/:reqId/decline', (c) => closePostponement(c, 'declined'));

/** Either club records its acknowledgement of an admin-final ruling (idempotent per club). */
app.post('/clubs/:id/postponements/:reqId/acknowledge', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const reqId = c.req.param('reqId');
  assertClubAccess(ra, id);
  const body = await c.req.json<{ version?: number }>().catch(() => ({}) as { version?: number });
  const { request } = await loadPostponementForClub(ra.tenant, id, reqId);
  try {
    const updated = await repo.acknowledgePostponement(ra.tenant, request.opposingClubId, reqId, {
      clubId: id,
      at: now(),
      by: ra.email,
      expectedVersion: body.version,
    });
    await auditPostponement(ra.tenant, request, updated, 'acknowledge', id);
    return c.json(
      projectPostponementForClub(
        updated,
        await repo.getSeries(ra.tenant, updated.seriesId),
        tenantToday(),
      ),
    );
  } catch (err) {
    throwPostponementError(err);
  }
});

const POSTPONEMENT_STATUSES: PostponementRequest['status'][] = [
  'open',
  'applied',
  'admin-final',
  'declined',
  'withdrawn',
];

/** Every postponement request in the tenant (newest first), optionally `?status=` filtered. */
app.get('/admin/postponements', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const status = c.req.query('status');
  if (
    status !== undefined &&
    !POSTPONEMENT_STATUSES.includes(status as PostponementRequest['status'])
  )
    throw new HttpError(400, `status must be one of ${POSTPONEMENT_STATUSES.join(', ')}`);
  const all = await repo.listPostponementsForTenant(tenant);
  return c.json(
    all
      .filter((r) => !status || r.status === status)
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt)),
  );
});

/**
 * The union office sets the final date (+ optional time / venue) for a request's fixture —
 * whether the request is open, already applied by chair agreement, previously ruled on, or was
 * declined. Applied through `applySeriesPatch` (the standard version + in-season clash gate; its
 * 409 with the full `clashes` list surfaces to the admin as-is). The request becomes
 * `admin-final` with the ruling appended as a `by: 'admin'` proposal; both chairs are notified and
 * asked to acknowledge. `originalDate` on the fixture is only-if-absent, so it keeps pointing at
 * the original schedule however many times the match moves.
 */
app.post('/admin/postponements/:reqId/override', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const reqId = c.req.param('reqId');
  const body = await c.req.json<{
    date?: unknown;
    time?: unknown;
    venueId?: unknown;
    venueName?: unknown;
    note?: unknown;
    version?: number;
    confirmLive?: unknown;
  }>();
  if (!isValidIsoDate(body.date)) throw new HttpError(400, 'date must be a valid YYYY-MM-DD date');
  const date = body.date;
  let time: string | undefined;
  if (body.time !== undefined && body.time !== null && body.time !== '') {
    if (typeof body.time !== 'string' || !POSTPONEMENT_TIME_RE.test(body.time))
      throw new HttpError(400, 'time must be HH:MM');
    time = body.time;
  }
  let venue: Venue | undefined;
  if (body.venueId !== undefined && body.venueId !== null && body.venueId !== '') {
    if (typeof body.venueId !== 'string') throw new HttpError(400, 'venueId must be a string');
    venue = (await repo.listVenues(ra.tenant)).find((v) => v.id === body.venueId);
    if (!venue) throw new HttpError(400, 'venueId does not name a venue in the ground list');
  }
  let venueName: string | undefined;
  if (!venue && body.venueName !== undefined && body.venueName !== null && body.venueName !== '') {
    if (typeof body.venueName !== 'string' || body.venueName.trim().length > 120)
      throw new HttpError(400, 'venueName must be a string of at most 120 characters');
    venueName = body.venueName.trim() || undefined;
  }
  const note = optionalPostponementText(body.note, 'note');

  const request = (await repo.listPostponementsForTenant(ra.tenant)).find((r) => r.id === reqId);
  if (!request) throw new HttpError(404, 'postponement request not found');
  if (request.status === 'withdrawn')
    throw postponementHttpError(
      409,
      'postponement_closed',
      'a withdrawn request cannot be ruled on',
    );
  if (body.version !== undefined && body.version !== request.version)
    throw postponementHttpError(409, 'version_conflict', 'postponement request changed; refetch');
  const series = await repo.getSeries(ra.tenant, request.seriesId);
  if (!series) throw postponementHttpError(409, 'fixture_changed', 'the series no longer exists');
  const fixture = fixturesOf(series).find((f) => f.id === request.fixtureId);
  if (!fixture) throw postponementHttpError(409, 'fixture_changed', 'the fixture no longer exists');
  await assertNotLiveInMedicoach(ra.tenant, series, fixture, body.confirmLive);
  const moved = postponedFixture(fixture, request.id, {
    date,
    ...(time ? { time } : {}),
    ...(venue ? { venue } : {}),
    ...(venueName ? { venueName } : {}),
  });
  await applySeriesPatch(
    ra.tenant,
    series.id,
    {
      fixtures: fixturesOf(series).map((f) => (f.id === moved.id ? moved : f)),
      version: series.version,
    },
    ra.email,
  );
  try {
    const updated = await repo.resolvePostponement(ra.tenant, request.opposingClubId, reqId, {
      status: 'admin-final',
      at: now(),
      by: ra.email,
      via: 'admin',
      proposal: {
        by: 'admin',
        date,
        ...(time ? { time } : {}),
        ...(venue ? { venueId: venue.id, venueName: venue.name } : {}),
        ...(venueName ? { venueName } : {}),
        ...(note ? { note } : {}),
        at: now(),
        byUser: ra.email,
      },
      fromStatuses: ['open', 'applied', 'admin-final', 'declined'],
      expectedVersion: request.version,
    });
    await auditPostponement(ra.tenant, request, updated, 'override', request.opposingClubId);
    await notifyPostponement(ra.tenant, updated, 'postponement-admin-final', ra.email, [
      'requesting',
      'opposing',
    ]);
    return c.json(updated);
  } catch (err) {
    throwPostponementError(err);
  }
});

/**
 * Rep-safe clash hints for the postponement date picker: per candidate move
 * `{ seriesId, fixtureId, date, time? }` (1–20, the club's OWN fixtures in series it can see), three
 * COARSE booleans — never the clashing fixture, ground or time:
 *  - `groundBusy`: the fixture's ground is already booked at that date/slot. Computed ONLY over
 *    fixtures whose venue is revealed to clubs: a busy signal derived from a withheld-venue fixture
 *    would leak pre-reveal occupancy (ADR 0011), so withheld-venue series never book the ledger, and
 *    a candidate in a withheld-venue series reports `false` (its own ground is not known to the
 *    club).
 *  - `homeTeamBusy` / `awayTeamBusy`: that side already plays that day (slot) in any series the club
 *    can see — dates are never withheld. Withheld kick-off times are stripped first, so such
 *    bookings own the whole day (conservative, and no hidden time leaks through slot matching).
 * Everything is computed from the club-facing projection of released + active series only: drafts,
 * unreleased series and future `activateFrom` series never influence a hint.
 */
app.post('/clubs/:id/clash-hints', async (c) => {
  const ra = c.get('requestAuth')!;
  const clubId = c.req.param('id');
  assertClubAccess(ra, clubId);
  const body = (await c.req.json()) as { candidates?: unknown };
  const candidates = body.candidates;
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 20)
    throw new HttpError(400, 'candidates must be an array of 1–20 moves');
  for (const cand of candidates) {
    const rec = (cand ?? {}) as Record<string, unknown>;
    if (typeof rec.seriesId !== 'string' || typeof rec.fixtureId !== 'string')
      throw new HttpError(400, 'each candidate needs a string seriesId and fixtureId');
    if (!isValidIsoDate(rec.date))
      throw new HttpError(400, 'each candidate needs a valid YYYY-MM-DD date');
    if (rec.time != null && (typeof rec.time !== 'string' || !POSTPONEMENT_TIME_RE.test(rec.time)))
      throw new HttpError(400, 'candidate time must be HH:MM');
  }
  const today = tenantToday();
  const [allSeries, clubs, venues, aliases] = await Promise.all([
    repo.listSeries(ra.tenant),
    repo.listClubs(ra.tenant),
    repo.listVenues(ra.tenant),
    repo.getTenantConfig(ra.tenant).then(venueAliasesFor),
  ]);
  const visible = allSeries
    .map((s) => projectSeriesForClub(s, today))
    .filter((s): s is Series => s !== null);
  const visibleById = new Map(visible.map((s) => [s.id, s]));
  const venueRevealed = visible.filter((s) => !isWithheld(s, 'venue'));
  const results = (
    candidates as Array<{ seriesId: string; fixtureId: string; date: string; time?: string }>
  ).map((cand) => {
    const s = visibleById.get(cand.seriesId);
    const f = s ? fixturesOf(s).find((x) => x.id === cand.fixtureId) : undefined;
    // Same 404 for missing, unreleased and not-yet-active — no existence leak.
    if (!s || !f) throw new HttpError(404, 'fixture not found');
    if (clubIdForSide(s, f.home) !== clubId && clubIdForSide(s, f.away) !== clubId)
      throw new HttpError(403, 'your club does not play in this fixture');
    // Same semantics as a proposal: no time keeps the fixture's current kick-off. A withheld time
    // is never part of the question (the projection already dropped the fixture's own).
    const time = isWithheld(s, 'time') ? undefined : (cand.time ?? f.time);
    const moved: PostponableFixture = { ...f, date: cand.date };
    if (time) moved.time = time;
    else delete moved.time;
    let groundBusy = false;
    if (!isWithheld(s, 'venue')) {
      const subject = {
        ...s,
        fixtures: fixturesOf(s).map((x) => (x.id === f.id ? moved : x)),
      } as Series;
      groundBusy = findClashes(subject, venueRevealed, clubs, venues, aliases).some(
        (cl) => cl.fixtureId === f.id || (cl.with.seriesId === s.id && cl.with.fixtureId === f.id),
      );
    }
    const busy = findTeamBusy(
      visible,
      { seriesId: s.id, fixtureId: f.id ?? '', home: f.home, away: f.away },
      cand.date,
      time,
    );
    return { groundBusy, homeTeamBusy: !!busy.home, awayTeamBusy: !!busy.away };
  });
  return c.json({ results });
});

/** `deleteSeriesWithSync` (medicoach-sync/schedule.ts) bound to this repo. */
function deleteSeriesWithSync(
  tenant: string,
  id: string,
  opts: Parameters<typeof deleteSeriesWithSyncFor>[3] = {},
): Promise<PendingScheduleSync[]> {
  return deleteSeriesWithSyncFor(repo, tenant, id, opts);
}

function pendingOnce(tenant: string): () => Promise<PendingScheduleSync[]> {
  return pendingOnceFor(repo, tenant);
}

/** Write delete rows from `deleteSeriesWithSync` — always AFTER that series' wipe. */
function queueSeriesDeletes(tenant: string, rows: PendingScheduleSync[]): Promise<void> {
  return queueSeriesDeletesFor(repo, tenant, rows);
}

app.delete('/series/:id', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  // Audit: the series' name and fixture count, read before it goes (audit-only: a failed read
  // is reported and records less, never fails the delete).
  const doomed = await auditOnlyRead(() => repo.getSeries(tenant, c.req.param('id')));
  await queueSeriesDeletes(tenant, await deleteSeriesWithSync(tenant, c.req.param('id')));
  if (auditKnown(doomed) && doomed) {
    auditLabel('series', c.req.param('id'), doomed.name);
    auditSet({ counts: { fixturesRemoved: (doomed.fixtures ?? []).length } });
  }
  return c.json({ ok: true });
});

/* ─── Leagues & tournaments (ADR 0022) ───
   A competition is the set of series sharing `competition.id`, generated server-side by the
   engine's `planCompetition` (circle-method round robin, seeded knockout, groups → knockout)
   and written through `createSeries` / `applySeriesPatch`, so drafts, approval, release, the
   clash gates, officials, results and the medicoach sync all behave exactly as for any
   series. Admin only (the /competitions/* middleware below). */

/** Everything a competition write needs, read once. */
async function competitionInputs(tenant: string) {
  const [series, clubs, venues, config] = await Promise.all([
    repo.listSeries(tenant),
    repo.listClubs(tenant),
    repo.listVenues(tenant),
    repo.getTenantConfig(tenant),
  ]);
  return { series, clubs, venues, config, aliases: venueAliasesFor(config) };
}

/** Plan a spec, or answer 400 with every problem in the office's words. */
function planOrRefuse(spec: CompetitionSpec) {
  const plan = planCompetition(spec);
  if (!plan.ok)
    throw new HttpError(400, plan.problems[0], {
      code: 'invalid_competition',
      problems: plan.problems,
    });
  return plan;
}

/** Ground double-bookings the new series would carry against everything already scheduled. */
function competitionClashes(
  plan: ReturnType<typeof planCompetition> & { ok: true },
  inputs: Awaited<ReturnType<typeof competitionInputs>>,
  replacing: string[] = [],
) {
  const others = inputs.series.filter((s) => !replacing.includes(String(s.id)));
  const all = [...others, ...(plan.series as unknown as Series[])];
  return plan.series.flatMap((s) =>
    findClashes(s as unknown as Series, all, inputs.clubs, inputs.venues, inputs.aliases).map((c) =>
      formatClashForHumans(c),
    ),
  );
}

/** The plan as the console previews it: no write. Clashes are warnings (release gates them). */
app.post('/competitions/preview', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const inputs = await competitionInputs(tenant);
  const spec = parseCompetitionBody(await c.req.json().catch(() => null), inputs.clubs);
  const plan = planOrRefuse(spec);
  return c.json({
    id: spec.id,
    series: plan.series,
    summary: plan.summary,
    warnings: plan.warnings,
    clashes: competitionClashes(plan, inputs),
  });
});

/**
 * Create a league or tournament as DRAFT series (approve and release as for any series). The
 * id from the preview is reused so the draw the admin saw is the one stored; a taken id is
 * 409. If a later series fails to write, the ones already written are removed again.
 */
app.post('/competitions', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const inputs = await competitionInputs(tenant);
  const spec = parseCompetitionBody(await c.req.json().catch(() => null), inputs.clubs);
  const plan = planOrRefuse(spec);
  const taken = new Set(inputs.series.map((s) => String(s.id)));
  if (
    plan.series.some((s) => taken.has(s.id)) ||
    seriesOfCompetition(inputs.series, spec.id).length
  )
    throw new HttpError(409, 'a competition with this id already exists', {
      code: 'competition_exists',
    });
  const written: string[] = [];
  try {
    for (const s of plan.series) {
      await createSeries(tenant, s as unknown as Series);
      written.push(s.id);
    }
  } catch (err) {
    await Promise.all(
      written.map((id) => deleteSeriesWithSync(tenant, id, { justCreated: true }).catch(() => {})),
    );
    throw err;
  }
  safeAudit(() =>
    auditTarget({
      type: 'competition',
      id: spec.id,
      label: spec.name,
      op: 'create',
      changes: competitionChanges(null, competitionSpecView(spec)),
    }),
  );
  safeAudit(() =>
    auditSet({
      counts: {
        series: written.length,
        fixturesAdded: plan.series.reduce((n, s) => n + (s.fixtures ?? []).length, 0),
      },
    }),
  );
  return c.json(
    {
      id: spec.id,
      series: await Promise.all(plan.series.map((s) => repo.getSeries(tenant, s.id))),
      warnings: plan.warnings,
      clashes: competitionClashes(plan, inputs),
    },
    201,
  );
});

/** A competition spec as the audit trail compares it (audit-records.ts `competitionChanges`). */
const competitionSpecView = (spec: CompetitionSpec): CompetitionAuditView => ({
  name: spec.name,
  type: spec.type,
  ...(spec.leagueKey ? { leagueKey: spec.leagueKey } : {}),
  overs: spec.overs,
  teams: competitionTeams(spec.teams),
  format: spec.format,
  schedule: spec.schedule,
  ...(spec.points !== undefined ? { points: spec.points } : {}),
  ...(spec.seed !== undefined ? { seed: spec.seed } : {}),
});

const competitionOr404 = (all: Series[], id: string) => {
  const series = seriesOfCompetition(all, id);
  if (!series.length) throw new HttpError(404, 'competition not found');
  return series;
};

/**
 * Rename, or change the points (`points: null` drops the competition's own points, so the
 * league's apply again): every series of the competition, version-checked. The series
 * are patched one at a time, so a 409 on a later one leaves the earlier ones renamed; the 409
 * is surfaced and a retry (fresh versions) completes the rename, healing the partial state.
 */
app.patch('/competitions/:id', async (c) => {
  const ra = c.get('requestAuth')!;
  const body = (await c.req.json().catch(() => null)) as {
    name?: unknown;
    points?: unknown;
  } | null;
  if (!body || (body.name === undefined && body.points === undefined))
    throw new HttpError(400, 'send a name and/or points');
  const series = competitionOr404(await repo.listSeries(ra.tenant), c.req.param('id'));
  const meta0 = series[0].competition!;
  // Validate through the engine with the current spec and the new values.
  const probe = planCompetition({
    id: meta0.id,
    type: meta0.type,
    name: typeof body.name === 'string' ? body.name : meta0.name,
    overs: Number(series[0].maxOvers ?? 20),
    teams: [
      { teamId: 'a', clubId: 'a', name: 'A' },
      { teamId: 'b', clubId: 'b', name: 'B' },
    ],
    format: { kind: 'round-robin', legs: 1 },
    schedule: meta0.schedule,
    points: (body.points as CompetitionMeta['points']) ?? meta0.points,
  });
  if (!probe.ok)
    throw new HttpError(400, probe.problems[0], {
      code: 'invalid_competition',
      problems: probe.problems,
    });
  const name = typeof body.name === 'string' ? body.name.trim() : meta0.name;
  const out: Series[] = [];
  for (const s of series) {
    const meta: CompetitionMeta = {
      ...s.competition!,
      name,
      // Points written here are the admin's choice: they override the league's (resolvePoints).
      // `points: null` drops that choice: back to the default stamp with no marker, so the
      // league's points (or the default) apply again.
      ...(body.points === null
        ? { points: DEFAULT_CRICKET_POINTS }
        : body.points !== undefined
          ? { points: body.points as CompetitionMeta['points'], pointsExplicit: true as const }
          : {}),
    };
    if (body.points === null) delete meta.pointsExplicit;
    out.push(
      await applySeriesPatch(
        ra.tenant,
        String(s.id),
        { competition: meta, name: competitionSeriesName(name, meta), version: s.version } as never,
        ra.email ?? 'unknown',
      ),
    );
  }
  safeAudit(() =>
    auditTarget({
      type: 'competition',
      id: meta0.id,
      label: name,
      op: 'update',
      changes: competitionChanges(competitionViewOfSeries(series), competitionViewOfSeries(out)),
    }),
  );
  return c.json({ id: meta0.id, series: out });
});

/**
 * Regenerate a competition's draw (new teams, format, dates or seed). Drafts only: a released
 * competition is refused (409 `competition_released` — recall it first), and so is one with
 * results in (409 `has_results`). The old series are replaced whole.
 */
app.post('/competitions/:id/regenerate', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const id = c.req.param('id');
  const inputs = await competitionInputs(tenant);
  const current = competitionOr404(inputs.series, id);
  if (current.some((s) => s.released))
    throw new HttpError(409, 'this competition is released — recall it before regenerating', {
      code: 'competition_released',
    });
  const results = hasFeature(inputs.config, 'medicoachSync')
    ? await repo.listFixtureResults(tenant)
    : [];
  if (current.some((s) => withResults(s, results).some((f) => f.result)))
    throw new HttpError(
      409,
      'results are already in for this competition — it can’t be regenerated',
      {
        code: 'has_results',
      },
    );
  const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const spec = parseCompetitionBody({ ...(raw ?? {}), id }, inputs.clubs);
  const plan = planOrRefuse(spec);
  const oldIds = current.map((s) => String(s.id));
  // Medicoach deletes the old draw's copies (a recalled competition may have been carried) —
  // but only once the new draw landed: a rollback restores the old series, so its delete rows
  // are then never written.
  const oldDeletes: PendingScheduleSync[] = [];
  const pending = pendingOnce(tenant);
  for (const sid of oldIds)
    oldDeletes.push(
      ...(await deleteSeriesWithSync(tenant, sid, { config: inputs.config, pending })),
    );
  // Best-effort rollback, as POST /competitions does: a failed create must not lose the old
  // draw. Remove whatever new series landed (ids can coincide with the old ones), then put the
  // old series back from the in-memory `current` list with their original ids and versions.
  // Limitation: the old series' fixture officials and sync state were already deleted above
  // and are NOT restored — only drafts reach here, so that is appointments at worst.
  const written: string[] = [];
  try {
    for (const s of plan.series) {
      // Same-id recreation resets maxFixtureIdEver: reused ids rely on medicoach's
      // side-gated reclaim and the upsert-onto-delete await-carry gate.
      await createSeries(tenant, s as unknown as Series);
      written.push(s.id);
    }
  } catch (err) {
    await Promise.all(
      written.map((sid) =>
        deleteSeriesWithSync(tenant, sid, { justCreated: true }).catch(() => {}),
      ),
    );
    const restored = await Promise.all(
      current.map((s) =>
        repo.putSeries(tenant, s).then(
          () => true,
          () => false,
        ),
      ),
    );
    console.error('competition regenerate failed; old draw restored best-effort', {
      tenant,
      id,
      restored: restored.filter(Boolean).length,
      of: current.length,
      err,
    });
    const allBack = restored.every(Boolean);
    throw new HttpError(
      500,
      allBack
        ? 'the new draw could not be saved — the previous draw was restored'
        : 'the new draw could not be saved and the previous draw could not be fully restored',
      { code: 'regenerate_failed', restored: allBack },
    );
  }
  await queueSeriesDeletes(tenant, oldDeletes);
  // Config before → after and counts; the regenerated fixtures are not diffed one by one.
  safeAudit(() =>
    auditTarget({
      type: 'competition',
      id,
      label: spec.name,
      op: 'regenerate',
      changes: competitionChanges(competitionViewOfSeries(current), competitionSpecView(spec)),
    }),
  );
  safeAudit(() =>
    auditSet({
      counts: {
        seriesRemoved: oldIds.length,
        series: written.length,
        fixturesRemoved: current.reduce((n, s) => n + (s.fixtures ?? []).length, 0),
        fixturesAdded: plan.series.reduce((n, s) => n + (s.fixtures ?? []).length, 0),
      },
    }),
  );
  return c.json({
    id,
    series: await Promise.all(plan.series.map((s) => repo.getSeries(tenant, s.id))),
    warnings: plan.warnings,
    clashes: competitionClashes(plan, inputs, oldIds),
  });
});

/** Delete a competition and everything hanging off its series. Released ⇒ recall first. */
app.delete('/competitions/:id', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const series = competitionOr404(await repo.listSeries(tenant), c.req.param('id'));
  if (series.some((s) => s.released))
    throw new HttpError(409, 'this competition is released — recall it before deleting it', {
      code: 'competition_released',
    });
  const config = await repo.getTenantConfig(tenant);
  const pending = pendingOnce(tenant);
  for (const s of series)
    await queueSeriesDeletes(
      tenant,
      await deleteSeriesWithSync(tenant, String(s.id), { config, pending }),
    );
  safeAudit(() =>
    auditTarget({
      type: 'competition',
      id: c.req.param('id'),
      label: series[0].competition?.name,
      op: 'delete',
      changes: competitionChanges(competitionViewOfSeries(series), null),
    }),
  );
  safeAudit(() =>
    auditSet({
      counts: {
        series: series.length,
        fixturesRemoved: series.reduce((n, s) => n + (s.fixtures ?? []).length, 0),
      },
    }),
  );
  return c.json({ ok: true, deleted: series.map((s) => s.id) });
});

/**
 * The leagues a competition's tables resolve points from (`resolvePoints`). Season runs are
 * read only when a series came from one (competition series carry their own `leagueKey`).
 */
async function competitionLeagueContext(
  tenant: string,
  series: Series[],
  config: TenantConfig | null,
): Promise<LeagueContext> {
  const runs = series.some((s) => s.seasonRunId) ? await repo.listSeasonRuns(tenant) : [];
  return { leagues: config?.leagues ?? [], runs };
}

/** The league table(s): one per league/group series, from the medicoach results. */
app.get('/competitions/:id/standings', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const [all, config] = await Promise.all([repo.listSeries(tenant), repo.getTenantConfig(tenant)]);
  const series = competitionOr404(all, c.req.param('id'));
  const [results, leagueCtx] = await Promise.all([
    hasFeature(config, 'medicoachSync') ? repo.listFixtureResults(tenant) : [],
    competitionLeagueContext(tenant, series, config),
  ]);
  return c.json({
    id: c.req.param('id'),
    tables: series
      .filter((s) => s.competition?.role !== 'knockout')
      .map((s) => seriesTable(s, results, leagueCtx)),
  });
});

/**
 * Fill the knockout: group places from finished group tables (`allowIncomplete` to fill from
 * the tables as they stand), and later rounds from knockout results. Written as an admin edit
 * of the knockout series (version-checked; the in-season clash gate applies when released).
 */
app.post('/competitions/:id/advance', async (c) => {
  const ra = c.get('requestAuth')!;
  const body = (await c.req.json().catch(() => ({}))) as { allowIncomplete?: unknown };
  const [all, config] = await Promise.all([
    repo.listSeries(ra.tenant),
    repo.getTenantConfig(ra.tenant),
  ]);
  const series = competitionOr404(all, c.req.param('id'));
  const [results, leagueCtx] = await Promise.all([
    hasFeature(config, 'medicoachSync') ? repo.listFixtureResults(ra.tenant) : [],
    competitionLeagueContext(ra.tenant, series, config),
  ]);
  // Seeding uses the same bonus-inclusive tables as the standings route (resolvePoints).
  const { ko, fixtures, filled, waiting } = advanceCompetition(series, results, {
    allowIncomplete: body?.allowIncomplete === true,
    ...leagueCtx,
  });
  auditLabel('competition', c.req.param('id'), series[0].competition?.name);
  if (!filled) return c.json({ filled: 0, waiting });
  // The knockout series' write (applySeriesPatch) records the fixtures it filled.
  auditSet({ counts: { filled } });
  const written = await applySeriesPatch(
    ra.tenant,
    String(ko.id),
    { fixtures: fixtures.map(({ result: _r, ...f }) => f), version: ko.version } as never,
    ra.email ?? 'unknown',
  );
  return c.json({ filled, waiting, series: written });
});

/* ─── Umpire allocation ───
   A tenant umpire registry plus per-fixture appointments. Appointments are their own
   FIXOFFICIALS# items, so writing them never touches the Series item: no version bump, no
   approval reset, no clash gate. Contacts (phone/email) are admin-only. */

/**
 * Enqueue appointment notices after a committed officials write (manual PUT or workbook
 * confirm only — merges, series deletes and CLIs stay silent). Removed pairs lose their ledger
 * row (so a later re-appointment notifies again); every pair in the RESULTING set gets a
 * conditional `queued` row, which an existing row (already queued or sent) absorbs. Sends
 * happen in the OfficialNotices cron, never here. Best-effort: never throws.
 */
async function queueOfficialsNotices(
  tenant: string,
  events: Array<{
    seriesId: string;
    fixtureId: string;
    previous: FixtureOfficials | null | undefined;
    next: FixtureOfficials | null | undefined;
  }>,
): Promise<void> {
  try {
    const imp = await import('./import-umpire-appointments.js');
    for (const e of events) {
      try {
        for (const p of imp.diffOfficials(e.previous, e.next)) {
          await repo.deleteOfficialsNotify(tenant, {
            seriesId: e.seriesId,
            fixtureId: e.fixtureId,
            ...p,
          });
        }
        for (const p of imp.officialPairs(e.next)) {
          await repo.queueOfficialsNotify(tenant, {
            seriesId: e.seriesId,
            fixtureId: e.fixtureId,
            ...p,
          });
        }
      } catch (err) {
        console.error(
          `officials-notify: could not enqueue ${tenant}/${e.seriesId}/${e.fixtureId}`,
          err,
        );
        Sentry.captureException(err, {
          tags: {
            tenant,
            seriesId: e.seriesId,
            fixtureId: e.fixtureId,
            op: 'officials-notify-queue',
          },
        });
      }
    }
  } catch (err) {
    console.error(`officials-notify: could not queue notices for ${tenant}`, err);
    Sentry.captureException(err, { tags: { tenant, op: 'officials-notify-queue' } });
  }
}

/* ── Audit detail for officials (ADR 0023, task 8) ──
   Field-level old → new values for umpire and scorer records. Scorer idNumber, emergencyPhone
   and address are masked by audit.isMaskedField (recorded as changed, never the value);
   timestamps and the signup bookkeeping (source, submittedAt, consentAt) are not diffed. */

const OFFICIAL_AUDIT_FIELDS: Record<SignupRole, readonly string[]> = {
  umpire: [
    'displayName',
    'fullName',
    'aliases',
    'phone',
    'email',
    'active',
    'pending',
    'mergedInto',
  ],
  scorer: [
    'displayName',
    'fullName',
    'phone',
    'email',
    'idNumber',
    'emergencyPhone',
    'address',
    'active',
    'pending',
    'mergedInto',
  ],
};

/** The changes between two versions of an official (`before` null ⇒ create). */
const officialChanges = (
  role: SignupRole,
  before: Umpire | Scorer | null,
  after: Umpire | Scorer | null,
): AuditChange[] =>
  diffFields(
    before as unknown as Record<string, unknown> | null,
    after as unknown as Record<string, unknown> | null,
    { fields: OFFICIAL_AUDIT_FIELDS[role], refs: { mergedInto: role } },
  );

/** Record one official as an audit target, labelled with its display name. */
function auditOfficial(
  role: SignupRole,
  before: Umpire | Scorer | null,
  after: Umpire | Scorer,
  op: string,
  mentions?: AuditMention[],
): void {
  safeAudit(() => {
    auditTarget({
      type: role,
      id: after.id,
      label: after.displayName,
      op,
      changes: officialChanges(role, before, after),
      ...(mentions ? { mentions } : {}),
    });
  });
}

const officialMention = (role: SignupRole, r: Umpire | Scorer): AuditMention => ({
  type: role,
  id: r.id,
  label: r.displayName,
});

/**
 * The appointment changes of one fixture, as names with a `ref` to each official's record (so
 * the appointment shows in that official's history and an erasure scrubs the name). Umpires
 * are a set (one change per umpire added or removed); the referee, scorer and backup scorer
 * are slots (`fromRef` names the previous holder when the slot changes hands).
 */
function fixtureOfficialsChanges(
  prev: FixtureOfficials | null | undefined,
  next: FixtureOfficials,
): AuditChange[] {
  const changes: AuditChange[] = [];
  const prevUmpires = prev?.umpires ?? [];
  for (const u of prevUmpires)
    if (!next.umpires.some((x) => x.umpireId === u.umpireId))
      changes.push({ field: 'umpires', from: u.name, ref: { type: 'umpire', id: u.umpireId } });
  for (const u of next.umpires)
    if (!prevUmpires.some((x) => x.umpireId === u.umpireId))
      changes.push({ field: 'umpires', to: u.name, ref: { type: 'umpire', id: u.umpireId } });
  const slot = (
    field: string,
    type: SignupRole,
    a: { id: string; name: string } | undefined,
    b: { id: string; name: string } | undefined,
  ) => {
    if (a?.id === b?.id) return;
    const change: AuditChange = { field };
    if (a) change.from = a.name;
    if (b) change.to = b.name;
    change.ref = { type, id: (b ?? a)!.id };
    if (a && b) change.fromRef = { type, id: a.id };
    changes.push(change);
  };
  const u = (r: { umpireId: string; name: string } | undefined) =>
    r && { id: r.umpireId, name: r.name };
  const s = (r: { scorerId: string; name: string } | undefined) =>
    r && { id: r.scorerId, name: r.name };
  slot('referee', 'umpire', u(prev?.referee), u(next.referee));
  slot('scorer', 'scorer', s(prev?.scorers?.[0]), s(next.scorers?.[0]));
  slot('backupScorer', 'scorer', s(prev?.scorers?.[1]), s(next.scorers?.[1]));
  return changes;
}

/**
 * Appoint a fixture's officials: umpires (≤2), referee, scorers (≤2: scorer + backup). Each
 * key the body sends replaces that part; a key it leaves out is kept as stored — saving the
 * umpires never drops the scorers or a referee the appointments upload wrote. An appointment
 * left with nobody deletes the item. Last write wins (no version): officials live apart from
 * the series precisely so this never contends with a whole-series edit.
 */
app.put('/series/:id/fixtures/:fixtureId/officials', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const seriesId = c.req.param('id');
  const fixtureId = c.req.param('fixtureId');
  const input = parseOfficialsInput(await c.req.json().catch(() => null));
  const series = await repo.getSeries(ra.tenant, seriesId);
  if (!series) throw new HttpError(404, 'series not found');
  const fixtures = (series.fixtures ?? []) as Array<{ id?: unknown }>;
  if (!fixtures.some((f) => f.id === fixtureId)) throw new HttpError(404, 'fixture not found');
  const [umpires, scorers, stored] = await Promise.all([
    input.umpireIds || input.refereeId ? repo.listUmpires(ra.tenant) : [],
    input.scorerIds ? repo.listScorers(ra.tenant) : [],
    repo.getFixtureOfficials(ra.tenant, seriesId, fixtureId),
  ]);
  const umpireById = new Map(umpires.map((u) => [u.id, u]));
  const ref = (umpireId: string) => {
    const u = umpireById.get(umpireId);
    if (!u) throw new HttpError(400, `unknown umpire ${umpireId}`);
    if (!u.active) throw new HttpError(400, `${u.displayName} is no longer active`);
    return { umpireId, name: u.displayName };
  };
  const scorerById = new Map(scorers.map((x) => [x.id, x]));
  const scorerRef = (scorerId: string) => {
    const x = scorerById.get(scorerId);
    if (!x) throw new HttpError(400, `unknown scorer ${scorerId}`);
    if (!x.active) throw new HttpError(400, `${x.displayName} is no longer active`);
    return { scorerId, name: x.displayName };
  };
  const umpiresNext = input.umpireIds ? input.umpireIds.map(ref) : (stored?.umpires ?? []);
  const refereeNext =
    input.refereeId === null ? undefined : input.refereeId ? ref(input.refereeId) : stored?.referee;
  if (refereeNext && umpiresNext.some((u) => u.umpireId === refereeNext.umpireId))
    throw new HttpError(400, 'the referee cannot also stand as an umpire');
  const scorersNext = input.scorerIds ? input.scorerIds.map(scorerRef) : (stored?.scorers ?? []);
  const officials = {
    umpires: umpiresNext,
    ...(refereeNext ? { referee: refereeNext } : {}),
    ...(scorersNext.length ? { scorers: scorersNext } : {}),
    updatedAt: now(),
    updatedBy: ra.email ?? 'unknown',
  };
  // `stored` (read above) also feeds the notice ledger's removals. A race with another admin
  // PUT can leave a stale queued row; the cron re-checks current officials before sending.
  await repo.putFixtureOfficials(ra.tenant, seriesId, fixtureId, officials);
  safeAudit(() =>
    auditTarget({
      type: 'fixture-officials',
      id: `${seriesId}#${fixtureId}`,
      op: 'set',
      changes: fixtureOfficialsChanges(stored, officials),
    }),
  );
  await queueOfficialsNotices(ra.tenant, [
    { seriesId, fixtureId, previous: stored, next: officials },
  ]);
  return c.json({ seriesId, fixtureId, ...officials });
});

/* ── Scorer register (admin) ── same shape as umpires; see scorers.ts. */
app.get('/scorers', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  return c.json(
    (await repo.listScorers(tenant))
      .sort((a, b) => a.displayName.localeCompare(b.displayName))
      .map(flagErased)
      .map(withPossibleMatches),
  );
});

/**
 * Admin lists: each PENDING record carries its ranked merge candidates (active records only)
 * and the other pending records of the role with the same cell (`pendingDuplicates`).
 */
function withPossibleMatches<T extends Umpire | Scorer>(r: T, _i: number, all: T[]) {
  return r.pending
    ? {
        ...r,
        possibleMatches: findPossibleMatches(r, all),
        pendingDuplicates: findPendingDuplicates(r, all),
      }
    : r;
}

/**
 * The stale-review guard for Approve and a pending Merge: the body must echo the
 * `submittedAt` the admin reviewed (400 without it). A different stored value (a concurrent
 * admin action changed the record) makes it 409 `registration_changed`, and nothing is written.
 * Public submissions never modify an existing record.
 */
function reviewedSubmission(current: Umpire | Scorer, body: unknown): string {
  const s = (body as { submittedAt?: unknown } | null)?.submittedAt;
  if (typeof s !== 'string' || !s) throw new HttpError(400, 'submittedAt is required');
  if (s !== current.submittedAt) throw registrationChanged();
  return s;
}

const registrationChanged = () =>
  new HttpError(409, 'this registration was resubmitted since you opened it — review it again', {
    code: 'registration_changed',
  });

async function guardRegistration(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (err) {
    if (err instanceof repo.RegistrationChangedError) throw registrationChanged();
    throw err;
  }
}

/**
 * Approve a pending self-registration: the register's clash check runs against ACTIVE
 * records, then the record goes live (`active: true`, `pending` cleared; source,
 * submittedAt and consentAt kept). For umpires the aliases start resolving from here.
 */
app.post('/umpires/:id/approve', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const id = c.req.param('id');
  const current = await repo.getUmpire(tenant, id);
  if (!current) throw new HttpError(404, 'umpire not found');
  if (current.erasedAt)
    throw new HttpError(409, 'this umpire has been removed', { code: 'umpire_erased' });
  if (!current.pending)
    throw new HttpError(409, 'this umpire is not awaiting approval', {
      code: 'umpire_not_pending',
    });
  const submittedAt = reviewedSubmission(current, await c.req.json().catch(() => null));
  const clash = findAliasConflict(current.aliases, await repo.listUmpires(tenant), id);
  if (clash)
    throw new HttpError(409, `${clash.displayName} already answers to that name`, {
      code: 'umpire_alias_taken',
      umpireId: clash.id,
      displayName: clash.displayName,
    });
  const { pending: _p, ...rest } = current;
  const next: Umpire = { ...rest, active: true, updatedAt: now() };
  await guardRegistration(() => repo.putOfficialIfSubmittedAt(tenant, 'umpire', next, submittedAt));
  auditOfficial('umpire', current, next, 'approve');
  return c.json(next);
});

app.post('/scorers/:id/approve', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const id = c.req.param('id');
  const current = await repo.getScorer(tenant, id);
  if (!current) throw new HttpError(404, 'scorer not found');
  if (current.erasedAt)
    throw new HttpError(409, 'this scorer has been removed', { code: 'scorer_erased' });
  if (!current.pending)
    throw new HttpError(409, 'this scorer is not awaiting approval', {
      code: 'scorer_not_pending',
    });
  const submittedAt = reviewedSubmission(current, await c.req.json().catch(() => null));
  const clash = findScorerNameClash(current.displayName, await repo.listScorers(tenant), id);
  if (clash)
    throw new HttpError(409, `${clash.displayName} is already in the register`, {
      code: 'scorer_name_taken',
      scorerId: clash.id,
      displayName: clash.displayName,
    });
  const { pending: _p, ...rest } = current;
  const next: Scorer = { ...rest, active: true, updatedAt: now() };
  await guardRegistration(() => repo.putOfficialIfSubmittedAt(tenant, 'scorer', next, submittedAt));
  auditOfficial('scorer', current, next, 'approve');
  return c.json(next);
});

/**
 * Merge a PENDING submission into an existing entry (the merge routes branch here when the
 * source is pending): fill-blanks, an explicit per-field choice for a held phone/email that
 * differs (409 `contact_choice_required` otherwise), no alias move, consent carried. The
 * target is written BEFORE the source is deleted, so a crash never loses the submission.
 */
async function mergePendingOfficial<T extends Umpire | Scorer>(
  c: Context<HonoEnv>,
  role: SignupRole,
  source: T,
  target: T | null,
  body: { contact?: unknown; submittedAt?: unknown } | null,
) {
  const { tenant } = c.get('requestAuth')!;
  const submittedAt = reviewedSubmission(source, body);
  if (!target) throw new HttpError(404, `target ${role} not found`);
  if (!target.active || target.pending)
    throw new HttpError(409, `cannot merge into an inactive ${role}`);
  const choice = parseContactChoice(body?.contact);
  const at = now();
  const { next, conflicts } = planPendingMerge(role, source, target, choice, at);
  if (conflicts.length)
    throw new HttpError(409, 'choose which contact details to keep', {
      code: 'contact_choice_required',
      conflicts,
    });
  if (role === 'umpire') {
    // A filled-in full name joins the target's alias set exactly as an Edit would (display +
    // full name over the existing aliases; nothing else of the source's), and must not take
    // a name another active umpire already answers to.
    const t = target as Umpire;
    const n = next as Umpire;
    if (n.fullName !== t.fullName) {
      n.aliases = applyUmpireInput(t, { fullName: n.fullName }, t.id, at).aliases;
      const clash = findAliasConflict(n.aliases, await repo.listUmpires(tenant), t.id);
      if (clash)
        throw new HttpError(409, `${clash.displayName} already answers to that name`, {
          code: 'umpire_alias_taken',
          umpireId: clash.id,
          displayName: clash.displayName,
        });
    }
  }
  const previous = { phone: target.phone ?? null, email: target.email ?? null };
  // Re-check just before writing; the source delete below is conditional as well.
  const fresh =
    role === 'umpire'
      ? await repo.getUmpire(tenant, source.id)
      : await repo.getScorer(tenant, source.id);
  if (fresh?.submittedAt !== submittedAt) throw registrationChanged();
  if (role === 'umpire') await repo.putUmpire(tenant, next as Umpire);
  else await repo.putScorer(tenant, next as Scorer);
  // Recorded before the source delete: a 409 there still leaves the committed target write.
  // The source is named WITHOUT a label: this entry is flushed after the scrub below.
  safeAudit(() =>
    auditOfficial(role, target, next, 'merge', [
      { type: role, id: source.id },
      officialMention(role, target),
    ]),
  );
  auditTarget({ type: role, id: source.id, op: 'delete' });
  auditSet({ counts: { repointed: 0 } });
  // The submission is hard-deleted, so it never joins an erase set: its audit entries (the
  // signup, any edits) lose its names and values now, while it still exists (as Reject does).
  await repo.scrubAuditForEntity(tenant, role, [source.id], {
    placeholder: ERASED_PLACEHOLDER[role],
  });
  await guardRegistration(() =>
    repo.deleteOfficialIfSubmittedAt(tenant, role, source.id, submittedAt),
  );
  // No registry ids in the log (they are name slugs).
  console.info(`[official-merge] ${tenant} ${role}: pending registration merged`);
  return c.json({ target: next, previous, repointed: 0 });
}

/** Erased stubs stay in the admin lists (name lookups, rating roll-ups) flagged for the views. */
function flagErased<T extends { erasedAt?: string }>(r: T): T & { erased?: true } {
  return r.erasedAt ? { ...r, erased: true } : r;
}

/**
 * Erase an official (docs/api/officials.md): personal details wiped, an anonymous stub kept,
 * not-yet-played fixtures vacated. A pending self-registration nobody references is
 * hard-deleted (Reject). Re-running on an erased record completes a half-finished erase.
 */
async function eraseOfficialRoute(c: Context<HonoEnv>, role: OfficialRoleKind) {
  const ra = c.get('requestAuth')!;
  try {
    const { auditId, counts, ...result } = await eraseOfficial(
      repo,
      ra.tenant,
      role,
      c.req.param('id')!,
      ra.email ?? 'admin',
    );
    // PII-free: the op and counts only (the middleware strips labels on erasing routes).
    safeAudit(() =>
      auditTarget({
        type: role,
        id: c.req.param('id')!,
        op: result.hardDeleted ? 'delete' : 'erase',
      }),
    );
    auditSet({ counts: { ...counts } });
    // Never the registry id (a name slug): role, outcome, counts and the audit row id.
    console.info(
      `[official-erase] ${ra.tenant} ${role}: ${result.hardDeleted ? 'hard-deleted' : 'erased'} by ${ra.email} audit=${auditId} ${JSON.stringify(counts)}`,
    );
    return c.json(result);
  } catch (err) {
    // Raised only before anything is written (the record lookup).
    if (err instanceof OfficialNotFoundError) throw new HttpError(404, err.message);
    if (err instanceof repo.CaptainsReportStateError) {
      // Step 4 refused after the stubs and fixtures were written: a half-finished erase
      // (a re-run completes it), so the entry stays, as `failed`.
      auditSet({ action: `${role}.delete` });
      throw new HttpError(409, err.message);
    }
    throw err;
  }
}

async function eraseOfficialPreviewRoute(c: Context<HonoEnv>, role: OfficialRoleKind) {
  const ra = c.get('requestAuth')!;
  try {
    return c.json(await previewOfficialErase(repo, ra.tenant, role, c.req.param('id')!));
  } catch (err) {
    if (err instanceof OfficialNotFoundError) throw new HttpError(404, err.message);
    throw err;
  }
}

app.get('/scorers/:id/erase-preview', requireAdmin, (c) => eraseOfficialPreviewRoute(c, 'scorer'));
app.delete('/scorers/:id', requireAdmin, (c) => eraseOfficialRoute(c, 'scorer'));
app.get('/umpires/:id/erase-preview', requireAdmin, (c) => eraseOfficialPreviewRoute(c, 'umpire'));
app.delete('/umpires/:id', requireAdmin, (c) => eraseOfficialRoute(c, 'umpire'));

app.post('/scorers', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const input = parseScorerInput(await c.req.json().catch(() => null), 'create');
  const existing = await repo.listScorers(tenant);
  const clash = findScorerNameClash(input.displayName!, existing);
  if (clash)
    throw new HttpError(409, `${clash.displayName} is already in the register`, {
      code: 'scorer_name_taken',
      scorerId: clash.id,
      displayName: clash.displayName,
    });
  const stem = scorerIdFor(input.displayName!);
  const taken = new Set(existing.map((x) => x.id));
  const id = taken.has(stem) ? `${stem}-${randomUUID().slice(0, 6)}` : stem;
  const scorer = applyScorerInput(undefined, input, id, now());
  try {
    await repo.createScorer(tenant, scorer);
  } catch (err) {
    if (err instanceof repo.ScorerExistsError)
      throw new HttpError(409, 'a scorer with that id already exists');
    throw err;
  }
  auditOfficial('scorer', null, scorer, 'create');
  return c.json(scorer, 201);
});

app.patch('/scorers/:id', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const id = c.req.param('id');
  const input = parseScorerInput(await c.req.json().catch(() => null), 'patch');
  const current = await repo.getScorer(tenant, id);
  if (!current) throw new HttpError(404, 'scorer not found');
  // An erased stub holds no personal details and must stay that way.
  if (current.erasedAt)
    throw new HttpError(409, 'this scorer has been removed', { code: 'scorer_erased' });
  // A self-registration is activated only through Approve (which runs the clash checks).
  if (current.pending && input.active === true)
    throw new HttpError(409, 'approve this registration instead of reactivating it', {
      code: 'scorer_pending',
    });
  if (current.mergedInto && input.active === true)
    throw new HttpError(409, 'a merged scorer cannot be reactivated');
  if (input.displayName !== undefined) {
    const clash = findScorerNameClash(input.displayName, await repo.listScorers(tenant), id);
    if (clash)
      throw new HttpError(409, `${clash.displayName} is already in the register`, {
        code: 'scorer_name_taken',
        scorerId: clash.id,
        displayName: clash.displayName,
      });
  }
  const next = applyScorerInput(current, input, id, now());
  const saved = await repo.putScorer(tenant, next);
  auditOfficial('scorer', current, next, 'update');
  return c.json(saved);
});

/**
 * Merge a duplicate scorer (`:id`, the source) into `targetId`: every appointment naming the
 * source now names the target, and the source is deactivated with `mergedInto` set. Same
 * contract as the umpire merge (409 `scorer_already_merged` on a re-merge; source retired LAST
 * so a part-failed merge can be re-run). Scorers have no aliases to adopt.
 */
app.post('/scorers/:id/merge', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const sourceId = c.req.param('id');
  const body = (await c.req.json().catch(() => null)) as {
    targetId?: unknown;
    contact?: unknown;
    submittedAt?: unknown;
  } | null;
  const targetId = typeof body?.targetId === 'string' ? body.targetId.trim() : '';
  if (!targetId) throw new HttpError(400, 'targetId is required');
  if (targetId === sourceId) throw new HttpError(400, 'cannot merge a scorer into itself');
  const [source, target] = await Promise.all([
    repo.getScorer(ra.tenant, sourceId),
    repo.getScorer(ra.tenant, targetId),
  ]);
  if (!source) throw new HttpError(404, 'scorer not found');
  if (source.erasedAt || target?.erasedAt)
    throw new HttpError(409, 'a removed scorer cannot be merged', { code: 'scorer_erased' });
  if (source.pending) return mergePendingOfficial(c, 'scorer', source, target, body);
  if (source.mergedInto) {
    const into = await repo.getScorer(ra.tenant, source.mergedInto);
    const name = into?.displayName ?? source.mergedInto;
    throw new HttpError(409, `${source.displayName} is already merged into ${name}`, {
      code: 'scorer_already_merged',
      mergedInto: source.mergedInto,
      mergedIntoName: name,
    });
  }
  if (!target) throw new HttpError(404, 'target scorer not found');
  if (!target.active) throw new HttpError(409, 'cannot merge into an inactive scorer');
  const at = now();
  const targetRef = { scorerId: target.id, name: target.displayName };
  let repointed = 0;
  // Notification-silent, like the umpire merge: this collapses two entries for the same
  // person, who was already notified of these appointments under the duplicate.
  // Accepted race (like the officials PUT's ledger race): this is a read-modify-write over the
  // listed rows, so an admin officials PUT landing between the list and a row's put is
  // overwritten with the merge's copy. The window is milliseconds and admin-only; no
  // conditional writes.
  for (const row of await repo.listFixtureOfficials(ra.tenant)) {
    if (!row.scorers?.some((x) => x.scorerId === sourceId)) continue;
    // Slot order is kept; source and target both on one fixture collapse to one entry.
    const scorers: NonNullable<typeof row.scorers> = [];
    for (const x of row.scorers) {
      const next = x.scorerId === sourceId ? targetRef : x;
      if (!scorers.some((y) => y.scorerId === next.scorerId)) scorers.push(next);
    }
    // putFixtureOfficials REPLACES the item, so start from the stored row: the umpires, the
    // referee and any future field must survive a scorer merge.
    const { seriesId, fixtureId, ...stored } = row;
    await repo.putFixtureOfficials(ra.tenant, seriesId, fixtureId, {
      ...stored,
      scorers,
      updatedAt: at,
      updatedBy: ra.email ?? 'unknown',
    });
    repointed++;
  }
  const mergeLog = { tenant: ra.tenant, sourceId, targetId, repointed };
  console.log(JSON.stringify({ msg: 'scorer-merge', ...mergeLog }));
  Sentry.addBreadcrumb({
    category: 'merge',
    message: 'scorer-merge',
    level: 'info',
    data: mergeLog,
  });
  const retiredSource = { ...source, active: false, mergedInto: target.id, updatedAt: at };
  await repo.putScorer(ra.tenant, retiredSource);
  // Scorers have no aliases to adopt: the surviving record itself is unchanged.
  const mentions = [officialMention('scorer', source), officialMention('scorer', target)];
  auditOfficial('scorer', target, target, 'merge', mentions);
  auditOfficial('scorer', source, retiredSource, 'merge-source');
  auditSet({ counts: { repointed } });
  return c.json({ target, source: retiredSource, repointed });
});

/**
 * After a result confirmation (or its withdrawal): re-check the downloaded results posts
 * whose weekend holds this fixture ("Result now confirmed by the office" is a change), and
 * alert their downloaders (result-posts-watch.ts). First those weekends are flagged `checkDue`
 * (a cheap guarded write each, awaited); then the check runs inline on those weekends (no
 * second listing), bounded by the route's wait (RESULT_POSTS_CONFIRM_WAIT_MS, 3 s) both as
 * its own deadline and as a race. Nothing is sent after the response: when the wait ends the
 * gate closes and the check claims no notice; a notice already claimed is awaited before
 * answering. A check and notice step that finish clear `checkDue`; anything left keeps it,
 * and the next cron run (which always reloads `checkDue` weekends) checks and alerts. `known`
 * passes the config and series the route already read. Never throws.
 */
async function resultPostsAfterConfirmation(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  known: { config?: TenantConfig | null; series?: { fixtures?: unknown[] } | null } = {},
): Promise<void> {
  const waitMs = resultPostsConfirmWaitMs();
  const config = known.config !== undefined ? known.config : await repo.getTenantConfig(tenant);
  const weekends = await markResultPostsConfirmationDue(tenant, seriesId, fixtureId, {
    repo,
    config,
    ...(known.series ? { series: known.series } : {}),
  });
  if (!weekends.length) return;
  const gate = createResultPostsWaitGate();
  const check = checkResultPostsChanges(
    tenant,
    { kind: 'confirmation', seriesId, fixtureId },
    { repo, config, weekends, gate, deadlineMs: Date.now() + waitMs },
  ).catch((err: unknown) =>
    console.warn(
      `[result-posts] ${tenant}: confirmation check failed — ${err instanceof Error ? err.name : 'error'}`,
    ),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    check.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), waitMs);
    }),
  ]);
  clearTimeout(timer);
  // Out of time: close the gate. A notice already claimed is finished before the response
  // (a Lambda may freeze once it answers); anything else is the cron's (`checkDue`).
  if (!finished && gate.close()) await check;
}

/**
 * The office confirms a fixture's result ("checked and validated"). The body names the
 * `recordedAt` of the result the admin LOOKED AT; if medicoach has since sent a newer result
 * (or cleared it) the confirmation is refused with 409 `result_changed` and the current
 * result, so nobody confirms figures they didn't see. A confirmation stays tied to that
 * result: a later result from medicoach shows as "changed since confirmed" until re-checked.
 */
app.post('/series/:id/fixtures/:fixtureId/result/confirm', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const seriesId = c.req.param('id');
  const fixtureId = c.req.param('fixtureId');
  const body = (await c.req.json().catch(() => null)) as {
    recordedAt?: unknown;
    note?: unknown;
  } | null;
  if (!body || typeof body.recordedAt !== 'string' || !Number.isFinite(Date.parse(body.recordedAt)))
    throw new HttpError(400, 'recordedAt (the result you checked) is required');
  if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 500))
    throw new HttpError(400, 'note must be text of at most 500 characters');
  // Who confirmed it is stored by opaque id: a token without one cannot be recorded.
  const confirmer = ra.sub?.trim() ?? '';
  if (!confirmer)
    throw new HttpError(400, 'your sign-in has no user id, so the confirmation cannot be recorded');
  const config = await repo.getTenantConfig(ra.tenant);
  if (!hasFeature(config, 'medicoachSync'))
    throw new HttpError(409, 'results come from the medicoach sync, which is off for this union');
  const series = await repo.getSeries(ra.tenant, seriesId);
  if (!series) throw new HttpError(404, 'series not found');
  if (!((series.fixtures ?? []) as Array<{ id?: unknown }>).some((f) => f.id === fixtureId))
    throw new HttpError(404, 'fixture not found');
  const stored = await repo.getFixtureResult(ra.tenant, seriesId, fixtureId);
  const view = stored ? toResultView(stored) : null;
  if (!view)
    throw new HttpError(409, 'this fixture has no result to confirm', { code: 'no_result' });
  if (isoInstant(body.recordedAt) !== isoInstant(view.recordedAt))
    throw new HttpError(
      409,
      'medicoach has sent a newer result since you loaded this page — check it, then confirm',
      { code: 'result_changed', result: view },
    );
  const conf = await repo.putResultConfirmation(ra.tenant, {
    seriesId,
    fixtureId,
    recordedAt: view.recordedAt,
    confirmedAt: now(),
    // The confirmer's opaque id, never their email (ADR 0027): named on read from the profile.
    confirmedBy: confirmer,
    ...(typeof body.note === 'string' && body.note.trim() ? { note: body.note.trim() } : {}),
  });
  // Stored already: the label is display only. If the profile read fails, or there is no
  // profile (a dev identity), the token's own email labels it; with no email either, a failed
  // read is the neutral "Admin" (as GET /series shows it), never "Former staff member".
  const users = await repo.getUserDisplays([confirmer]).catch((err: unknown) => {
    console.warn(
      `[result-confirm] confirmer label unavailable: ${err instanceof Error ? err.name : 'error'}`,
    );
    return null;
  });
  const label = users ? confirmerLabel(confirmer, users) : UNRESOLVED_CONFIRMER_LABEL;
  const confirmation = {
    ...conf,
    confirmedByLabel:
      (label === FORMER_STAFF_LABEL || label === UNRESOLVED_CONFIRMER_LABEL) && ra.email
        ? ra.email
        : label,
  };
  auditResultConfirmation(series, fixtureId, view.confirmation ? view : null, {
    ...view,
    confirmation,
  });
  await resultPostsAfterConfirmation(ra.tenant, seriesId, fixtureId, { config, series });
  return c.json(confirmation);
});

/** Withdraw a confirmation (confirmed by mistake). Idempotent. */
app.delete('/series/:id/fixtures/:fixtureId/result/confirm', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  // Audit only: what was confirmed (the "before"), and the series for the match label — read
  // side by side, each failure reported and recording less (an unknown "before": no diff),
  // never failing the request (the delete stays idempotent, whatever the reads find).
  const [previous, series] = await Promise.all([
    auditOnlyRead(() =>
      repo.getResultConfirmation(ra.tenant, c.req.param('id'), c.req.param('fixtureId')),
    ),
    auditOnlyRead(() => repo.getSeries(ra.tenant, c.req.param('id'))),
  ]);
  await repo.deleteResultConfirmation(ra.tenant, c.req.param('id'), c.req.param('fixtureId'));
  auditResultConfirmation(
    auditKnown(series) && series ? series : { id: c.req.param('id') },
    c.req.param('fixtureId'),
    !auditKnown(previous)
      ? previous
      : previous
        ? { recordedAt: previous.recordedAt, confirmation: previous }
        : null,
    null,
  );
  await resultPostsAfterConfirmation(ra.tenant, c.req.param('id'), c.req.param('fixtureId'), {
    ...(auditKnown(series) && series ? { series } : {}),
  });
  return c.json({ ok: true });
});

/**
 * Result corrections (contract §9, plan "correct a fixture result"). A union admin corrects a
 * recent fixture's result with medicoach's summary scorecard; medicoach stays the owner of the
 * result (ADR 0016) and the corrected result comes back through the normal pull.
 *
 * Both routes need: an admin, the union's medicoach sync on (409 `medicoach_sync_off`), a
 * fixture whose result medicoach owns (409 `fixture_not_synced`) and a configured medicoach
 * connection (409 `medicoach_not_configured`). Medicoach's own refusals pass through with
 * their HTTP status and `code` (plus `problems` / `reconcile` / `rev` / `window`); medicoach
 * unreachable or off-contract is 502 `medicoach_unreachable`; medicoach refusing smart club's
 * signature (401/403: a wrong shared secret) is 502 `medicoach_auth_failed`, reported to Sentry.
 */
async function correctionTarget(tenant: string, seriesId: string, fixtureId: string) {
  const config = await repo.getTenantConfig(tenant);
  if (!hasFeature(config, 'medicoachSync'))
    throw new HttpError(409, 'results come from the medicoach sync, which is off for this union', {
      code: 'medicoach_sync_off',
    });
  const series = await repo.getSeries(tenant, seriesId);
  if (!series) throw new HttpError(404, 'series not found');
  const fixture = (
    (series.fixtures ?? []) as Array<IdentityFixture & { id?: unknown; dateTbc?: boolean }>
  ).find((f) => f?.id === fixtureId);
  if (!fixture) throw new HttpError(404, 'fixture not found');
  if (!seriesIsSyncMapped(tenant, series, config))
    throw new HttpError(409, "medicoach doesn't keep this fixture's result", {
      code: 'fixture_not_synced',
    });
  const timeoutMs = medicoachCorrectionTimeoutMs();
  const deps = {
    url: medicoachSyncUrl(),
    secret: medicoachSyncSecret(),
    ...(timeoutMs ? { timeoutMs } : {}),
  };
  if (!deps.url || !deps.secret)
    throw new HttpError(409, 'the medicoach connection is not configured here (dry run)', {
      code: 'medicoach_not_configured',
    });
  return { series, fixture, ref: fixtureSyncRef(tenant, seriesId, fixture), deps };
}

/**
 * The fixture's stored result, narrowly: `{ recordedAt, summary }`, or null when there is none
 * (or it was cleared). What the Results tab polls after a correction, instead of refetching
 * every series: one GetItem on this tenant's FIXRESULT# row. Admins only, like the correction.
 */
app.get('/series/:id/fixtures/:fixtureId/result', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const stored = await repo.getFixtureResult(
    ra.tenant,
    c.req.param('id'),
    c.req.param('fixtureId'),
  );
  const view = stored ? toResultView(stored) : null;
  return c.json(view ? { recordedAt: view.recordedAt, summary: view.summary } : null);
});

/**
 * Medicoach's refusal → the same status and code; a ref smart club cannot send → 500; anything
 * else → 502.
 */
function correctionHttpError(
  err: unknown,
  at: { tenant: string; seriesId: string; fixtureId: string },
): never {
  if (err instanceof UnsafePathSegmentError) {
    // Our data, never the admin's doing: the fixture's ref can't travel as a literal path
    // segment, so medicoach could never verify it. Nothing was sent. Page us with the tenant,
    // series and fixture ids; never the ref itself.
    Sentry.captureException(err, {
      level: 'error',
      tags: { feature: 'result-correction', segment: err.kind, tenant: at.tenant },
      extra: { seriesId: at.seriesId, fixtureId: at.fixtureId },
    });
    throw new HttpError(
      500,
      "this fixture's reference can't be sent to medicoach — nothing was changed",
      {
        code: 'fixture_ref_unsendable',
      },
    );
  }
  if (err instanceof MedicoachCorrectionAuthError) {
    // Never the admin's doing, and every correction fails until the secret is fixed: page us.
    Sentry.captureException(err, {
      level: 'error',
      tags: {
        feature: 'result-correction',
        medicoachStatus: String(err.status),
        ...(err.syncKeyCode ? { medicoachCode: err.syncKeyCode } : {}),
      },
    });
    throw new HttpError(502, "medicoach refused smart club's credentials — nothing was changed", {
      code: 'medicoach_auth_failed',
      ...(err.syncKeyCode ? { technical: `HTTP ${err.status} ${err.syncKeyCode}` } : {}),
    });
  }
  if (err instanceof MedicoachCorrectionError)
    throw new HttpError(err.status, err.message, { ...err.extra, code: err.code });
  if (err instanceof MedicoachCorrectionUnavailableError)
    throw new HttpError(502, "medicoach couldn't be reached — try again in a minute", {
      code: 'medicoach_unreachable',
      technical: err.message,
    });
  throw err;
}

/** The prefill: what medicoach knows about the fixture's result, for the editor. */
app.get('/series/:id/fixtures/:fixtureId/result/correction', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const seriesId = c.req.param('id');
  const fixtureId = c.req.param('fixtureId');
  const { ref, deps, fixture } = await correctionTarget(ra.tenant, seriesId, fixtureId);
  try {
    const res = await getCorrectionPrefill(ra.tenant, ref, deps);
    if (res.status === 'dry-run')
      throw new HttpError(409, 'the medicoach connection is not configured here (dry run)', {
        code: 'medicoach_not_configured',
      });
    // A fixture whose date is still TBC has no match day here, whatever placeholder date
    // medicoach holds: smart club's window is closed (the submit refuses it too), so the editor
    // opens read only, saying why.
    const data: ResultCorrectionPrefill = fixture.dateTbc
      ? { ...res.data, window: correctionWindow(fixture.date, new Date(), true) }
      : res.data;
    return c.json(data);
  } catch (err) {
    return correctionHttpError(err, { tenant: ra.tenant, seriesId, fixtureId });
  }
});

/**
 * Submit a correction. Smart club pre-checks the window (fixture day → day + 8, SAST; 409
 * `correction_window_closed`), then forwards the draft with the client's idempotency key and
 * the admin as the actor. On success it audits the change (from medicoach's answer), arms the
 * "confirmed for the admin" of the corrected result (`correction-confirm.ts`) and queues a
 * sync run for the union in the sync Lambda — never a pull inside this request.
 */
app.post('/series/:id/fixtures/:fixtureId/result/correction', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const seriesId = c.req.param('id');
  const fixtureId = c.req.param('fixtureId');
  const body = (await c.req.json().catch(() => null)) as Partial<
    Record<keyof ResultCorrectionSubmitBody, unknown>
  > | null;
  if (!body || typeof body.draft !== 'object' || body.draft === null || Array.isArray(body.draft))
    throw new HttpError(400, 'draft (the summary scorecard) is required');
  if (typeof body.rev !== 'number' || !Number.isInteger(body.rev) || body.rev < 0)
    throw new HttpError(400, "rev must be the prefill's rev");
  // A UUID, as medicoach requires (it would refuse anything else with BAD_REQUEST).
  if (
    typeof body.idempotencyKey !== 'string' ||
    !CorrectionIdempotencyKeySchema.safeParse(body.idempotencyKey).success
  )
    throw new HttpError(400, 'idempotencyKey must be a UUID');
  if (body.overwriteScorerDraft !== undefined && typeof body.overwriteScorerDraft !== 'boolean')
    throw new HttpError(400, 'overwriteScorerDraft must be true or false');
  if (
    body.replaceUnfinishedLiveBook !== undefined &&
    typeof body.replaceUnfinishedLiveBook !== 'boolean'
  )
    throw new HttpError(400, 'replaceUnfinishedLiveBook must be true or false');
  if (
    body.liveRev !== undefined &&
    body.liveRev !== null &&
    !(typeof body.liveRev === 'number' && Number.isInteger(body.liveRev) && body.liveRev >= 0)
  )
    throw new HttpError(400, "liveRev must be the prefill's liveRev");
  if (body.actorName !== undefined && typeof body.actorName !== 'string')
    throw new HttpError(400, 'actorName must be text');
  const actorName = typeof body.actorName === 'string' ? normalizeDisplayName(body.actorName) : '';
  // The name is self-typed: it must never pose as an identity (an email, markup, a link) in
  // medicoach's records, smart club's Activity view or the saved profile.
  const nameProblem = actorName ? displayNameProblem(actorName) : null;
  if (nameProblem) throw new HttpError(400, nameProblem, { code: 'invalid_actor_name' });
  // Medicoach records who corrected it (by email), and the confirmation names them (by their
  // opaque id): never 'unknown'.
  const email = ra.email?.trim() ?? '';
  if (!email)
    throw new HttpError(
      400,
      'your sign-in has no email address, so the correction cannot be recorded',
    );
  if (!ra.sub?.trim())
    throw new HttpError(400, 'your sign-in has no user id, so the correction cannot be recorded');
  const { series, fixture, ref, deps } = await correctionTarget(ra.tenant, seriesId, fixtureId);
  const window = correctionWindow(fixture.date, new Date(), fixture.dateTbc === true);
  if (!window.open)
    throw new HttpError(
      409,
      window.closesAt
        ? 'results can be corrected from the match day until 7 days after it'
        : "this fixture has no confirmed date, so its result can't be corrected here",
      { code: 'correction_window_closed', window },
    );
  // The audit's "before": the result smart club holds now, snapshotted per idempotency key
  // BEFORE medicoach is asked. A retry with the same key keeps the first snapshot, so a lost
  // answer followed by the cron storing the corrected result cannot turn "before" into "after".
  // Back-to-back corrections: while the previous correction (another key) has not synced yet,
  // what medicoach holds — and what this one replaces — is THAT correction's result, not the
  // stale one smart club still stores. Its pending row carries it.
  const [held, previous] = await Promise.all([
    repo.getFixtureResult(ra.tenant, seriesId, fixtureId),
    repo.getPendingCorrection(ra.tenant, seriesId, fixtureId),
  ]);
  const unsynced =
    previous &&
    !previous.appliedAt &&
    previous.result &&
    previous.idempotencyKey !== body.idempotencyKey &&
    !(held?.recordedAt && isoInstant(held.recordedAt) >= previous.expectedRecordedAt)
      ? previous
      : null;
  const intent = await repo.putCorrectionIntent(ra.tenant, {
    seriesId,
    fixtureId,
    idempotencyKey: body.idempotencyKey,
    before: unsynced?.result
      ? { ...unsynced.result, recordedAt: unsynced.expectedRecordedAt }
      : held
        ? {
            homeScore: held.homeScore ?? null,
            awayScore: held.awayScore ?? null,
            winner: held.winner ?? null,
            method: held.method ?? null,
            summary: held.summary ?? null,
            recordedAt: held.recordedAt ?? null,
          }
        : null,
    at: now(),
    // Who sent it: if the answer is lost and nobody retries, the sync's reconcile sweep records
    // the correction in their name. The email expires with the snapshot (30 days).
    actor: {
      sub: ra.sub,
      email,
      ...(actorName ? { name: actorName } : {}),
      role: ra.membership.role,
      ...((c.get('auth')?.memberships ?? []).some(
        (m) => m.tenantId === PLATFORM_TENANT && m.role === 'operator',
      )
        ? { operator: true }
        : {}),
    },
  });
  let outcome: ResultCorrectionOutcome;
  try {
    const res = await submitCorrection(
      ref,
      {
        tenant: ra.tenant,
        rev: body.rev,
        // The live book's revision the admin saw: medicoach refuses if balls came in since.
        ...(body.liveRev !== undefined ? { liveRev: body.liveRev as number | null } : {}),
        idempotencyKey: body.idempotencyKey,
        ...(body.overwriteScorerDraft !== undefined
          ? { overwriteScorerDraft: body.overwriteScorerDraft }
          : {}),
        ...(body.replaceUnfinishedLiveBook !== undefined
          ? { replaceUnfinishedLiveBook: body.replaceUnfinishedLiveBook }
          : {}),
        draft: body.draft,
        // The name the admin gave in the dialog; the email when they gave none.
        actor: { name: actorName || email, email },
      },
      deps,
    );
    if (res.status === 'dry-run')
      throw new HttpError(409, 'the medicoach connection is not configured here (dry run)', {
        code: 'medicoach_not_configured',
      });
    outcome = res.data;
  } catch (err) {
    // A definite refusal changed nothing in medicoach, and the dialog may resend the same key
    // with an edited card: drop the snapshot so that attempt reads "before" afresh. Kept when
    // the outcome is unknown (5xx, unreachable) or the key is already bound to an applied
    // correction (IDEMPOTENCY_KEY_REUSED): a retry of that one still needs the original.
    if (err instanceof MedicoachCorrectionError && err.code !== 'IDEMPOTENCY_KEY_REUSED')
      await repo
        .deleteCorrectionIntent(ra.tenant, seriesId, fixtureId, body.idempotencyKey, intent.at)
        .catch((e: unknown) => Sentry.captureException(e));
    return correctionHttpError(err, { tenant: ra.tenant, seriesId, fixtureId });
  }
  if (actorName) await rememberDisplayName(ra.sub, ra.email, actorName);
  // The same bookkeeping the sync's reconcile sweep runs for an answer that never arrived
  // (`recordAppliedCorrection`): the pending "confirmed for the admin" naming the EXACT result
  // medicoach stamped (`result.recordedAt`), the once-only audit entry, the intent's open-index
  // row cleared, and the confirmation applied at once if the cron already stored the result.
  // A retry arms nothing new but finishes what the first attempt may not have; a replay, a
  // retry or a refusal never records a second entry. The route is a `skip` in the registry, so
  // the entry recorded here is the ONLY one the request writes.
  await recordAppliedCorrection(
    repo,
    { tenant: ra.tenant, series, fixtureId, intent, outcome, correctedBy: ra.sub },
    (record) => {
      // The name given in the dialog rides along as self-reported: Activity labels the entry
      // by the signed-in email and shows the name only as a secondary "Name given" line.
      auditSet({ action: CORRECTION_AUDIT_ACTION, ...(actorName ? { actorName } : {}) });
      record();
    },
  );
  const syncQueued = await queueTenantSync(ra.tenant, 'result-correction');
  return c.json({ ok: true, corrected: outcome, syncQueued } satisfies ResultCorrectionResponse);
});

/**
 * Keep the name an admin gave in the correction dialog on their profile (`displayName`), so the
 * next correction prefills it (GET /me). Best effort, after medicoach accepted the correction: a
 * failure only means the name is asked for again. Written only when it differs.
 *
 * A missing profile is created (membership-less, holding the name) ONLY on the offline stack
 * (`LOCAL_AUTH=1`), whose dev-auth identities no invite ever wrote. Anywhere else a missing
 * profile means the user was offboarded while their token was still valid: nothing is created,
 * and only a breadcrumb (no name, no email) records the skip. Exported for its tests.
 */
export async function rememberDisplayName(sub: string, email: string, displayName: string) {
  try {
    const user = await repo.getUser(sub);
    if (user?.displayName === displayName) return;
    const createAs = process.env.LOCAL_AUTH === '1' ? { email } : undefined;
    const saved = await repo.setUserDisplayName(sub, displayName, createAs);
    if (!saved)
      Sentry.addBreadcrumb({
        category: 'result-correction',
        message: 'display name not saved: no profile (offboarded)',
        level: 'info',
      });
  } catch (err) {
    Sentry.captureException(err);
  }
}

/**
 * Audit a result confirmation (target `fixture-result`, id `<seriesId>#<fixtureId>`, labelled
 * `<home> v <away>` with the club behind each side when the series could be read):
 * `confirmed` and the confirmed result's `recordedAt` and scores before → after (the note is
 * free text: masked); the series is mentioned so it sits in the series' history.
 */
function auditResultConfirmation(
  series: Pick<Series, 'id'> & Partial<Pick<Series, 'name' | 'fixtures' | 'participants'>>,
  fixtureId: string,
  /** AUDIT_UNKNOWN (a failed audit-only read): the target is recorded with no diff. */
  before: { recordedAt?: string; confirmation?: { note?: string } | null } | null | AuditUnknown,
  after: (Partial<FixtureResultView> & { confirmation?: { note?: string } | null }) | null,
): void {
  safeAudit(() => {
    const fixture = ((series.fixtures ?? []) as Array<Record<string, unknown>>).find(
      (f) => f?.id === fixtureId,
    );
    const team = seriesTeamName(series);
    const club = seriesTeamClub(series);
    const match = fixture
      ? matchLabel([
          [team(fixture.home), club(fixture.home)],
          [team(fixture.away), club(fixture.away)],
        ])
      : { label: '' };
    const side = (
      x: typeof after | { recordedAt?: string; confirmation?: { note?: string } | null } | null,
    ) =>
      x
        ? {
            confirmed: true,
            recordedAt: x.recordedAt,
            ...('homeScore' in x ? { homeScore: x.homeScore, awayScore: x.awayScore } : {}),
            ...('winner' in x ? { winner: x.winner } : {}),
            note: x.confirmation?.note,
          }
        : { confirmed: false };
    auditTarget({
      type: 'fixture-result',
      id: `${series.id}#${fixtureId}`,
      ...(match.label ? match : {}),
      op: after ? 'confirm' : 'unconfirm',
      changes: auditKnown(before)
        ? diffFields(side(before), side(after), {
            fields: ['confirmed', 'recordedAt', 'homeScore', 'awayScore', 'winner', 'note'],
          })
        : [],
      mentions: [{ type: 'series', id: String(series.id), label: series.name }],
    });
  });
}

/**
 * Appointment-notice status per official for one series (the editor's badges). Whitelisted
 * fields only: send results, errors and addresses never reach the client.
 */
app.get('/series/:id/officials/notify-status', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const [rows, series] = await Promise.all([
    repo.listOfficialsNotifyForSeries(ra.tenant, c.req.param('id')),
    repo.getSeries(ra.tenant, c.req.param('id')),
  ]);
  // 'expired' is DERIVED here, never stored: the cron holds a queued row whose fixture date
  // has passed (no send), and the badge reads it as "Not sent (match played)".
  const today = tenantDate();
  const fixtures = new Map(
    ((series?.fixtures ?? []) as Array<{ id?: string; date?: string; dateTbc?: boolean }>).map(
      (f) => [f.id, f],
    ),
  );
  const heldPast = (fixtureId: string) => {
    const f = fixtures.get(fixtureId);
    return !!f?.date && f.dateTbc !== true && f.date < today;
  };
  return c.json({
    rows: rows.map((r) => ({
      fixtureId: r.fixtureId,
      role: r.role,
      umpireId: r.umpireId,
      status: r.status,
      attempts: r.attempts,
      ...(r.reason
        ? { reason: r.reason }
        : r.status === 'queued' && heldPast(r.fixtureId)
          ? { reason: 'expired' as const }
          : {}),
      ...(r.completedAt ? { completedAt: r.completedAt } : {}),
    })),
  });
});

/** The registry. Admins get every entry with contacts; club members get active names only. */
app.get('/umpires', async (c) => {
  const ra = c.get('requestAuth')!;
  const all = (await repo.listUmpires(ra.tenant)).sort((a, b) =>
    a.displayName.localeCompare(b.displayName),
  );
  if (ra.membership.role === 'admin') return c.json(all.map(flagErased).map(withPossibleMatches));
  return c.json(all.filter((u) => u.active).map((u) => ({ id: u.id, displayName: u.displayName })));
});

app.post('/umpires', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const input = parseUmpireInput(await c.req.json().catch(() => null), 'create');
  const existing = await repo.listUmpires(tenant);
  const at = now();
  const stem = umpireIdFor(input.displayName!);
  const taken = new Set(existing.map((u) => u.id));
  const id = taken.has(stem) ? `${stem}-${randomUUID().slice(0, 6)}` : stem;
  const umpire = applyUmpireInput(undefined, input, id, at);
  const clash = findAliasConflict(umpire.aliases, existing);
  if (clash)
    throw new HttpError(409, `${clash.displayName} already answers to that name`, {
      code: 'umpire_alias_taken',
      umpireId: clash.id,
      displayName: clash.displayName,
    });
  try {
    await repo.createUmpire(tenant, umpire);
  } catch (err) {
    if (err instanceof repo.UmpireExistsError)
      throw new HttpError(409, 'an umpire with that id already exists');
    throw err;
  }
  auditOfficial('umpire', null, umpire, 'create');
  return c.json(umpire, 201);
});

app.patch('/umpires/:id', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const id = c.req.param('id');
  const input = parseUmpireInput(await c.req.json().catch(() => null), 'patch');
  const current = await repo.getUmpire(tenant, id);
  if (!current) throw new HttpError(404, 'umpire not found');
  // An erased stub holds no personal details and must stay that way.
  if (current.erasedAt)
    throw new HttpError(409, 'this umpire has been removed', { code: 'umpire_erased' });
  // A self-registration is activated only through Approve (which runs the clash checks).
  if (current.pending && input.active === true)
    throw new HttpError(409, 'approve this registration instead of reactivating it', {
      code: 'umpire_pending',
    });
  if (current.mergedInto && input.active === true)
    throw new HttpError(409, 'a merged umpire cannot be reactivated');
  const next = applyUmpireInput(current, input, id, now());
  if (next.active) {
    const clash = findAliasConflict(next.aliases, await repo.listUmpires(tenant), id);
    if (clash)
      throw new HttpError(409, `${clash.displayName} already answers to that name`, {
        code: 'umpire_alias_taken',
        umpireId: clash.id,
        displayName: clash.displayName,
      });
  }
  await repo.putUmpire(tenant, next);
  auditOfficial('umpire', current, next, 'update');
  return c.json(next);
});

/**
 * Merge a duplicate (`:id`, the source) into `targetId`: every appointment naming the source
 * now names the target, the target takes over the source's aliases, and the source is
 * deactivated with `mergedInto` set. A source that is already merged (a stale page, a
 * double-click) is 409 `umpire_already_merged`, naming the umpire it went into. The source is
 * retired LAST, so a merge that failed part-way can simply be run again.
 */
app.post('/umpires/:id/merge', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const sourceId = c.req.param('id');
  const body = (await c.req.json().catch(() => null)) as {
    targetId?: unknown;
    contact?: unknown;
    submittedAt?: unknown;
  } | null;
  const targetId = typeof body?.targetId === 'string' ? body.targetId.trim() : '';
  if (!targetId) throw new HttpError(400, 'targetId is required');
  if (targetId === sourceId) throw new HttpError(400, 'cannot merge an umpire into itself');
  const [source, target] = await Promise.all([
    repo.getUmpire(ra.tenant, sourceId),
    repo.getUmpire(ra.tenant, targetId),
  ]);
  if (!source) throw new HttpError(404, 'umpire not found');
  if (source.erasedAt || target?.erasedAt)
    throw new HttpError(409, 'a removed umpire cannot be merged', { code: 'umpire_erased' });
  if (source.pending) return mergePendingOfficial(c, 'umpire', source, target, body);
  if (source.mergedInto) {
    const into = await repo.getUmpire(ra.tenant, source.mergedInto);
    const name = into?.displayName ?? source.mergedInto;
    throw new HttpError(409, `${source.displayName} is already merged into ${name}`, {
      code: 'umpire_already_merged',
      mergedInto: source.mergedInto,
      mergedIntoName: name,
    });
  }
  if (!target) throw new HttpError(404, 'target umpire not found');
  if (!target.active) throw new HttpError(409, 'cannot merge into an inactive umpire');
  const at = now();
  const targetRef = { umpireId: target.id, name: target.displayName };
  let repointed = 0;
  // Accepted race (like the officials PUT's ledger race): this is a read-modify-write over the
  // listed rows, so an admin officials PUT landing between the list and a row's put is
  // overwritten with the merge's copy. The window is milliseconds and admin-only; no
  // conditional writes.
  for (const row of await repo.listFixtureOfficials(ra.tenant)) {
    const hasSource =
      row.umpires.some((u) => u.umpireId === sourceId) || row.referee?.umpireId === sourceId;
    if (!hasSource) continue;
    const umpires: typeof row.umpires = [];
    for (const u of row.umpires) {
      const next = u.umpireId === sourceId ? targetRef : u;
      if (!umpires.some((x) => x.umpireId === next.umpireId)) umpires.push(next);
    }
    let referee = row.referee?.umpireId === sourceId ? targetRef : row.referee;
    // A merge can't leave one person as both umpire and referee on a fixture.
    if (referee && umpires.some((u) => u.umpireId === referee!.umpireId)) referee = undefined;
    // putFixtureOfficials REPLACES the item, so start from the stored row: anything the merge
    // doesn't touch (the scorers, any future field) must survive it. The carrier ids are
    // re-stamped by the repo.
    const { seriesId, fixtureId, referee: _oldReferee, ...stored } = row;
    await repo.putFixtureOfficials(ra.tenant, seriesId, fixtureId, {
      ...stored,
      umpires,
      ...(referee ? { referee } : {}),
      updatedAt: at,
      updatedBy: ra.email ?? 'unknown',
    });
    repointed++;
  }
  const mergeLog = { tenant: ra.tenant, sourceId, targetId, repointed };
  console.log(JSON.stringify({ msg: 'umpire-merge', ...mergeLog }));
  Sentry.addBreadcrumb({
    category: 'merge',
    message: 'umpire-merge',
    level: 'info',
    data: mergeLog,
  });
  const mergedTarget = {
    ...target,
    aliases: [...new Set([...target.aliases, ...(source.aliases ?? [])])],
    updatedAt: at,
  };
  const retiredSource = {
    ...source,
    active: false,
    mergedInto: target.id,
    // Its aliases now belong to the target; keeping them here would make the source a
    // second answer to the same name if it were ever looked up.
    aliases: [],
    updatedAt: at,
  };
  await repo.putUmpire(ra.tenant, mergedTarget);
  const mentions = [officialMention('umpire', source), officialMention('umpire', target)];
  auditOfficial('umpire', target, mergedTarget, 'merge', mentions);
  await repo.putUmpire(ra.tenant, retiredSource);
  auditOfficial('umpire', source, retiredSource, 'merge-source');
  auditSet({ counts: { repointed } });
  return c.json({ target: mergedTarget, source: retiredSource, repointed });
});

/* ─── Upload appointments (admin) ───
   The weekly appointments workbook, uploaded from the Umpires page: the CLI's own parser,
   matcher and write plan (import-umpire-appointments.ts) — no second parser. `preview` writes
   nothing; `confirm` re-plans from the same file and writes exactly what the CLI's --confirm
   would, refusing (409 `plan_changed`, with the fresh preview) if the plan moved since the
   preview the admin saw. Direct JSON/base64 transport like structure intake: xlsx only, 2 MB. */

const APPOINTMENTS_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const APPOINTMENTS_MAX_BASE64_LENGTH = Math.ceil((APPOINTMENTS_MAX_BYTES * 4) / 3) + 4;

/** Parse and plan an uploaded appointments workbook for the caller's tenant. */
async function planAppointmentsUpload(c: Context<HonoEnv>, tenant: string) {
  const body = (await c.req.json().catch(() => null)) as {
    filename?: unknown;
    dataBase64?: unknown;
    createUmpires?: unknown;
    planHash?: unknown;
  } | null;
  const filename = typeof body?.filename === 'string' ? body.filename : '';
  const dataBase64 = typeof body?.dataBase64 === 'string' ? body.dataBase64 : '';
  if (!dataBase64) throw new HttpError(400, 'dataBase64 is required');
  if (dataBase64.length > APPOINTMENTS_MAX_BASE64_LENGTH)
    throw new HttpError(413, 'the workbook is larger than 2 MB');
  if (filename && !/\.xlsx$/i.test(filename))
    throw new HttpError(400, 'upload the appointments sheet as an Excel .xlsx file');
  const buffer = Buffer.from(dataBase64, 'base64');
  // Every .xlsx is a zip: anything else (an old .xls, a CSV renamed) is refused unread.
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50)
    throw new HttpError(400, 'that file is not an Excel .xlsx workbook');
  assertWorkbookZipBounded(buffer);
  const imp = await import('./import-umpire-appointments.js');
  const wb = new ExcelJS.Workbook();
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await wb.xlsx.load(buffer as any);
  } catch {
    throw new HttpError(400, 'unable to read the workbook — check the file is a valid .xlsx');
  }
  let parsed: ReturnType<typeof imp.parseAppointmentsWorkbook>;
  try {
    parsed = imp.parseAppointmentsWorkbook(wb);
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : 'unreadable appointments sheet');
  }
  const sections = imp.unknownSections(parsed.rows);
  if (sections.length)
    throw new HttpError(
      400,
      `The sheet has section(s) this union isn't set up for: ${sections.map((x) => `"${x}"`).join(', ')}. Ask your operator to add them, or remove those rows.`,
      { code: 'unknown_sections', sections },
    );
  const [series, clubs, registry, officials] = await Promise.all([
    repo.listSeries(tenant),
    repo.listClubs(tenant),
    repo.listUmpires(tenant),
    repo.listFixtureOfficials(tenant),
  ]);
  const existing = new Map(officials.map((o) => [`${o.seriesId}#${o.fixtureId}`, o]));
  const plan = imp.planAppointmentImport(parsed.rows, {
    series,
    clubs,
    registry,
    existing,
    createUmpires: body?.createUmpires === true,
    at: now(),
  });
  return { imp, parsed, plan, planHash: body?.planHash, existing };
}

app.post('/umpires/appointments/preview', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const { imp, parsed, plan } = await planAppointmentsUpload(c, tenant);
  return c.json(imp.appointmentPreview(parsed, plan));
});

app.post('/umpires/appointments/confirm', requireAdmin, async (c) => {
  const { tenant, email } = c.get('requestAuth')!;
  const { imp, parsed, plan, planHash, existing } = await planAppointmentsUpload(c, tenant);
  if (typeof planHash !== 'string' || planHash !== imp.appointmentPlanHash(plan))
    throw new HttpError(
      409,
      'Appointments or umpires changed since your preview. Check the updated preview, then confirm again.',
      { code: 'plan_changed', preview: imp.appointmentPreview(parsed, plan) },
    );
  let written = false;
  try {
    const out = await imp.writeAppointmentImport(repo, tenant, plan, email ?? 'unknown', now());
    written = true;
    // Created umpires first, then the fixtures written; past 25 targets the rest are counted in
    // `truncated` (the counts carry the totals).
    auditSet({ counts: { written: out.written, created: out.created } });
    for (const u of plan.toCreate) auditTarget({ type: 'umpire', id: u.id, op: 'create' });
    for (const w of plan.plan.writes)
      if (w.action !== 'unchanged')
        safeAudit(() =>
          auditTarget({
            type: 'fixture-officials',
            id: `${w.match.seriesId}#${w.match.fixtureId}`,
            op: w.action === 'new' ? 'create' : 'update',
          }),
        );
    return c.json(out);
  } finally {
    // Notices only for fixtures this confirm changed (resulting officials per fixture). Also on
    // a mid-import failure: a re-confirm sees the written fixtures as `unchanged`, so they must
    // be queued now. Rows for fixtures that never got written are dropped as stale by the cron;
    // removals are skipped then (previous = next), so no still-appointed official loses a row.
    await queueOfficialsNotices(
      tenant,
      plan.plan.writes
        .filter((w) => w.action !== 'unchanged')
        .map((w) => ({
          seriesId: w.match.seriesId,
          fixtureId: w.match.fixtureId,
          previous: written
            ? existing.get(`${w.match.seriesId}#${w.match.fixtureId}`)
            : w.officials,
          next: w.officials,
        })),
    );
  }
});

/* ─── Captain's reports (ADR 0016, Slice 2) ───
   Reports open automatically when medicoach reports a result (medicoach-sync/puller.ts →
   captains-reports.ts). Clubs read and file their OWN reports here; the recipient may instead
   use the submit-once link (`/captains-report-link/:token`, public). First submit wins. The
   union office reads every report through `GET /captains-reports` (admin). */

/**
 * A report's editable fields from a request body, with the umpire ids checked. On submit, the
 * scorecard answer is required whenever an AVAILABLE scorecard is stored for the fixture
 * (never for an unlisted match) — a missing answer is a 400 with `code: 'scorecard_required'`
 * so the form can reveal a card that arrived while it was being filled — and the answer is
 * stamped with the card version it was given against (see stampScorecardAnswer).
 */
async function reportFieldsFrom(
  tenant: string,
  report: CaptainsReport,
  raw: unknown,
): Promise<{ fields: repo.CaptainsReportFields; submit: boolean }> {
  try {
    const parsed = parseReportFields(raw);
    const umpires = await checkUmpireIds(repo, tenant, report, parsed.umpires);
    const submit = (raw as { submit?: unknown }).submit === true;
    if (!submit) {
      const { scorecard, ...rest } = parsed;
      const draft = draftScorecardAnswer(scorecard);
      return { fields: { ...rest, umpires, ...(draft ? { scorecard: draft } : {}) }, submit };
    }
    const card =
      report.seriesId === UNLISTED_SERIES_ID || report.source === 'manual-unlisted'
        ? null
        : await repo.getFixtureScorecard(tenant, report.seriesId, report.fixtureId);
    const scorecardRequired = !!card?.available;
    const problems = submissionProblems({ ...parsed, umpires, scorecardRequired });
    if (problems.length) {
      // A card the form did not show (it arrived while the form was open, or a by-hand filing
      // that had no report to load it from): say so, with the context to reveal it.
      const required = problems.includes(SCORECARD_ANSWER_PROBLEM);
      throw new HttpError(400, problems[0], {
        problems,
        ...(required
          ? {
              code: 'scorecard_required',
              // The card is already in hand — only the result is fetched.
              scorecardContext: await attachScorecardContext(repo, tenant, report, { card }),
            }
          : {}),
      });
    }
    const { scorecard, ...rest } = parsed;
    return {
      fields: {
        ...rest,
        umpires,
        ...(scorecard ? { scorecard: stampScorecardAnswer(scorecard, card, new Date()) } : {}),
      },
      submit,
    };
  } catch (err) {
    if (err instanceof ReportInputError) throw new HttpError(400, err.message);
    throw err;
  }
}

/**
 * Audit trail for a captain's report (audit-records.ts `captainsReportChanges`): the report, a
 * target of its club (label: the match), with its field changes — status, the ratings per
 * registry umpire (`ref`), every comment masked — plus `extra` changes (a forward's recipient).
 */
async function auditCaptainsReport(
  tenant: string,
  before: CaptainsReport | null,
  after: CaptainsReport,
  op: string,
  extra: AuditChange[] = [],
): Promise<void> {
  await safeAudit(async () => {
    const clubIds = await auditMatchClubIds(tenant, after, after.side);
    auditTarget({
      type: 'captains-report',
      id: after.id,
      clubId: after.clubId,
      label: `${after.clubName} v ${after.opponentName}`,
      clubIds,
      op,
      changes: [...captainsReportChanges(before, after), ...extra],
    });
  });
}

/**
 * Audit only: the club behind each side of a report's or squad's `<own> v <opponent>` label,
 * resolved against the label's own snapshot. The own side is the record's stored `clubId`. The
 * opponent's club id is not stored, so it comes from the fixture as it is NOW — and is attached
 * only when the fixture's current opponent still carries the snapshot's `opponentName`
 * (participant name, or for a team with no participant entry, its club's name). Otherwise
 * (the fixture changed since the snapshot, a failed read, an unlisted match's typed opponent)
 * that side stays unresolved (''): a club delete then cannot rewrite it, but it never names the
 * wrong club. `series` reuses a read the caller already made (undefined: read it here). No
 * read outside a request scope.
 */
async function auditMatchClubIds(
  tenant: string,
  rec: { seriesId: string; fixtureId: string; clubId: string; opponentName: string },
  side: 'home' | 'away',
  series?: Series | null,
): Promise<string[]> {
  if (!currentAuditScope() || rec.seriesId === UNLISTED_SERIES_ID) return [rec.clubId, ''];
  let s = series;
  if (s === undefined) {
    const read = await auditOnlyRead(() => repo.getSeries(tenant, rec.seriesId));
    s = auditKnown(read) ? read : null;
  }
  const fixture = ((s?.fixtures ?? []) as Array<Record<string, unknown>>).find(
    (f) => f?.id === rec.fixtureId,
  );
  const team = fixture ? (side === 'home' ? fixture.away : fixture.home) : undefined;
  const opponent = fixture ? seriesTeamClub(s)(team) : undefined;
  if (!opponent) return [rec.clubId, ''];
  const named = (s?.participants ?? []).find((p) => p?.teamId === team)?.name;
  let current = named;
  if (current === undefined) {
    const club = await auditOnlyRead(() => repo.getClub(tenant, opponent));
    current = auditKnown(club) ? club?.name : undefined;
  }
  return [rec.clubId, current === rec.opponentName ? opponent : ''];
}

/**
 * Save a draft or submit (first submit wins → 409 for the loser). Recorded on the audit trail
 * as `save` / `submit`, or `create` (from nothing) for a report filed by hand.
 */
async function writeReport(
  tenant: string,
  report: CaptainsReport,
  fields: repo.CaptainsReportFields,
  submit: boolean,
  meta: { submittedBy: string; via: 'portal' | 'link'; memberId?: string },
  auditOp?: 'create',
): Promise<CaptainsReport> {
  const audited = async (saved: CaptainsReport) => {
    await auditCaptainsReport(
      tenant,
      auditOp === 'create' ? null : report,
      saved,
      auditOp ?? (submit ? 'submit' : 'save'),
    );
    return saved;
  };
  try {
    if (!submit)
      return await audited(await repo.saveCaptainsReportDraft(tenant, report, fields, meta));
    if (report.status !== 'pending')
      throw new repo.CaptainsReportStateError("captain's report already submitted");
    // The CR number is allocated only once the first-submit-wins write landed (repo).
    const saved = await audited(await repo.submitCaptainsReport(tenant, report, fields, meta));
    if (saved.scorecard?.action === 'correction') await notifyScorecardCorrection(tenant, saved);
    return saved;
  } catch (err) {
    if (err instanceof repo.CaptainsReportStateError)
      throw new HttpError(409, err.message, { code: 'report_closed' });
    throw err;
  }
}

/**
 * A submitted report asked for a scorecard correction: email the platform operators and the
 * tenant's `scorecardCorrectionRecipients`.
 * Best-effort — never fails the submit (the answer is stored either way); logs ids only.
 */
async function notifyScorecardCorrection(tenant: string, saved: CaptainsReport): Promise<void> {
  try {
    const cfg = await repo.getTenantConfig(tenant);
    await notifyOperatorsOfCorrection(
      { repo },
      {
        tenantName: cfg ? orgCopy(cfg).name : tenant,
        clubName: saved.clubName,
        ref: saved.ref ?? saved.id,
        fixtureLine: reportFixtureLine(saved),
        feedback: saved.scorecard?.feedback ?? '',
        consoleLink: `${captainsReportLinkBase()}/platform`,
      },
      cfg?.scorecardCorrectionRecipients ?? [],
    );
  } catch (err) {
    console.warn(
      `[captains-report] ${tenant} ${saved.ref ?? saved.id}: scorecard correction notice failed — ${
        err instanceof Error ? err.name : 'error'
      }`,
    );
  }
}

/** A club-route report by id, after the caller's club access is checked. */
async function clubReport(ra: RequestAuth, id: string): Promise<CaptainsReport> {
  const key = parseCaptainsReportId(id);
  if (!key) throw new HttpError(404, 'report not found');
  assertClubAccess(ra, key.clubId);
  const report = await repo.getCaptainsReport(ra.tenant, key.seriesId, key.fixtureId, key.clubId);
  if (!report) throw new HttpError(404, 'report not found');
  return report;
}

/**
 * Report views with the venue re-read from the LIVE series (ADR 0011): club members and link
 * holders never see a venue the series withholds, and see it once revealed. Admins see it.
 */
async function reportViews(
  tenant: string,
  reports: CaptainsReport[],
  forClub: boolean,
): Promise<ReturnType<typeof reportView>[]> {
  const series = new Map<string, Promise<Series | null>>();
  const seriesOf = (id: string) => {
    if (!series.has(id)) series.set(id, repo.getSeries(tenant, id));
    return series.get(id)!;
  };
  return Promise.all(
    reports.map(async (r) =>
      reportView(r, {
        series: r.seriesId === UNLISTED_SERIES_ID ? null : await seriesOf(r.seriesId),
        forClub,
      }),
    ),
  );
}

const clubView = async (ra: RequestAuth, r: CaptainsReport) =>
  (await reportViews(ra.tenant, [r], ra.membership.role !== 'admin'))[0];

/** A refused forward / attribution as the HTTP error the client reads. */
function flowError(err: unknown): never {
  if (err instanceof ReportFlowError)
    throw new HttpError(err.status, err.message, err.code ? { code: err.code } : undefined);
  throw err;
}

app.get('/club/captains-reports', async (c) => {
  const ra = c.get('requestAuth')!;
  const clubId = c.req.query('clubId') ?? ra.membership.clubIds[0];
  if (!clubId) throw new HttpError(400, 'clubId is required');
  assertClubAccess(ra, clubId);
  const reports = (await repo.listCaptainsReports(ra.tenant))
    .filter((r) => r.clubId === clubId)
    .sort((a, b) => b.matchDate.localeCompare(a.matchDate));
  return c.json(await reportViews(ra.tenant, reports, ra.membership.role !== 'admin'));
});

/**
 * One report for the portal's form: the view plus its `scorecardContext` (the match scorecard
 * to confirm, the headline result, medicoach's link). Detail only — the list never carries it.
 */
app.get('/club/captains-reports/:id', async (c) => {
  const ra = c.get('requestAuth')!;
  const report = await clubReport(ra, c.req.param('id'));
  const [view, scorecardContext] = await Promise.all([
    clubView(ra, report),
    attachScorecardContext(repo, ra.tenant, report),
  ]);
  return c.json({ ...view, scorecardContext });
});

/** "Send to captain" from the portal: the club's eligible players (names + opaque ids). */
app.get('/club/captains-reports/:id/forward-candidates', async (c) => {
  const ra = c.get('requestAuth')!;
  const report = await clubReport(ra, c.req.param('id'));
  const candidates = await forwardCandidates(repo, ra.tenant, report, captainsReportLinkSecret());
  return c.json({
    candidates: candidates.map(({ id, name }) => ({ id, name })),
    remaining: Math.max(0, MAX_FORWARDS - (report.forwardCount ?? 0)),
  });
});

app.post('/club/captains-reports/:id/forward', async (c) => {
  const ra = c.get('requestAuth')!;
  const report = await clubReport(ra, c.req.param('id'));
  const body = ((await c.req.json().catch(() => null)) ?? {}) as { candidateId?: unknown };
  if (typeof body.candidateId !== 'string' || !body.candidateId)
    throw new HttpError(400, 'candidateId is required');
  const out: { recipientKey?: string } = {};
  const updated = await forwardReport(
    { repo },
    { tenant: ra.tenant, report, candidateId: body.candidateId, via: 'portal', out },
  ).catch(flowError);
  await auditCaptainsReport(
    ra.tenant,
    report,
    updated,
    'forward',
    recipientForwardChanges(updated.recipient.name, out.recipientKey),
  );
  return c.json(await clubView(ra, updated));
});

/**
 * File a report for a match that is NOT in the fixture list (a friendly, a re-arranged game):
 * free-text opponent, a date that is not in the future, competition and venue; umpires from
 * the registry or free text. Created and submitted in one go (`source: 'manual-unlisted'`).
 */
app.post('/club/captains-reports/unlisted', async (c) => {
  const ra = c.get('requestAuth')!;
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const clubId = typeof body.clubId === 'string' ? body.clubId : '';
  if (!clubId) throw new HttpError(400, 'clubId is required');
  assertClubAccess(ra, clubId);
  const text = (v: unknown, max: number, field: string, required = false) => {
    const t = typeof v === 'string' ? v.trim() : '';
    if (required && !t) throw new HttpError(400, `${field} is required`);
    if (t.length > max) throw new HttpError(400, `${field} is too long (max ${max})`);
    return t;
  };
  const opponentName = text(body.opponentName, 120, 'the opponent', true);
  const competition = text(body.competition, 120, 'the competition');
  const venue = text(body.venue, 120, 'the venue');
  const matchDate = typeof body.matchDate === 'string' ? body.matchDate : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(matchDate) || !dayjs(matchDate).isValid())
    throw new HttpError(400, 'the match date must be a date (YYYY-MM-DD)');
  if (matchDate > tenantToday())
    throw new HttpError(400, 'this match has not been played yet', { code: 'match_in_future' });
  const club = await repo.getClub(ra.tenant, clubId);
  if (!club) throw new HttpError(404, 'club not found');
  const at = now();
  const fixtureId = randomUUID();
  const report: CaptainsReport = {
    id: captainsReportId(UNLISTED_SERIES_ID, fixtureId, clubId),
    seriesId: UNLISTED_SERIES_ID,
    fixtureId,
    clubId,
    status: 'pending',
    source: 'manual-unlisted',
    matchDate,
    side: 'home',
    clubName: club.name,
    opponentName,
    competition,
    ...(venue ? { venue } : {}),
    umpiresSnapshot: [],
    recipient: { kind: 'portal', memberId: randomUUID(), name: ra.email ?? '' },
    captainName: '',
    umpires: [],
    general: '',
    createdAt: at,
    updatedAt: at,
  };
  const { fields } = await reportFieldsFrom(ra.tenant, report, { ...body, submit: true });
  if (!(await repo.createCaptainsReport(ra.tenant, report)))
    throw new HttpError(409, 'a report already exists for this match', { code: 'report_exists' });
  auditTarget({ type: 'captains-report', id: report.id, clubId, op: 'create' });
  const saved = await writeReport(
    ra.tenant,
    report,
    fields,
    true,
    { submittedBy: ra.email ?? 'portal', via: 'portal' },
    'create',
  );
  return c.json(reportView(saved), 201);
});

app.put('/club/captains-reports/:id', async (c) => {
  const ra = c.get('requestAuth')!;
  const report = await clubReport(ra, c.req.param('id'));
  const { fields, submit } = await reportFieldsFrom(
    ra.tenant,
    report,
    await c.req.json().catch(() => null),
  );
  const saved = await writeReport(ra.tenant, report, fields, submit, {
    submittedBy: ra.email ?? 'portal',
    via: 'portal',
  });
  return c.json(await clubView(ra, saved));
});

/**
 * File a report by hand for one of the club's fixtures that has no report yet (e.g. a match
 * medicoach didn't score). Creates and submits in one go; 409 when a report already exists
 * (the portal then opens that one).
 */
app.post('/club/captains-reports', async (c) => {
  const ra = c.get('requestAuth')!;
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const seriesId = typeof body.seriesId === 'string' ? body.seriesId : '';
  const fixtureId = typeof body.fixtureId === 'string' ? body.fixtureId : '';
  const clubId = typeof body.clubId === 'string' ? body.clubId : '';
  if (!seriesId || !fixtureId || !clubId)
    throw new HttpError(400, 'seriesId, fixtureId and clubId are required');
  assertClubAccess(ra, clubId);
  const stored = await repo.getSeries(ra.tenant, seriesId);
  // Reps see only released series (and released fields); file against what they can see.
  const series =
    stored &&
    (ra.membership.role === 'admin' ? stored : projectSeriesForClub(stored, tenantToday()));
  const fixture = (series?.fixtures as Array<Record<string, unknown>> | undefined)?.find(
    (f) => f?.id === fixtureId,
  );
  if (!series || !fixture) throw new HttpError(404, 'fixture not found');
  const clubIds = fixtureClubIds(series, fixture);
  const sideIndex = clubIds.indexOf(clubId);
  if (sideIndex < 0) throw new HttpError(403, 'not your fixture');
  const matchDate = typeof fixture.date === 'string' ? fixture.date : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(matchDate))
    throw new HttpError(400, 'the fixture has no date yet');
  if (matchDate > tenantToday())
    throw new HttpError(400, 'this match has not been played yet', { code: 'match_in_future' });
  const existing = await repo.getCaptainsReport(ra.tenant, seriesId, fixtureId, clubId);
  if (existing)
    throw new HttpError(409, 'a report already exists for this match', {
      code: 'report_exists',
      id: existing.id,
    });
  const officials = await repo.getFixtureOfficials(ra.tenant, seriesId, fixtureId);
  const side = sideIndex === 0 ? 'home' : 'away';
  const byTeam = new Map((series.participants ?? []).map((p) => [p.teamId, p]));
  const own = byTeam.get(String(fixture[side]));
  const opp = byTeam.get(String(fixture[side === 'home' ? 'away' : 'home']));
  const club = await repo.getClub(ra.tenant, clubId);
  const at = now();
  const report: CaptainsReport = {
    id: captainsReportId(seriesId, fixtureId, clubId),
    seriesId,
    fixtureId,
    clubId,
    status: 'pending',
    source: 'manual',
    matchDate,
    side,
    clubName: own?.name ?? club?.name ?? clubId,
    opponentName: opp?.name ?? clubIds[1 - sideIndex] ?? 'TBC',
    competition: series.name ?? '',
    umpiresSnapshot: (officials?.umpires ?? []).map((u) => ({
      umpireId: u.umpireId,
      name: u.name,
    })),
    recipient: { kind: 'portal', memberId: randomUUID(), name: ra.email ?? '' },
    captainName: '',
    umpires: [],
    general: '',
    createdAt: at,
    updatedAt: at,
  };
  const { fields } = await reportFieldsFrom(ra.tenant, report, { ...body, submit: true });
  if (!(await repo.createCaptainsReport(ra.tenant, report)))
    throw new HttpError(409, 'a report already exists for this match', {
      code: 'report_exists',
      id: report.id,
    });
  auditTarget({ type: 'captains-report', id: report.id, clubId: report.clubId, op: 'create' });
  const saved = await writeReport(
    ra.tenant,
    report,
    fields,
    true,
    { submittedBy: ra.email ?? 'portal', via: 'portal' },
    'create',
  );
  return c.json(await clubView(ra, saved), 201);
});

/** Admin: every report, filtered by status and match-date range. */
app.get('/captains-reports', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const status = c.req.query('status');
  const from = c.req.query('from');
  const to = c.req.query('to');
  const reports = (await repo.listCaptainsReports(ra.tenant))
    .filter((r) => (!from || r.matchDate >= from) && (!to || r.matchDate <= to))
    .filter((r) => !status || r.status === status)
    .sort((a, b) => b.matchDate.localeCompare(a.matchDate) || a.id.localeCompare(b.id));
  return c.json(await reportViews(ra.tenant, reports, false));
});

/**
 * Admin: clubs a captain's-report notice cannot reach — no chair email and no usable cell
 * (sync tenants only; other tenants get an empty list).
 */
app.get('/captains-reports/contact-gaps', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const cfg = await repo.getTenantConfig(ra.tenant);
  if (!cfg || !hasFeature(cfg, 'medicoachSync')) return c.json({ enabled: false, clubs: [] });
  const clubs = (await repo.listClubs(ra.tenant))
    .filter((club) => !hasContact(chairContactOf(club)))
    .map((club) => ({ id: club.id, name: club.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return c.json({ enabled: true, clubs });
});

/**
 * A prod copy-link must never hand out a dead link: `captainsReportLinkBase()` falls back to
 * localhost when its env is unset (same guard as the notice sender). Other stages are fine.
 */
function assertLiveLinkBase(url: string) {
  if (sstStage() === 'prod' && isLoopbackLinkHost(url))
    throw new HttpError(503, 'the link base is not configured on this stage');
}

/**
 * Admin: the current recipient's fillable link for a report, signed on demand (links are
 * stateless HMAC tokens, never stored). Signs for the stored `recipient.memberId` — the same
 * member the notice flow signed for. 409 once void, submitted or expired. A copied link is a
 * bearer credential, so every call is audit-logged (never the token) and never cached.
 */
app.get('/captains-reports/:id/link', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const key = parseCaptainsReportId(c.req.param('id'));
  const report = key
    ? await repo.getCaptainsReport(ra.tenant, key.seriesId, key.fixtureId, key.clubId)
    : null;
  if (!report) throw new HttpError(404, 'report not found');
  if (report.status === 'void') throw new HttpError(409, 'this report is void');
  if (report.status === 'submitted')
    throw new HttpError(409, 'this report has already been submitted');
  if (Date.now() >= reportExpirySeconds(report) * 1000)
    throw new HttpError(409, 'this report link has expired');
  const { url } = reportLink(
    ra.tenant,
    report,
    captainsReportLinkSecret(),
    captainsReportLinkBase(),
  );
  assertLiveLinkBase(url);
  auditTarget({ type: 'captains-report', id: report.id, clubId: report.clubId, op: 'copy' });
  return c.json({ url }, 200, { 'Cache-Control': 'no-store' });
});

/**
 * Admin: attribute a FREE-TEXT umpire on a submitted report to a registry umpire (one the
 * admin just added to the registry, `action: 'registered'`, or an existing one, 'linked'), so
 * its ratings count for that umpire. The entry keeps an `attributed` audit stamp.
 */
app.post('/captains-reports/:id/umpires/:index/attribute', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const key = parseCaptainsReportId(c.req.param('id'));
  const index = Number(c.req.param('index'));
  if (!key || !Number.isInteger(index) || index < 0 || index > 1)
    throw new HttpError(404, 'umpire entry not found');
  const report = await repo.getCaptainsReport(ra.tenant, key.seriesId, key.fixtureId, key.clubId);
  const entry = report?.umpires[index];
  if (!report || !entry) throw new HttpError(404, 'umpire entry not found');
  if (report.status !== 'submitted')
    throw new HttpError(409, 'only a submitted report can be attributed');
  if (entry.umpireId) throw new HttpError(409, 'this umpire is already in the registry');
  const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const umpireId = typeof body.umpireId === 'string' ? body.umpireId : '';
  const action = body.action === 'registered' ? 'registered' : 'linked';
  const reg = umpireId ? await repo.getUmpire(ra.tenant, umpireId) : null;
  // Erased and pending entries are not attributable (an erased stub holds no person).
  if (!reg || reg.mergedInto || reg.erasedAt || reg.pending)
    throw new HttpError(400, 'unknown umpire');
  try {
    const saved = await repo.attributeCaptainsReportUmpire(ra.tenant, report, index, entry.name, {
      ...entry,
      umpireId: reg.id,
      name: reg.displayName,
      attributed: { action, by: ra.email ?? 'admin', at: now(), freeTextName: entry.name },
    });
    await safeAudit(async () =>
      auditTarget({
        type: 'captains-report',
        id: report.id,
        clubId: report.clubId,
        label: `${report.clubName} v ${report.opponentName}`,
        clubIds: await auditMatchClubIds(ra.tenant, report, report.side),
        op: 'attribute-umpire',
        changes: umpireAttributionChanges(index, entry.name, reg, action),
      }),
    );
    return c.json(reportView(saved));
  } catch (err) {
    if (err instanceof repo.CaptainsReportStateError) throw new HttpError(409, err.message);
    throw err;
  }
});

/**
 * Public submit-once link. The token is the capability (HMAC over tenant + report + recipient +
 * expiry); it serves THAT report only and no roster data — the registry umpire names are the
 * only list it carries (for "a different umpire stood"). Invalid → 404; expired, submitted,
 * void or re-addressed → 410. The response is never cached and never leaks the URL onward.
 */
async function linkedReportOr410(c: Context<HonoEnv>) {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  const found = await loadLinkedReport(
    repo,
    c.req.param('token') ?? '',
    Date.now(),
    captainsReportLinkSecret(),
  );
  if (!found.ok) throw new HttpError(found.status, found.error);
  // A link names its tenant: no write through it lands while that tenant is erased.
  await refuseWriteWhileErasing(c, found.tenant);
  // The link's addressee (the token's member id): the current recipient, or the chair's kept
  // link after "Send to captain".
  const { report, memberId } = found;
  const kind = memberId === report.recipient.memberId ? report.recipient.kind : 'chair';
  auditSet({
    tenant: found.tenant,
    actor: linkActor('captains-report', { kind, id: memberId }),
  });
  return found;
}

/**
 * `tokenExpiresAt` is the opened link's own expiry: the page's "Link expires" follows the
 * token (the capability), never the stored report expiry, which only stops notices.
 */
async function linkPayload(
  tenant: string,
  report: CaptainsReport,
  isChairLink: boolean,
  tokenExpiresAt: number,
) {
  const [cfg, umpires, views, context] = await Promise.all([
    repo.getTenantConfig(tenant),
    repo.listUmpires(tenant),
    reportViews(tenant, [report], true),
    attachScorecardContext(repo, tenant, report),
  ]);
  return {
    // A normal link (token expiry == the stored one) passes the stored value through
    // untouched; only a re-signed / extended link shows its own.
    report:
      reportExpirySeconds(report) === tokenExpiresAt
        ? views[0]
        : { ...views[0], linkExpiresAt: new Date(tokenExpiresAt * 1000).toISOString() },
    // The match scorecard to confirm (+ headline result / medicoach link when there is none).
    ...context,
    // "Send to captain" is offered to the CHAIR's link only; a captain's link never gets a
    // roster (the picker route answers 403 for it).
    canForward: isChairLink,
    forwardsRemaining: Math.max(0, MAX_FORWARDS - (report.forwardCount ?? 0)),
    registry: umpires
      .filter((u) => u.active)
      .map((u) => ({ id: u.id, displayName: u.displayName }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    tenantBranding: {
      name: cfg ? orgCopy(cfg).name : tenant,
      logoUrl: cfg?.branding?.logoUrl ?? '',
      colors: cfg?.branding?.colors ?? {},
    },
  };
}

app.get('/captains-report-link/:token', async (c) => {
  const { tenant, report, isChairLink, tokenExpiresAt } = await linkedReportOr410(c);
  return c.json(await linkPayload(tenant, report, isChairLink, tokenExpiresAt));
});

/** The chair's link only: the club's eligible players for "Send to captain" (names only). */
app.get('/captains-report-link/:token/forward-candidates', async (c) => {
  const { tenant, report, isChairLink } = await linkedReportOr410(c);
  if (!isChairLink) throw new HttpError(403, 'only the club chair can send this report on');
  const candidates = await forwardCandidates(repo, tenant, report, captainsReportLinkSecret());
  return c.json({
    candidates: candidates.map(({ id, name }) => ({ id, name })),
    remaining: Math.max(0, MAX_FORWARDS - (report.forwardCount ?? 0)),
  });
});

app.post('/captains-report-link/:token/forward', async (c) => {
  const { tenant, report, isChairLink, tokenExpiresAt } = await linkedReportOr410(c);
  if (!isChairLink) throw new HttpError(403, 'only the club chair can send this report on');
  const body = ((await c.req.json().catch(() => null)) ?? {}) as { candidateId?: unknown };
  if (typeof body.candidateId !== 'string' || !body.candidateId)
    throw new HttpError(400, 'candidateId is required');
  const out: { recipientKey?: string } = {};
  const updated = await forwardReport(
    { repo },
    { tenant, report, candidateId: body.candidateId, via: 'link', out },
  ).catch(flowError);
  await auditCaptainsReport(
    tenant,
    report,
    updated,
    'forward',
    recipientForwardChanges(updated.recipient.name, out.recipientKey),
  );
  return c.json(await linkPayload(tenant, updated, true, tokenExpiresAt));
});

app.put('/captains-report-link/:token', async (c) => {
  const { tenant, report, memberId, isChairLink, tokenExpiresAt } = await linkedReportOr410(c);
  const { fields, submit } = await reportFieldsFrom(
    tenant,
    report,
    await c.req.json().catch(() => null),
  );
  const saved = await writeReport(tenant, report, fields, submit, {
    submittedBy: `link:${report.recipient.kind}`,
    via: 'link',
    memberId,
  });
  return c.json(await linkPayload(tenant, saved, isChairLink, tokenExpiresAt));
});

/* ─── Pre-match captain squad links (2026-10-27) ───
   Public `/squad-link/:token` (the `/sq/<token>` page's API). Unlike the captain's report, a
   SUBMITTED squad stays loadable and editable until the link expires (23:59:59 SAST on match
   day); every save carries `expectedModified` (409 to a stale tab). The roster is the whole
   club's active registrations (minors included, names only) behind opaque ids. */

function squadFlowError(err: unknown): never {
  if (err instanceof SquadFlowError)
    throw new HttpError(err.status, err.message, err.code ? { code: err.code } : undefined);
  throw err;
}

async function linkedSquadOr410(c: Context<HonoEnv>) {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  const found = await loadLinkedSquadRequest(
    repo,
    c.req.param('token') ?? '',
    Date.now(),
    captainsReportLinkSecret(),
  );
  if (!found.ok)
    throw new HttpError(found.status, found.error, found.kind ? { kind: found.kind } : undefined);
  // A link names its tenant: no write through it lands while that tenant is erased.
  await refuseWriteWhileErasing(c, found.tenant);
  const { request, memberId } = found;
  const kind = memberId === request.recipient.memberId ? request.recipient.kind : 'chair';
  auditSet({ tenant: found.tenant, actor: linkActor('squad', { kind, id: memberId }) });
  return found;
}

/**
 * Audit trail for a squad request (audit-records.ts `squadRequestChanges`): the request, a
 * target of its club (label: the match), with status, recipient kind, counts, the captain and
 * each player added or removed (`ref` the player), plus `extra` (a forward's recipient).
 */
async function auditSquadRequest(
  tenant: string,
  before: SquadRequest | null,
  after: SquadRequest,
  op: string,
  extra: AuditChange[] = [],
  /** The series the caller already read (a squad link's), so it is not read again. */
  series?: Series | null,
): Promise<void> {
  await safeAudit(async () => {
    const clubIds = await auditMatchClubIds(tenant, after, after.side, series);
    auditTarget({
      type: 'squad-request',
      id: after.id,
      clubId: after.clubId,
      label: `${after.teamName} v ${after.opponentName}`,
      clubIds,
      op,
      changes: [...squadRequestChanges(before, after), ...extra],
    });
  });
}

/** The best-effort post-submit push of ONE squad (the cron drains whatever this misses). */
const flushSquadNow = (tenant: string, requestId: string) =>
  flushSquadOutbox(tenant, {
    repo,
    url: medicoachSyncUrl(),
    secret: medicoachSyncSecret(),
    only: [requestId],
    timeoutMs: 8_000,
  });

app.get('/squad-link/:token', async (c) => {
  const { tenant, request, isChairLink } = await linkedSquadOr410(c);
  return c.json(
    await squadLinkPayload(repo, tenant, request, isChairLink, captainsReportLinkSecret()),
  );
});

app.put('/squad-link/:token', async (c) => {
  const { tenant, request, isChairLink, series } = await linkedSquadOr410(c);
  const body: unknown = await c.req.json().catch(() => null);
  const saved = await saveSquad({ repo, flushNow: flushSquadNow }, { tenant, request, body }).catch(
    squadFlowError,
  );
  await auditSquadRequest(
    tenant,
    request,
    saved,
    (body as { submit?: unknown } | null)?.submit === true ? 'submit' : 'save',
    [],
    series,
  );
  return c.json(
    await squadLinkPayload(repo, tenant, saved, isChairLink, captainsReportLinkSecret()),
  );
});

/** The chair's link only: adult roster players with a contact, names only. */
app.get('/squad-link/:token/forward-candidates', async (c) => {
  const { tenant, request, isChairLink } = await linkedSquadOr410(c);
  if (!isChairLink) throw new HttpError(403, 'only the club chair can send this squad link on');
  const candidates = await squadForwardCandidates(
    repo,
    tenant,
    request,
    captainsReportLinkSecret(),
  );
  return c.json({
    candidates: candidates.map(({ id, name }) => ({ id, name })),
    remaining: Math.max(0, MAX_FORWARDS - (request.forwardCount ?? 0)),
  });
});

app.post('/squad-link/:token/forward', async (c) => {
  const { tenant, request, isChairLink, series } = await linkedSquadOr410(c);
  if (!isChairLink) throw new HttpError(403, 'only the club chair can send this squad link on');
  const body = ((await c.req.json().catch(() => null)) ?? {}) as { candidateId?: unknown };
  if (typeof body.candidateId !== 'string' || !body.candidateId)
    throw new HttpError(400, 'candidateId is required');
  const out: { recipientKey?: string } = {};
  const updated = await forwardSquadRequest(
    { repo },
    { tenant, request, candidateId: body.candidateId, out },
  ).catch(squadFlowError);
  await auditSquadRequest(
    tenant,
    request,
    updated,
    'forward',
    recipientForwardChanges(updated.recipient.name, out.recipientKey),
    series,
  );
  return c.json(await squadLinkPayload(repo, tenant, updated, true, captainsReportLinkSecret()));
});

/* ─── Player document requests (public `/doc-request-link/:token`, the `/d/<token>` page) ───
   The token (HMAC, `docreq-link.v1.`) is the capability. GET resolves state; upload-url
   presigns under `staging/` + the club's prefix (10/hour per link); complete validates the
   stored object itself, claims the request (first upload wins, a second is refused with 409
   DOC_REQUEST_ALREADY_COMPLETED), copies it to its final key and writes `idDocMeta`. Logic and terminal states live in doc-requests.ts. */

async function linkedDocRequest(c: Context<HonoEnv>) {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  const found = await loadLinkedDocRequest(
    repo,
    c.req.param('token') ?? '',
    Date.now(),
    captainsReportLinkSecret(),
  );
  // A link names its tenant: no write through it lands while that tenant is erased.
  await refuseWriteWhileErasing(c, found.tenant);
  // Keyed on the (random) request id: the player's natural key never names an actor.
  auditSet({
    tenant: found.tenant,
    actor: linkActor('doc-request', { kind: 'player' }, found.request.requestId),
  });
  return found;
}

/** The local sink's on-disk path for a `local/` key (dev:local only). */
const localUploadPathForKey = (objectKey: string) =>
  localUploadFilePath(`/local-uploads/${objectKey}`);

/**
 * Delete an uploaded object (S3, or the dev:local sink) and THROW when that fails. An object
 * already gone counts as deleted (S3 DeleteObject is idempotent; a missing local file is
 * ENOENT), so a retry after a partial failure succeeds.
 */
async function deleteUploadedObjectOrThrow(objectKey: string): Promise<void> {
  if (objectKey.startsWith('local/')) {
    if (!isLocalUploadsMode()) return;
    try {
      await unlink(localUploadPathForKey(objectKey));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    return;
  }
  await s3.send(new DeleteObjectCommand({ Bucket: UPLOADS_BUCKET, Key: objectKey }));
}

/**
 * Best-effort delete of an uploaded object (S3, or the dev:local sink). Never throws: a
 * failure is logged under the caller's `tag` and the object is left behind.
 */
async function deleteUploadedObject(objectKey: string, tag = 'upload'): Promise<void> {
  try {
    await deleteUploadedObjectOrThrow(objectKey);
  } catch (err) {
    console.warn(
      `${tag}: best-effort object delete failed`,
      (err as Error)?.name,
      (err as Error)?.message,
    );
  }
}

/** The stored object's real size + type (S3 HEAD; the local sink derives type from the ext). */
async function headUploadedObject(
  objectKey: string,
): Promise<{ size: number; contentType: string; etag?: string } | null> {
  if (objectKey.startsWith('local/')) {
    if (!isLocalUploadsMode()) return null;
    try {
      const st = await stat(localUploadPathForKey(objectKey));
      const ext = objectKey.split('.').pop();
      const contentType =
        ext === 'jpg' ? 'image/jpeg' : ext === 'png' ? 'image/png' : 'application/pdf';
      return { size: st.size, contentType };
    } catch {
      return null;
    }
  }
  try {
    const res = await s3.send(new HeadObjectCommand({ Bucket: UPLOADS_BUCKET, Key: objectKey }));
    return {
      size: res.ContentLength ?? 0,
      contentType: res.ContentType ?? '',
      ...(res.ETag ? { etag: res.ETag } : {}),
    };
  } catch (err) {
    const name = (err as { name?: string })?.name;
    if (name === 'NotFound' || name === 'NoSuchKey') return null;
    throw err;
  }
}

/**
 * Copy a staged link upload (`staging/…`) to its final key, then delete the staged object.
 * S3: CopyObject pinned to the HEAD's ETag (CopySourceIfMatch), so bytes rewritten after the
 * check fail the copy (a 412, surfaced as "attach it again"); local: a file copy. The staged
 * delete is best effort: the `staging/` lifecycle rule expires it.
 */
async function promoteStagedUpload(
  stagedKey: string,
  finalKey: string,
  etag: string | undefined,
): Promise<void> {
  try {
    if (stagedKey.startsWith('local/')) {
      if (!isLocalUploadsMode()) throw new HttpError(400, 'upload not found — please try again');
      const target = localUploadPathForKey(finalKey);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(localUploadPathForKey(stagedKey), target);
    } else {
      await s3.send(
        new CopyObjectCommand({
          Bucket: UPLOADS_BUCKET,
          Key: finalKey,
          CopySource: `${UPLOADS_BUCKET}/${stagedKey}`,
          ...(etag ? { CopySourceIfMatch: etag } : {}),
        }),
      );
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const name = (err as { name?: string })?.name;
    const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (
      name === 'PreconditionFailed' ||
      status === 412 ||
      name === 'NoSuchKey' ||
      code === 'ENOENT'
    )
      throw new HttpError(400, 'your upload changed or vanished — please attach it again');
    throw err;
  }
  await deleteUploadedObject(stagedKey, 'doc-request');
}

app.get('/doc-request-link/:token', async (c) => {
  const found = await linkedDocRequest(c);
  const [cfg, club] = await Promise.all([
    repo.getTenantConfig(found.tenant),
    repo.getClub(found.tenant, found.request.clubId),
  ]);
  return c.json(docRequestLinkPayload(found, cfg, club?.name ?? ''));
});

/**
 * Mint a presigned POST for the requested document (image or PDF), the same grant shape as the
 * registration upload (`/register/:clubId/id-doc/upload-url`). The POST policy pins the object's
 * size (1 byte to MAX_ID_DOC_BYTES, `content-length-range`) and its Content-Type, so S3 itself
 * refuses an oversized or retyped upload; `complete` still HEADs the stored object and refuses
 * (and deletes) anything else (completeDocRequestUpload). Response: `{ objectKey, contentType,
 * post: { url, fields } }`. The old presigned PUT (`uploadUrl`, no size bound) is gone: the SPA
 * that ships with this API posts the form instead.
 */
app.post('/doc-request-link/:token/upload-url', async (c) => {
  const found = await linkedDocRequest(c);
  const { tenant, request } = found;
  if (request.status !== 'pending')
    throw new HttpError(409, 'this request is already complete', { kind: 'completed' });
  const allowed = await repo.bumpDocRequestUploadCounter(
    tenant,
    request.requestId,
    now(),
    DOC_REQUEST_UPLOADS_PER_HOUR,
  );
  if (!allowed) throw new HttpError(429, 'too many uploads — please try again later');
  const posted = (await c.req.json().catch(() => null)) as { contentType?: unknown } | null;
  const contentType = typeof posted?.contentType === 'string' ? posted.contentType : undefined;
  const ct = contentType && ID_DOC_TYPES.has(contentType) ? contentType : 'application/pdf';
  const ext = ct === 'image/jpeg' ? 'jpg' : ct === 'image/png' ? 'png' : 'pdf';
  // POPIA: a random name — never the natural key (keys.ts playerKey rule).
  const name = `player-id-${randomUUID()}.${ext}`;
  // Local mode has no S3 bucket: mint a `local/` key and point the "presigned" POST at this
  // server's own /local-uploads sink (same branch as the register flow).
  if (isLocalUploadsMode()) {
    // Staged like the S3 key below: complete copies it to its final key.
    const localKey = `local/${DOC_REQUEST_STAGING_PREFIX}${tenant}/${request.clubId}/${name}`;
    const url = `${new URL(c.req.url).origin}/local-uploads/${localKey}`;
    return c.json({
      objectKey: localKey,
      contentType: ct,
      post: { url, fields: { 'Content-Type': ct } },
    });
  }
  // A public upload lands under `staging/` (expired after 2 days by the bucket lifecycle rule)
  // and is copied to its final key only on complete.
  const objectKey = `${DOC_REQUEST_STAGING_PREFIX}${tenant}/${request.clubId}/${name}`;
  const post = await createPresignedPost(s3, {
    Bucket: UPLOADS_BUCKET,
    Key: objectKey,
    Conditions: [
      ['content-length-range', 1, MAX_ID_DOC_BYTES],
      ['eq', '$Content-Type', ct],
    ],
    Fields: { 'Content-Type': ct },
    Expires: UPLOAD_URL_MAX_SECONDS,
  });
  return c.json({ objectKey, contentType: ct, post: { url: post.url, fields: post.fields } });
});

app.post('/doc-request-link/:token/complete', async (c) => {
  const found = await linkedDocRequest(c);
  const body = ((await c.req.json().catch(() => null)) ?? {}) as { objectKey?: unknown };
  await completeDocRequestUpload(
    {
      repo,
      headObject: headUploadedObject,
      promoteObject: promoteStagedUpload,
      deleteObject: (objectKey) => deleteUploadedObject(objectKey, 'doc-request'),
      now,
      isVersionConflict: (err) => err instanceof VersionConflictError,
    },
    found,
    body.objectKey,
  );
  safeAudit(() =>
    auditTarget({
      type: 'doc-request',
      id: found.request.requestId,
      clubId: found.request.clubId,
      label: found.request.docName,
      op: 'complete',
      changes: [{ field: 'status', from: found.request.status, to: 'completed' }],
    }),
  );
  return c.json({ state: 'completed' });
});

/** A team id belongs to the club: the club id itself, or one of its named `tm_` sides. */
function clubOwnsTeam(club: Club, teamId: string): boolean {
  if (teamId === club.id) return true;
  return Object.values(club.teamRosters ?? {}).some((roster) =>
    (roster ?? []).some((t) => t?.id === teamId),
  );
}

/** Who the team's captain can be: own active players + veterans affiliates, opaque ids only. */
app.get('/clubs/:id/teams/:teamId/captain-candidates', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const teamId = c.req.param('teamId');
  assertClubAccess(ra, id);
  const club = await repo.getClub(ra.tenant, id);
  if (!club || !clubOwnsTeam(club, teamId)) throw new HttpError(404, 'team not found');
  const list = await captainCandidates(repo, ra.tenant, id, teamId, captainsReportLinkSecret());
  return c.json({
    candidates: list.map(({ id: cid, name, affiliate }) => ({
      id: cid,
      name,
      ...(affiliate ? { affiliate: true } : {}),
    })),
  });
});

/** The served view of one designation: opaque candidate id + display name, never the key. */
async function teamCaptainView(
  tenant: string,
  clubId: string,
  teamId: string,
  d: { playerKey: string; setBy: string; setAt: string },
) {
  let p = await repo.getPlayer(tenant, clubId, d.playerKey);
  let affiliate = false;
  if (!p) {
    const aff = await repo.getVeteransAffiliation(tenant, clubId, d.playerKey);
    if (aff) {
      p = await repo.getPlayer(tenant, aff.primaryClubId, d.playerKey);
      affiliate = !!p;
    }
  }
  return {
    candidateId: captainCandidateId(captainsReportLinkSecret(), tenant, teamId, d.playerKey),
    name: p ? `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim() : '',
    ...(affiliate ? { affiliate: true } : {}),
    setBy: d.setBy,
    setAt: d.setAt,
  };
}

/**
 * The club's designated captains for one team — ONE PER COMPETITION the team currently plays
 * in (a teamId can be shared by a club's men's, women's and veterans sides, so a single
 * designation would bleed across them). Club members / admins of that club. Never the
 * natural key (an ID number): each designee is served under its opaque candidate id.
 */
app.get('/clubs/:id/teams/:teamId/captain', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const teamId = c.req.param('teamId');
  assertClubAccess(ra, id);
  const club = await repo.getClub(ra.tenant, id);
  if (!club || !clubOwnsTeam(club, teamId)) throw new HttpError(404, 'team not found');
  const comps = await teamCaptainCompetitions(repo, ra.tenant, id, teamId);
  const competitions = await Promise.all(
    comps.map(async (comp) => {
      const d = await repo.getTeamCaptain(ra.tenant, id, teamId, comp.scope);
      return { ...comp, captain: d ? await teamCaptainView(ra.tenant, id, teamId, d) : null };
    }),
  );
  return c.json({ teamId, competitions });
});

/**
 * Set (`{scope, candidateId}`, candidate from captain-candidates) or clear
 * (`{scope, candidateId: null}`) the captain for one competition of the team. 400 when
 * `scope` is not a competition the team currently plays in.
 */
app.put('/clubs/:id/teams/:teamId/captain', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  const teamId = c.req.param('teamId');
  assertClubAccess(ra, id);
  // Body shape first: a malformed body is a 400 before any club / series / roster read.
  const body = ((await c.req.json().catch(() => null)) ?? {}) as {
    scope?: unknown;
    candidateId?: unknown;
  };
  if (!isCaptainScope(body.scope)) throw new HttpError(400, 'scope is required');
  if (body.candidateId !== null && (typeof body.candidateId !== 'string' || !body.candidateId))
    throw new HttpError(400, 'candidateId is required (or null to clear)');
  const scope = body.scope;
  const club = await repo.getClub(ra.tenant, id);
  if (!club || !clubOwnsTeam(club, teamId)) throw new HttpError(404, 'team not found');
  const comps = await teamCaptainCompetitions(repo, ra.tenant, id, teamId);
  const comp = comps.find((x) => x.scope === scope);
  if (!comp) throw new HttpError(400, 'this team does not play in that competition');
  // Audit trail: the designation this replaces (name + natural key), read inside a request only.
  // Audit-only: a failed read is reported and records no diff, never fails the request.
  const prevCaptain = currentAuditScope()
    ? await auditOnlyRead(() =>
        repo
          .getTeamCaptain(ra.tenant, id, teamId, scope)
          .then(async (d) =>
            d
              ? { key: d.playerKey, name: (await teamCaptainView(ra.tenant, id, teamId, d)).name }
              : null,
          ),
      )
    : null;
  const auditCaptain = (next: { key: string; name: string } | null) =>
    auditTarget({
      type: 'club',
      id,
      label: club.name,
      op: 'set',
      changes: auditKnown(prevCaptain)
        ? teamCaptainChange(`${teamId}.${scope}`, prevCaptain, next)
        : [],
    });
  if (body.candidateId === null) {
    await repo.deleteTeamCaptain(ra.tenant, id, teamId, scope);
    safeAudit(() => auditCaptain(null));
    return c.json({ teamId, ...comp, captain: null });
  }
  // Candidates are deliberately TEAM-wide, not per competition: the club's roster (plus the
  // veterans affiliation expansion) is who may captain any of the team's sides; the scope only
  // decides which competition's designation row is written.
  const list = await captainCandidates(repo, ra.tenant, id, teamId, captainsReportLinkSecret());
  const hit = list.find((e) => e.id === body.candidateId);
  if (!hit) throw new HttpError(400, "that player is not on the club's roster");
  const d = {
    clubId: id,
    teamId,
    scope,
    playerKey: hit.key,
    setBy: ra.email ?? 'portal',
    setAt: new Date().toISOString(),
  };
  await repo.putTeamCaptain(ra.tenant, d);
  safeAudit(() => auditCaptain({ key: hit.key, name: hit.name }));
  return c.json({
    teamId,
    ...comp,
    captain: {
      candidateId: hit.id,
      name: hit.name,
      ...(hit.affiliate ? { affiliate: true } : {}),
      setBy: d.setBy,
      setAt: d.setAt,
    },
  });
});

/**
 * Weekend results posts (docs/api/result-posts.md): the engine's `WeekendPosts` model for one
 * weekend, built from the latest synced data on every call — nothing is stored. Admin-only
 * (the /admin/* middleware), behind `features.resultPosts` (404 `feature_off` when off).
 * `from`/`to` are YYYY-MM-DD, at most 14 days apart (400 `rp-validation`). Holds player
 * names (BAT/BOWL lines) — `Cache-Control: no-store`.
 */
app.get('/admin/result-posts', async (c) => {
  const ra = c.get('requestAuth')!;
  const config = await resultPostsConfigOr404(ra.tenant);
  const { from, to } = parseResultPostsWindow(c.req.query('from'), c.req.query('to'));
  const [posts, watch, edits] = await Promise.all([
    loadWeekendPosts(ra.tenant, from, to, { repo, config, now: resultPostsNow }),
    repo.getResultPostsWatch(ra.tenant, from),
    repo.getResultPostsEdits(ra.tenant, from),
  ]);
  // `sinceDownload`: the live diff against this weekend's latest download (null: none).
  const sinceDownload = sinceDownloadOf(watch, posts, resultPostsNow());
  // The downloader's CURRENT display name (set after the download, or changed since).
  if (sinceDownload && watch) {
    const name = await resultPostsUserName(watch.downloadedBy.sub);
    if (name) sinceDownload.by = { ...sinceDownload.by, name };
  }
  // `edits`: the weekend's shared slide edits (null: none). Slide ids the posts no longer have
  // are kept as they are; the page ignores them.
  return c.json({ ...posts, sinceDownload, edits: editsView(edits) }, 200, {
    'Cache-Control': 'no-store',
  });
});

/**
 * Every results-posts route answers an error as `{ error, code }` with `error` in plain words
 * (the page shows it as is). Routes throw HttpErrors with codes; this fills in a code (and, for
 * an unexpected failure, a plain message) for what reaches the route from elsewhere: the auth
 * middleware's 401/403, a 404, or a 500.
 */
async function resultPostsErrorBody(c: Context, next: () => Promise<void>) {
  await next();
  if (c.res.status < 400) return;
  const body = (await c.res
    .clone()
    .json()
    .catch(() => null)) as { error?: unknown; code?: unknown } | null;
  if (body && typeof body.code === 'string' && typeof body.error === 'string') return;
  const status = c.res.status;
  const fallback: Record<number, [string, string]> = {
    401: ['unauthenticated', 'Your session has ended. Sign in again.'],
    403: ['forbidden', 'Only union admins can use Results posts.'],
    404: ['not_found', 'That Results posts page does not exist.'],
    413: ['too_large', 'That request is too large.'],
  };
  const [code, message] = fallback[status] ?? [
    status >= 500 ? 'internal' : 'rp-error',
    status >= 500
      ? 'Something went wrong on our side. Try again in a minute.'
      : 'That request could not be completed.',
  ];
  const error =
    status < 500 && typeof body?.error === 'string' && body.error ? body.error : message;
  c.res = new Response(JSON.stringify({ ...(body ?? {}), code, error }), {
    status,
    headers: { 'content-type': 'application/json; charset=UTF-8' },
  });
}

/** A user's own display name (`UserProfile.name`), or undefined. A failed read is no name. */
async function resultPostsUserName(sub: string): Promise<string | undefined> {
  try {
    return (await repo.getUser(sub))?.name || undefined;
  } catch (err) {
    console.warn(
      `result-posts: could not read a user's name — ${err instanceof Error ? err.name : 'error'}`,
    );
    return undefined;
  }
}

/** The tenant config when `features.resultPosts` is on, else 404 `feature_off`. */
async function resultPostsConfigOr404(tenant: string) {
  const config = await repo.getTenantConfig(tenant);
  if (!hasFeature(config, 'resultPosts'))
    throw new HttpError(404, 'Results posts are not turned on for this union.', {
      code: 'feature_off',
    });
  return config;
}

/** Largest `POST /admin/result-posts/downloads` body: the fingerprint cap plus the window. */
const RESULT_POSTS_DOWNLOAD_MAX_BODY = POSTS_FINGERPRINT_LIMITS.maxBytes + 4096;

/**
 * Record a results-posts download (docs/api/result-posts.md, change tracking). Body
 * `{ from, to, fingerprint }`: the window is validated like the GET, the fingerprint by shape
 * and size (400 `rp-validation`; a body over the cap 413). The STORED fingerprint is the one
 * the server computes from its own data, so a client can't plant a fingerprint that hides or
 * fakes changes; the client's is only compared with it (`fingerprintMatched`, false when the
 * data moved between the page load and the download — the SPA can offer a regenerate).
 * `watchUntil` is the server's (`to` + 7 days, 23:59 SAST).
 */
app.post('/admin/result-posts/downloads', async (c) => {
  const ra = c.get('requestAuth')!;
  const config = await resultPostsConfigOr404(ra.tenant);
  const raw = await c.req.text();
  if (Buffer.byteLength(raw, 'utf8') > RESULT_POSTS_DOWNLOAD_MAX_BODY)
    throw new HttpError(413, 'The download record is too large to save.', {
      code: 'rp-validation',
    });
  let body: { from?: unknown; to?: unknown; fingerprint?: unknown };
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    throw new HttpError(
      400,
      'The download record could not be read. Reload the page and try again.',
      {
        code: 'rp-validation',
      },
    );
  }
  if (!body || typeof body !== 'object')
    throw new HttpError(400, 'The download record is incomplete. Reload the page and try again.', {
      code: 'rp-validation',
    });
  const { from, to } = parseResultPostsWindow(
    typeof body.from === 'string' ? body.from : undefined,
    typeof body.to === 'string' ? body.to : undefined,
  );
  if (!isPostsFingerprint(body.fingerprint))
    throw new HttpError(
      400,
      'The download record is damaged or too large. Reload the page and try again.',
      { code: 'rp-validation' },
    );
  if (body.fingerprint.from !== from || body.fingerprint.to !== to)
    throw new HttpError(
      400,
      'The download record is for another weekend. Reload the page and try again.',
      { code: 'rp-validation' },
    );

  const posts = await loadWeekendPosts(ra.tenant, from, to, { repo, config, now: resultPostsNow });
  const fingerprint = fingerprintPosts(posts);
  // The server's own fingerprint must pass the same guard before it is stored (a team name
  // or slide title over the limits, or a weekend too big to track).
  if (!isPostsFingerprint(fingerprint))
    throw new HttpError(
      400,
      'These posts are too big to track for changes (too many slides or results, or a team name that is too long). The download itself is fine.',
      { code: 'rp-validation' },
    );
  const fingerprintMatched = diffPosts(body.fingerprint, posts).changes.length === 0;
  if (!fingerprintMatched)
    console.warn('result-posts: downloaded fingerprint differs from the server’s', {
      tenant: ra.tenant,
      from,
    });
  const now = resultPostsNow();
  const downloaderName = await resultPostsUserName(ra.sub);
  const watch = await repo.putResultPostsDownload(ra.tenant, {
    from,
    to,
    fingerprint,
    downloadedAt: now.toISOString(),
    downloadedBy: {
      sub: ra.sub,
      ...(ra.email ? { email: ra.email } : {}),
      ...(downloaderName ? { name: downloaderName } : {}),
    },
    watchUntil: resultPostsWatchUntil(to),
  });
  return c.json({
    from,
    to,
    downloadedAt: watch.downloadedAt,
    watchUntil: watch.watchUntil,
    final: now.toISOString() > watch.watchUntil,
    fingerprintMatched,
  });
});

/**
 * The in-app dot: watched weekends (`now <= watchUntil`) whose latest check found changes not
 * yet handled. Reads the stored items only — no recompute (the sync's check keeps them fresh).
 */
app.get('/admin/result-posts/alerts', async (c) => {
  const ra = c.get('requestAuth')!;
  await resultPostsConfigOr404(ra.tenant);
  const watched = await repo.listWatchedResultPosts(ra.tenant, resultPostsNow().toISOString());
  const alerts = watched
    .filter(
      (w) =>
        (w.pendingChanges?.count ?? 0) > 0 && w.pendingChanges!.signature !== w.handledSignature,
    )
    .map((w) => ({
      from: w.from,
      to: w.to,
      count: w.pendingChanges!.count,
      lines: w.pendingChanges!.lines,
      watchUntil: w.watchUntil,
    }));
  return c.json(alerts, 200, { 'Cache-Control': 'no-store' });
});

/**
 * "Mark as handled" `{ from }`: recompute the live diff for the downloaded window, store it as
 * the pending changes and mark its signature handled, so the dot clears and stays clear until
 * something else changes. 404 `rp-no-download` when the weekend was never downloaded.
 */
app.post('/admin/result-posts/handled', async (c) => {
  const ra = c.get('requestAuth')!;
  const config = await resultPostsConfigOr404(ra.tenant);
  const body = await c.req.json<{ from?: unknown }>().catch(() => null);
  const fromIn = typeof body?.from === 'string' ? body.from : undefined;
  const { from } = parseResultPostsWindow(fromIn, fromIn);
  const watch = await repo.getResultPostsWatch(ra.tenant, from);
  if (!watch || !isPostsFingerprint(watch.fingerprint))
    throw new HttpError(
      404,
      'These posts have not been downloaded yet, so there is nothing to mark.',
      {
        code: 'rp-no-download',
      },
    );
  const posts = await loadWeekendPosts(ra.tenant, watch.from, watch.to, {
    repo,
    config,
    now: resultPostsNow,
  });
  const diff = diffPosts(watch.fingerprint, posts);
  const checkedAt = resultPostsNow().toISOString();
  await repo.setResultPostsPendingChanges(
    ra.tenant,
    from,
    watch.downloadedAt,
    diff.changes.length
      ? {
          count: diff.changes.length,
          // Stored: the name-free lines (never a player name).
          lines: diff.changes.map((x) => x.stored),
          signature: diff.signature,
          checkedAt,
        }
      : null,
  );
  await repo.markResultPostsHandled(ra.tenant, from, diff.signature);
  return c.json({ from, handledSignature: diff.signature, count: diff.changes.length });
});

/** Tries at a write that only lost a race (no `rev` sent): the edit is re-applied each time. */
const RESULT_POSTS_EDIT_TRIES = 5;

/**
 * Shared slide edits `{ from, slideId, patch: { hidden?, title?, highlight? }, rev? }`: one
 * slide's headline, highlight or hidden flag for the weekend starting `from`, the same for
 * every admin of the tenant. `title`/`highlight` null (or empty) ⇒ back to automatic;
 * `hidden: false` ⇒ shown. Validated by `applySlidePatch` (400 `rp-validation`). With `rev`
 * (the edits' rev the page last saw; 0 when it saw none) a write over someone else's newer
 * edits is refused: 409 `rp-edit-conflict` with the current `edits`. Without it the patch is
 * merged onto the latest edits. Answers the new `edits`. Audited as `result-posts.edit`.
 */
app.put('/admin/result-posts/edits', async (c) => {
  const ra = c.get('requestAuth')!;
  await resultPostsConfigOr404(ra.tenant);
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new HttpError(400, 'The edit could not be read. Reload the page and try again.', {
      code: 'rp-validation',
    });
  const fromIn = typeof body.from === 'string' ? body.from : undefined;
  const { from } = parseResultPostsWindow(fromIn, fromIn);
  if (
    body.rev !== undefined &&
    (typeof body.rev !== 'number' || !Number.isInteger(body.rev) || body.rev < 0)
  )
    throw new HttpError(400, 'The edit is out of date. Reload the page and try again.', {
      code: 'rp-validation',
    });
  const expected = body.rev as number | undefined;
  const name = await resultPostsUserName(ra.sub);
  const updatedBy = {
    sub: ra.sub,
    ...(name ? { name } : {}),
    ...(ra.email ? { email: ra.email } : {}),
  };
  for (let attempt = 1; ; attempt++) {
    const current = await repo.getResultPostsEdits(ra.tenant, from);
    const currentRev = current?.rev ?? 0;
    const conflict = () =>
      new HttpError(
        409,
        'Someone else changed these slides while you were editing. Their changes are shown now: check them, then make your change again.',
        { code: 'rp-edit-conflict', edits: editsView(current) },
      );
    if (expected !== undefined && expected !== currentRev) throw conflict();
    const overrides = applySlidePatch(current?.overrides ?? {}, body.slideId, body.patch);
    const saved = await repo.putResultPostsEdits(
      ra.tenant,
      { from, overrides, updatedAt: resultPostsNow().toISOString(), updatedBy },
      currentRev,
    );
    if (saved) {
      auditSet({ counts: { slides: Object.keys(saved.overrides).length } });
      return c.json(editsView(saved));
    }
    // Lost a race. With a `rev` the caller must see the other edit first; without, retry.
    if (expected !== undefined) {
      const latest = await repo.getResultPostsEdits(ra.tenant, from);
      throw new HttpError(
        409,
        'Someone else changed these slides while you were editing. Their changes are shown now: check them, then make your change again.',
        { code: 'rp-edit-conflict', edits: editsView(latest) },
      );
    }
    if (attempt >= RESULT_POSTS_EDIT_TRIES)
      throw new HttpError(409, 'These slides are being edited by someone else. Try again.', {
        code: 'rp-edit-conflict',
        edits: editsView(await repo.getResultPostsEdits(ra.tenant, from)),
      });
  }
});

/** Admin console: every squad request, filtered by status and match-date range. */
app.get('/admin/squad-requests', async (c) => {
  const ra = c.get('requestAuth')!;
  const status = c.req.query('status');
  const from = c.req.query('from');
  const to = c.req.query('to');
  const rows = (await repo.listSquadRequests(ra.tenant))
    .filter((r) => (!from || r.matchDate >= from) && (!to || r.matchDate <= to))
    .filter((r) => !status || r.status === status)
    .sort((a, b) => b.matchDate.localeCompare(a.matchDate) || a.id.localeCompare(b.id));
  return c.json(rows.map((r) => squadRequestView(r)));
});

async function adminSquadRequestOr404(tenant: string, id: string) {
  const key = parseSquadRequestId(id);
  const req = key
    ? await repo.getSquadRequest(tenant, key.seriesId, key.fixtureId, key.teamId)
    : null;
  if (!req) throw new HttpError(404, 'squad request not found');
  return req;
}

/**
 * Admin: re-notify a PENDING request's current recipient on a fresh link (older links 410).
 * 409 once submitted, void or expired. Responds with the request view + the notice outcome.
 */
app.post('/admin/squad-requests/:id/resend', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const request = await adminSquadRequestOr404(ra.tenant, c.req.param('id'));
  const { request: updated, notice } = await resendSquadRequest(
    { repo },
    { tenant: ra.tenant, request },
  ).catch(squadFlowError);
  await auditSquadRequest(ra.tenant, request, updated, 'resend');
  auditSendCounts([
    {
      status:
        notice === 'sent'
          ? 'sent'
          : notice === 'failed' || notice === 'undelivered'
            ? 'failed'
            : 'skipped',
    },
  ]);
  return c.json({ request: squadRequestView(updated), notice });
});

/**
 * Admin: a PENDING request's current link, signed on demand for the current recipient (dies
 * on the next Resend, which rotates the recipient). 409 once submitted, void or expired.
 * Audit-logged (never the token) and never cached.
 */
app.get('/admin/squad-requests/:id/link', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const request = await adminSquadRequestOr404(ra.tenant, c.req.param('id'));
  if (request.status === 'submitted')
    throw new HttpError(409, 'this squad has already been submitted');
  if (request.status === 'void') throw new HttpError(409, 'this squad request is void');
  if (squadLinkExpired(Date.now(), squadExpirySeconds(request)))
    throw new HttpError(409, 'this squad link has expired');
  const { url } = squadLink(
    ra.tenant,
    request,
    captainsReportLinkSecret(),
    captainsReportLinkBase(),
  );
  assertLiveLinkBase(url);
  auditTarget({ type: 'squad-request', id: request.id, clubId: request.clubId, op: 'copy' });
  return c.json({ url }, 200, { 'Cache-Control': 'no-store' });
});

/** Admin: void a request (links 410); a submitted one also queues the §8 `void` push. */
app.post('/admin/squad-requests/:id/void', requireAdmin, async (c) => {
  const ra = c.get('requestAuth')!;
  const request = await adminSquadRequestOr404(ra.tenant, c.req.param('id'));
  if (request.status === 'void') throw new HttpError(409, 'this squad request is already void');
  const res = await adminVoidSquadRequest(repo, ra.tenant, request, new Date().toISOString());
  if (res === 'none') throw new HttpError(409, 'this squad request is already void');
  const after = await adminSquadRequestOr404(ra.tenant, request.id);
  await auditSquadRequest(ra.tenant, request, after, 'void');
  return c.json({
    request: squadRequestView(after),
    voidPushQueued: request.status === 'submitted',
  });
});

/* ─── Season runs (ADR 0008) ───
   A run orchestrates one league setup's stages for one season; the fixtures still live on
   the Series each stage-group materialises into. Admin-only to write, reps read (their
   club's fixtures resolve through it). Same optimistic concurrency as series. */

/**
 * A stage's run-time `pairingOverride` must be a pairing the structure itself could
 * declare. Materialisation dispatches on it, so an unknown value would silently draw a
 * seeded bracket where the admin believes they chose a pool-based one.
 *
 * Whitelist only, deliberately. Whether a known pairing can actually be drawn depends on
 * the pools' shape (e.g. within-pool needs a power-of-two number of equal, power-of-two
 * pools), which this route cannot see without re-running the pool stage. That shape is
 * enforced by the structure editor and the confirm-entrants UI (which disables an
 * undrawable Within-group choice); should one get through anyway, the generator falls
 * back to a seeded bracket over the full field and says so in the preview.
 */
function assertValidStageRunFields(stage: StageRun): void {
  if (stage.pairingOverride !== undefined && !KNOCKOUT_PAIRINGS.has(stage.pairingOverride))
    throw new HttpError(400, `stage "${stage.specId}" has an unknown pairing override`);
}

// Admin-only: the frozen `structureSnapshot` embeds each stage's `schedule.slots` (the
// kick-off times a series may withhold under ADR 0011), and the only caller is the
// admin-gated console query (`enabled: role === 'admin'`). Reps read their fixtures
// through the projected `GET /series`, never here.
app.get('/season-runs', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const [runs, config] = await Promise.all([
    repo.listSeasonRuns(tenant),
    repo.getTenantConfig(tenant),
  ]);
  return c.json(runs.map((run) => withLiveCalendar(run, config)));
});

/** True when any stage group of the run carries a series back-pointer. */
function hasGeneratedSeries(run: SeasonRun): boolean {
  return (run.stages ?? []).some((stage) => (stage?.groups ?? []).some((g) => !!g?.seriesId));
}

/**
 * True while the run's calendar still follows the live tenant calendar: it has never been
 * frozen (`calendarFrozenAt` unset) AND no stage has produced a series yet. The freeze is
 * one-way — the first generate (or a rebase of a run that already had series) stamps
 * `calendarFrozenAt`, so a rebase clearing every group's `seriesId` can never put a season
 * with existing fixtures back on live dates. A legacy run with series but no stamp counts
 * as frozen through the second clause. See `withLiveCalendar`.
 */
function isUngenerated(run: SeasonRun): boolean {
  return !run.calendarFrozenAt && !hasGeneratedSeries(run);
}

/**
 * The calendar the run's league resolves to in LIVE config: league (`leagueKey`) → its
 * setup (`league.setup.calendarId`) → calendar. Undefined when any link is gone (the
 * league lost its setup, or the calendar was deleted).
 */
function liveCalendarFor(
  run: Pick<SeasonRun, 'leagueKey'>,
  config: TenantConfig | null | undefined,
): SeasonCalendar | undefined {
  const league = (config?.leagues ?? []).find((l) => l.key === run.leagueKey);
  const calendarId = league?.setup?.calendarId;
  if (!calendarId) return undefined;
  return (config?.calendars ?? []).find((cl) => cl.id === calendarId);
}

/** The structure the run's league is set up on in LIVE config, when it still resolves. */
function liveStructureFor(
  run: Pick<SeasonRun, 'leagueKey'>,
  config: TenantConfig | null | undefined,
): CompetitionStructure | undefined {
  const league = (config?.leagues ?? []).find((l) => l.key === run.leagueKey);
  const structureId = league?.setup?.structureId;
  if (!structureId) return undefined;
  return (config?.structures ?? []).find((st) => st.id === structureId);
}

const CALENDAR_REMOVED_WARNING =
  "This season's league setup or calendar was removed; showing the dates it started with.";

/**
 * The read-side view of a run (GET /season-runs, GET /season-runs/:id). A run's calendar
 * follows the live tenant calendar until its first fixtures are generated: an
 * ungenerated run whose binding resolves is returned with `calendarSnapshot` replaced by
 * a deep copy of the live calendar and `calendarLive: true`. Nothing is stored — the
 * stored snapshot is only overwritten at the freeze point (the first generate). A
 * generated run is returned unchanged. An ungenerated run whose league setup/calendar no
 * longer resolves keeps its stored snapshot and says so in `warnings`. `version` is
 * never touched, so a client generating from this view still sends the version it read.
 */
function withLiveCalendar(run: SeasonRun, config: TenantConfig | null | undefined): SeasonRun {
  if (!isUngenerated(run)) return run;
  const live = liveCalendarFor(run, config);
  if (!live) return { ...run, calendarLive: false, warnings: [CALENDAR_REMOVED_WARNING] };
  return { ...run, calendarSnapshot: structuredClone(live), calendarLive: true };
}

/**
 * Validate and store a new season run — the whole of `POST /season-runs`. Stamps the
 * server-owned fields (`version: 1`, `createdAt/By`) and returns the stored run.
 *
 * The snapshots are SERVER-FETCHED at start — the same rule as rebase. The run's
 * `leagueKey` is resolved against the live tenant config and the league's setup
 * (`league.setup` → structure + calendar) is deep-copied into `structureSnapshot` /
 * `calendarSnapshot`; anything the client sent for them is ignored. A stale admin tab
 * (tenant config cached before an operator edited the calendar) can therefore no longer
 * freeze outdated dates into a new season. Client-sent `stages` must all name stages on
 * the RESOLVED structure; absent, every stage starts `awaiting-entrants`.
 *
 * A league with no setup is a 400 `setup_missing` — seasons can only start on a league the
 * operator set up. This is the ONLY place setup is required: generate works off the run's
 * own snapshots. The deprecated `competitionId` is ignored if sent (and never stored on a
 * new run); an existing run's stored value is left alone.
 */
async function createSeasonRun(
  tenant: string,
  run: SeasonRun,
  by: string | undefined,
): Promise<SeasonRun> {
  if (!run?.id?.trim()) throw new HttpError(400, 'season run needs an id');
  if (!run.leagueKey?.trim()) throw new HttpError(400, 'season run needs a league');
  // Typed, not just truthy: `.trim()` on a non-string TypeErrors into a 500 where the
  // caller deserves the 400 that says what is wrong.
  if (typeof run.seasonLabel !== 'string' || !run.seasonLabel.trim())
    throw new HttpError(400, 'season run needs a season label');
  if (run.stages !== undefined && !Array.isArray(run.stages))
    throw new HttpError(400, 'season run stages must be an array');
  if ((run.stages?.length ?? 0) > 20)
    throw new HttpError(400, 'a season run is limited to 20 stages');
  for (const stage of run.stages ?? []) {
    if (!stage) continue;
    assertValidStageRunFields(stage);
    // Server-owned: only a rebase sets it.
    delete stage.formatChanged;
  }
  // Deprecated and inert: a run resolves its setup through `leagueKey`.
  delete (run as { competitionId?: unknown }).competitionId;

  // Resolve the setup against LIVE config: the snapshots are the whole point (a run keeps
  // the structure and calendar it STARTED with, so a later operator edit can never reshape
  // a season in flight), so what gets frozen must be what config says now, not what a
  // client happened to have cached.
  const config = await repo.getTenantConfig(tenant);
  if (!config) throw new HttpError(404, 'tenant not found');
  const league = (config.leagues ?? []).find((l) => l.key === run.leagueKey);
  if (!league) throw new HttpError(400, 'unknown league');
  if (!league.setup)
    throw new HttpError(400, 'this league has no season setup yet — ask your operator', {
      code: 'setup_missing',
    });
  const structure = liveStructureFor(run, config);
  if (!structure)
    throw new HttpError(400, "the league's structure no longer exists", {
      code: 'structure_missing',
    });
  const calendar = liveCalendarFor(run, config);
  if (!calendar)
    throw new HttpError(400, "the league's calendar no longer exists", {
      code: 'calendar_missing',
    });
  run.structureSnapshot = structuredClone(structure);
  run.calendarSnapshot = structuredClone(calendar);
  // Server-owned: a new run always starts following the live calendar.
  delete (run as { calendarFrozenAt?: unknown }).calendarFrozenAt;
  delete (run as { calendarLive?: unknown }).calendarLive;
  delete (run as { warnings?: unknown }).warnings;
  // Config is written through the operator validators, but the snapshot is frozen for the
  // life of the run — re-check what will actually be stored rather than trust it.
  validateStructures([run.structureSnapshot]);
  validateCalendars([run.calendarSnapshot]);

  const specIds = new Set(run.structureSnapshot.stages.map((s) => s.id));
  if (Array.isArray(run.stages)) {
    // A stale client can name stages from an older version of the structure.
    for (const stage of run.stages)
      if (stage && !specIds.has(stage.specId))
        throw new HttpError(400, `stage ${stage.specId} is not on the bound structure`);
  } else {
    run.stages = run.structureSnapshot.stages.map((s) => ({
      specId: s.id,
      status: 'awaiting-entrants',
      groups: [],
    }));
  }

  if (await repo.getSeasonRun(tenant, run.id))
    throw new HttpError(409, 'a season run with that id already exists');
  // One setup per league ⇒ one season per league per label.
  // Check-then-put, not atomic: two POSTs for the same league+label racing between the
  // list below and the put can both land. Accepted — it takes two admins starting the
  // same season within one round trip, and the duplicate shows in the Seasons list where
  // either can be deleted. Making it atomic needs a per-label guard item in the tenant
  // partition, which eraseTenantData/clearCohort would then have to sweep and a label
  // rename in PATCH would have to move. PATCH runs the same check on a rename.
  const seasonLabel = run.seasonLabel.trim();
  const runs = await repo.listSeasonRuns(tenant);
  if (runs.some((r) => r.leagueKey === league.key && r.seasonLabel?.trim() === seasonLabel))
    throw new HttpError(409, `"${seasonLabel}" is already running for "${league.label}"`, {
      code: 'season_exists',
    });
  run.version = 1;
  run.createdAt = now();
  run.createdBy = by;
  await repo.putSeasonRun(tenant, run);
  return run;
}

app.post('/season-runs', requireAdmin, async (c) => {
  const { tenant, email } = c.get('requestAuth')!;
  const run = await c.req.json<SeasonRun>();
  const created = await createSeasonRun(tenant, run, email ?? undefined);
  safeAudit(() =>
    auditTarget({
      type: 'season-run',
      id: created.id,
      label: seasonRunLabel(created),
      op: 'create',
      changes: seasonRunChanges(null, created),
    }),
  );
  return c.json(created, 201);
});

app.get('/season-runs/:id', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const [run, config] = await Promise.all([
    repo.getSeasonRun(tenant, c.req.param('id')),
    repo.getTenantConfig(tenant),
  ]);
  if (!run) throw new HttpError(404, 'season run not found');
  return c.json(withLiveCalendar(run, config));
});

app.patch('/season-runs/:id', requireAdmin, async (c) => {
  const { tenant, email } = c.get('requestAuth')!;
  const patch = await c.req.json<Partial<SeasonRun>>();
  // applySeasonRunPatch records the run's label and changes.
  const run = await applySeasonRunPatch(tenant, c.req.param('id'), patch, email ?? 'unknown');
  return c.json(run);
});

/** A season run's audit label: it has no name, so its league key and season (`premier 2026/27`). */
const seasonRunLabel = (run: Pick<SeasonRun, 'leagueKey' | 'seasonLabel'>) =>
  [run.leagueKey, run.seasonLabel].filter(Boolean).join(' ');

/**
 * The whole of `PATCH /season-runs/:id` — snapshot/created stripping, stage guards, the
 * append-only audit replay, the season-label guard and the optimistic-concurrency write —
 * shared with the stage generate route so its run update goes through the same path.
 */
async function applySeasonRunPatch(
  tenant: string,
  id: string,
  patch: Partial<SeasonRun>,
  actor: string,
  /**
   * Server-internal only — never reachable from the public PATCH body. The generate route
   * passes the live calendar it materialised against so the first generate freezes it
   * into the run in the same conditional write that records the stage's series, and the
   * stage whose rebase `formatChanged` marker it just consumed.
   */
  internal?: { freezeCalendar?: SeasonCalendar; clearFormatChangedFor?: string },
): Promise<SeasonRun> {
  const current = await repo.getSeasonRun(tenant, id);
  if (!current) throw new HttpError(404, 'season run not found');
  // Audit "before", captured before anything below can edit the record in place.
  const auditBefore = safeAudit(() => seasonRunAuditView(current)) ?? {};
  // The snapshots are immutable for the life of the run — that is what makes them
  // snapshots. Strip rather than reject so an admin round-tripping a whole run object
  // (the obvious client implementation) doesn't get a confusing 400.
  //
  // The ONE sanctioned way a structure snapshot changes is `POST /season-runs/:id/rebase`,
  // which adopts the SERVER-fetched live structure and writes an audit entry per affected
  // stage. A client-supplied snapshot is never trusted, here or there.
  delete (patch as { structureSnapshot?: unknown }).structureSnapshot;
  delete (patch as { calendarSnapshot?: unknown }).calendarSnapshot;
  delete (patch as { calendarFrozenAt?: unknown }).calendarFrozenAt;
  delete (patch as { createdAt?: unknown }).createdAt;
  delete (patch as { createdBy?: unknown }).createdBy;
  // Response-only fields of GET (the live-calendar overlay): never stored.
  delete (patch as { calendarLive?: unknown }).calendarLive;
  delete (patch as { warnings?: unknown }).warnings;
  if (internal?.freezeCalendar) {
    patch.calendarSnapshot = internal.freezeCalendar;
    patch.calendarFrozenAt = now();
  }
  // The audit trail is APPEND-ONLY, reconstructed here from the stored run rather than
  // taken from the request.
  //
  // The client resubmits the whole accumulated array (it has to — `stages` is a
  // whole-array replace), so stamping everything it sends would rewrite every earlier
  // entry with the current admin and the current time: after two confirmations the
  // trail would read as one person doing both at one instant. Relegation and the points
  // carry ride on who confirmed which entrants, so that is precisely the record this
  // exists to protect.
  //
  // Stored entries are therefore replayed verbatim and only the appended tail is
  // stamped. A client that echoes back a truncated or reordered history cannot shorten
  // it: the stored prefix always wins.
  const at = now();
  if (patch.stages !== undefined) {
    // POST's guards apply here too — a run can gain stages through a PATCH, so checking
    // them only on create leaves the same door open one route along.
    if (!Array.isArray(patch.stages))
      throw new HttpError(400, 'season run stages must be an array');
    if (patch.stages.length > 20) throw new HttpError(400, 'a season run is limited to 20 stages');
    for (const stage of patch.stages) {
      if (!stage) continue;
      assertValidStageRunFields(stage);
      // BOTH sides normalised to arrays. A stage arriving with a non-array `audit` and no
      // stored counterpart would otherwise be persisted raw, and the next PATCH would
      // read `prior.length` off a string (its character count) — silently dropping the
      // genuine entry and spreading the old value into single characters.
      const found = current.stages?.find((s: StageRun) => s.specId === stage.specId);
      const prior = Array.isArray(found?.audit) ? found.audit : [];
      const incoming = Array.isArray(stage.audit) ? stage.audit : [];
      const appended = incoming.slice(prior.length).map((entry) => ({ ...entry, by: actor, at }));
      stage.audit = [...prior, ...appended];
      // `formatChanged` is server-owned (set by rebase, consumed by generate): the stored
      // marker is replayed whatever the client sent, and only the generate that adopted the
      // new format may clear it.
      if (found?.formatChanged === true && internal?.clearFormatChangedFor !== stage.specId)
        stage.formatChanged = true;
      else delete stage.formatChanged;
    }
  }
  // `seasonLabel` is the gsi1 sort key. Blanking it writes an empty `gsi1sk`, which real
  // DynamoDB rejects (dynalite accepts it, so no test would catch it) — and the run would
  // vanish from the listing even if it landed.
  if (
    patch.seasonLabel !== undefined &&
    (typeof patch.seasonLabel !== 'string' || !patch.seasonLabel.trim())
  )
    throw new HttpError(400, 'season run needs a season label');
  // Renaming onto a label the league already runs is the same duplicate POST refuses.
  if (patch.seasonLabel !== undefined && patch.seasonLabel.trim() !== current.seasonLabel?.trim()) {
    const label = patch.seasonLabel.trim();
    const others = await repo.listSeasonRuns(tenant);
    if (
      others.some(
        (r) => r.id !== id && r.leagueKey === current.leagueKey && r.seasonLabel?.trim() === label,
      )
    )
      throw new HttpError(409, `"${label}" is already running for this league`, {
        code: 'season_exists',
      });
  }
  let written: SeasonRun;
  try {
    written = await repo.updateSeasonRun(tenant, id, patch);
  } catch (err) {
    if (err instanceof VersionConflictError)
      throw new HttpError(409, 'season run changed; refetch');
    throw err;
  }
  safeAudit(() =>
    auditTarget({
      type: 'season-run',
      id,
      label: seasonRunLabel(written),
      // Only the stage generate route passes `internal`.
      op: internal ? 'generate' : 'update',
      changes: seasonRunChanges(null, written, { beforeView: auditBefore }),
    }),
  );
  return written;
}

/** Body of `POST /season-runs/:id/stages/:specId/generate` — mirrors `GenerateStageRequest` in src/api.ts. */
interface GenerateStageBody {
  version?: unknown;
  confirmReleasedOverwrite?: unknown;
  /** Medicoach sync: consent to orphan synced refs of released series (see syncResyncGate). */
  allowResync?: unknown;
}

/**
 * Medicoach sync guard for stage generate/rebase (ADR 0016, Slice 4): a fixture's id is half
 * of its sync ref, and regenerating a RELEASED series that medicoach mirrors re-mints ids and
 * re-pairs fixtures — every ref whose fixture disappears or now names a different match is
 * orphaned in medicoach. So on a sync tenant such a write is refused (409
 * `sync_resync_required`, naming the series and the refs) unless the caller passes
 * `allowResync: true`; the 200 then lists the orphaned refs. `next` (generate) is what each
 * series would become; absent (rebase), every ref of the affected series is at stake.
 */
function syncResyncGate(
  tenant: string,
  config: TenantConfig | null,
  /** The run's league: season-run series carry no `leagueKey` of their own. */
  leagueKey: string,
  stored: Series[],
  next: Map<string, Series> | null,
  allowResync: unknown,
  action: 'regenerate' | 'rebase',
): string[] | null {
  const synced = stored.filter(
    (s) =>
      s.released &&
      seriesIsSyncMapped(tenant, { ...s, leagueKey: s.leagueKey ?? leagueKey }, config) &&
      Array.isArray(s.fixtures) &&
      s.fixtures.length > 0,
  );
  if (!synced.length) return null;
  const teamName = (s: Series, side: unknown) =>
    s.participants?.find((p) => p.teamId === side)?.name ?? String(side ?? '?');
  // Each orphaned fixture as clubs know it (teams + date) — the console's confirmation lists
  // these, so the admin sees which matches lose their medicoach link.
  const orphaned = synced.flatMap((s) => {
    const after = next?.get(s.id);
    const nextById = new Map(
      ((after?.fixtures as ScheduleFixture[] | undefined) ?? []).map((f) => [f?.id, f]),
    );
    return (s.fixtures as ScheduleFixture[])
      .filter((f) => f?.id)
      .filter((f) => {
        if (!next) return true;
        const g = nextById.get(f.id);
        return !g || !sameMatch(f, g);
      })
      .map((f) => ({
        ref: fixtureSyncRef(tenant, s.id, f),
        seriesId: s.id,
        seriesName: s.name,
        fixtureId: String(f.id),
        home: teamName(s, f.home),
        away: teamName(s, f.away),
        ...(f.date ? { date: f.date } : {}),
        ...(f.time ? { time: f.time } : {}),
      }));
  });
  const orphanedRefs = orphaned.map((o) => o.ref);
  if (allowResync !== true)
    throw new HttpError(
      409,
      `${synced.length} released series in this stage ${synced.length === 1 ? 'is' : 'are'} synced with medicoach — a ${action} would orphan ${orphanedRefs.length} fixture ref(s) there. Ask your operator; it needs allowResync.`,
      {
        code: 'sync_resync_required',
        seriesIds: synced.map((s) => s.id),
        orphanedRefs,
        orphaned,
      },
    );
  return orphanedRefs;
}

/**
 * POST /season-runs/:id/stages/:specId/generate — materialise one stage of a running season
 * on the server and write one series per group (ADR 0014, amending ADR 0004).
 *
 * The engine decides WHAT: the run is materialised exactly as the Seasons panel does it
 * (`leagueParticipants` over the tenant's affiliated clubs, then `materialiseRun` — pairing
 * overrides, confirmed groups, pool qualifiers, chaining floors) and each group is built by
 * `buildStageSeries`. This route decides HOW, through the existing write paths only:
 * - a group whose series doesn't exist yet goes through `createSeries` (POST /series: a
 *   draft, whatever the builder said);
 * - one that exists is overwritten through `applySeriesPatch` (PATCH /series/:id) with its
 *   stored version, so the approval recall on drafts and the in-season clash gate on
 *   released series run unchanged — their 409s propagate with their structured bodies.
 *   `released`/`releasedAt`/`name` are stripped first: regenerating changes the fixtures,
 *   never whether they are published, and never a name the admin chose. `seriesType` and
 *   `maxOvers` are stripped too — a regenerate keeps the stored format, so a released
 *   "T20" series can never be republished as a 50-over under a structure-shaped name —
 *   UNLESS the stage carries the rebase marker `formatChanged` (a rebase adopted a
 *   structure whose name/overs changed): then the new format is written and the marker
 *   cleared in the same run write;
 * - the run is then updated through `applySeasonRunPatch` (PATCH /season-runs/:id) with
 *   the version the caller read.
 *
 * Overwriting a RELEASED series needs `confirmReleasedOverwrite: true`. Every group is
 * checked before anything is written, so a refusal (409 `released_overwrite`, naming every
 * released series in `seriesIds`) writes nothing. The in-season clash gate is likewise dry-run
 * for every released group before the first write, so a clash 409s with nothing replaced.
 * Past that point writes are sequential and not transactional; should a later group still be
 * refused (a concurrent edit), the error's details carry `written` (series ids already
 * replaced) and `releasedOverwritten`. Retrying after a fix is idempotent (same ids, same
 * content).
 *
 * A 200 may carry `warnings` — today only when a pool pairing could not be drawn and the
 * stage was paired as a seeded bracket instead.
 *
 * The FIRST generate of a run (no stage has a series yet) is the calendar freeze point: the
 * run is materialised against the live calendar its league's setup names (falling back to
 * the stored snapshot when that no longer resolves), and that calendar is stored as
 * `calendarSnapshot` in the same run write. Later generates use the stored snapshot.
 *
 * There is NO setup check here: every run carries its own snapshots from creation, so a
 * league that lost its setup can still (re)generate its season. The format is
 * snapshot-first — `seriesType` = the structure snapshot's name, `maxOvers` = its overs
 * (the live setup structure's overs only for a pre-overs snapshot; absent ⇒ 50).
 */
app.post('/season-runs/:id/stages/:specId/generate', requireAdmin, async (c) => {
  const { tenant, email } = c.get('requestAuth')!;
  const actor = email ?? 'unknown';
  const id = c.req.param('id');
  const specId = c.req.param('specId');
  const body = await c.req.json<GenerateStageBody>();
  if (!body || typeof body !== 'object') throw new HttpError(400, 'generate needs a body');
  if (!Number.isInteger(body.version))
    throw new HttpError(400, 'generate needs the season run version you read');
  if (body.confirmReleasedOverwrite !== undefined && body.confirmReleasedOverwrite !== true)
    throw new HttpError(400, 'confirmReleasedOverwrite must be true when present');
  if (body.allowResync !== undefined && body.allowResync !== true)
    throw new HttpError(400, 'allowResync must be true when present');

  const run = await repo.getSeasonRun(tenant, id);
  if (!run) throw new HttpError(404, 'season run not found');
  safeAudit(() => auditLabel('season-run', id, seasonRunLabel(run)));
  if (!run.structureSnapshot.stages.some((s) => s.id === specId))
    throw new HttpError(404, 'stage not found');
  // Checked before any series is written: the run write at the end is conditional too, but
  // by then the series would already carry fixtures generated from a stale view of the run.
  if (run.version !== body.version) throw new HttpError(409, 'season run changed; refetch');

  const [config, clubs] = await Promise.all([repo.getTenantConfig(tenant), repo.listClubs(tenant)]);
  if (!config) throw new HttpError(404, 'tenant not found');
  const league = (config.leagues ?? []).find((l) => l.key === run.leagueKey);
  // Snapshot-first. The live setup structure is consulted ONLY for overs a pre-overs
  // snapshot lacks, and only best-effort: absent, the builder falls back to 50.
  const format = {
    structureName: run.structureSnapshot.name,
    overs: run.structureSnapshot.overs ?? liveStructureFor(run, config)?.overs,
  };
  const stageRun = (run.stages ?? []).find((st) => st?.specId === specId);
  const adoptFormat = stageRun?.formatChanged === true;

  // The freeze point. Until a run's first fixtures exist its calendar follows the live
  // tenant calendar (what GET shows), so the FIRST generate materialises against the live
  // calendar — including the does_not_fit / no_block checks below — and stores it on the
  // run in the same conditional write that records the stage's series. From then on the
  // stored snapshot is frozen, exactly as before.
  const liveCalendar = isUngenerated(run) ? liveCalendarFor(run, config) : undefined;
  const freezeCalendar = liveCalendar ? structuredClone(liveCalendar) : undefined;
  if (freezeCalendar) validateCalendars([freezeCalendar]);
  const genRun: SeasonRun = freezeCalendar ? { ...run, calendarSnapshot: freezeCalendar } : run;
  const runCalendar = freezeCalendar ? { runId: run.id, calendar: freezeCalendar } : undefined;

  const result = generateStage({
    run: genRun,
    specId,
    // Gated on the same `isAffiliated` the console preview passes, so the server generates
    // exactly the field the admin was shown.
    participants: leagueParticipants(clubs, run.leagueKey, { isAffiliated }),
    // Ungated: resolves names for any side in a confirmed group, including one the admin
    // chose to "Include anyway".
    leagueTeams: leagueParticipants(clubs, run.leagueKey, {}),
    league,
    format,
  });
  if (result.status === 'unknown-stage') throw new HttpError(404, 'stage not found');
  if (result.status === 'awaiting-entrants')
    throw new HttpError(409, 'stage is awaiting entrants', {
      code: 'awaiting_entrants',
      reason: result.reason,
    });
  if (result.status === 'does-not-fit')
    throw new HttpError(409, result.summary, { code: 'does_not_fit' });
  if (result.status === 'no-block') throw new HttpError(409, result.message, { code: 'no_block' });

  const existing = await Promise.all(result.series.map((s) => repo.getSeries(tenant, s.id)));
  const released = existing.filter((s): s is Series => !!s?.released).map((s) => s.id);
  if (released.length && body.confirmReleasedOverwrite !== true)
    throw new HttpError(
      409,
      `${released.length} of this stage's series ${released.length === 1 ? 'has' : 'have'} been released — confirm to replace the published fixtures`,
      { code: 'released_overwrite', seriesIds: released },
    );
  const orphanedRefs = syncResyncGate(
    tenant,
    config,
    run.leagueKey,
    existing.filter((s): s is Series => !!s),
    new Map(result.series.map((s) => [s.id, s])),
    body.allowResync,
    'regenerate',
  );

  // What an existing series is PATCHed with: regenerating changes the fixtures, never
  // whether they are published, never a name the admin chose, and never the stored format
  // (seriesType/maxOvers) — except when a rebase marked the stage `formatChanged`, which is
  // the rebase's version-review consent to adopt the new structure's name/overs.
  // A regenerated fixture with the same id AND the same match keeps its sync-owned fields
  // (`syncRef`, `schedule.changedAt`) from the stored one, exactly as the importers carry them
  // (ADR 0016) — dropping them would re-point a recipe ref or let an older medicoach change win.
  const withSyncFields = (series: Series, stored: Series | null | undefined): Series => {
    if (!stored || !Array.isArray(series.fixtures)) return series;
    const prior = new Map<string, ScheduleFixture>();
    for (const f of (stored.fixtures as ScheduleFixture[] | undefined) ?? [])
      if (f?.id) prior.set(f.id, f);
    return {
      ...series,
      fixtures: (series.fixtures as ScheduleFixture[]).map((f) => {
        const old = f?.id ? prior.get(f.id) : undefined;
        return old && sameMatch(old, f) ? carrySyncOwnedFields(old, { ...f }) : f;
      }),
    };
  };
  const overwriteOf = (generated: Series, stored: Series): Partial<Series> => {
    const series = withSyncFields(generated, stored);
    const {
      released: _r,
      releasedAt: _ra,
      name: _n,
      seriesType,
      maxOvers,
      ...fixturesAndConfig
    } = series;
    return adoptFormat ? { ...fixturesAndConfig, seriesType, maxOvers } : fixturesAndConfig;
  };

  // Dry pass of the in-season clash gate over every RELEASED group about to be overwritten,
  // before anything is written — so a clash on a later group 409s with nothing replaced,
  // rather than leaving the earlier groups rewritten. Simulated in write order against a
  // ledger that already carries the earlier groups' would-be series, which is exactly what
  // the gate sees when the real writes run one after another.
  if (released.length) {
    const [allSeries, allClubs, venues] = await Promise.all([
      repo.listSeries(tenant),
      repo.listClubs(tenant),
      repo.listVenues(tenant),
    ]);
    const aliases = venueAliasesFor(config);
    let ledger = allSeries;
    for (const [i, series] of result.series.entries()) {
      const stored = existing[i];
      const subject = stored
        ? ({ ...stored, ...overwriteOf(series, stored), id: series.id } as Series)
        : series;
      if (stored?.released) {
        const refusal = inSeasonClashRefusal(stored, subject, ledger, allClubs, venues, aliases);
        if (refusal) throw refusal;
      }
      ledger = [...ledger.filter((s) => s.id !== series.id), subject];
    }
  }

  const written: Series[] = [];
  const writtenIds: string[] = [];
  const releasedOverwritten: string[] = [];
  try {
    for (const [i, series] of result.series.entries()) {
      const stored = existing[i];
      if (!stored) {
        const created = await createSeries(tenant, series, runCalendar);
        written.push(created);
        writtenIds.push(series.id);
        // A new series is a target of this entry (its top-level fields; fixtures are only
        // counted). Past the 25-target cap it is counted in `truncated`.
        safeAudit(() =>
          auditTarget({
            type: 'series',
            id: created.id,
            label: created.name,
            op: 'create',
            changes: seriesChanges(null, created),
          }),
        );
        continue;
      }
      written.push(
        await applySeriesPatch(
          tenant,
          series.id,
          { ...overwriteOf(series, stored), version: stored.version },
          actor,
          runCalendar,
          'generate',
        ),
      );
      writtenIds.push(series.id);
      if (stored.released) releasedOverwritten.push(series.id);
    }
  } catch (err) {
    // Safety net behind the dry pass (a concurrent write can still land between the two):
    // a refusal after some groups were already written says which, so the admin knows the
    // stage is half-replaced rather than untouched. The audit entry records it too, so any
    // refusal status (409, 404, 400) after a write closes the entry as `failed`, never drops it.
    if (writtenIds.length) auditSet({ counts: { series: writtenIds.length } });
    if (err instanceof HttpError && writtenIds.length)
      throw new HttpError(err.status, err.message, {
        ...(err.details ?? {}),
        written: writtenIds,
        releasedOverwritten,
      });
    throw err;
  }
  // The series are written: a refusal of the run patch below (409 version, 404) must still
  // leave this entry.
  auditSet({ counts: { series: writtenIds.length } });
  const nextRun = await applySeasonRunPatch(
    tenant,
    id,
    { stages: stagesAfterGenerate(genRun, specId, result.groups), version: run.version },
    actor,
    {
      ...(freezeCalendar ? { freezeCalendar } : {}),
      // The rebase format marker is consumed by this generate: the new format was written.
      clearFormatChangedFor: specId,
    },
  );
  return c.json({
    run: nextRun,
    series: written,
    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
    ...(orphanedRefs ? { orphanedRefs } : {}),
  });
});

/**
 * The parts of a stage's schedule that the generated series embed: its fixture dates, and
 * `activateFrom` (the reveal date is copied onto each series, so changing it alone still
 * needs a regenerate).
 */
function scheduleShape(stage: StageSpec): unknown {
  const s = stage.schedule;
  return {
    blockIndex: s.blockIndex,
    cadence: s.cadence,
    slots: s.slots,
    roundsPerDay: s.roundsPerDay,
    startAfter: s.startAfter,
    activateFrom: s.activateFrom,
  };
}

/**
 * POST /season-runs/:id/rebase — adopt the structure the run's league is set up on now.
 *
 * The one audited exception to snapshot immutability (see the PATCH strip above). The
 * target is `rebaseTargetFor` (engine/run.ts): the league's current setup structure, or
 * the snapshot's own structure id when the league has no setup that resolves — so a
 * league moved onto a clone or a per-season fork brings its season along, and edits to
 * the structure it left are never adopted. The new snapshot is that structure as the
 * SERVER reads it from tenant config — the body only names which structure and version
 * the admin reviewed (`structureId`, `structureVersion`) and which run version they read
 * (`version`), so a structure edited again (or a league moved again) after the review
 * 409s rather than silently adopting something nobody looked at, and a run changed under
 * them 409s the same way PATCH does.
 *
 * Series are never touched here. StageRuns are reconciled against the new stage list:
 * - a spec that survives keeps its StageRun (series back-pointers and audit intact);
 * - a new spec gains an `awaiting-entrants` StageRun;
 * - a removed spec's StageRun is dropped — its series survive, exactly as with DELETE.
 * A surviving stage whose spec changed gets a server-stamped `event: 'rebase'` audit
 * entry, plus these, because the client's divergence check compares PAIRINGS only and
 * confirmed groups shadow the spec:
 * - entrant spec / group labels changed ⇒ groups cleared back to `awaiting-entrants`
 *   (the old grouping goes into the audit entry's `prefill` so the confirm form can
 *   pre-fill from it). Left in place, the old groups would win at materialisation and
 *   one Regenerate would dismiss the change without ever adopting the new spec.
 * - schedule changed ⇒ `staleSchedule: true`, surfaced as "Needs regenerating".
 * - format changed ⇒ `pairingOverride` cleared (recorded in the audit entry): an
 *   override chosen against the old format must not silently win over the new one.
 * Separately, the snapshot ROOT is diffed: when the structure's `name` or `overs` changed,
 * every surviving StageRun is stamped `formatChanged: true`, so the next generate of each
 * adopts the new name/overs instead of keeping the stored series format (the version
 * review this route requires is the consent for that).
 * A `derivedFrom.fromStage` naming no live stage is reported in `warnings` — the client
 * engine silently falls back to the adjacent earlier stage, which is plausible but wrong.
 */
app.post('/season-runs/:id/rebase', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const id = c.req.param('id');
  const body = await c.req.json<{
    structureId?: unknown;
    structureVersion?: unknown;
    version?: unknown;
    allowResync?: unknown;
  }>();
  if (typeof body?.structureId !== 'string' || !body.structureId)
    throw new HttpError(400, 'rebase needs the id of the structure you reviewed');
  if (!Number.isInteger(body?.structureVersion))
    throw new HttpError(400, 'rebase needs the structure version you reviewed');
  if (!Number.isInteger(body?.version))
    throw new HttpError(400, 'rebase needs the season run version you read');
  if (body.allowResync !== undefined && body.allowResync !== true)
    throw new HttpError(400, 'allowResync must be true when present');
  const current = await repo.getSeasonRun(tenant, id);
  if (!current) throw new HttpError(404, 'season run not found');
  safeAudit(() => auditLabel('season-run', id, seasonRunLabel(current)));
  // Checked up front, not only by the conditional write below: the no-op return further
  // down would otherwise answer 200 to a caller whose view of the run is stale.
  if (current.version !== body.version) throw new HttpError(409, 'season run changed; refetch');
  const config = await repo.getTenantConfig(tenant);
  const live = rebaseTargetFor(current, config);
  if (!live) throw new HttpError(404, 'the structure this season runs no longer exists');
  if (live.id !== body.structureId || live.version !== body.structureVersion)
    throw new HttpError(409, 'the structure changed since you reviewed it; refetch', {
      code: 'structure_changed',
    });
  // Already on it — nothing to adopt, and no audit noise for a double-click.
  if (
    live.id === current.structureSnapshot.id &&
    live.version === current.structureSnapshot.version
  )
    return c.json(current);

  const actor = c.get('requestAuth')!.email ?? 'unknown';
  const at = now();
  const oldSpecs = new Map(current.structureSnapshot.stages.map((s) => [s.id, s]));
  const liveIds = new Set(live.stages.map((s) => s.id));

  const kept: StageRun[] = (current.stages ?? [])
    .filter((run) => run && liveIds.has(run.specId))
    .map((run) => {
      const next = live.stages.find((s) => s.id === run.specId)!;
      const prev = oldSpecs.get(run.specId);
      // No old spec to diff against (a StageRun the snapshot never described): nothing
      // to reconcile, keep it as it is.
      if (!prev || stableStringify(prev) === stableStringify(next)) return run;

      const entrantsChanged =
        stableStringify(prev.entrants) !== stableStringify(next.entrants) ||
        stableStringify(prev.groupLabels) !== stableStringify(next.groupLabels);
      const scheduleChanged =
        stableStringify(scheduleShape(prev)) !== stableStringify(scheduleShape(next));
      const formatChanged = stableStringify(prev.format) !== stableStringify(next.format);

      const out: StageRun = { ...run };
      const entry: NonNullable<StageRun['audit']>[number] = {
        at,
        by: actor,
        prefill: [],
        accepted: false,
        event: 'rebase',
      };
      if (entrantsChanged) {
        entry.prefill = (run.groups ?? []).map((g) => [...(g.entrants ?? [])]);
        out.groups = [];
        out.status = 'awaiting-entrants';
      }
      if (scheduleChanged) out.staleSchedule = true;
      if (formatChanged && out.pairingOverride !== undefined) {
        entry.pairing = out.pairingOverride;
        delete out.pairingOverride;
      }
      out.audit = [...(Array.isArray(run.audit) ? run.audit : []), entry];
      return out;
    });

  // Root format diff (name/overs): a regenerate keeps each series' stored format unless
  // the stage carries this marker.
  const rootFormatChanged =
    current.structureSnapshot.name !== live.name || current.structureSnapshot.overs !== live.overs;
  const survivors: StageRun[] = rootFormatChanged
    ? kept.map((run) => ({ ...run, formatChanged: true }))
    : kept;

  // Medicoach sync guard: the stages this rebase resets (spec removed or changed, or the
  // root format changed) lose their groups/format, so their released synced series will be
  // regenerated — refused without allowResync (syncResyncGate).
  let orphanedRefs: string[] | null = null;
  if (hasFeature(config, 'medicoachSync')) {
    const affected = new Set(
      (current.stages ?? [])
        .filter((run) => {
          if (!run) return false;
          const next = live.stages.find((s) => s.id === run.specId);
          const prev = oldSpecs.get(run.specId);
          return (
            !next || rootFormatChanged || !prev || stableStringify(prev) !== stableStringify(next)
          );
        })
        .map((run) => run.specId),
    );
    if (affected.size) {
      const seriesIds = new Set(
        (current.stages ?? [])
          .filter((run) => run && affected.has(run.specId))
          .flatMap((run) => (run.groups ?? []).map((g) => g.seriesId).filter(Boolean)),
      );
      const stageSeries = (await repo.listSeries(tenant)).filter(
        (s) =>
          seriesIds.has(s.id) ||
          (s.seasonRunId === current.id && !!s.stageSpecId && affected.has(s.stageSpecId)),
      );
      orphanedRefs = syncResyncGate(
        tenant,
        config,
        current.leagueKey,
        stageSeries,
        null,
        body.allowResync,
        'rebase',
      );
    }
  }

  const hasRun = new Set(kept.map((run) => run.specId));
  const added: StageRun[] = live.stages
    .filter((s) => !oldSpecs.has(s.id) && !hasRun.has(s.id))
    .map((s) => ({ specId: s.id, status: 'awaiting-entrants', groups: [], audit: [] }));

  const warnings: string[] = [];
  for (const stage of live.stages) {
    const from = stage.entrants.kind === 'manual' ? stage.entrants.derivedFrom?.fromStage : '';
    if (from && !liveIds.has(from))
      warnings.push(
        `"${stage.name}" derives from a stage that no longer exists; it will draw from the stage before it instead`,
      );
  }

  // A run that already produced series has its calendar frozen for good BEFORE its groups
  // (and their seriesId back-pointers) may be cleared below — otherwise a rebase could put
  // a season with existing, possibly released, fixtures back on live dates. Keeps the
  // stored calendarSnapshot; covers legacy runs generated before `calendarFrozenAt` existed.
  const freeze =
    !current.calendarFrozenAt && hasGeneratedSeries(current) ? { calendarFrozenAt: at } : {};

  try {
    const next = await repo.updateSeasonRun(tenant, id, {
      version: body.version as number,
      structureSnapshot: live,
      stages: [...survivors, ...added],
      ...freeze,
    });
    safeAudit(() =>
      auditTarget({
        type: 'season-run',
        id,
        label: seasonRunLabel(next),
        op: 'rebase',
        changes: seasonRunChanges(current, next),
      }),
    );
    // Same additive shape as PUT /platform/tenants: `warnings` only when non-empty.
    return c.json({
      ...next,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(orphanedRefs ? { orphanedRefs } : {}),
    });
  } catch (err) {
    if (err instanceof VersionConflictError)
      throw new HttpError(409, 'season run changed; refetch');
    throw err;
  }
});

/**
 * Deleting a run does NOT delete the series its stages produced. Those are real,
 * possibly-released fixtures that clubs and players have already seen; orphaning the
 * back-pointer is recoverable, silently deleting a published schedule is not.
 */
app.delete('/season-runs/:id', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  // Audit: the run's label and how many series it had produced (they are kept), read first
  // (audit-only: a failed read is reported and records less, never fails the delete).
  const doomed = await auditOnlyRead(() => repo.getSeasonRun(tenant, c.req.param('id')));
  await repo.deleteSeasonRun(tenant, c.req.param('id'));
  if (auditKnown(doomed) && doomed) {
    safeAudit(() => auditLabel('season-run', doomed.id, seasonRunLabel(doomed)));
    safeAudit(() =>
      auditSet({
        counts: {
          seriesKept: (doomed.stages ?? []).flatMap((s) =>
            (s?.groups ?? []).filter((g) => g.seriesId),
          ).length,
        },
      }),
    );
  }
  return c.json({ ok: true });
});

/* ─── Venues (ADR 0008 phase 2) ───
   The master ground list fixture allocation draws on. Admin-managed, not operator-only:
   ground availability changes week to week and the union office is who knows about it.
   Reps read (their club's fixtures name a venue). */

/** Shape guard. Coordinates are optional — there is no geocoder, they are hand-pinned. */
function validateVenue(v: unknown): asserts v is Venue {
  const venue = v as Venue | undefined;
  if (!venue || typeof venue !== 'object') throw new HttpError(400, 'venue must be an object');
  if (!venue.id?.trim()) throw new HttpError(400, 'venue needs an id');
  if (!venue.name?.trim()) throw new HttpError(400, 'venue needs a name');
  if (venue.name.trim().length > 120)
    throw new HttpError(400, 'venue names must be 120 characters or fewer');
  const coord = (n: unknown) => n === undefined || (typeof n === 'number' && Number.isFinite(n));
  if (!coord(venue.lat) || !coord(venue.lon))
    throw new HttpError(400, 'venue coordinates must be numbers');
  if (venue.lat !== undefined && (venue.lat < -90 || venue.lat > 90))
    throw new HttpError(400, 'latitude out of range');
  if (venue.lon !== undefined && (venue.lon < -180 || venue.lon > 180))
    throw new HttpError(400, 'longitude out of range');
  if (venue.surfaces !== undefined && (!Number.isInteger(venue.surfaces) || venue.surfaces < 1))
    throw new HttpError(400, 'a venue hosts at least one match a day');
  const isDate = (x: unknown): x is string =>
    typeof x === 'string' && dayjs.utc(x, 'YYYY-MM-DD', true).isValid();
  for (const w of venue.unavailable ?? []) {
    if (!w?.reason?.trim()) throw new HttpError(400, 'every unavailable window needs a reason');
    if (!isDate(w.start) || !isDate(w.end))
      throw new HttpError(400, `"${w.reason}" needs valid start and end dates`);
    if (w.end < w.start) throw new HttpError(400, `"${w.reason}" ends before it starts`);
  }
  for (const d of venue.unavailableWeekdays ?? []) {
    if (!Number.isInteger(d) || d < 0 || d > 6)
      throw new HttpError(400, 'unavailable weekdays must be 0-6');
  }
}

app.get('/venues', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  return c.json(await repo.listVenues(tenant));
});

app.put('/venues/:id', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const id = c.req.param('id');
  const body = await c.req.json<Venue>();
  // The path owns the id — a body id is ignored so a crafted payload can't write to
  // another key.
  const venue = { ...body, id };
  validateVenue(venue);
  venue.name = venue.name.trim();
  // Audit "before" (audit-only: a failed read is reported and records no diff — never a diff
  // from null, which would read as a create — and never fails the save).
  const before = await auditOnlyRead(() => repo.getVenue(tenant, id));
  const saved = await repo.putVenue(tenant, venue);
  safeAudit(() =>
    auditTarget({
      type: 'venue',
      id,
      label: venue.name,
      op: 'save',
      changes: auditKnown(before) ? venueChanges(before, saved) : [],
    }),
  );
  return c.json(saved);
});

/**
 * Deleting a venue does NOT rewrite the fixtures allocated to it. Those fixtures keep a
 * denormalised `venueName`, so a released schedule still reads correctly; re-allocating
 * is the admin's call, not a side effect of tidying the ground list.
 */
app.delete('/venues/:id', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  // Audit "before" (audit-only: a failed read is reported and leaves the route's own target with
  // no diff, never fails the delete).
  const before = await auditOnlyRead(() => repo.getVenue(tenant, c.req.param('id')));
  await repo.deleteVenue(tenant, c.req.param('id'));
  if (auditKnown(before) && before)
    safeAudit(() =>
      auditTarget({
        type: 'venue',
        id: before.id,
        label: before.name,
        op: 'delete',
        changes: venueChanges(before, null),
      }),
    );
  return c.json({ ok: true });
});

app.post('/series/:id/duplicate', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const orig = await repo.getSeries(tenant, c.req.param('id'));
  if (!orig) throw new HttpError(404, 'series not found');
  const copy: Series = {
    ...orig,
    id: `s-${randomUUID().slice(0, 8)}`,
    name: `${orig.name} · Copy`,
    released: false,
    releasedAt: null,
    approved: false,
    approvedAt: null,
    version: 1,
  };
  // A copy is a fresh draft — release, approval and withholding all belong to the
  // original, not the clone. Reset the sign-off state so the copy can't start approved.
  delete copy.withheld;
  delete copy.revealedAt;
  // The copy's fixtures are new matches: an explicit sync ref (a recipe knockout) and the
  // sync's slot bookkeeping belong to the original, or two fixtures would claim one ref.
  copy.fixtures = ((orig.fixtures as Array<Record<string, unknown>>) ?? []).map((f) => {
    if (!f || typeof f !== 'object') return f;
    const { syncRef: _ref, slots: _slots, slotsManual: _manual, schedule: _schedule, ...rest } = f;
    return rest;
  });
  await repo.putSeries(tenant, copy);
  safeAudit(() =>
    auditTarget({
      type: 'series',
      id: String(copy.id),
      label: copy.name,
      op: 'create',
      changes: seriesChanges(null, copy),
    }),
  );
  // The original (the route's default target) is named; the copy's fixtures are counted.
  auditLabel('series', String(orig.id), orig.name);
  auditSet({ counts: { fixturesAdded: copy.fixtures.length } });
  return c.json(copy, 201);
});

// ───────────────────── Tenant config + users (admin) ─────────────────────

// Anchored + TLD-required: blocks whitespace/newlines, so the validated value is
// safe to splice into a mailto: link downstream. Kept identical to api.js EMAIL_RE.
const EMAIL_RE = /^[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}$/;

/**
 * Strip-and-merge core of a tenant-config patch, shared by PUT /tenant/config
 * (tenant admin) and PUT /platform/tenants/:slug (operator). Reads the current
 * row, strips server-owned/retired fields, validates the league catalogue, and
 * whole-item-Puts the merged result. Throws HttpError (404/400/409); returns the
 * updated config.
 */
async function applyTenantConfigPatch(
  tenant: string,
  patch: Partial<TenantConfig>,
  opts: {
    preserveOperatorBindings?: boolean;
    /** Record the `tenant-config` target's changes over these fields (audit-records.ts). */
    audit?: readonly string[];
  } = {},
): Promise<TenantConfig> {
  const current = await repo.getTenantConfig(tenant);
  if (!current) throw new HttpError(404, 'tenant not found');
  // clubSignupLink is server-owned and written only via its targeted routes — a stale
  // Settings tab's whole-config save must not resurrect a revoked link. registrationAccess
  // is retired; strip it too so an old client can't write it back onto the row.
  delete (patch as { clubSignupLink?: unknown }).clubSignupLink;
  delete (patch as { officialSignupLinks?: unknown }).officialSignupLinks;
  delete (patch as { registrationAccess?: unknown }).registrationAccess;
  // The setup milestone is written ONLY via POST/DELETE /platform/tenants/:slug/setup-complete
  // (a direct, audited put). Strip it from EVERY merge-patch — the tenant-admin PUT
  // /tenant/config and the operator PUT /platform/tenants/:slug — so a club admin can't forge
  // their own Live chip or the setupCompletedBy audit field. See types.ts.
  delete (patch as { setupCompletedAt?: unknown }).setupCompletedAt;
  delete (patch as { setupCompletedBy?: unknown }).setupCompletedBy;
  // `liveUrl` is response-only (GET /tenant/config derives it from the slug) — never
  // persist it, so a console echoing the row back can't write it onto the stored config.
  delete (patch as { liveUrl?: unknown }).liveUrl;
  // Likewise the public-address fields on the operator GET (ADR 0024): the address lives in
  // its own records and changes only via PUT /platform/tenants/:slug/address.
  delete (patch as { publicSlug?: unknown }).publicSlug;
  delete (patch as { publicSlugHistory?: unknown }).publicSlugHistory;
  // Same for the server-computed transfer-window status (GET /tenant, GET /tenant/config).
  delete (patch as { transferWindowStatus?: unknown }).transferWindowStatus;
  // Table/index keys are derived at the repo write choke point — strip them here
  // too so a malicious patch can't even attempt to retarget another tenant's row
  // or corrupt the platform registry index.
  delete (patch as { pk?: unknown }).pk;
  delete (patch as { sk?: unknown }).sk;
  delete (patch as { gsi1pk?: unknown }).gsi1pk;
  delete (patch as { gsi1sk?: unknown }).gsi1sk;
  // Districts validate (and trim) before leagues so a combined patch checks its
  // leagues against the INCOMING district list, not the stored one.
  if (patch.districts !== undefined) {
    validateDistricts(patch.districts);
    patch.districts = patch.districts.map((d) => d.trim());
  }
  if (patch.leagues !== undefined) {
    // validateLeagues runs against the RAW incoming body, before preserveOperatorBindings
    // below discards whatever setup/competitions data the client sent — so a tenant PUT
    // can still 400 (e.g. duplicate key) on a league whose binding edit was never going
    // to be kept. Accepted: pre-stripping every incoming league's bindings before
    // validating just to avoid that wasted 400 costs more than it saves.
    validateLeagues(
      patch.leagues,
      // A league's district must be real for the tenant — or the overarching
      // sentinel, or a district already on the stored catalogue (value-level
      // orphan tolerance: an untouched stale league keeps saving).
      new Set([
        ...resolveDistricts({ districts: patch.districts ?? current.districts }),
        OVERARCHING_DISTRICT,
        ...(current.leagues ?? []).map((l) => l.district),
      ]),
    );
    // A league's operator bindings — its `setup` and the deprecated `competitions[]` it may
    // still carry during the dual window — are operator-only (ADR 0008). The tenant-admin
    // path can rename/reorder leagues but must never mint, drop or forge a binding: the
    // admin console builds its leagues PUT from a CACHED league list, so a stale tab would
    // otherwise wipe a setup it never saw. Overwrite both on each incoming league with
    // whatever is CURRENTLY STORED for that key, ignoring the patch's values entirely.
    if (opts.preserveOperatorBindings) {
      // A key with no stored counterpart (a brand-new league) sets both to `undefined`
      // explicitly rather than omitting the property — safe only because the repo write
      // marshals with removeUndefinedValues, so it never lands on the row as a literal
      // `null`/`undefined` attribute.
      const storedByKey = new Map((current.leagues ?? []).map((l) => [l.key, l]));
      patch.leagues = patch.leagues.map((l) => ({
        ...l,
        competitions: storedByKey.get(l.key)?.competitions,
        setup: storedByKey.get(l.key)?.setup,
        // Operator-set notice timing (League.captainsReport): same rule as `setup`.
        captainsReport: storedByKey.get(l.key)?.captainsReport,
        // Operator-set points rule (League.points, read by every table): same rule.
        points: storedByKey.get(l.key)?.points,
        // Operator-set playing category (League.category, results posts): same rule.
        category: storedByKey.get(l.key)?.category,
      }));
    }
  }
  // Admin-level setup data (ADR 0014): both the tenant admin's and the operator's PUT land
  // here, so the one shape guard covers both.
  if (patch.competitionDefaults !== undefined)
    patch.competitionDefaults = validateCompetitionDefaults(patch.competitionDefaults);
  const next = { ...current, ...patch, tenant };
  // Retired with the chair scorecard digest: dropped from the patch AND the stored row.
  delete (next as { scorecardConfirmations?: unknown }).scorecardConfirmations;
  try {
    await repo.putTenantConfig(next);
  } catch (err) {
    // DynamoDB's 400KB item ceiling — the only real bound on catalogue size
    // (~2,000+ leagues; there is deliberately NO count limit on leagues/districts).
    // Surface it as an actionable 400 instead of an opaque 500. Copy stays
    // ceiling-neutral: the item also carries knownClubs/branding/tutorials, so
    // leagues may not be what filled it. Real DynamoDB and dynalite share the
    // "Item size has exceeded the maximum allowed size" phrasing; other
    // ValidationExceptions don't mention "item size" and keep 500ing unchanged.
    if (
      (err as { name?: string }).name === 'ValidationException' &&
      /item size/i.test((err as Error).message ?? '')
    ) {
      // As an HttpError this no longer Sentry-captures via app.onError — keep a
      // log breadcrumb for the rare tenant that ever hits the physical ceiling.
      console.warn(`tenant config for ${tenant} hit the DynamoDB item-size ceiling`);
      throw new HttpError(
        400,
        "This client's configuration has reached the platform storage ceiling — remove unused leagues/districts or contact support",
      );
    }
    throw err;
  }
  const auditFields = opts.audit;
  if (auditFields)
    safeAudit(() =>
      auditTarget({
        type: 'tenant-config',
        id: tenant,
        op: 'update',
        changes: tenantConfigChanges(current, next, auditFields),
      }),
    );
  return next;
}

/**
 * The operator-authority write for the ADR 0008 setup data: calendars, structures and the
 * league setups that bind them. Used by `PUT /platform/tenants/:slug`. Whatever else
 * `patch` carries (branding, districts, …) is passed through to `applyTenantConfigPatch`
 * untouched — the caller owns validating those.
 *
 * Calls `applyTenantConfigPatch` WITHOUT `preserveOperatorBindings`: this is the path that
 * is allowed to write `league.setup`.
 *
 * `current` lets a caller that already read the row skip a second read; `by` names who
 * made the change for the log line (there is no stored audit field for config edits).
 * Returns the written config plus the informational calendar-edit `warnings`.
 *
 * Throws HttpError: 400 for shape, 409 for duplicate ids and the referrer delete guards,
 * 404 for an unknown tenant.
 */
export async function writeTenantConfigAsOperator(
  tenant: string,
  patch: Partial<TenantConfig>,
  opts: { by: string; current?: TenantConfig; audit?: readonly string[] },
): Promise<{ config: TenantConfig; warnings: string[] }> {
  let currentCfg = opts.current;
  const getCurrent = async (): Promise<TenantConfig> => {
    if (!currentCfg) {
      const cfg = await repo.getTenantConfig(tenant);
      if (!cfg) throw new HttpError(404, 'tenant not found');
      currentCfg = cfg;
    }
    return currentCfg;
  };
  // Informational only (never blocks the save) — populated by the calendars block below
  // when a block edit lands on a calendar series still reference.
  const warnings: string[] = [];
  if (patch.calendars !== undefined) {
    validateCalendars(patch.calendars); // shape 400s must win over the guard's 409
    const calendars = patch.calendars;
    // Referrer delete guard, mirroring the leagues/districts ones on the operator route.
    // A series stores `schedule.calendarId`; dropping the calendar out from under it would
    // leave regenerate unable to reproduce that series' dates. A season run snapshots its
    // calendar, so deleting one can't reshape it — but its `calendarSnapshot.id` is how
    // its series (and the league setup that started it) name that calendar, and a run with
    // no live calendar can't be told apart from a dangling one. Only REMOVED calendars are
    // checked, so a pre-existing orphan never blocks an unrelated save.
    const current = await getCurrent();
    const nextIds = new Set(calendars.map((cal) => cal.id));
    const removed = (current.calendars ?? []).filter((cal) => !nextIds.has(cal.id));
    // Blocks-changed detection (dates and/or ids differ from what's stored) feeds the
    // informational warning below — only for a calendar that still exists post-patch;
    // a REMOVED calendar is handled by the delete guard, not a warning.
    const changed = calendars.filter((cal) => {
      const existing = (current.calendars ?? []).find((c) => c.id === cal.id);
      return (
        existing !== undefined && stableStringify(cal.blocks) !== stableStringify(existing.blocks)
      );
    });
    if (removed.length > 0 || changed.length > 0) {
      const allSeries = await repo.listSeries(tenant);
      const allRuns = removed.length > 0 ? await repo.listSeasonRuns(tenant) : [];
      for (const cal of removed) {
        const n = allSeries.filter((s) => s.schedule?.calendarId === cal.id).length;
        if (n > 0)
          throw new HttpError(
            409,
            `${n} series ${n === 1 ? 'is' : 'are'} scheduled against "${cal.label}" — reschedule ${n === 1 ? 'it' : 'them'} before deleting the calendar`,
          );
        // A run that has not generated yet FOLLOWS its league setup's live calendar (see
        // `withLiveCalendar`), so it references that calendar even when its stored
        // snapshot names another. Resolved against the setups as they will be AFTER this
        // write, so a save that re-points the setup elsewhere and deletes the old
        // calendar together is not blocked by a run that will no longer follow it.
        const nextLeagues = patch.leagues ?? current.leagues ?? [];
        const followedCalendarId = (r: SeasonRun): string | undefined =>
          nextLeagues.find((l) => l.key === r.leagueKey)?.setup?.calendarId;
        const startedOn = allRuns.filter((r) => r.calendarSnapshot?.id === cal.id).length;
        const following = allRuns.filter(
          (r) =>
            r.calendarSnapshot?.id !== cal.id &&
            isUngenerated(r) &&
            followedCalendarId(r) === cal.id,
        ).length;
        const runs = startedOn + following;
        if (runs > 0) {
          const parts: string[] = [];
          if (startedOn > 0)
            parts.push(
              `${startedOn} season run${startedOn === 1 ? ' was' : 's were'} started on "${cal.label}"`,
            );
          if (following > 0)
            parts.push(
              `${following} season run${following === 1 ? ' follows' : 's follow'} "${cal.label}" until ${following === 1 ? 'its' : 'their'} fixtures are generated`,
            );
          throw new HttpError(
            409,
            `${parts.join('; ')} — delete ${runs === 1 ? 'it' : 'them'} before deleting the calendar`,
          );
        }
      }
      // NOT a blocking guard — a live series' schedule stays a live reference to its
      // calendar on purpose (mid-season date edits flowing into regenerate is the
      // feature, ADR 0008 phase 1 gap 4). This just makes that fact visible to the
      // operator instead of leaving it a silent surprise at next regenerate.
      for (const cal of changed) {
        const n = allSeries.filter((s) => s.schedule?.calendarId === cal.id).length;
        if (n > 0)
          warnings.push(
            `${n} series ${n === 1 ? 'is' : 'are'} scheduled against '${cal.label}'; regenerating ${n === 1 ? 'it' : 'them'} will follow the new dates`,
          );
      }
    }
  }
  if (patch.structures !== undefined) {
    validateStructures(patch.structures); // shape 400s must win over the guard's 409
    const incoming = patch.structures;
    const current = await getCurrent();
    // Version numbers are SERVER-OWNED, not client-minted (ADR 0008 phase 1): a client's
    // `version` is ignored outright. Content is deep-compared (excluding `version` itself)
    // against the stored structure of the same id — only a REAL change mints
    // `existing.version + 1`; a no-op resave keeps the existing number. An id with no
    // stored counterpart is a brand-new structure and starts at 1.
    //
    // Known race: two concurrent operator PUTs can both read the same `current` version
    // (e.g. 3) and each mint `existing.version + 1` (4) for DIFFERENT content — whichever
    // write lands second wins with no conflict signalled. No conditional write here yet;
    // same accepted-window spirit as the referrer guards, recorded rather than fixed.
    const existingById = new Map((current.structures ?? []).map((st) => [st.id, st]));
    patch.structures = incoming.map((st) => {
      const existing = existingById.get(st.id);
      if (!existing) return { ...st, version: 1 };
      const { version: _incomingVersion, ...incomingContent } = st;
      const { version: _existingVersion, ...existingContent } = existing;
      const changed = stableStringify(incomingContent) !== stableStringify(existingContent);
      return { ...st, version: changed ? existing.version + 1 : existing.version };
    });
    // Referrer delete guard, same basis as leagues/districts/calendars. A running season
    // snapshots its structure, so deleting one can't corrupt a season in flight — but a
    // LEAGUE still set up on it would be left pointing at nothing, and no new season
    // could be started from it.
    const nextIds = new Set(incoming.map((st) => st.id));
    const removed = (current.structures ?? []).filter((st) => !nextIds.has(st.id));
    if (removed.length > 0) {
      const nextLeagues = patch.leagues ?? current.leagues ?? [];
      for (const st of removed) {
        const refs = nextLeagues.filter((l) => l.setup?.structureId === st.id).map((l) => l.label);
        if (refs.length > 0)
          throw new HttpError(
            409,
            `"${st.name}" is still used by ${refs.length} league${refs.length === 1 ? '' : 's'} (${refs.join(', ')}) — change ${refs.length === 1 ? 'its' : 'their'} setup first`,
          );
      }
    }
  }
  // Setups bind leagues to structures and calendars, so they can only be checked once all
  // three are known — against the POST-patch view, so one write may legitimately add a
  // structure and the league setup that uses it together.
  if (
    patch.leagues !== undefined ||
    patch.structures !== undefined ||
    patch.calendars !== undefined
  ) {
    const current = await getCurrent();
    const nextLeagues = patch.leagues ?? current.leagues ?? [];
    const nextStructures = patch.structures ?? current.structures ?? [];
    const nextCalendars = patch.calendars ?? current.calendars ?? [];
    validateSetups(nextLeagues, nextStructures, nextCalendars);
    for (const line of calendarCoverageWarnings(
      current,
      nextLeagues,
      nextStructures,
      nextCalendars,
    ))
      if (!warnings.includes(line)) warnings.push(line);
    if (patch.leagues !== undefined)
      for (const line of await setupRepointWarnings(tenant, current, nextLeagues))
        if (!warnings.includes(line)) warnings.push(line);
  }
  const config = await applyTenantConfigPatch(
    tenant,
    patch,
    opts.audit ? { audit: opts.audit } : {},
  );
  if (patch.calendars !== undefined || patch.structures !== undefined)
    console.info(`tenant config ${tenant}: calendars/structures written by ${opts.by}`);
  return { config, warnings };
}

/**
 * Aggregate coverage warnings (informational, never blocking): for each calendar, the
 * blocks NO league set up on it plays in. Aggregated across every league setup on the
 * calendar, so two leagues sharing one calendar and covering a block each (T20 in Block 1,
 * 50 Over in Block 2) raise nothing. Scoped to the calendars this save actually touched —
 * its blocks changed, the set of setups on it changed, or the content of a structure those
 * setups use changed — so an unrelated edit (renaming a league) never re-nags. A calendar
 * nobody is set up on never warns. Runs after `validateSetups`, so every setup resolves.
 */
function calendarCoverageWarnings(
  current: TenantConfig,
  nextLeagues: League[],
  nextStructures: CompetitionStructure[],
  nextCalendars: SeasonCalendar[],
): string[] {
  const setupsOn = (leagues: League[], calendarId: string) =>
    leagues.flatMap((lg) =>
      lg.setup?.calendarId === calendarId
        ? [{ key: lg.key, structureId: lg.setup.structureId }]
        : [],
    );
  const bindingsOn = (leagues: League[], calendarId: string): string =>
    stableStringify(
      setupsOn(leagues, calendarId)
        .map((b) => [b.key, b.structureId])
        .sort((a, b) => stableStringify(a).localeCompare(stableStringify(b))),
    );
  const currentStructures = current.structures ?? [];
  const structureContent = (st: CompetitionStructure | undefined): string => {
    if (st === undefined) return '';
    const { version: _version, ...content } = st;
    return stableStringify(content);
  };
  const lines: string[] = [];
  for (const cal of nextCalendars) {
    const before = (current.calendars ?? []).find((c) => c.id === cal.id);
    const blocksChanged =
      before === undefined || stableStringify(before.blocks) !== stableStringify(cal.blocks);
    const bindingsChanged =
      bindingsOn(current.leagues ?? [], cal.id) !== bindingsOn(nextLeagues, cal.id);
    const bound = setupsOn(nextLeagues, cal.id);
    // A structures-only save (e.g. moving a bound structure's block-2 stage into block 1)
    // changes neither the calendar's blocks nor the setup tuples, yet can open a gap — so
    // a content change to any structure set up here also counts. Version-stripped, same
    // convention as the version-mint diff: a no-op resave never re-nags.
    const structureChanged = bound.some(
      (b) =>
        structureContent(currentStructures.find((st) => st.id === b.structureId)) !==
        structureContent(nextStructures.find((st) => st.id === b.structureId)),
    );
    if (!blocksChanged && !bindingsChanged && !structureChanged) continue;
    if (bound.length === 0) continue;
    const structures = bound
      .map((b) => nextStructures.find((st) => st.id === b.structureId))
      .filter((st): st is CompetitionStructure => st !== undefined);
    for (const block of uncoveredBlocksAcross(structures, cal)) {
      const line = `${cal.label}: ${describeUncoveredBlockAggregate(block, cal.blocks.indexOf(block))}`;
      if (!lines.includes(line)) lines.push(line);
    }
  }
  return lines;
}

/**
 * The mid-season re-point warning (informational, never blocking): a save that CHANGES a
 * league's `setup.calendarId` (incoming vs stored, by key; a first-time setup counts) moves
 * every ungenerated season
 * run of that league onto the new calendar's dates — they follow the live setup until
 * their first generate. Renewing a finished season onto next year's calendar is the
 * feature; mid-season it must at least announce itself. A save that leaves every
 * `setup.calendarId` alone (a rename, a reorder) never reads the runs and never warns.
 */
async function setupRepointWarnings(
  tenant: string,
  current: TenantConfig,
  nextLeagues: League[],
): Promise<string[]> {
  const storedByKey = new Map((current.leagues ?? []).map((l) => [l.key, l]));
  const repointed = nextLeagues.filter((l) => {
    // A setup that is removed is not a re-point (its runs fall back to their stored
    // snapshots); one set up for the first time over existing runs is.
    const after = l.setup?.calendarId;
    return after !== undefined && after !== storedByKey.get(l.key)?.setup?.calendarId;
  });
  if (repointed.length === 0) return [];
  const runs = await repo.listSeasonRuns(tenant);
  const lines: string[] = [];
  for (const lg of repointed) {
    const n = runs.filter((r) => r.leagueKey === lg.key && isUngenerated(r)).length;
    if (n > 0)
      lines.push(
        `${n} ungenerated season run${n === 1 ? '' : 's'} of "${lg.label}" will follow the new dates`,
      );
  }
  return lines;
}

/**
 * District-list shape guard: non-blank unique strings, ≤80 chars, and never the
 * OVERARCHING_DISTRICT sentinel (reserved for leagues that span all districts).
 * An EMPTY array is valid — it is the deliberate starting state of a freshly
 * created client (club signup stays blocked until the operator sets districts).
 * The operator route also calls this BEFORE its referrer delete guard so a
 * malformed body gets its 400 instead of a misleading "still in use" 409.
 */
function validateDistricts(districts: unknown): asserts districts is string[] {
  if (!Array.isArray(districts)) throw new HttpError(400, 'districts must be an array');
  if (districts.some((d) => typeof d !== 'string' || !d.trim()))
    throw new HttpError(400, 'every district needs a name');
  if (districts.some((d) => d.trim().length > 80))
    throw new HttpError(400, 'district names must be 80 characters or fewer');
  // Compare trimmed — names are STORED trimmed, so ' All districts ' would
  // otherwise slip past here and then trip this very check on the next save.
  if (districts.some((d) => d.trim() === OVERARCHING_DISTRICT))
    throw new HttpError(400, `"${OVERARCHING_DISTRICT}" is reserved for overarching leagues`);
  if (new Set(districts.map((d) => d.trim())).size !== districts.length)
    throw new HttpError(409, 'duplicate district');
}

/**
 * Club-directory shape guard: every entry needs a non-blank name (≤80 chars) that
 * slugs to a non-empty id, and no two entries may share a slug — the slug doubles
 * as a clearance source partition, so "Kingsmead CC" and "Kingsmead-CC" are the
 * SAME directory club even though the names differ. Client-sent ids are ignored;
 * the operator route re-derives them server-side.
 */
function validateKnownClubs(entries: unknown): asserts entries is Array<{ name: string }> {
  if (!Array.isArray(entries)) throw new HttpError(400, 'knownClubs must be an array');
  // Well below the CONFIG item's 400KB physical ceiling, but failing here keeps the
  // error honest — the generic ceiling message blames leagues/districts.
  if (entries.length > 500)
    throw new HttpError(400, 'the club directory is limited to 500 entries');
  const names = entries.map((e) => (e as { name?: unknown } | undefined)?.name);
  if (names.some((n) => typeof n !== 'string' || !n.trim()))
    throw new HttpError(400, 'every directory club needs a name');
  if (names.some((n) => (n as string).trim().length > 80))
    throw new HttpError(400, 'directory club names must be 80 characters or fewer');
  const ids = names.map((n) => clubIdFromName((n as string).trim()));
  if (ids.some((id) => !id))
    throw new HttpError(400, 'directory club names need at least one letter or digit');
  if (new Set(ids).size !== ids.length) throw new HttpError(409, 'duplicate directory club');
}

/** True for a syntactically-valid absolute https:// URL. */
function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Per-tenant tutorial-video shape guard: bounded array, each entry a non-blank
 * title (≤200 chars) and an https `url`; `poster`, if present, must also be
 * https. TutorialVideo's `url`/`poster` doc comments allow relative paths for
 * the DEFAULT_TUTORIALS set — an operator-authored override is stricter (only
 * ever S3/CDN links from tutorial-upload), so this rejects anything else.
 */
function validateTutorials(tutorials: unknown): asserts tutorials is TutorialVideo[] {
  if (!Array.isArray(tutorials)) throw new HttpError(400, 'tutorials must be an array');
  if (tutorials.length > 50) throw new HttpError(400, 'no more than 50 tutorial videos');
  for (const t of tutorials as Array<Partial<TutorialVideo> | null | undefined>) {
    if (!t || typeof t !== 'object')
      throw new HttpError(400, 'every tutorial needs a title and url');
    if (typeof t.title !== 'string' || !t.title.trim())
      throw new HttpError(400, 'every tutorial needs a title');
    if (t.title.trim().length > 200)
      throw new HttpError(400, 'tutorial titles must be 200 characters or fewer');
    if (!isHttpsUrl(t.url)) throw new HttpError(400, `"${t.title}" needs a valid https url`);
    if (t.poster !== undefined && !isHttpsUrl(t.poster))
      throw new HttpError(400, `"${t.title}" poster must be a valid https url`);
  }
}

/**
 * Delete S3 objects for tutorial video/poster URLs dropped from an operator's tutorials
 * patch. Only touches objects whose URL sits under THIS tenant's own tutorials/<slug>/
 * prefix — shared-default clips (tutorials/<file>.mp4) and every other tenant's assets
 * are hard-excluded, so a slug mix-up or a leftover default entry can never delete
 * platform-shared media. Best-effort: one DeleteObjectsCommand batch (S3's cap is 1000
 * keys, comfortably above the 50-entry tutorials cap × 2 url/poster fields), and a
 * failure here must never fail the config save the tutorials patch already committed —
 * logged and swallowed. No-op when TUTORIALS_BUCKET is unset (offline dev). Same
 * accepted non-atomic window as the operator route header already documents for
 * leagues/branding: two concurrent operator PUTs can interleave such that this delete
 * removes an object the second save's patch has just re-referenced.
 */
async function cleanupOrphanTutorialAssets(
  slug: string,
  oldTutorials: TutorialVideo[],
  newTutorials: TutorialVideo[],
): Promise<void> {
  if (!TUTORIALS_BUCKET) return;
  const prefix = `${TUTORIALS_BASE_URL}/tutorials/${slug}/`;
  const kept = new Set(
    newTutorials.flatMap((t) => [t.url, t.poster].filter((v): v is string => !!v)),
  );
  const droppedKeys = [
    ...new Set(
      oldTutorials
        .flatMap((t) => [t.url, t.poster])
        .filter((v): v is string => !!v && v.startsWith(prefix) && !kept.has(v))
        .map((url) => url.slice(TUTORIALS_BASE_URL.length + 1)),
    ),
  ];
  if (droppedKeys.length === 0) return;
  try {
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: TUTORIALS_BUCKET,
        Delete: { Objects: droppedKeys.map((Key) => ({ Key })) },
      }),
    );
  } catch (err) {
    console.error(`tutorial-asset cleanup failed for tenant ${slug}:`, err);
  }
}

/**
 * League-catalogue shape guard: keys are the matching token stored on clubs, so they
 * must be unique, present and strings. Rejects a malformed payload with a 400 rather
 * than letting a non-array/non-string key TypeError into a 500 or persist junk.
 * The operator route also calls this BEFORE its club-reference delete guard so a
 * malformed body gets its 400 instead of a misleading "clubs are registered" 409.
 */
function validateLeagues(
  leagues: unknown,
  validDistricts?: Set<string>,
): asserts leagues is League[] {
  if (!Array.isArray(leagues)) throw new HttpError(400, 'leagues must be an array');
  const keys = leagues.map((l) => (l as League | undefined)?.key);
  if (keys.some((k) => typeof k !== 'string' || !k.trim()))
    throw new HttpError(400, 'every league needs a key');
  if (leagues.some((l) => !(l as League).label?.trim()))
    throw new HttpError(400, 'every league needs a label');
  if (new Set(keys).size !== keys.length) throw new HttpError(409, 'duplicate league key');
  const badFlag = (leagues as League[]).find(
    (l) => l.fixturesOnly !== undefined && typeof l.fixturesOnly !== 'boolean',
  );
  if (badFlag)
    throw new HttpError(400, `fixturesOnly on league "${badFlag.label}" must be a boolean`);
  const badReport = (leagues as League[]).find((l) => {
    const cr = l.captainsReport as unknown;
    // null = clear it (operator PUT); absent = keep what is stored (see keepStoredCompetitions).
    if (cr === undefined || cr === null) return false;
    if (!cr || typeof cr !== 'object' || Array.isArray(cr)) return true;
    const { deferMatchDayNotices: d, noticeFromHour: h, ...rest } = cr as Record<string, unknown>;
    return (
      Object.keys(rest).length > 0 ||
      (d !== undefined && typeof d !== 'boolean') ||
      (h !== undefined && !(Number.isInteger(h) && (h as number) >= 0 && (h as number) <= 23))
    );
  });
  if (badReport)
    throw new HttpError(
      400,
      `captainsReport on league "${badReport.label}" must be { deferMatchDayNotices?: boolean, noticeFromHour?: 0–23 }`,
    );
  const badPoints = (leagues as League[]).find((l) => {
    const pts = l.points as unknown;
    // null = clear it (operator PUT); absent = keep what is stored (see keepStoredPoints).
    return pts !== undefined && pts !== null && pointsRulesProblem(pts) !== null;
  });
  if (badPoints)
    throw new HttpError(
      400,
      `points on league "${badPoints.label}": ${pointsRulesProblem(badPoints.points)}`,
    );
  const badCategory = (leagues as League[]).find((l) => {
    const cat = l.category as unknown;
    // null = clear it (operator PUT); absent = keep what is stored (see keepStoredCategory).
    return cat !== undefined && cat !== null && !LEAGUE_CATEGORIES.has(cat as string);
  });
  if (badCategory)
    throw new HttpError(
      400,
      `category on league "${badCategory.label}" must be "men", "women" or "mixed" (or null to clear it)`,
    );
  if (validDistricts) {
    const bad = (leagues as League[]).find((l) => !validDistricts.has(l.district));
    if (bad)
      throw new HttpError(400, `unknown district "${bad.district}" on league "${bad.label}"`);
  }
}

/**
 * GET /tenant/config — the tenant's own configuration, for signed-in users.
 *
 * Exists so admin-only setup data doesn't have to ride the UNAUTHENTICATED `GET /tenant`,
 * which is hit on every public page load. Structures in particular are only read by the
 * "Start a season" flow; serving them anonymously is payload nobody on that path needs.
 *
 * An explicit ALLOWLIST, deliberately — not "the row minus clubSignupLink". Any tenant
 * member can call this, reps included, and a denylist silently exposes every field added
 * to `TenantConfig` from then on. What is held back and why:
 *
 *   clubSignupLink   a live credential; it has its own route
 *   knownClubs       the operator's directory, reachable via /clubs/directory
 *   adminCount       an internal counter for the last-admin guard
 *   setupCompletedBy an operator's email address — not tenant-facing at all
 *
 * requiredDocs moved OFF this held-back list with ADR 0009: it now rides both here
 * and the public GET /tenant (names/flags only — matchHints stay operator-side).
 */
app.get('/tenant/config', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const config = await repo.getTenantConfig(tenant);
  if (!config) throw new HttpError(404, 'tenant not found');
  return c.json(tenantConfigView(config));
});

/** The tenant-member projection of a config row — the allowlist described above. Shared
 *  by GET and PUT /tenant/config so a save never echoes fields a read holds back. */
function tenantConfigView(config: TenantConfig) {
  return {
    tenant: config.tenant,
    branding: config.branding,
    sport: config.sport,
    seasonLabel: config.seasonLabel,
    submissionDeadline: config.submissionDeadline,
    leagues: config.leagues ?? [],
    districts: resolveDistricts(config),
    requiredDocs: publicRequiredDocs(config),
    tutorials: tutorialsFor(config),
    features: config.features ?? {},
    calendars: config.calendars ?? [],
    transferWindows: config.transferWindows ?? [],
    transferWindowStatus: servedTransferWindowStatus(config),
    // The reason this route exists.
    structures: config.structures ?? [],
    // All of it, aliases and travel included: admin-level setup data (ADR 0014).
    competitionDefaults: config.competitionDefaults ?? {},
    // The milestone itself is useful on the console; who stamped it is not.
    setupCompletedAt: config.setupCompletedAt,
  };
}

app.put('/tenant/config', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const patch = await c.req.json<Partial<TenantConfig>>();
  // Operator-only fields (ADR 0006): feature flags, tutorials, the admin count and
  // the district list are never writable by a tenant admin. Stripped here (not in
  // the shared applyTenantConfigPatch) because the operator route whitelists separately.
  delete (patch as { features?: unknown }).features;
  delete (patch as { tutorials?: unknown }).tutorials;
  delete (patch as { tutorialsNoFallback?: unknown }).tutorialsNoFallback;
  delete (patch as { adminCount?: unknown }).adminCount;
  delete (patch as { districts?: unknown }).districts;
  delete (patch as { knownClubs?: unknown }).knownClubs;
  delete (patch as { calendars?: unknown }).calendars;
  delete (patch as { structures?: unknown }).structures;
  delete (patch as { requiredDocs?: unknown }).requiredDocs;
  delete (patch as { clearanceCertTemplate?: unknown }).clearanceCertTemplate;
  delete (patch as { orgContact?: unknown }).orgContact;
  delete (patch as { fixtureReminders?: unknown }).fixtureReminders;
  delete (patch as { officialsContactLine?: unknown }).officialsContactLine;
  delete (patch as { scorecardCorrectionRecipients?: unknown }).scorecardCorrectionRecipients;
  delete (patch as { captainsReportsExcludedSeriesPrefixes?: unknown })
    .captainsReportsExcludedSeriesPrefixes;
  delete (patch as { transferWindows?: unknown }).transferWindows;
  delete (patch as { sport?: unknown }).sport;
  delete (patch as { seasonLabel?: unknown }).seasonLabel;
  delete (patch as { integrations?: unknown }).integrations;
  delete (patch as { resultPosts?: unknown }).resultPosts;
  // Audited over the tenant-writable fields only: this entry is visible to tenant admins, so
  // it must never carry a field tenantConfigView holds back.
  const next = await applyTenantConfigPatch(tenant, patch, {
    preserveOperatorBindings: true,
    audit: TENANT_CONFIG_ADMIN_FIELDS,
  });
  return c.json(tenantConfigView(next));
});

/**
 * Update the union support contact (admin only, like the rest of tenant config).
 * Validates name + email, recombines into the "Name · email" string the UI parses,
 * and writes only that one copy slot (repo.updateSupportCopy) so it can't clobber a
 * concurrent leagues/deadline write.
 */
app.put('/tenant/support', requireAdmin, async (c) => {
  const { tenant } = c.get('requestAuth')!;
  const { name, email } = await c.req.json<{ name?: string; email?: string }>();
  const officeName = (name ?? '').trim().replace(/·/g, '').trim();
  const addr = (email ?? '').trim();
  if (!officeName) throw new HttpError(400, 'office name required');
  if (!EMAIL_RE.test(addr)) throw new HttpError(400, 'valid email required');
  const support = `${officeName} · ${addr}`;
  // Audit "before", audit-only (a failed read is reported and records no diff; a missing tenant
  // still 404s on the conditional write below).
  const previous = await auditOnlyRead(() => repo.getTenantConfig(tenant));
  try {
    await repo.updateSupportCopy(tenant, support);
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new HttpError(404, 'tenant not found');
    }
    throw err;
  }
  safeAudit(() =>
    auditTarget({
      type: 'tenant-config',
      id: tenant,
      op: 'update',
      changes: auditKnown(previous)
        ? diffFields(
            { support: previous?.branding?.copy?.support },
            { support },
            { fields: ['support'] },
          )
        : [],
    }),
  );
  return c.json({ support });
});

// ───────────────────── Platform operator portal (/platform/*) ─────────────────────
// All routes below are gated by `authenticate + requirePlatformOperator` (see the
// middleware block) — tenant-independent, so :slug in the path names the target
// tenant explicitly instead of the request host.

/** Per-kind branding upload rules — content type → stored extension (the allowlist
 *  doubles as the gate). `logo` is the sign-in/header mark (small, SVG-friendly);
 *  `hero` is the backdrop photo (raster only — an SVG backdrop buys nothing). */
const BRANDING_UPLOAD_KINDS: Record<
  'logo' | 'hero',
  { types: Record<string, string>; maxBytes: number }
> = {
  logo: {
    types: { 'image/png': 'png', 'image/svg+xml': 'svg', 'image/webp': 'webp' },
    maxBytes: 1024 * 1024, // 1 MB
  },
  hero: {
    types: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },
    maxBytes: 4 * 1024 * 1024, // 4 MB — the client downscales first; this is the backstop
  },
};
/** Branding object keys are UUID-suffixed (never rewritten), so cache forever. */
const BRANDING_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** Per-kind tutorial-upload rules, same allowlist-doubles-as-gate shape as branding. */
const TUTORIAL_UPLOAD_KINDS: Record<
  'video' | 'poster',
  { types: Record<string, string>; maxBytes: number }
> = {
  video: {
    types: { 'video/mp4': 'mp4', 'video/webm': 'webm' },
    maxBytes: 2 * 1024 * 1024 * 1024, // 2 GiB
  },
  poster: {
    types: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },
    maxBytes: 4 * 1024 * 1024, // 4 MB
  },
};
/** Above this, a video upload goes multipart instead of a single presigned POST. */
const MULTIPART_THRESHOLD = 100 * 1024 * 1024; // 100 MiB
/** Part size for a multipart upload (S3's minimum is 5 MiB; this comfortably clears it). */
const MULTIPART_PART_SIZE = 32 * 1024 * 1024; // 32 MiB
/** Tutorial object keys are UUID-suffixed (never rewritten), so cache forever. */
const TUTORIAL_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** Sides a club fields in one league — absent map/key counts as 1 (legacy clubs). */
function clubTeamCount(club: Club): number {
  return (club.leagues ?? []).reduce(
    (sum, k) => sum + Math.max(1, Number(club.leagueTeams?.[k]) || 1),
    0,
  );
}

/**
 * One doc role's checklist classification — pinned derivation rules (plan 1.4):
 *   - role unassigned (docKeyForRole returns null), OR the resolved docMeta is a bare
 *     `{markedCompliant}` sentinel with no stored file (normalizeDocMeta's `files` empty)
 *     ⇒ 'absent'
 *   - the file classified is roleSourceFile's pick (most recent parseable, else most
 *     recent) — the same one the parse/extract routes read, never blindly files[0]
 *   - contentType missing on the stored file ⇒ classify by the objectKey's extension
 *   - else classify by contentType
 * Reuses `roleFileParseable` (roster-intake parse's own gate) as the parseable test —
 * both this checklist and the roster/committee parsers care about the exact same thing:
 * can the stored file actually be read as a workbook.
 */
function classifyIntakeDoc(
  club: Club,
  requiredDocs: RequiredDoc[],
  role: NonNullable<RequiredDoc['role']>,
): 'absent' | 'parseable' | 'unparseable' {
  const docKey = docKeyForRole(requiredDocs, role);
  if (!docKey) return 'absent';
  // The same file the parse/extract routes will read (roleSourceFile), so the checklist
  // never promises a parseable file the wizard then doesn't use.
  const stored = roleSourceFile(club.docMeta?.[docKey], role);
  if (!stored?.objectKey) return 'absent';
  return roleFileParseable(stored.contentType, stored.objectKey, role)
    ? 'parseable'
    : 'unparseable';
}

/**
 * Cross-tenant-safe club projection for the operator overview. A deliberate ALLOWLIST.
 * The operator league drill-down needs the chair's name/email/cell (team contact) and
 * the named-side ids/names, so those DO cross now — but `chairContact` is picked
 * field-by-field (NEVER spread: `exco.chair` also carries `idNumber` and governance
 * term dates) and rosters are stripped to {id,name} (no venue/address/coords).
 * Everything else stays out: exco ID numbers, coaches, notes, commLog, docMeta
 * (S3 keys — `intake` is a CLASSIFICATION of docMeta, never the objectKeys themselves),
 * cqiAnswers, ground addresses and the LIVE playerRegLink token must never cross the
 * operator surface. Add fields here only after checking what they carry.
 */
function toInsightsClub(club: Club, requiredDocs: RequiredDoc[]) {
  const excoChair = (club.exco?.chair ?? {}) as { name?: string; email?: string; cell?: string };
  return {
    id: club.id,
    name: club.name,
    district: club.district ?? '',
    affiliation: club.affiliation,
    cqi: club.cqi ?? 0,
    docs: club.docs ?? {},
    leagues: club.leagues ?? [],
    leagueTeams: club.leagueTeams ?? {},
    players: (club as { playerCount?: number }).playerCount ?? 0,
    chair: club.chair ?? '',
    chairContact: { name: excoChair.name, email: excoChair.email, cell: excoChair.cell },
    teamRosters: Object.fromEntries(
      Object.entries(club.teamRosters ?? {}).map(([key, roster]) => [
        key,
        roster.map((t) => ({ id: t.id, name: t.name })),
      ]),
    ),
    intake: {
      memberDatabase: classifyIntakeDoc(club, requiredDocs, 'memberDatabase'),
      committee: classifyIntakeDoc(club, requiredDocs, 'committee'),
    },
  };
}

/**
 * GET /platform/tenants — registry listing (projection, not full configs) with fleet
 * rollup counts. The rollup fans out one listClubs per tenant (parallel gsi1 queries);
 * cost scales with the ITEM BYTES read (the gsi1 projects full club items), not just
 * the tenant count. Fine while the fleet is hand-created and small — revisit with
 * denormalized counters or a cache once it grows past a few dozen tenants or clubs
 * get heavy enough that the fan-out visibly drags the client list.
 */
app.get('/platform/tenants', async (c) => {
  const tenants = await repo.listTenants();
  // Per-tenant catch: the counts are decorative, so one throttled/failed club
  // partition must not 500 the whole registry listing — the row just ships without
  // counts and the client list renders '—' for them. Only the registry read itself
  // stays fail-fast.
  const clubLists = await Promise.all(
    tenants.map((t) =>
      repo.listClubs(t.tenant).catch((err) => {
        console.error(`fleet rollup: listClubs failed for ${t.tenant}`, err);
        return null;
      }),
    ),
  );
  // Address records (ADR 0024): one GetItem per tenant, alongside the club fan-out. Unlike
  // the counts these are NOT decorative — the console's links are built from them — so a
  // failed read fails the listing rather than showing a retired address.
  const addresses = await Promise.all(tenants.map((t) => repo.getTenantPublicAddress(t.tenant)));
  return c.json(
    tenants.map((t, i) => {
      const clubs = clubLists[i];
      return {
        tenant: t.tenant,
        name: t.branding?.name ?? t.tenant,
        title: t.branding?.title ?? '',
        logoUrl: t.branding?.logoUrl ?? '',
        submissionDeadline: t.submissionDeadline,
        adminCount: t.adminCount ?? 0,
        features: t.features ?? {},
        // Setup milestone (D6): present = operator marked setup done. Drives the
        // "In setup" / "Live" chip on the client list.
        setupCompletedAt: t.setupCompletedAt,
        ...publicAddressView(t.tenant, addresses[i]),
        ...(clubs && {
          clubCount: clubs.length,
          teamCount: clubs.reduce((sum, cl) => sum + clubTeamCount(cl), 0),
          playerCount: clubs.reduce(
            (sum, cl) => sum + ((cl as { playerCount?: number }).playerCount ?? 0),
            0,
          ),
        }),
      };
    }),
  );
});

/**
 * POST /platform/tenants — create a tenant. Body {slug, branding, submissionDeadline,
 * features?}; branding needs at least a name (buildTenantConfig fills the defaults the
 * seed path uses, so portal-created and seeded tenants share one shape). The
 * `attribute_not_exists` create guard maps to 409 on a duplicate slug.
 */
app.post('/platform/tenants', async (c) => {
  const body = await c.req.json<{
    slug?: string;
    branding?: TenantBrandingInput;
    submissionDeadline?: string;
    features?: Record<string, boolean>;
    sport?: Sport;
    seasonLabel?: string;
  }>();
  const slug = (body.slug ?? '').trim().toLowerCase();
  const slugError = validateTenantSlug(slug);
  if (slugError) throw new HttpError(400, slugError);
  for (const k of repo.GUARDED_SYNC_REF_FEATURES)
    if (body.features?.[k] !== undefined)
      throw new HttpError(
        400,
        `features.${k} cannot be set on a new client: switch it later with scripts/set-sync-ref-flags.ts`,
      );
  const name = body.branding?.name?.trim();
  if (!name) throw new HttpError(400, 'branding.name required');
  const deadline = (body.submissionDeadline ?? '').trim();
  if (!deadline || Number.isNaN(Date.parse(deadline)))
    throw new HttpError(400, 'valid submissionDeadline required (ISO date)');
  if (body.sport !== undefined) {
    const sportError = validateSport(body.sport);
    if (sportError) throw new HttpError(400, sportError);
  }
  if (body.seasonLabel !== undefined) {
    const labelError = validateSeasonLabel(body.seasonLabel);
    if (labelError) throw new HttpError(400, labelError);
  }
  // Explicit empty leagues AND districts: a portal-created client starts with a
  // blank catalogue the operator fills in; districts:[] (vs field-absent) opts the
  // new client OUT of the legacy DEFAULT_DISTRICTS fallback.
  const config = buildTenantConfig(
    slug,
    { ...body.branding, name },
    deadline,
    body.features,
    [],
    [],
    body.sport,
  );
  if (body.seasonLabel !== undefined) config.seasonLabel = body.seasonLabel.trim();
  try {
    await repo.createTenantConfig(config);
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException')
      throw new HttpError(
        409,
        err instanceof repo.TenantSlugUnavailableError && err.reason === 'address-in-use'
          ? `"${slug}" is, or was, a client's web address and cannot be used as a new client's ID`
          : `tenant "${slug}" already exists`,
      );
    if (err instanceof repo.TenantCreateConflictError)
      throw new HttpError(
        409,
        `another change to "${slug}" was in progress at the same moment — try again`,
      );
    throw err;
  }
  // Recorded in the new client's own partition, so its history starts with its creation.
  auditSet({ tenant: slug });
  auditTarget({ type: 'tenant', id: slug, op: 'create' });
  const operatorAdmins = await grantAdminToOperators(slug);
  return c.json({ ...config, operatorAdmins }, 201);
});

/**
 * Give every platform operator tenant-admin on a newly created tenant.
 *
 * ⚠️ This is a DELIBERATE widening of the tenant boundary, applied on ALL stages
 * including prod: from creation, every operator can read that tenant's clubs, chair
 * contact details and player registrations. An operator membership alone grants none of
 * that (`requireTenantMembership` matches `tenantId === tenant`, and an operator's is the
 * `'*'` sentinel), so without this a new tenant is invisible to them until someone runs
 * `bootstrap-admin` by hand. Requested explicitly; see the POPIA note in
 * docs/runbooks/seeding-a-test-cohort.md before widening it further.
 *
 * The grants are ordinary, explicit memberships — visible on each USER# record, listed in
 * the tenant's Team & Access page, and individually revocable. Nothing is implicit.
 *
 * BEST-EFFORT: the tenant is already created by the time this runs, so a failure here
 * must not turn a successful creation into a 500 the operator would retry into a 409.
 * Failures are logged and reported in the response instead.
 */
async function grantAdminToOperators(
  tenant: string,
): Promise<{ granted: string[]; failed: string[] }> {
  const granted: string[] = [];
  const failed: string[] = [];
  try {
    const operators = await repo.listOperators();
    for (const op of operators) {
      try {
        // By SUB, not email: the operator index already carries their real sub, so
        // re-resolving it through Cognito would be a needless round-trip per operator per
        // tenant — and would write to the wrong record wherever email→sub resolution
        // differs from what is stored. Same membership shape and adminCount recount as a
        // hand-run bootstrap-admin.
        await addAdminMembership(op.sub, op.email, tenant);
        granted.push(op.email);
      } catch (err) {
        failed.push(op.email);
        console.warn(`auto-grant admin on "${tenant}" failed for ${op.email}:`, err);
      }
    }
  } catch (err) {
    // Could not even enumerate operators — log and continue; the tenant still exists.
    console.warn(`auto-grant admin on "${tenant}": could not list operators:`, err);
    Sentry.captureException(err);
  }
  if (granted.length)
    console.log(`tenant "${tenant}": auto-granted admin to ${granted.join(', ')}`);
  return { granted, failed };
}

/**
 * GET /platform/tenants/:slug — the full config row (operator edit form), plus the
 * RESPONSE-ONLY address fields (publicAddressView): `liveUrl` (where the client is already
 * reachable — its vanity origin, else the wildcard host of its public label; null in the
 * dormant pre-wildcard state), `publicSlug` and `publicSlugHistory`. Computed per read, never
 * stored — the PUT builds its patch from an explicit field whitelist that has none of them,
 * and applyTenantConfigPatch strips `liveUrl` from every patch (PUT /tenant/config too), so a
 * console echoing the row back cannot persist it.
 */
app.get('/platform/tenants/:slug', async (c) => {
  const slug = c.req.param('slug');
  const config = await repo.getTenantConfig(slug);
  if (!config) throw new HttpError(404, 'tenant not found');
  return c.json({ ...config, ...publicAddressView(slug, await repo.getTenantPublicAddress(slug)) });
});

/**
 * The operator-facing address fields (ADR 0024): the effective public label (`publicSlug`,
 * the slug until renamed), the labels it has retired (oldest first) and the live URL built
 * from the label. Read straight from the address record, not the resolution cache, so the
 * portal never shows a stale address.
 */
function publicAddressView(
  slug: string,
  address: TenantPublicAddress | null,
): { publicSlug: string; publicSlugHistory: string[]; liveUrl: string | null } {
  const publicSlug = address?.publicSlug ?? slug;
  return {
    publicSlug,
    publicSlugHistory: address?.history ?? [],
    liveUrl: canonicalWebOrigin(slug, publicSlug),
  };
}

/**
 * PUT /platform/tenants/:slug/address — change a client's public web address (ADR 0024).
 * Body `{ publicSlug, expectedCurrent }`. The slug stays the fixed internal ID; only the label
 * its wildcard host uses moves. The old label is retired: it stops resolving at once in this
 * container (≤60s in others) and is never reissued to another client.
 *
 * 400 invalid label / missing expectedCurrent / unchanged; 404 unknown tenant; 409 vanity-host
 * tenant (its address is set in infra/tenants.ts), label in use or retired by another client,
 * label is another client's internal ID, or a stale `expectedCurrent`.
 */
app.put('/platform/tenants/:slug/address', async (c) => {
  const slug = c.req.param('slug');
  const body = await c.req
    .json<{ publicSlug?: unknown; expectedCurrent?: unknown }>()
    .catch(() => ({}) as { publicSlug?: unknown; expectedCurrent?: unknown });
  const config = await repo.getTenantConfig(slug);
  if (!config) throw new HttpError(404, 'tenant not found');
  if (hasVanityWebOrigin(slug))
    throw new HttpError(
      409,
      'this client has its own domain — its address is set in infra/tenants.ts, not here',
    );
  if (typeof body.publicSlug !== 'string') throw new HttpError(400, 'publicSlug required');
  const next = body.publicSlug.trim().toLowerCase();
  const labelError = validateTenantSlug(next);
  if (labelError) throw new HttpError(400, labelError.replace(/^slug\b/, 'address'));
  if (typeof body.expectedCurrent !== 'string' || !body.expectedCurrent)
    throw new HttpError(400, 'expectedCurrent required');
  const expectedCurrent = body.expectedCurrent.trim().toLowerCase();
  let address: TenantPublicAddress;
  try {
    address = await repo.setTenantPublicSlug(slug, next, expectedCurrent);
  } catch (err) {
    if (err instanceof repo.PublicAddressConflictError)
      throw new HttpError(err.code === 'unchanged' ? 400 : 409, err.message, { code: err.code });
    throw err;
  }
  // repo.setTenantPublicSlug clears this container's label cache on success.
  auditTarget({
    type: 'tenant',
    id: slug,
    label: config.branding?.name,
    op: 'update',
    changes: [{ field: 'publicSlug', from: expectedCurrent, to: next }],
  });
  return c.json(publicAddressView(slug, address));
});

/**
 * GET /platform/tenants/:slug/medicoach/connection — the Match Centre connection console
 * (ADR 0020, Phase 1): intent (sync on, player sync, go-live), sync health, the last
 * awaiting-carry reconciliation and the series whose fixtures medicoach does not have yet.
 * Counts and fixture refs only (`buildConnectionView`).
 */
app.get('/platform/tenants/:slug/medicoach/connection', async (c) => {
  const slug = c.req.param('slug');
  const config = await repo.getTenantConfig(slug);
  if (!config) throw new HttpError(404, 'tenant not found');
  return c.json(await buildConnectionView(repo, slug, config, medicoachSyncDryRun()));
});

/**
 * POST /platform/tenants/:slug/medicoach/reconcile — reconcile the tenant's awaiting-carry
 * rows against medicoach's check-refs now (the cron does it daily), then answer the refreshed
 * connection view. A medicoach that can't be asked (dry run, endpoint not deployed, down) is
 * not an error here: the view carries `mcReachable: false` and the rows stay as they were.
 * 409 `reconcile_busy` while another reconciliation for the tenant holds its lease.
 */
app.post('/platform/tenants/:slug/medicoach/reconcile', async (c) => {
  const slug = c.req.param('slug');
  const config = await repo.getTenantConfig(slug);
  if (!config) throw new HttpError(404, 'tenant not found');
  // API Gateway cuts the request at 30 s, but a multi-chunk reconcile against a slow medicoach
  // can run longer: the operator may see a 504 while the Lambda run still completes (the lease
  // stops a retry from starting a second run). Acceptable for Phase 1.
  const result = await reconcileAwaitingCarry(slug, {
    repo,
    url: medicoachSyncUrl(),
    secret: medicoachSyncSecret(),
  });
  // Another run (the cron, or a second click) holds the tenant's lease: nothing was touched.
  if (isReconcileBusy(result))
    throw new HttpError(
      409,
      'A reconciliation is already running for this client — try again in a moment.',
      { code: 'reconcile_busy' },
    );
  auditSet({
    counts: {
      checkedRefs: result.checkedRefs ?? 0,
      unmapped: result.unmappedTotal ?? 0,
      unreachable: result.mcReachable ? 0 : 1,
    },
  });
  return c.json(await buildConnectionView(repo, slug, config, medicoachSyncDryRun()));
});

/**
 * GET /platform/medicoach/overview — one connection row per tenant in the registry (sync on
 * or not), for the operator portal's badges.
 */
app.get('/platform/medicoach/overview', async (c) => {
  const tenants = await repo.listTenants();
  const dryRun = medicoachSyncDryRun();
  return c.json({
    tenants: await Promise.all(tenants.map((t) => buildOverviewRow(repo, t, dryRun))),
  });
});

/**
 * GET /platform/tenants/:slug/overview — everything the operator per-client breakdown
 * renders, in one read-only payload (config context + sanitized clubs + clearance
 * pipeline), and NOTHING more: clubs ride through toInsightsClub (allowlist — see
 * above) and clearances carry only their status. The tightest cross-tenant projection
 * is the one that ships only what the page renders.
 */
app.get('/platform/tenants/:slug/overview', async (c) => {
  const slug = c.req.param('slug');
  const config = await repo.getTenantConfig(slug);
  if (!config) throw new HttpError(404, 'tenant not found');
  const [clubs, clearances] = await Promise.all([
    repo.listClubs(slug),
    repo.listAllClearances(slug),
  ]);
  // Anonymised demographics ride the same payload (histogram buckets only — the
  // repo read is projection-limited; no player rows cross the operator surface).
  const players = await repo.listPlayerDemographics(
    slug,
    clubs.map((cl) => cl.id),
  );
  const { perLeague, unattributed } = demographicsByLeague(
    players,
    clubs,
    (config.leagues ?? []).map((l) => l.key),
  );
  return c.json({
    tenant: slug,
    name: config.branding?.name ?? slug,
    leagues: config.leagues ?? [],
    districts: resolveDistricts(config),
    clubs: clubs.map((cl) => toInsightsClub(cl, resolveRequiredDocs(config))),
    clearances: clearances.map((r) => ({ status: r.status })),
    demographics: { ...summarizeDemographics(players), perLeague, unattributed },
    // The tenant's catalogue, so the compliance card counts THIS client's docs rather than
    // the shared defaults. Names/flags only — the same public projection GET /tenant ships.
    requiredDocs: publicRequiredDocs(config),
  });
});

/**
 * Deterministic deep-equality for plain JSON-shaped values: object keys compare
 * order-independent (two structures built by different code paths may key their fields
 * in different orders), arrays compare order-sensitive (stage order is meaningful).
 * Used only to detect whether an operator's structure edit actually changed anything, so
 * version numbers can stay server-owned (see the structures block in
 * `PUT /platform/tenants/:slug`) without false-positive bumps on a no-op resave.
 *
 * Not a true value-equality: `{a: undefined}` stringifies differently from `{}` (the key
 * still appears, JSON.stringify-style), while DynamoDB's removeUndefinedValues marshalling
 * stores both identically. So a round-trip through the two can mint a spurious version
 * bump for content the table considers unchanged. Accepted — narrower than the false
 * positives this exists to prevent, and no caller here constructs objects with explicit
 * `undefined` values by hand.
 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The deprecated `competitions[]` on an operator's leagues PUT (dual window, until the
 * WS6 cleanup script). `setup` is the binding now, so competitions are inert stored data —
 * but an operator console old enough to still EDIT them must be told, not silently ignored:
 *
 * - absent on an incoming league ⇒ the stored value is kept (nothing is ever stripped);
 * - deep-equal to the stored value (empty ≡ absent) ⇒ accepted unchanged;
 * - anything else ⇒ 409 `console_stale`: the console is out of date. A 200 that dropped
 *   the edit would be worse than the refusal.
 */
function keepStoredCompetitions(incoming: League[], stored: League[]): League[] {
  const storedByKey = new Map(stored.map((l) => [l.key, l.competitions]));
  const norm = (v: unknown): string =>
    stableStringify(Array.isArray(v) && v.length === 0 ? undefined : (v ?? undefined));
  return incoming.map((l) => {
    const before = storedByKey.get(l.key);
    if (l.competitions === undefined) return { ...l, competitions: before };
    if (norm(l.competitions) !== norm(before))
      throw new HttpError(409, 'this console is out of date — refresh it and try again', {
        code: 'console_stale',
      });
    return { ...l, competitions: before };
  });
}

/**
 * The operator PUT sets a league's `captainsReport` (notice timing). A league sent WITHOUT the
 * field keeps the stored value (a portal tab built before it existed must not wipe it);
 * `null` clears it, and so does an explicit EMPTY object (`{}`, or only undefined keys): it
 * carries no override, yet storing it would flip `hasCaptainsReportLeagueOverrides` and put the
 * tenant in per-league notice mode (extra reads every run) for nothing.
 */
function keepStoredCaptainsReport(incoming: League[], stored: League[]): League[] {
  const storedByKey = new Map(stored.map((l) => [l.key, l.captainsReport]));
  return incoming.map((l) => {
    const { captainsReport, ...rest } = l as League & { captainsReport?: unknown };
    if (captainsReport === null) return rest;
    if (
      typeof captainsReport === 'object' &&
      Object.values(captainsReport as Record<string, unknown>).every((v) => v === undefined)
    )
      return rest;
    if (captainsReport === undefined) {
      const kept = storedByKey.get(l.key);
      return kept ? { ...rest, captainsReport: kept } : rest;
    }
    return l;
  });
}

/**
 * A league's `points` (PointsRules), or why not: win/tie/noResult/loss whole numbers 0–20,
 * and an optional `bonus` of a run-rate ratio 1–5 and whole points 0–20. Same bounds as the
 * engine's `competitionProblems` for a competition's own points.
 */
function pointsRulesProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return 'must be { win, tie, noResult, loss, bonus? }';
  const { win, tie, noResult, loss, bonus, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length) return `unknown field "${Object.keys(rest)[0]}"`;
  const pt = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 20;
  if (![win, tie, noResult, loss].every(pt))
    return 'win, tie, noResult and loss must be whole numbers from 0 to 20';
  if (bonus === undefined) return null;
  if (!bonus || typeof bonus !== 'object' || Array.isArray(bonus))
    return 'bonus must be { minRunRateRatio, points }';
  const { minRunRateRatio: r, points: bp, ...extra } = bonus as Record<string, unknown>;
  if (Object.keys(extra).length) return `unknown bonus field "${Object.keys(extra)[0]}"`;
  if (!(typeof r === 'number' && Number.isFinite(r) && r >= 1 && r <= 5))
    return 'bonus.minRunRateRatio must be a number from 1 to 5';
  if (!pt(bp)) return 'bonus.points must be a whole number from 0 to 20';
  return null;
}

/** A league's playing category (`League.category`): who plays in it, for results posts. */
const LEAGUE_CATEGORIES: ReadonlySet<string> = new Set(['men', 'women', 'mixed']);

/**
 * The operator PUT sets a league's `category`. Same rule as `points`: a league sent WITHOUT the
 * field keeps the stored value; `null` clears it.
 */
function keepStoredCategory(incoming: League[], stored: League[]): League[] {
  const storedByKey = new Map(stored.map((l) => [l.key, l.category]));
  return incoming.map((l) => {
    const { category, ...rest } = l as League & { category?: unknown };
    if (category === null) return rest;
    if (category === undefined) {
      const kept = storedByKey.get(l.key);
      return kept ? { ...rest, category: kept } : rest;
    }
    return l;
  });
}

/**
 * The operator PUT sets a league's `points`. Same rule as `captainsReport`: a league sent
 * WITHOUT the field keeps the stored value (a portal tab built before it existed must not wipe
 * it); `null` clears it (the league falls back to DEFAULT_CRICKET_POINTS).
 */
function keepStoredPoints(incoming: League[], stored: League[]): League[] {
  const storedByKey = new Map(stored.map((l) => [l.key, l.points]));
  return incoming.map((l) => {
    const { points, ...rest } = l as League & { points?: unknown };
    if (points === null) return rest;
    if (points === undefined) {
      const kept = storedByKey.get(l.key);
      return kept ? { ...rest, points: kept } : rest;
    }
    return l;
  });
}

/**
 * `resultPosts` on PUT /platform/tenants/:slug: `{ template }` with a template key (lower-case
 * letters, digits and dashes, ≤ 40), or `null` to clear it. Which keys exist is the SPA's
 * registry; an unknown one shows "No template configured" there rather than failing here.
 */
function validateResultPosts(value: unknown): TenantConfig['resultPosts'] {
  if (value === null) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'resultPosts must be { template } or null');
  const { template, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length)
    throw new HttpError(400, `resultPosts: unknown field "${Object.keys(rest)[0]}"`);
  if (typeof template !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(template))
    throw new HttpError(
      400,
      'resultPosts.template must be a template key (lower-case letters, digits and dashes)',
    );
  return { template };
}

/**
 * PUT /platform/tenants/:slug — merge-patch branding / features / leagues /
 * districts / submissionDeadline (whitelisted: the operator portal edits nothing
 * else). Shares applyTenantConfigPatch with PUT /tenant/config, so the same
 * strip-and-merge + catalogue guards apply. The leagues/districts referrer guards
 * below are best-effort, not atomic: a concurrent tenant-admin league write can
 * land between the reads and the final Put (same accepted window as branding).
 */
/**
 * `integrations` on PUT /platform/tenants/:slug (operator-only):
 *  - `medicoach.goLiveDate`: YYYY-MM-DD, or ''/null to clear it;
 *  - `medicoach.playerSync` (ADR 0019): boolean; absent (incl. an absent/null `medicoach`
 *    block) ⇒ the stored value is kept (the caller merges it), so only an explicit `false`
 *    switches the player sync off.
 */
function validateIntegrations(value: unknown): TenantConfig['integrations'] {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError(400, 'integrations must be an object');
  const medicoach = (value as { medicoach?: unknown }).medicoach;
  if (medicoach === undefined || medicoach === null) return {};
  if (typeof medicoach !== 'object' || Array.isArray(medicoach))
    throw new HttpError(400, 'integrations.medicoach must be an object');
  const playerSync = (medicoach as { playerSync?: unknown }).playerSync;
  if (playerSync !== undefined && typeof playerSync !== 'boolean')
    throw new HttpError(400, 'integrations.medicoach.playerSync must be true or false');
  const withPlayerSync = playerSync === undefined ? {} : { playerSync };
  const goLive = (medicoach as { goLiveDate?: unknown }).goLiveDate;
  if (goLive === undefined || goLive === null || goLive === '')
    return { medicoach: { ...withPlayerSync } };
  if (
    typeof goLive !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(goLive) ||
    Number.isNaN(Date.parse(`${goLive}T00:00:00Z`))
  )
    throw new HttpError(400, 'integrations.medicoach.goLiveDate must be a date (YYYY-MM-DD)');
  return { medicoach: { goLiveDate: goLive, ...withPlayerSync } };
}

app.put('/platform/tenants/:slug', async (c) => {
  const slug = c.req.param('slug');
  const body = await c.req.json<Partial<TenantConfig>>();
  const patch: Partial<TenantConfig> = {};
  // Lazily fetched once, shared by the leagues and districts referrer guards.
  let currentCfg: TenantConfig | undefined;
  const getCurrent = async (): Promise<TenantConfig> => {
    if (!currentCfg) {
      const cfg = await repo.getTenantConfig(slug);
      if (!cfg) throw new HttpError(404, 'tenant not found');
      currentCfg = cfg;
    }
    return currentCfg;
  };
  let tenantClubs: Club[] | undefined;
  const getClubs = async (): Promise<Club[]> => (tenantClubs ??= await repo.listClubs(slug));
  if (body.branding !== undefined) patch.branding = body.branding;
  if (body.features !== undefined) {
    const rp = (body.features as Record<string, unknown> | null)?.resultPosts;
    if (rp !== undefined && typeof rp !== 'boolean')
      throw new HttpError(400, 'features.resultPosts must be true or false');
    // The sync ref switches are not this route's to change (repo.putTenantConfig carries the
    // stored values): sent unchanged they are accepted, any other value is refused.
    const stored = ((await getCurrent()).features ?? {}) as Record<string, unknown>;
    // A near-miss key (`syncRefV2only`) would be a different, inert flag: refuse it.
    for (const sentKey of Object.keys((body.features as Record<string, unknown> | null) ?? {})) {
      const meant = repo.GUARDED_SYNC_REF_FEATURES.find(
        (k) => k !== sentKey && k.toLowerCase() === sentKey.toLowerCase(),
      );
      if (meant) throw new HttpError(400, `unknown feature "${sentKey}" (did you mean ${meant}?)`);
    }
    for (const k of repo.GUARDED_SYNC_REF_FEATURES) {
      const sent = (body.features as Record<string, unknown> | null)?.[k];
      if (sent !== undefined && sent !== stored[k])
        throw new HttpError(
          400,
          `features.${k} changes only through scripts/set-sync-ref-flags.ts, which checks its gate`,
        );
    }
    patch.features = body.features;
  }
  // Explicit clear (null): an own `undefined` key overrides the stored value in the merge and
  // is dropped on write (removeUndefinedValues), same as `seasonLabel`.
  if (body.resultPosts !== undefined) patch.resultPosts = validateResultPosts(body.resultPosts);
  if (body.sport !== undefined) {
    const sportError = validateSport(body.sport);
    if (sportError) throw new HttpError(400, sportError);
    patch.sport = body.sport;
  }
  if (isSeasonLabelClear(body.seasonLabel)) {
    // Explicit clear: an own `undefined` key overrides the stored label in the merge and is
    // dropped on write (removeUndefinedValues), so display falls back to the built-in label.
    patch.seasonLabel = undefined;
  } else if (body.seasonLabel !== undefined) {
    const labelError = validateSeasonLabel(body.seasonLabel);
    if (labelError) throw new HttpError(400, labelError);
    patch.seasonLabel = body.seasonLabel.trim();
  }
  if (body.leagues !== undefined) {
    validateLeagues(body.leagues); // shape 400s must win over the guard's 409
    const storedLeagues = (await getCurrent()).leagues ?? [];
    patch.leagues = keepStoredCategory(
      keepStoredPoints(
        keepStoredCaptainsReport(
          keepStoredCompetitions(body.leagues, storedLeagues),
          storedLeagues,
        ),
        storedLeagues,
      ),
      storedLeagues,
    );
    // Operator-side delete guard: unlike the tenant admin console, the operator has
    // no view of club registrations, so a write that drops a league key clubs still
    // reference is rejected outright — an orphaned key breaks player registration.
    const current = await getCurrent();
    const nextKeys = new Set(body.leagues.map((l) => l.key));
    const removed = (current.leagues ?? []).filter((l) => !nextKeys.has(l.key));
    if (removed.length > 0) {
      const clubs = await getClubs();
      for (const league of removed) {
        const n = clubs.filter(
          (club) => Array.isArray(club.leagues) && club.leagues.includes(league.key),
        ).length;
        if (n > 0)
          throw new HttpError(
            409,
            `${n} club${n === 1 ? ' is' : 's are'} registered for "${league.label}" — it can only be deleted from the tenant admin console`,
          );
      }
    }
  }
  if (body.districts !== undefined) {
    // Shape 400s must win over the guard's 409. Re-validated in the shared patch
    // core (cheap) — do NOT "deduplicate" this call; the ordering guarantee lives here.
    validateDistricts(body.districts);
    patch.districts = body.districts;
    // Referrer delete guard, TWO referrer types: a removed district orphans clubs
    // (Club.district) and silently hides its leagues from every picker
    // (leagueOptionsForDistrict exact-matches League.district). Only REMOVED
    // districts are checked, so pre-existing orphan references never block
    // unrelated saves. For a legacy tenant with no districts field, removal is
    // computed against the DEFAULT_DISTRICTS fallback — the first explicit save
    // that drops a referenced default is correctly blocked. A body carrying both
    // an invalid league.district and a referenced removal gets this 409 before
    // applyTenantConfigPatch's league 400 — accepted precedence trade-off.
    const current = await getCurrent();
    const nextDistricts = new Set(body.districts.map((d) => d.trim()));
    const removed = resolveDistricts(current).filter((d) => !nextDistricts.has(d));
    if (removed.length > 0) {
      const clubs = await getClubs();
      // Post-patch league view: one PUT may drop a district AND its leagues together.
      const nextLeagues = body.leagues ?? current.leagues ?? [];
      for (const d of removed) {
        const clubRefs = clubs.filter((cl) => cl.district === d).length;
        const leagueRefs = nextLeagues.filter((l) => l.district === d).length;
        if (clubRefs + leagueRefs > 0)
          throw new HttpError(
            409,
            `"${d}" is still in use — ${clubRefs} club${clubRefs === 1 ? '' : 's'} and ${leagueRefs} league${leagueRefs === 1 ? '' : 's'} reference it; reassign them first`,
          );
      }
    }
  }
  if (body.requiredDocs !== undefined) {
    validateRequiredDocs(body.requiredDocs); // shape 400s must win over the guard's 409
    patch.requiredDocs = body.requiredDocs;
    // Referrer delete guard (ADR 0009), mirroring leagues/districts: a REMOVED doc key
    // whose data still lives on any club — a real upload's docMeta OR a mark-compliant
    // override's docs flag — would orphan stored PII with no cleanup owner (there is no
    // tenant-admin path that removes doc keys). Archiving is the sanctioned retire path:
    // an `archived` entry keeps its key, so it never trips this guard. For a legacy
    // tenant with no requiredDocs field, removal is computed against the
    // DEFAULT_REQUIRED_DOCS fallback — the first explicit save that drops a referenced
    // default is correctly blocked. Clubs with only a false flag never block.
    const current = await getCurrent();
    const nextKeys = new Set(body.requiredDocs.map((d) => d.key));
    const removed = resolveRequiredDocs(current).filter((d) => !nextKeys.has(d.key));
    if (removed.length > 0) {
      const clubs = await getClubs();
      for (const doc of removed) {
        const n = clubs.filter(
          (cl) => cl.docs?.[doc.key] === true || (cl.docMeta && doc.key in (cl.docMeta as object)),
        ).length;
        if (n > 0)
          throw new HttpError(
            409,
            `${n} club${n === 1 ? ' still holds' : 's still hold'} data for "${doc.name}" — archive the document instead, or clear each club's record first`,
          );
      }
    }
  }
  if (body.submissionDeadline !== undefined) {
    const deadline = String(body.submissionDeadline).trim();
    if (!deadline || Number.isNaN(Date.parse(deadline)))
      throw new HttpError(400, 'valid submissionDeadline required (ISO date)');
    patch.submissionDeadline = body.submissionDeadline;
  }
  if (body.knownClubs !== undefined) {
    validateKnownClubs(body.knownClubs);
    // Ids are re-derived server-side — a client-sent id is never trusted, so a
    // crafted entry can't point at an arbitrary clearance partition. No delete
    // guard: removing an entry only removes a dropdown option; existing
    // clearances keep their denormalized fromClubId/fromClubName and still work.
    patch.knownClubs = body.knownClubs.map((e) => {
      const name = e.name.trim();
      return { id: clubIdFromName(name), name };
    });
  }
  if (body.tutorials !== undefined) {
    validateTutorials(body.tutorials);
    patch.tutorials = body.tutorials;
    // Fetch the OLD config now (not after the save) so the orphan-cleanup diff below
    // compares against what was actually replaced, not the just-written row.
    await getCurrent();
  }
  if (body.tutorialsNoFallback !== undefined) {
    patch.tutorialsNoFallback = !!body.tutorialsNoFallback;
  }
  if (body.clearanceCertTemplate !== undefined) {
    patch.clearanceCertTemplate = validateCertTemplate(body.clearanceCertTemplate);
  }
  if (body.orgContact !== undefined) patch.orgContact = validateOrgContact(body.orgContact);
  // Whole-key write (the card sends the full object); normalised: leadDays deduped + sorted.
  if (body.fixtureReminders !== undefined) {
    patch.fixtureReminders = validateFixtureReminders(body.fixtureReminders);
  }
  // Notice settings: '' clears the contact line (notices fall back to the Medicoach default);
  // recipients are a whole-key write (lower-cased + deduped), [] clears.
  if (body.officialsContactLine !== undefined) {
    patch.officialsContactLine = validateOfficialsContactLine(body.officialsContactLine);
  }
  if (body.scorecardCorrectionRecipients !== undefined) {
    patch.scorecardCorrectionRecipients = validateScorecardCorrectionRecipients(
      body.scorecardCorrectionRecipients,
    );
  }
  // Whole-key write; [] clears. Prefixes are trimmed (matching is case-insensitive at read).
  if (body.captainsReportsExcludedSeriesPrefixes !== undefined) {
    const v: unknown = body.captainsReportsExcludedSeriesPrefixes;
    if (
      !Array.isArray(v) ||
      v.length > 20 ||
      !v.every((p) => typeof p === 'string' && p.trim() !== '' && p.trim().length <= 200)
    )
      throw new HttpError(
        400,
        'captainsReportsExcludedSeriesPrefixes must be an array of at most 20 non-empty strings of at most 200 characters',
      );
    patch.captainsReportsExcludedSeriesPrefixes = v.map((p: string) => p.trim());
  }
  // Player sync switched on by this save (ADR 0019) — probed for team coverage after the write.
  let playerSyncSwitchedOn = false;
  if (body.integrations !== undefined) {
    const integrations = validateIntegrations(body.integrations) ?? {};
    const current = await getCurrent();
    const stored = current.integrations?.medicoach?.playerSync;
    const asked = integrations.medicoach?.playerSync;
    const playerSync = asked ?? stored;
    // Only an explicit `playerSync: false` switches it off: an absent/null `medicoach` block
    // (or `integrations: {}`) keeps the stored value.
    if (playerSync !== undefined)
      integrations.medicoach = { ...(integrations.medicoach ?? {}), playerSync };
    if (playerSync === true) {
      const features = body.features !== undefined ? body.features : current.features;
      if (features?.medicoachSync !== true)
        throw new HttpError(
          400,
          'the medicoach player sync needs the medicoach sync (features.medicoachSync) switched on',
        );
      playerSyncSwitchedOn = !playerSyncEnabled(current);
    }
    patch.integrations = integrations;
  }
  // Whole-key write (the card sends the full list); normalised: labels trimmed, sorted by start.
  if (body.transferWindows !== undefined) {
    patch.transferWindows = validateTransferWindows(body.transferWindows);
  }
  // Calendars, structures and the league setups binding them go through the shared
  // operator write (validation, version minting, referrer guards, calendar-edit warnings).
  if (body.calendars !== undefined) patch.calendars = body.calendars;
  if (body.structures !== undefined) patch.structures = body.structures;
  // Validated (and normalised) in the shared applyTenantConfigPatch, same as the admin path.
  if (body.competitionDefaults !== undefined) patch.competitionDefaults = body.competitionDefaults;
  const { config: next, warnings } = await writeTenantConfigAsOperator(slug, patch, {
    by: c.get('auth')?.email ?? 'operator',
    current: currentCfg,
    audit: TENANT_CONFIG_OPERATOR_FIELDS,
  });
  if (body.tutorials !== undefined) {
    await cleanupOrphanTutorialAssets(slug, currentCfg?.tutorials ?? [], body.tutorials);
  }
  // Teams reach medicoach only via the bundle: warn (never block) when players would park.
  if (playerSyncSwitchedOn && playerSyncEnabled(next)) {
    try {
      warnings.push(...(await playerSyncCoverageProbe(repo, slug, next)).warnings);
    } catch (err) {
      console.warn(
        `[medicoach-sync] ${slug}: coverage probe failed — ${err instanceof Error ? err.name : 'error'}`,
      );
      warnings.push('Could not check team coverage in medicoach; verify the bundle import.');
    }
  }
  // `warnings` is informational-only and additive — only present when non-empty, so an
  // unaffected save's response shape is byte-for-byte what it was before this existed.
  return c.json(warnings.length > 0 ? { ...next, warnings } : next);
});

/**
 * POST /platform/tenants/:slug/admins — grant (or re-grant) a tenant admin. Shares
 * grantTenantAdmin with the bootstrap-admin CLI: passwordless Cognito user + USER#
 * admin membership + adminCount recount. Idempotent per email.
 */
app.post('/platform/tenants/:slug/admins', async (c) => {
  const slug = c.req.param('slug');
  const config = await repo.getTenantConfig(slug);
  if (!config) throw new HttpError(404, 'tenant not found');
  const body = await c.req.json<{ email?: string }>();
  const email = (body.email ?? '').trim().toLowerCase();
  if (!email) throw new HttpError(400, 'email required');
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'valid email required');
  try {
    const { sub, adminCount, previous, existed } = await grantTenantAdmin(
      cognito,
      USER_POOL_ID,
      slug,
      email,
    );
    await safeAudit(async () =>
      auditTarget({
        type: 'user',
        id: sub,
        label: email,
        op: 'create',
        changes: [
          ...(existed ? [] : diffFields(null, { email }, { fields: ['email'] })),
          ...membershipChanges(
            previous,
            { role: 'admin', clubIds: [] },
            await auditClubNames(slug, previous?.clubIds ?? [], []),
          ),
        ],
      }),
    );
    return c.json({ tenant: slug, email, sub, adminCount }, 201);
  } catch (err: unknown) {
    // Same mapping as provisionInviteUser: an address Cognito rejects is a 400, not a 500.
    if ((err as { name?: string }).name === 'InvalidParameterException')
      throw new HttpError(400, 'enter a valid email address');
    throw err;
  }
});

/**
 * POST /platform/tenants/:slug/logo-upload — presigned POST (not PUT: only a POST
 * policy can enforce content-length-range) to the PUBLIC TutorialAssets bucket, so
 * the login page can show the assets unauthenticated. Body {contentType, kind?}
 * where kind is 'logo' (default) or 'hero'; response {url, fields, objectKey,
 * publicUrl} — the client submits multipart form-data with `fields` + the file to
 * `url`, then saves `publicUrl` as branding.logoUrl (logo) or as a url('…') value
 * in the --hero-image colour token (hero).
 */
app.post('/platform/tenants/:slug/logo-upload', async (c) => {
  const slug = c.req.param('slug');
  const config = await repo.getTenantConfig(slug);
  if (!config) throw new HttpError(404, 'tenant not found');
  const body = await c.req
    .json<{ contentType?: string; kind?: string }>()
    .catch(() => ({}) as { contentType?: string; kind?: string });
  // An unknown kind must 400, not silently fall back to logo limits — a typo'd kind
  // would otherwise surface as a baffling type/size rejection. Literal comparison,
  // not `in`: prototype keys (kind:"toString") would pass an `in` check and 500.
  const kind = body.kind || 'logo';
  if (kind !== 'logo' && kind !== 'hero') throw new HttpError(400, 'kind must be "logo" or "hero"');
  const rules = BRANDING_UPLOAD_KINDS[kind];
  const contentType = body.contentType;
  const ext = contentType ? rules.types[contentType] : undefined;
  if (!contentType || !ext)
    throw new HttpError(400, `contentType must be ${Object.keys(rules.types).join(', ')}`);
  if (!TUTORIALS_BUCKET)
    throw new HttpError(
      501,
      'asset upload requires the cloud assets bucket (unavailable in offline dev)',
    );
  const objectKey = `branding/${slug}/${kind}-${randomUUID().slice(0, 8)}.${ext}`;
  const post = await createPresignedPost(s3, {
    Bucket: TUTORIALS_BUCKET,
    Key: objectKey,
    Conditions: [
      ['content-length-range', 0, rules.maxBytes],
      ['eq', '$Content-Type', contentType],
      ['eq', '$Cache-Control', BRANDING_CACHE_CONTROL],
    ],
    Fields: { 'Content-Type': contentType, 'Cache-Control': BRANDING_CACHE_CONTROL },
    Expires: UPLOAD_URL_MAX_SECONDS,
  });
  return c.json({
    url: post.url,
    fields: post.fields,
    objectKey,
    publicUrl: `${TUTORIALS_BASE_URL}/${objectKey}`,
  });
});

/**
 * Build a tutorial-asset object key: `tutorials/<slug>/<kind>-<uuid8>[-<sanitized
 * fileName>].<ext>`. The optional filename fragment is purely cosmetic (a human
 * skimming the bucket can tell "video-a1b2c3d4-nets-drill.mp4" from a bare uuid) — the
 * uuid8 segment alone already guarantees uniqueness, so a missing/unsafe fileName just
 * degrades to omitting the fragment rather than failing the upload.
 */
function tutorialObjectKey(
  slug: string,
  kind: 'video' | 'poster',
  ext: string,
  fileName?: string,
): string {
  const basename = (fileName ?? '').split(/[/\\]/).pop() ?? '';
  const sanitized = basename
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 40);
  const parts = [kind, randomUUID().slice(0, 8), sanitized].filter(Boolean);
  return `tutorials/${slug}/${parts.join('-')}.${ext}`;
}

/**
 * POST /platform/tenants/:slug/tutorial-upload — presign an upload of a per-tenant
 * tutorial video or poster into the PUBLIC TutorialAssets bucket, under
 * `tutorials/<slug>/` (the shared default clips live directly under `tutorials/`, one
 * level up — see cleanupOrphanTutorialAssets' hard-safety prefix check). Body
 * {kind: 'video'|'poster', contentType, sizeBytes, fileName?}. A poster, or a video at
 * or under MULTIPART_THRESHOLD, gets a single presigned POST (mode 'post') like the
 * branding logo route; a larger video gets a multipart upload instead (mode
 * 'multipart') — Lambda/API Gateway can't proxy a multi-GB body, so the browser PUTs
 * each part straight to S3 against its own presigned URL, then calls .../complete.
 */
app.post('/platform/tenants/:slug/tutorial-upload', async (c) => {
  const slug = c.req.param('slug');
  const config = await repo.getTenantConfig(slug);
  if (!config) throw new HttpError(404, 'tenant not found');
  const body = await c.req
    .json<{ kind?: string; contentType?: string; sizeBytes?: number; fileName?: string }>()
    .catch(
      () => ({}) as { kind?: string; contentType?: string; sizeBytes?: number; fileName?: string },
    );
  const kind = body.kind;
  if (kind !== 'video' && kind !== 'poster')
    throw new HttpError(400, 'kind must be "video" or "poster"');
  const rules = TUTORIAL_UPLOAD_KINDS[kind];
  const contentType = body.contentType;
  const ext = contentType ? rules.types[contentType] : undefined;
  if (!contentType || !ext)
    throw new HttpError(400, `contentType must be ${Object.keys(rules.types).join(', ')}`);
  const sizeBytes = body.sizeBytes;
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes <= 0)
    throw new HttpError(400, 'sizeBytes must be a positive number');
  if (sizeBytes > rules.maxBytes)
    throw new HttpError(
      400,
      `${kind} exceeds the ${Math.round(rules.maxBytes / (1024 * 1024))} MB limit`,
    );
  if (!TUTORIALS_BUCKET)
    throw new HttpError(
      501,
      'asset upload requires the cloud assets bucket (unavailable in offline dev)',
    );
  const objectKey = tutorialObjectKey(slug, kind, ext, body.fileName);
  const publicUrl = `${TUTORIALS_BASE_URL}/${objectKey}`;

  if (kind === 'poster' || sizeBytes <= MULTIPART_THRESHOLD) {
    // A single-POST video only ever gets here at or under MULTIPART_THRESHOLD (the
    // branch above routes anything bigger to multipart), so cap the grant there rather
    // than at rules.maxBytes (2 GiB) — poster's maxBytes is already well under the
    // threshold, so it's unaffected.
    const maxPostBytes =
      kind === 'video' ? Math.min(rules.maxBytes, MULTIPART_THRESHOLD) : rules.maxBytes;
    const post = await createPresignedPost(s3, {
      Bucket: TUTORIALS_BUCKET,
      Key: objectKey,
      Conditions: [
        ['content-length-range', 0, maxPostBytes],
        ['eq', '$Content-Type', contentType],
        ['eq', '$Cache-Control', TUTORIAL_CACHE_CONTROL],
      ],
      Fields: { 'Content-Type': contentType, 'Cache-Control': TUTORIAL_CACHE_CONTROL },
      Expires: UPLOAD_URL_MAX_SECONDS,
    });
    return c.json({ mode: 'post', url: post.url, fields: post.fields, objectKey, publicUrl });
  }

  // Each presigned UploadPart URL below accepts up to S3's own 5 GiB per-part cap — S3
  // has no equivalent of content-length-range for multipart, so nothing server-side
  // enforces the 2 GiB video total across parts. That's the browser's job (it slices
  // the file into MULTIPART_PART_SIZE chunks itself); a client that ignored it and PUT
  // an oversized part would sail through. Acceptable here because this route is
  // operator-only, unlike public-facing presigned-POST uploads.
  const { UploadId } = await s3.send(
    new CreateMultipartUploadCommand({
      Bucket: TUTORIALS_BUCKET,
      Key: objectKey,
      ContentType: contentType,
      CacheControl: TUTORIAL_CACHE_CONTROL,
    }),
  );
  const partCount = Math.ceil(sizeBytes / MULTIPART_PART_SIZE);
  const partUrls = await Promise.all(
    Array.from({ length: partCount }, (_, i) => {
      const partNumber = i + 1;
      return getSignedUrl(
        s3,
        new UploadPartCommand({
          Bucket: TUTORIALS_BUCKET,
          Key: objectKey,
          UploadId,
          PartNumber: partNumber,
        }),
        { expiresIn: TUTORIAL_PART_URL_SECONDS },
      ).then((url) => ({ partNumber, url }));
    }),
  );
  return c.json({
    mode: 'multipart',
    uploadId: UploadId,
    objectKey,
    publicUrl,
    partSizeBytes: MULTIPART_PART_SIZE,
    partUrls,
  });
});

/**
 * POST /platform/tenants/:slug/tutorial-upload/complete — finish a multipart tutorial
 * upload once every part has been PUT (the browser collects each part's ETag response
 * header — hence the bucket CORS exposeHeaders: ['ETag']). objectKey must sit under
 * THIS tenant's tutorials/<slug>/ prefix — the same hard safety line as
 * cleanupOrphanTutorialAssets, here guarding against completing an upload into
 * another tenant's (or the shared default's) key space.
 */
app.post('/platform/tenants/:slug/tutorial-upload/complete', async (c) => {
  const slug = c.req.param('slug');
  const body = await c.req
    .json<{
      objectKey?: string;
      uploadId?: string;
      parts?: { partNumber?: number; etag?: string }[];
    }>()
    .catch(
      () =>
        ({}) as {
          objectKey?: string;
          uploadId?: string;
          parts?: { partNumber?: number; etag?: string }[];
        },
    );
  const objectKey = body.objectKey ?? '';
  if (!objectKey.startsWith(`tutorials/${slug}/`))
    throw new HttpError(400, 'objectKey does not belong to this tenant');
  // S3 keys are literal (a real ".." segment), but the derived publicUrl is a browser
  // URL that WOULD normalize "tutorials/<slug>/../<file>" up into the shared-default
  // namespace one level above — reject before that can happen.
  if (objectKey.includes('..'))
    throw new HttpError(400, 'objectKey does not belong to this tenant');
  if (!body.uploadId) throw new HttpError(400, 'uploadId required');
  if (!TUTORIALS_BUCKET)
    throw new HttpError(
      501,
      'asset upload requires the cloud assets bucket (unavailable in offline dev)',
    );
  const parts = [...(body.parts ?? [])].sort((a, b) => (a.partNumber ?? 0) - (b.partNumber ?? 0));
  if (parts.length === 0) throw new HttpError(400, 'parts required');
  await s3.send(
    new CompleteMultipartUploadCommand({
      Bucket: TUTORIALS_BUCKET,
      Key: objectKey,
      UploadId: body.uploadId,
      MultipartUpload: { Parts: parts.map((p) => ({ ETag: p.etag, PartNumber: p.partNumber })) },
    }),
  );
  // The tenant's settings gain an uploadable video (the key itself is not recorded).
  auditTarget({ type: 'tenant-config', id: slug, op: 'upload' });
  auditSet({ counts: { parts: parts.length } });
  return c.json({ publicUrl: `${TUTORIALS_BASE_URL}/${objectKey}` });
});

/**
 * POST /platform/tenants/:slug/tutorial-upload/abort — cancel a multipart tutorial
 * upload (the operator navigated away, or a part failed). Same prefix guard as
 * .../complete. Idempotent: an already-gone upload (NoSuchUpload — e.g. the 3-day
 * lifecycle rule beat this call to it) is swallowed, not surfaced as an error.
 */
app.post('/platform/tenants/:slug/tutorial-upload/abort', async (c) => {
  const slug = c.req.param('slug');
  const body = await c.req
    .json<{ objectKey?: string; uploadId?: string }>()
    .catch(() => ({}) as { objectKey?: string; uploadId?: string });
  const objectKey = body.objectKey ?? '';
  if (!objectKey.startsWith(`tutorials/${slug}/`))
    throw new HttpError(400, 'objectKey does not belong to this tenant');
  // Same ".." guard as .../complete — see the comment there.
  if (objectKey.includes('..'))
    throw new HttpError(400, 'objectKey does not belong to this tenant');
  if (!body.uploadId) throw new HttpError(400, 'uploadId required');
  if (!TUTORIALS_BUCKET)
    throw new HttpError(
      501,
      'asset upload requires the cloud assets bucket (unavailable in offline dev)',
    );
  try {
    await s3.send(
      new AbortMultipartUploadCommand({
        Bucket: TUTORIALS_BUCKET,
        Key: objectKey,
        UploadId: body.uploadId,
      }),
    );
  } catch (err) {
    if ((err as { name?: string }).name !== 'NoSuchUpload') throw err;
  }
  return c.json({ ok: true });
});

// ─────────────── Operator Scouting (ADR 0025): files, settings, derived source ───────────────

/** Per-file cap for a scouting CSV — the dev:local sink's own limit, so both paths agree. */
const SCOUT_FILE_MAX_BYTES = 12 * 1024 * 1024; // 12 MB (under SIGNED_IN_UPLOAD_MAX_BYTES)
const SCOUT_FILE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SCOUT_FILE_NAME_MAX = 200;

/**
 * The gate every scouting route passes (after the `/platform/*` operator guard): the client
 * must exist (404) and have the `scouting` flag on (403, default off).
 */
async function scoutingTenant(c: Context<HonoEnv>): Promise<{ slug: string; cfg: TenantConfig }> {
  const slug = c.req.param('slug') ?? '';
  const cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  Sentry.setTag('tenant', slug);
  if (!hasFeature(cfg, 'scouting', false))
    throw new HttpError(403, 'scouting not enabled for this client', {
      code: 'scouting_disabled',
      message: 'scouting not enabled for this client',
    });
  return { slug, cfg };
}

/**
 * A committed scouting CSV's object key — S3, or the dev:local sink's `local/` twin
 * (doc-intake's rule). Only a commit ever writes here; browsers upload to the pending key.
 */
const scoutObjectKey = (slug: string, kind: ScoutFileKind, fileId: string) =>
  `${isLocalUploadsMode() ? 'local/' : ''}${slug}/scouting/${kind}/${fileId}.csv`;

/**
 * Where a presigned PUT lands before its commit: `scouting-pending/<slug>/<kind>/<fileId>.csv`.
 * Top-level, so ONE bucket lifecycle rule (sst.config.ts) expires every tenant's uncommitted
 * uploads after a day; the commit copies the bytes it hashed to the final key. The presigned
 * URL can only ever overwrite a pending object, never a committed one.
 */
const scoutPendingKey = (slug: string, kind: ScoutFileKind, fileId: string) =>
  `${isLocalUploadsMode() ? 'local/' : ''}${repo.scoutPendingPrefix(slug)}${kind}/${fileId}.csv`;

const isScoutKind = (v: unknown): v is ScoutFileKind =>
  typeof v === 'string' && (SCOUT_FILE_KINDS as readonly string[]).includes(v);

function scoutFileName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim() : '';
  if (!name || !/\.csv$/i.test(name)) throw new HttpError(400, 'file name must end in .csv');
  if (name.length > SCOUT_FILE_NAME_MAX)
    throw new HttpError(400, `file name must be ${SCOUT_FILE_NAME_MAX} characters or fewer`);
  return name;
}

/**
 * The stored bytes of an uploaded scouting CSV (with its S3 ETag), or null when there is no
 * object. Any other failure (permissions, a bad disk) throws.
 */
async function readScoutObject(
  objectKey: string,
): Promise<{ bytes: Buffer; etag?: string } | null> {
  if (objectKey.startsWith('local/')) {
    if (!isLocalUploadsMode()) return null;
    try {
      return { bytes: await readFile(localUploadPathForKey(objectKey)) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    }
  }
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: UPLOADS_BUCKET, Key: objectKey }));
    if (!res.Body) return null;
    return { bytes: Buffer.from(await res.Body.transformToByteArray()), etag: res.ETag };
  } catch (err) {
    const name = (err as { name?: string })?.name;
    if (name === 'NotFound' || name === 'NoSuchKey') return null;
    throw err;
  }
}

/**
 * Copy the pending object to its final key. S3: CopyObject pinned to the ETag of the bytes
 * the commit hashed (CopySourceIfMatch), so a re-PUT through the still-live presigned URL
 * between the read and the copy fails the copy instead of storing bytes nobody hashed.
 * Local: the bytes already read are written (the sink has no copy).
 */
async function promoteScoutObject(
  pendingKey: string,
  finalKey: string,
  read: { bytes: Buffer; etag?: string },
): Promise<void> {
  if (finalKey.startsWith('local/')) {
    const target = localUploadPathForKey(finalKey);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, read.bytes);
    return;
  }
  await s3.send(
    new CopyObjectCommand({
      Bucket: UPLOADS_BUCKET,
      Key: finalKey,
      CopySource: `${UPLOADS_BUCKET}/${pendingKey}`,
      ...(read.etag ? { CopySourceIfMatch: read.etag } : {}),
      ContentType: 'text/csv',
      MetadataDirective: 'REPLACE',
    }),
  );
}

/** A short-lived download URL for a stored scouting CSV (local: the unauthenticated sink GET). */
async function scoutFileUrl(c: Context<HonoEnv>, objectKey: string): Promise<string> {
  if (objectKey.startsWith('local/'))
    return `${new URL(c.req.url).origin}/local-uploads/${objectKey}?ct=${encodeURIComponent('text/csv')}`;
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: UPLOADS_BUCKET,
      Key: objectKey,
      ResponseContentType: 'text/csv',
    }),
    { expiresIn: 300 },
  );
}

const SCOUT_FILE_SIZE_MESSAGE = `a file must be non-empty and ${SCOUT_FILE_MAX_BYTES / (1024 * 1024)} MB or smaller`;

/**
 * How long a scouting presigned PUT stays valid. Short, because the URL is still usable after
 * its file is saved: a reuse would leave a stray object under the pending prefix. S3 checks the
 * expiry when a request starts, so a slow upload that starts in time still completes; the
 * browser PUTs straight after the presign, and a retry presigns again.
 */

/**
 * POST …/scouting/files/presign — a 120 s presigned PUT for one CSV, to the pending key
 * (nothing is stored yet). The declared `bytes` is signed into the URL as Content-Length, so
 * S3 refuses a body of any other size.
 */
app.post('/platform/tenants/:slug/scouting/files/presign', async (c) => {
  const { slug } = await scoutingTenant(c);
  const body = (await c.req.json().catch(() => ({}))) as Partial<ScoutPresignRequest>;
  if (!isScoutKind(body.kind))
    throw new HttpError(400, `kind must be one of ${SCOUT_FILE_KINDS.join(', ')}`);
  scoutFileName(body.name);
  if (
    typeof body.bytes !== 'number' ||
    !Number.isInteger(body.bytes) ||
    !Number.isFinite(body.bytes) ||
    body.bytes <= 0
  )
    throw new HttpError(400, 'the file is empty');
  if (body.bytes > SCOUT_FILE_MAX_BYTES)
    throw new HttpError(
      400,
      `a file must be ${SCOUT_FILE_MAX_BYTES / (1024 * 1024)} MB or smaller`,
    );
  const fileId = randomBytes(18).toString('base64url');
  const objectKey = scoutPendingKey(slug, body.kind, fileId);
  const uploadUrl = isLocalUploadsMode()
    ? `${new URL(c.req.url).origin}/local-uploads/${objectKey}`
    : await getSignedUrl(
        s3,
        new PutObjectCommand({
          Bucket: UPLOADS_BUCKET,
          Key: objectKey,
          ContentType: 'text/csv',
          ContentLength: body.bytes,
        }),
        { expiresIn: SCOUT_PRESIGN_SECONDS },
      );
  const res: ScoutPresignResponse = { fileId, uploadUrl };
  return c.json(res);
});

/**
 * POST …/scouting/files — commit an uploaded CSV to the manifest. The pending object must
 * exist; its size (HEAD, before anything is read) and sha256 come from the stored bytes
 * (anything the browser claims is ignored). Then: copy to the final key → one transaction
 * writes the manifest row and claims the sha256 → drop the pending object. A crash part-way
 * leaves at most a pending object (expires within a day) or a final object whose manifest
 * write failed (removed here on a thrown error unless a manifest row for the fileId exists;
 * tenant erasure purges the prefix). A thrown transaction keeps the pending object, so the
 * commit can be retried; if the row landed anyway with the same bytes, the stored file is
 * answered. The same
 * content already in this client's manifest is a 409 `duplicate` and the new copy is removed.
 * Re-committing a stored fileId answers the stored file.
 */
app.post('/platform/tenants/:slug/scouting/files', async (c) => {
  const { slug } = await scoutingTenant(c);
  const body = (await c.req.json().catch(() => ({}))) as Partial<ScoutCommitRequest>;
  if (typeof body.fileId !== 'string' || !SCOUT_FILE_ID_RE.test(body.fileId))
    throw new HttpError(400, 'fileId is missing or malformed');
  if (!isScoutKind(body.kind))
    throw new HttpError(400, `kind must be one of ${SCOUT_FILE_KINDS.join(', ')}`);
  const name = scoutFileName(body.name);
  let summary: ScoutFileSummary;
  try {
    summary = parseScoutFileSummary(body.summary);
  } catch (err) {
    if (err instanceof ScoutValidationError) throw new HttpError(400, err.message);
    throw err;
  }
  const { fileId, kind } = body;
  const existing = await repo.getScoutFile(slug, kind, fileId);
  if (existing) return c.json(toScoutFile(existing));
  const pendingKey = scoutPendingKey(slug, kind, fileId);
  const objectKey = scoutObjectKey(slug, kind, fileId);
  const noUpload = async () => {
    // A concurrent commit of this fileId may have just promoted (and removed) the pending
    // object: answer its stored file rather than a 400.
    const stored = await repo.getScoutFile(slug, kind, fileId);
    if (stored) return c.json(toScoutFile(stored));
    throw new HttpError(400, 'no uploaded file for this fileId — upload it first');
  };
  // Size first, from the object's metadata: an oversized object is never read into memory.
  const head = await headUploadedObject(pendingKey);
  if (!head) return noUpload();
  if (head.size <= 0 || head.size > SCOUT_FILE_MAX_BYTES) {
    await deleteUploadedObject(pendingKey, 'scouting');
    throw new HttpError(400, SCOUT_FILE_SIZE_MESSAGE);
  }
  const read = await readScoutObject(pendingKey);
  if (!read) return noUpload();
  // Re-checked on the bytes read: the presigned URL can replace the object after the HEAD.
  if (read.bytes.length === 0 || read.bytes.length > SCOUT_FILE_MAX_BYTES) {
    await deleteUploadedObject(pendingKey, 'scouting');
    throw new HttpError(400, SCOUT_FILE_SIZE_MESSAGE);
  }
  const sha256 = createHash('sha256').update(read.bytes).digest('hex');
  try {
    await promoteScoutObject(pendingKey, objectKey, read);
  } catch (err) {
    const name = (err as { name?: string })?.name;
    // The pending object vanished: a concurrent commit of this fileId promoted it.
    if (name === 'NoSuchKey') return noUpload();
    if (name === 'PreconditionFailed')
      throw new HttpError(409, 'the upload changed while it was being saved — upload it again', {
        code: 'upload_changed',
        message: 'the upload changed while it was being saved — upload it again',
      });
    throw err;
  }
  const file: StoredScoutFile = {
    fileId,
    kind,
    name,
    bytes: read.bytes.length,
    sha256,
    summary,
    uploadedAt: now(),
    uploadedBy: c.get('auth')?.email ?? 'operator',
    objectKey,
  };
  // One transaction writes the manifest row and claims the sha256 (repo.commitScoutFile): the
  // duplicate check costs the same at 3 files as at 3,000, and two concurrent commits of the
  // same bytes cannot both land.
  let committed: repo.ScoutFileCommit;
  try {
    committed = await repo.commitScoutFile(slug, file);
  } catch (err) {
    // The pending object stays, so the commit can be retried (it expires within a day). The
    // transaction may still have landed (ours server-side, or a concurrent commit of this
    // fileId): the final object is removed only when no manifest row names it.
    let stored: StoredScoutFile | null;
    try {
      stored = await repo.getScoutFile(slug, kind, fileId);
    } catch (readErr) {
      // Unknown: keep the object rather than risk a manifest row without its bytes.
      console.warn(
        'scouting: manifest re-read after a failed commit failed',
        (readErr as Error)?.name,
      );
      throw err;
    }
    if (!stored) {
      await deleteUploadedObject(objectKey, 'scouting');
      throw err;
    }
    if (stored.sha256 !== sha256) throw err;
    await deleteUploadedObject(pendingKey, 'scouting');
    return c.json(toScoutFile(stored));
  }
  // The pending copy has served its purpose; left behind, it expires within a day. This is
  // best effort, and so is everything after it: the presigned URL stays valid until it expires
  // (SCOUT_PRESIGN_SECONDS), so a PUT that reuses it recreates the pending object and nothing
  // here can stop that. The bucket's 1-day lifecycle rule on `scouting-pending/` (sst.config.ts)
  // is the backstop for such strays, on success and on `exists` alike.
  await deleteUploadedObject(pendingKey, 'scouting');
  if (!committed.ok && committed.reason === 'duplicate') {
    await deleteUploadedObject(objectKey, 'scouting');
    const dup = committed.existing;
    throw new HttpError(409, `this file is already uploaded as "${dup.name}"`, {
      code: 'duplicate',
      existing: { fileId: dup.fileId, name: dup.name },
    });
  }
  if (!committed.ok) {
    // `exists`: a concurrent commit of this fileId landed first (same final key — keep it).
    const stored = await repo.getScoutFile(slug, kind, fileId);
    if (stored) return c.json(toScoutFile(stored));
    // …and the row is already gone again (deleted in between). Nothing of ours was stored.
    await deleteUploadedObject(objectKey, 'scouting');
    throw new HttpError(409, 'the file changed at the same time — reload and try again', {
      code: 'commit_conflict',
      message: 'the file changed at the same time — reload and try again',
    });
  }
  auditTarget({
    type: 'scouting-file',
    id: fileId,
    label: name,
    op: 'create',
    changes: scoutFileChanges(null, file),
  });
  return c.json(toScoutFile(file), 201);
});

/** GET …/scouting/files — the manifest with a 300 s download URL per file. */
app.get('/platform/tenants/:slug/scouting/files', async (c) => {
  const { slug } = await scoutingTenant(c);
  const stored = (await repo.listScoutFiles(slug)).sort((a, b) =>
    a.uploadedAt.localeCompare(b.uploadedAt),
  );
  const files: ScoutFileWithUrl[] = await Promise.all(
    stored.map(async (f) => ({ ...toScoutFile(f), url: await scoutFileUrl(c, f.objectKey) })),
  );
  return c.json({ files });
});

/**
 * DELETE …/scouting/files/:fileId — the stored object, then its manifest row. The object goes
 * first and must go: if storage refuses, the row stays (so the file is still listed and the
 * delete can be retried) and the answer is a 503 `storage_unavailable`.
 */
app.delete('/platform/tenants/:slug/scouting/files/:fileId', async (c) => {
  const { slug } = await scoutingTenant(c);
  const fileId = c.req.param('fileId');
  const file = await repo.findScoutFile(slug, fileId);
  if (!file) throw new HttpError(404, 'file not found');
  // Only ever delete under this client's own prefix (the row is server-written; belt and braces).
  const ownKey = [`${slug}/`, `local/${slug}/`].some(
    (p) => file.objectKey === `${p}scouting/${file.kind}/${file.fileId}.csv`,
  );
  if (ownKey) {
    try {
      await deleteUploadedObjectOrThrow(file.objectKey);
    } catch (err) {
      console.error('scouting: stored file delete failed', {
        tenant: slug,
        fileId: file.fileId,
        name: (err as Error)?.name,
        message: (err as Error)?.message,
      });
      throw new HttpError(503, 'the file could not be deleted right now — try again', {
        code: 'storage_unavailable',
        message: 'the file could not be deleted right now — try again',
      });
    }
  }
  await repo.deleteScoutFile(slug, file);
  auditTarget({
    type: 'scouting-file',
    id: file.fileId,
    label: file.name,
    op: 'delete',
    changes: scoutFileChanges(file, null),
  });
  return c.json({ ok: true });
});

/** GET …/scouting/settings — the settings and their `version` (send it back as `ifVersion`). */
app.get('/platform/tenants/:slug/scouting/settings', async (c) => {
  const { slug } = await scoutingTenant(c);
  const { settings, version } = await repo.getScoutSettingsVersioned(slug);
  const res: ScoutSettingsResponse = { ...settings, version };
  return c.json(res);
});

const SETTINGS_CONFLICT_MESSAGE =
  'the settings were changed by someone else — reload them and make your change again';

/**
 * PUT …/scouting/settings — replace the settings. With `ifVersion` (the `version` a GET
 * answered) the write lands only while the stored settings are still at that version, else a
 * 409 `settings_conflict`; without it the last writer wins (older clients). Answers the stored
 * settings and their new `version`. A save equal to what is stored (sameScoutSettings) writes
 * and audits nothing and answers the stored settings and current `version` — also when
 * `ifVersion` is stale, as there is nothing to conflict over.
 */
app.put('/platform/tenants/:slug/scouting/settings', async (c) => {
  const { slug, cfg } = await scoutingTenant(c);
  const body: unknown = await c.req.json().catch(() => null);
  let settings: ScoutSettings;
  try {
    settings = parseScoutSettings(body);
  } catch (err) {
    if (err instanceof ScoutValidationError) throw new HttpError(400, err.message);
    throw err;
  }
  const rawIfVersion = (body as { ifVersion?: unknown } | null)?.ifVersion;
  if (
    rawIfVersion !== undefined &&
    (typeof rawIfVersion !== 'number' || !Number.isInteger(rawIfVersion) || rawIfVersion < 0)
  )
    throw new HttpError(400, 'ifVersion must be a whole number of 0 or more');
  const ifVersion = rawIfVersion as number | undefined;
  const conflict = () =>
    new HttpError(409, SETTINGS_CONFLICT_MESSAGE, {
      code: 'settings_conflict',
      message: SETTINGS_CONFLICT_MESSAGE,
    });
  // Without ifVersion a write that loses a race re-reads and writes again (last writer wins,
  // but the audit diff is always against the row actually replaced).
  for (let attempt = 0; ; attempt++) {
    const { settings: previous, version } = await repo.getScoutSettingsVersioned(slug);
    if (sameScoutSettings(previous, settings)) {
      auditNoChange();
      const res: ScoutSettingsResponse = { ...previous, version };
      return c.json(res);
    }
    if (ifVersion !== undefined && ifVersion !== version) throw conflict();
    const stored = await repo.putScoutSettings(
      slug,
      settings,
      c.get('auth')?.email ?? 'operator',
      version,
    );
    if (stored === null) {
      if (ifVersion !== undefined || attempt >= 2) throw conflict();
      continue;
    }
    auditTarget({
      type: 'scouting-settings',
      id: slug,
      label: cfg.branding?.name,
      op: 'update',
      changes: scoutSettingsChanges(previous, settings),
    });
    const res: ScoutSettingsResponse = { ...settings, version: stored };
    return c.json(res);
  }
});

/** GET …/scouting/lists — every entry of the client's shared watchlist, shortlist and tracking. */
app.get('/platform/tenants/:slug/scouting/lists', async (c) => {
  const { slug } = await scoutingTenant(c);
  const stored = (await repo.listScoutListEntries(slug)).sort(
    (a, b) => a.list.localeCompare(b.list) || a.at.localeCompare(b.at),
  );
  const res: ScoutLists = { entries: stored.map(toScoutListEntry) };
  return c.json(res);
});

const LIST_CONFLICT_MESSAGE = 'The list changed at the same time — reload and try again.';

/**
 * POST …/scouting/lists/:list — one change to one shared list: add a key (or set a tracking
 * entry's status) or remove one. One item per entry, so two operators adding at once never
 * overwrite each other. Add answers the stored entry; remove answers `{ removed: key }` and is
 * idempotent. A list holds at most SCOUT_LIST_MAX_ENTRIES (409 `list_full`): each list keeps a
 * count row updated in the same transaction as the entry, so the cap holds under concurrency
 * and an add costs the same at any list size. An add that loses two races in a row is a 409
 * `list_conflict` (reload and retry).
 */
app.post('/platform/tenants/:slug/scouting/lists/:list', async (c) => {
  const { slug } = await scoutingTenant(c);
  const list = c.req.param('list');
  if (!isScoutListName(list))
    throw new HttpError(400, `list must be one of ${SCOUT_LIST_NAMES.join(', ')}`);
  const body: unknown = await c.req.json().catch(() => null);
  let change: ScoutListChange;
  try {
    change = parseScoutListChange(list, body);
  } catch (err) {
    if (err instanceof ScoutValidationError) throw new HttpError(400, err.message);
    throw err;
  }
  const auditId = `${list}:${change.key}`;
  if (change.op === 'remove') {
    const removed = await repo.deleteScoutListEntry(slug, list, change.key);
    if (removed)
      auditTarget({
        type: 'scouting-list',
        id: auditId,
        label: change.key,
        op: 'delete',
        changes: scoutListChanges(removed, null),
      });
    return c.json({ removed: change.key });
  }
  const entry: ScoutListEntry = {
    list,
    key: change.key,
    ...(change.status ? { status: change.status } : {}),
    at: now(),
    by: c.get('auth')?.email ?? 'operator',
  };
  // Two rounds at most: a concurrent add or remove of the same key can move it between the read
  // and the write once; the second round sees where it landed. Losing both rounds is a 409
  // `list_conflict` (nothing of ours was written, so nothing is audited).
  let replaced: ScoutListEntry | null = null;
  let added = false;
  for (let round = 0; round < 2 && !replaced && !added; round++) {
    const existing = await repo.getScoutListEntry(slug, list, change.key);
    // Already there with the same status: nothing changes (no new `at`/`by`, no audit target).
    if (existing && existing.status === change.status) return c.json(toScoutListEntry(existing));
    if (existing) {
      replaced = await repo.replaceScoutListEntry(slug, entry);
      continue;
    }
    const outcome = await repo.addScoutListEntry(slug, entry, SCOUT_LIST_MAX_ENTRIES);
    if (outcome === 'full')
      throw new HttpError(409, `this list is full (${SCOUT_LIST_MAX_ENTRIES} entries)`, {
        code: 'list_full',
        message: `this list is full (${SCOUT_LIST_MAX_ENTRIES} entries)`,
      });
    added = outcome === 'added';
  }
  if (!replaced && !added)
    throw new HttpError(409, LIST_CONFLICT_MESSAGE, {
      code: 'list_conflict',
      message: LIST_CONFLICT_MESSAGE,
    });
  auditTarget({
    type: 'scouting-list',
    id: auditId,
    label: change.key,
    op: replaced ? 'update' : 'create',
    changes: scoutListChanges(replaced, entry),
  });
  return c.json(toScoutListEntry(entry), replaced ? 200 : 201);
});

/**
 * DynamoDB page size for the scorecards part. The Query filters on `available`, and DynamoDB
 * applies Limit BEFORE the filter, so a small Limit means many round trips on a tenant with
 * many unavailable cards; cards are a few KB, so 250 read items (≤ 1 MB, DynamoDB's own page
 * cap) is a single round trip for most budgets. The byte budget still decides the page.
 */
const SCOUT_SCORECARD_QUERY_LIMIT = 250;

/**
 * GET …/scouting/source?part=&cursor= — one client's own platform data, projected through
 * allowlists (scouting-source.ts) and paged by serialized size. Scorecards page through
 * DynamoDB: the cursor carries the sk of the last row handled (sent or filtered out), and the
 * next request resumes strictly after it, so a DynamoDB page cut short by the byte budget is
 * re-read only from the first card not sent. Every other part is built in memory and
 * offset-paged.
 */
app.get('/platform/tenants/:slug/scouting/source', async (c) => {
  const { slug, cfg } = await scoutingTenant(c);
  const part = c.req.query('part') as SourcePart | undefined;
  if (!part || !SOURCE_PARTS.includes(part))
    throw new HttpError(400, `part must be one of ${SOURCE_PARTS.join(', ')}`);
  const rawCursor = c.req.query('cursor');
  const cursor = rawCursor ? decodeSourceCursor(rawCursor, part) : null;
  if (rawCursor && !cursor) throw new HttpError(400, 'invalid cursor');

  switch (part) {
    case 'client':
      return c.json(pageInMemory(part, [toSourceClient(slug, cfg)], cursor));
    // Every read below is projected to the fields its projection uses (repo listScout*).
    case 'clubs':
      return c.json(
        pageInMemory(part, (await repo.listScoutClubs(slug)).map(toSourceClub), cursor),
      );
    case 'fixtures': {
      const [series, results, clubs, runLeagueKeys] = await Promise.all([
        repo.listScoutSeries(slug),
        repo.listScoutFixtureResults(slug),
        repo.listScoutClubs(slug),
        repo.listScoutSeasonRunLeagueKeys(slug),
      ]);
      return c.json(
        pageInMemory(part, toSourceFixtures(series, results, clubs, runLeagueKeys, cfg), cursor),
      );
    }
    case 'register': {
      const [clubs, clearances] = await Promise.all([
        repo.listScoutClubs(slug),
        repo.listScoutClearances(slug),
      ]);
      const openOutbound = openOutboundClearances(clearances);
      // One projected Query per club partition, a bounded number in flight.
      const rosters = await repo.listScoutRegisterRows(
        slug,
        clubs.map((club) => club.id),
      );
      const entries: SourceRegisterEntry[] = clubs.flatMap((club, i) =>
        toSourceRegister(club, rosters[i], openOutbound),
      );
      return c.json(pageInMemory(part, entries, cursor));
    }
    case 'clearances':
      return c.json(
        pageInMemory(part, (await repo.listScoutClearances(slug)).map(toSourceClearance), cursor),
      );
    case 'scorecards': {
      const budget = sourcePageBytes();
      // Each card is serialised once: the JSON measured against the budget is the JSON sent.
      const items: string[] = [];
      let used = 2;
      let next: string | undefined;
      // Resume strictly after the last scorecard row already handled (rebuilt under this
      // client's pk by the repo — a cursor can only name an sk).
      let afterSk = cursor?.sk;
      paging: for (;;) {
        const page = await repo.listFixtureScorecardsPage(
          slug,
          afterSk,
          SCOUT_SCORECARD_QUERY_LIMIT,
        );
        for (let i = 0; i < page.items.length; i++) {
          const card = toSourceScorecard(page.items[i]);
          if (!card) continue;
          const json = JSON.stringify(card);
          const size = Buffer.byteLength(json) + 1;
          if (items.length > 0 && used + size > budget) {
            // The row before this card is the last one handled (sent, or skipped as
            // unprojectable); at the head of a DynamoDB page it is that page's start key.
            const resumeSk = i > 0 ? page.skOf[i - 1] : afterSk;
            next = encodeSourceCursor({ p: part, ...(resumeSk ? { sk: resumeSk } : {}) });
            break paging;
          }
          used += size;
          items.push(json);
        }
        if (!page.nextSk) break;
        afterSk = page.nextSk;
      }
      // SourcePage<SourceScorecard>, assembled from the already-serialised cards.
      c.header('Content-Type', 'application/json; charset=UTF-8');
      return c.body(
        `{"part":"scorecards","items":[${items.join(',')}]${next ? `,"next":${JSON.stringify(next)}` : ''}}`,
      );
    }
  }
});

/** One row of the bulk doc-intake presign request. */
interface DocIntakePresignItem {
  clubId: string;
  docKey: string;
  contentType: string;
  size: number;
}
/** Max rows accepted per doc-intake presign/commit call — the review UI batches in
 *  pages well under this; it exists as a backstop against a runaway request. */
const DOC_INTAKE_MAX_ITEMS = 100;

/**
 * POST /platform/tenants/:slug/doc-intake/presign — mint presigned PUTs for a batch
 * of operator-selected files, one per {clubId, docKey}. Mirrors the tenant-side
 * POST /clubs/:id/docs/:key/upload-url objectKey convention EXACTLY
 * (`${tenant}/${clubId}/${docKey}-${uuid}.${ext}`) so the resulting keys keep working
 * with assertOwnObjectKey, view-url, replace-delete and the erasure helpers.
 *
 * Errors are POSITIONAL (one result per input item, `{ok:false,error}` for a bad
 * row) rather than a whole-batch 400 — the review UI has already screened obvious
 * mistakes client-side, so a residual bad row (e.g. a club deleted mid-review)
 * should not block the other 99 rows in the same drag-drop.
 */
app.post('/platform/tenants/:slug/doc-intake/presign', async (c) => {
  const slug = c.req.param('slug');
  const cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const body = await c.req
    .json<{ items?: DocIntakePresignItem[] }>()
    .catch(() => ({}) as { items?: DocIntakePresignItem[] });
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length > DOC_INTAKE_MAX_ITEMS) {
    throw new HttpError(400, `no more than ${DOC_INTAKE_MAX_ITEMS} items per request`);
  }
  // Resolved ONCE for the whole batch — every item is checked against the same
  // club set + catalogue snapshot, not a fresh read per row (this can be a
  // 100-row batch).
  const clubIds = new Set((await repo.listClubs(slug)).map((cl) => cl.id));
  const catalogue = activeRequiredDocs(cfg);
  const results = await Promise.all(
    items.map(async (item) => {
      if (!item?.clubId || !clubIds.has(item.clubId)) {
        return { ok: false as const, error: `unknown club: ${item?.clubId ?? ''}` };
      }
      // Active, non-form entries only — same gate as requireUploadableDoc, but
      // against the ALREADY-RESOLVED catalogue (not a per-item repo round-trip).
      const docDef = catalogue.find((d) => d.key === item.docKey);
      if (!docDef || docDef.kind === 'form') {
        return { ok: false as const, error: `unknown document key: ${item.docKey}` };
      }
      const mimes = acceptedMimes(docDef);
      if (!item.contentType || !mimes[item.contentType]) {
        return { ok: false as const, error: 'file type not accepted for this document' };
      }
      if (typeof item.size !== 'number' || item.size <= 0 || item.size > MAX_DOC_BYTES) {
        return { ok: false as const, error: 'file must be non-empty and under 10 MB' };
      }
      // Local mode has no S3 bucket: mint a `local/` key (already trusted by
      // assertOwnObjectKey and the doc-intake commit prefix check) and point the
      // "presigned" PUT at this same server's own /local-uploads sink instead of S3.
      if (isLocalUploadsMode()) {
        const objectKey = `local/${slug}/${item.clubId}/${item.docKey}-${randomUUID()}.${mimes[item.contentType]}`;
        const uploadUrl = `${new URL(c.req.url).origin}/local-uploads/${objectKey}`;
        return { ok: true as const, uploadUrl, objectKey, contentType: item.contentType };
      }
      const objectKey = `${slug}/${item.clubId}/${item.docKey}-${randomUUID()}.${mimes[item.contentType]}`;
      // The declared size (checked above, under the 15 MB ceiling) is signed as the
      // Content-Length, so S3 refuses any other body (SIGNED_IN_UPLOAD_MAX_BYTES).
      const uploadUrl = await getSignedUrl(
        s3,
        new PutObjectCommand({
          Bucket: UPLOADS_BUCKET,
          Key: objectKey,
          ContentType: item.contentType,
          ContentLength: Math.min(item.size, SIGNED_IN_UPLOAD_MAX_BYTES),
        }),
        { expiresIn: UPLOAD_URL_MAX_SECONDS },
      );
      return { ok: true as const, uploadUrl, objectKey, contentType: item.contentType };
    }),
  );
  return c.json({ items: results });
});

/** One row of the bulk doc-intake commit request. */
interface DocIntakeCommitItem {
  clubId: string;
  docKey: string;
  objectKey: string;
  size: number;
  contentType?: string;
  /** Original filename the operator picked — audit trail only. NOT the dedupe key:
   *  that is `objectKey` (see buildDocIntakePatch), because two different files can
   *  legitimately share a name and byte length. */
  sourceName?: string;
}

/**
 * Validate every item destined for ONE club's patch before any mutation or S3 side
 * effect runs — a bad row later in the array must not leave an earlier row's
 * best-effort delete fired against a patch that's about to be thrown away.
 */
function validateDocIntakeItems(
  tenant: string,
  clubId: string,
  items: DocIntakeCommitItem[],
  catalogue: RequiredDoc[],
): void {
  const prefix = `${tenant}/${clubId}/`;
  for (const item of items) {
    // Reuses assertOwnObjectKey's exact prefix semantics (incl. the `local/` dev
    // sentinel) — this IS the security gate against an operator batch smuggling in
    // a foreign club's (or arbitrary bucket) key. Type-guarded first: a row missing
    // objectKey would otherwise throw a TypeError, which the per-club catch flattens
    // into "failed to save this club's documents" — losing the per-row precision the
    // rest of this route's error design is built on.
    if (typeof item.objectKey !== 'string' || !item.objectKey) {
      throw new HttpError(400, `objectKey required for document "${item.docKey}"`);
    }
    if (!item.objectKey.startsWith('local/') && !item.objectKey.startsWith(prefix)) {
      throw new HttpError(400, `objectKey does not belong to club ${clubId}`);
    }
    const docDef = catalogue.find((d) => d.key === item.docKey);
    if (!docDef || docDef.kind === 'form') {
      throw new HttpError(400, `unknown document key "${item.docKey}"`);
    }
    if (typeof item.size !== 'number' || item.size <= 0 || item.size > MAX_DOC_BYTES) {
      throw new HttpError(400, 'file must be non-empty and under 10 MB');
    }
    // Same accepted-type gate the presign routes and the rep record path apply. The
    // stored contentType is reflected straight back as ResponseContentType by view-url,
    // so an unvalidated one here would be the only way into that header.
    if (item.contentType !== undefined && !acceptedMimes(docDef)[item.contentType]) {
      throw new HttpError(400, `file type not accepted for document "${item.docKey}"`);
    }
  }
}

/**
 * Build the merged docs/docMeta patch for one club's batch of committed uploads.
 * Processes items in order so multiple rows targeting the same multiFile key
 * append correctly against each other's accumulated state. Single-file docs best-
 * effort delete the previous object exactly like PATCH /clubs/:id/docs/:key does
 * (skip `local/` keys, never fail the commit on a delete error).
 */
function buildDocIntakePatch(
  tenant: string,
  clubId: string,
  current: Club,
  items: DocIntakeCommitItem[],
  catalogue: RequiredDoc[],
  operatorEmail: string,
): {
  docs: Record<string, boolean>;
  docMeta: Record<string, unknown>;
  /**
   * Objects the committed patch orphans (replaced single-file uploads). Returned rather
   * than deleted here: this builder runs again on a version-conflict retry, and a delete
   * issued before the write is durable can leave a club's docMeta pointing at an object
   * that no longer exists — an unviewable compliance document with no record of why.
   * The caller deletes these only once applyClubPatch has landed.
   */
  supersededKeys: string[];
} {
  validateDocIntakeItems(tenant, clubId, items, catalogue);
  const docs = { ...current.docs };
  const docMeta = { ...(current.docMeta ?? {}) };
  const supersededKeys: string[] = [];
  for (const item of items) {
    const docDef = catalogue.find((d) => d.key === item.docKey)!; // validated above
    if (docDef.multiFile) {
      const { min, max } = multiFileLimits(docDef);
      const norm = safeguardingMeta(docMeta[item.docKey]);
      // Dedupe on objectKey — exact, and the only field that actually identifies a stored
      // file. sourceName+size looked equivalent but is not: two genuinely different files
      // that happen to share a name and byte length (very ordinary for scanned forms) would
      // collapse to one, silently discarding the second AND orphaning its already-uploaded
      // S3 object. The case this guards is a re-sent commit for the SAME upload, which
      // carries the same objectKey by construction.
      const dup = norm.files.some((f) => f.objectKey === item.objectKey);
      if (!dup && norm.files.length >= max) {
        throw new HttpError(400, `no more than ${max} stored files for document "${item.docKey}"`);
      }
      const files = dup
        ? norm.files
        : [
            ...norm.files,
            {
              objectKey: item.objectKey,
              size: item.size,
              contentType: item.contentType,
              uploadedAt: now(),
              uploadedBy: operatorEmail,
              sourceName: item.sourceName,
            },
          ];
      // Same completion rule as the append route: a course-booked/marked-compliant/
      // declared-unavailable club stays satisfied regardless of file count, and the
      // declaration itself rides through (norm as the extra).
      docs[item.docKey] =
        norm.markedCompliant ||
        norm.courseBooked ||
        unavailableDeclared(norm, docDef) ||
        files.length >= min;
      docMeta[item.docKey] = safeguardingValue(files, norm.markedCompliant, norm.at, norm);
    } else {
      const prev = docMeta[item.docKey] as { objectKey?: string } | undefined;
      const prevKey = prev?.objectKey;
      // Queue, never delete here — see supersededKeys on the return type.
      if (prevKey && prevKey !== item.objectKey && !prevKey.startsWith('local/')) {
        supersededKeys.push(prevKey);
      }
      docMeta[item.docKey] = {
        objectKey: item.objectKey,
        size: item.size,
        contentType: item.contentType,
        uploadedAt: now(),
        uploadedBy: operatorEmail,
        sourceName: item.sourceName,
      };
      docs[item.docKey] = true;
    }
  }
  return { docs, docMeta, supersededKeys };
}

/**
 * Read → build patch → ONE version-pinned applyClubPatch, retrying exactly once on a
 * version conflict (re-read + rebuild the patch off the fresh row) before giving up.
 * Shared by every operator batch-commit route (doc-intake here; roster/structure
 * intake in later waves) so the read-build-write-retry shape lives in exactly one
 * place. `buildPatch` runs once per attempt against the freshly-read club and returns
 * the raw patch (no `version` field — this attaches the current one itself); a caller
 * that needs data out of the winning attempt (doc-intake's supersededKeys) captures it
 * via closure, same as `buildPatch` itself captures its own inputs.
 */
async function commitClubWithRetry(
  tenant: string,
  clubId: string,
  operatorEmail: string,
  buildPatch: (current: Club) => Partial<Club>,
): Promise<Club> {
  let current = await repo.getClub(tenant, clubId);
  if (!current) throw new HttpError(404, `club not found: ${clubId}`);
  for (let attempt = 0; attempt < 2; attempt++) {
    const patch = buildPatch(current);
    try {
      return await applyClubPatch(
        tenant,
        clubId,
        { ...patch, version: current.version },
        operatorEmail,
      );
    } catch (err) {
      if (err instanceof HttpError && err.status === 409 && attempt === 0) {
        current = await repo.getClub(tenant, clubId);
        if (!current) throw new HttpError(404, `club not found: ${clubId}`);
        continue;
      }
      throw err;
    }
  }
  // Unreachable (the loop always returns or throws), but keeps the function's
  // return type honest for TypeScript.
  throw new HttpError(409, 'club changed; refetch');
}

/**
 * Commit one club's doc-intake batch via commitClubWithRetry. Never partial — either
 * the whole club's batch lands in one write, or none of it does.
 */
async function commitClubDocIntake(
  tenant: string,
  clubId: string,
  items: DocIntakeCommitItem[],
  catalogue: RequiredDoc[],
  operatorEmail: string,
): Promise<Club> {
  // buildDocIntakePatch's supersededKeys aren't part of the applyClubPatch payload —
  // captured here so the winning attempt's value survives past commitClubWithRetry's
  // return, for the delete pass below.
  let supersededKeys: string[] = [];
  // Audit trail: the club as the winning attempt read it (document fields masked but keys,
  // file names and uploader details never valued — audit-records.ts clubFieldMasked).
  let auditBefore: Record<string, unknown> = {};
  const updated = await commitClubWithRetry(tenant, clubId, operatorEmail, (current) => {
    const built = buildDocIntakePatch(tenant, clubId, current, items, catalogue, operatorEmail);
    supersededKeys = built.supersededKeys;
    if (currentAuditScope()) auditBefore = safeAudit(() => clubAuditView(current)) ?? {};
    return { docs: built.docs, docMeta: built.docMeta };
  });
  safeAudit(() =>
    auditTarget({
      type: 'club',
      id: clubId,
      label: updated.name,
      op: 'update',
      changes: clubChanges(null, updated, { beforeView: auditBefore }),
    }),
  );
  // Only now that the record is durable: drop the objects this commit replaced.
  // Deleting earlier would orphan a live docMeta pointer if the write then failed
  // (a retry that also fails leaves the club with an unviewable document). A failed
  // delete is recoverable bucket residue, so it must never fail the commit.
  for (const key of supersededKeys) {
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: UPLOADS_BUCKET, Key: key }));
    } catch (err) {
      console.warn(`doc-intake commit: failed to delete superseded object ${key}`, err);
    }
  }
  return updated;
}

/**
 * POST /platform/tenants/:slug/doc-intake/commit — record a batch of already-
 * uploaded files (minted via .../presign) against clubs' doc records. Grouped by
 * club and applied as ONE write per club (never one write per item) so a 100-row
 * batch touching 12 clubs costs 12 version-pinned writes, not 100. Per-club
 * atomicity with partial results: one club's batch failing (bad row, or two
 * failed version-conflict retries) must not stop the other clubs in the same
 * commit from landing.
 */
app.post('/platform/tenants/:slug/doc-intake/commit', async (c) => {
  const auth = c.get('auth')!;
  const slug = c.req.param('slug');
  const cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const body = await c.req
    .json<{ items?: DocIntakeCommitItem[] }>()
    .catch(() => ({}) as { items?: DocIntakeCommitItem[] });
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length > DOC_INTAKE_MAX_ITEMS) {
    throw new HttpError(400, `no more than ${DOC_INTAKE_MAX_ITEMS} items per request`);
  }
  const byClub = new Map<string, DocIntakeCommitItem[]>();
  for (const item of items) {
    if (!item?.clubId) throw new HttpError(400, 'every item requires a clubId');
    const list = byClub.get(item.clubId);
    if (list) list.push(item);
    else byClub.set(item.clubId, [item]);
  }
  const catalogue = activeRequiredDocs(cfg);
  const clubs = await Promise.all(
    [...byClub.entries()].map(async ([clubId, clubItems]) => {
      try {
        const updated = await commitClubDocIntake(slug, clubId, clubItems, catalogue, auth.email);
        return { clubId, ok: true as const, docs: updated.docs };
      } catch (err) {
        const error =
          err instanceof HttpError ? err.message : 'failed to save this club’s documents';
        return { clubId, ok: false as const, error };
      }
    }),
  );
  safeAudit(() =>
    auditSet({
      counts: {
        items: items.length,
        clubs: clubs.filter((x) => x.ok).length,
        clubsFailed: clubs.filter((x) => !x.ok).length,
      },
    }),
  );
  return c.json({ clubs });
});

// ───────────────────────── Roster intake (ADR 0009 self-serve onboarding) ─────────────────────────

/** Read-time size ceiling for a stored roster/structure workbook, checked BEFORE any
 *  S3/local read is attempted (docMeta already carries the size — no need to touch
 *  storage just to learn a file is too big to parse). Named separately from
 *  MAX_DOC_BYTES (same value today) because the two gates protect different things:
 *  MAX_DOC_BYTES bounds what an upload MAY store, this bounds what a parse route WILL
 *  attempt to read back. */
const MAX_INTAKE_BYTES = 10 * 1024 * 1024; // 10 MB

/** Whether a stored file's declared type is one roster/committee parsing can attempt
 *  (xlsx/xls/csv; contentType wins, extension fallback). Delegates to the shared
 *  roleFileParseable in catalogue.ts, which roleSourceFile uses to pick the file — one
 *  rule, so the file picker and this gate can never disagree. */
function looksLikeSpreadsheet(contentType: string | undefined, objectKey: string): boolean {
  return roleFileParseable(contentType, objectKey, 'memberDatabase');
}

/** True when a stored file's declared type/extension says CSV — same contentType-wins,
 *  extension-fallback rule as looksLikeSpreadsheet. exceljs's `xlsx.load` can only read
 *  the OOXML zip format, so a CSV that passes looksLikeSpreadsheet (it's in the accepted
 *  mime/extension set) still fails there — this lets the parse/extract routes name the
 *  real reason instead of the generic "may be corrupted" message. */
function looksLikeCsv(contentType: string | undefined, objectKey: string): boolean {
  if (contentType) return contentType === 'text/csv';
  const ext = objectKey.split('.').pop()?.toLowerCase();
  return ext === 'csv';
}

/** The tenant's junior league keys (the /^u\d+$/ convention — see team-plan.ts), derived
 *  server-side so a parse call can never be handed a league key the tenant doesn't run. */
function juniorLeagueKeysFor(cfg: TenantConfig): Set<string> {
  return new Set((cfg.leagues ?? []).map((l) => l.key).filter((k) => /^u\d+$/.test(k)));
}

interface RosterIntakeParseBody {
  clubId?: string;
  allowMissingId?: boolean;
  ageGroupMap?: Record<string, string>;
}

/**
 * POST /platform/tenants/:slug/roster-intake/parse — parse ONE club's stored member-
 * database document into draft roster rows, per worksheet. `allowMissingId` and
 * `ageGroupMap` are PARSE INPUTS only (roster-parse.ts): exceptions carry no identity,
 * so flipping either can only be resolved by re-parsing this club, never by promoting an
 * already-returned row client-side. Gate order, each BEFORE the next: club exists →
 * role-resolved doc key assigned → club has a stored file → stored size (before any
 * S3/local read) → content type looks like a spreadsheet → the workbook actually loads.
 * Carries PII (names, ids, dobs) — always `Cache-Control: no-store`.
 */
app.post('/platform/tenants/:slug/roster-intake/parse', async (c) => {
  const slug = c.req.param('slug');
  const cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const body = await c.req.json<RosterIntakeParseBody>().catch(() => ({}) as RosterIntakeParseBody);
  const clubId = body.clubId ?? '';
  const club = await repo.getClub(slug, clubId);
  if (!club) throw new HttpError(404, `club not found: ${clubId}`);

  const catalogue = activeRequiredDocs(cfg);
  const docKey = docKeyForRole(catalogue, 'memberDatabase');
  if (!docKey) {
    throw new HttpError(
      409,
      'No document in the catalogue is marked as the member database — assign the role in Required documents.',
    );
  }
  // Most recent parseable file, not files[0]: "replace member database" appends, so the
  // first entry is the stale one (roleSourceFile).
  const stored = roleSourceFile(club.docMeta?.[docKey], 'memberDatabase');
  if (!stored?.objectKey) {
    throw new HttpError(
      409,
      'This club has no stored member database — upload it via document intake first.',
    );
  }
  if (typeof stored.size !== 'number' || stored.size <= 0 || stored.size > MAX_INTAKE_BYTES) {
    throw new HttpError(
      400,
      `stored file exceeds the ${MAX_INTAKE_BYTES / (1024 * 1024)}MB parse limit — replace it via document intake`,
    );
  }
  const noStore = (payload: unknown) => c.json(payload, 200, { 'Cache-Control': 'no-store' });
  if (!looksLikeSpreadsheet(stored.contentType, stored.objectKey)) {
    return noStore({
      parseable: false,
      reason: 'not a spreadsheet (xlsx/xls/csv) — this looks like a scan or PDF',
    });
  }

  let bytes: Buffer;
  try {
    bytes = await readUploadObject(stored.objectKey);
  } catch (err) {
    console.error(`roster-intake parse: failed to read ${stored.objectKey}`, err);
    return noStore({ parseable: false, reason: 'unable to read the stored file' });
  }
  // Two content shapes exceljs's `xlsx.load` (OOXML zip only) can never read, checked
  // BEFORE handing it the bytes so the operator gets an accurate, actionable reason
  // instead of the generic "may be corrupted" message: legacy BIFF .xls (magic-byte
  // sniff, mirrors committee-extract) and CSV (declared type/extension — csv rides
  // looksLikeSpreadsheet's accepted set but was never something ExcelJS's xlsx reader
  // could open).
  if (isLegacyXlsBuffer(bytes)) {
    return noStore({
      parseable: false,
      reason: 'legacy .xls workbook — save it as .xlsx and re-upload via document intake',
    });
  }
  if (looksLikeCsv(stored.contentType, stored.objectKey)) {
    return noStore({
      parseable: false,
      reason: 'CSV file — save it as .xlsx and re-upload via document intake',
    });
  }
  // Decompression-bomb guard before exceljs inflates the stored file (workbook-zip-guard.ts).
  const zipCheck = checkWorkbookZip(bytes);
  if (!zipCheck.ok) {
    return noStore({
      parseable: false,
      reason:
        zipCheck.kind === 'unreadable'
          ? 'unable to read the workbook — the file may be corrupted'
          : zipCheck.message,
    });
  }
  const wb = new ExcelJS.Workbook();
  try {
    // exceljs resolves its own nested @types/node, structurally incompatible with ours
    // at the type level only (a runtime Buffer either way) — eslint-disable rather than
    // a `Buffer` cast, since even that resolves to OUR ambient type, not theirs.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await wb.xlsx.load(bytes as any);
  } catch {
    return noStore({
      parseable: false,
      reason: 'unable to read the workbook — the file may be corrupted',
    });
  }

  const juniorLeagueKeys = juniorLeagueKeysFor(cfg);
  // Overrides outside the tenant's own junior keys are dropped — a caller can't smuggle
  // in a league the tenant doesn't have (parseRosterSheet also re-checks this itself,
  // this filters before it even sees the map).
  const ageGroupMap: Record<string, string> = {};
  for (const [raw, key] of Object.entries(body.ageGroupMap ?? {})) {
    if (juniorLeagueKeys.has(key)) ageGroupMap[raw] = key;
  }
  const runNow = now();
  // dobOnlyCount and ageGroupRaws are TOP-LEVEL aggregates (RosterIntakeParseResponse,
  // src/types.ts) — the junior confirm table and the "N dob-only rows" summary work
  // across the whole club, not sheet-by-sheet. ageGroupRaws is deduped by raw band
  // text across every sheet: a raw seen on more than one sheet keeps its MAPPED value
  // if any sheet resolved one, never regresses a resolved band back to null.
  let dobOnlyCount = 0;
  const ageGroupRawsByRaw = new Map<string, string | null>();
  const sheets = wb.worksheets.map((ws) => {
    const result = parseRosterSheet(ws, clubId, runNow, {
      allowMissingId: !!body.allowMissingId,
      juniorLeagueKeys,
      ageGroupMap,
    });
    if (!result) {
      return {
        name: ws.name,
        skipped: true,
        hasIdColumn: false,
        totalDataRows: 0,
        rows: [],
        exceptions: [],
        unknownGenderRaw: [],
        unknownRaceRaw: [],
      };
    }
    dobOnlyCount += result.rows.filter((r) => r.missingId).length;
    for (const { raw, leagueKey } of result.ageGroupRaws) {
      const existing = ageGroupRawsByRaw.get(raw);
      if (existing === undefined || (existing === null && leagueKey !== null)) {
        ageGroupRawsByRaw.set(raw, leagueKey);
      }
    }
    return {
      name: ws.name,
      skipped: false,
      hasIdColumn: result.hasIdColumn,
      totalDataRows: result.totalDataRows,
      rows: result.rows.map((r) => ({
        rowNumber: r.rowNumber,
        firstName: r.player.firstName,
        lastName: r.player.lastName,
        dob: r.player.dob,
        ...(r.player.idNumber ? { idNumber: r.player.idNumber } : {}),
        missingId: r.missingId,
        ...(r.player.gender ? { gender: r.player.gender } : {}),
        ...(r.player.race ? { race: r.player.race } : {}),
        ...(r.player.team ? { team: r.player.team } : {}),
      })),
      exceptions: result.exceptions,
      unknownGenderRaw: [...new Set(result.unknownGenderRaw)],
      unknownRaceRaw: [...new Set(result.unknownRaceRaw)],
    };
  });

  // At most ROSTER_PARSE_MAX_ROWS data rows per request (owner decision, Dec 2026).
  const tooMany = rosterParseRowCapError(sheets);
  if (tooMany) return noStore({ parseable: false, reason: tooMany.message, ...tooMany.details });

  return noStore({
    parseable: true,
    sheets,
    dobOnlyCount,
    juniorLeagueKeys: [...juniorLeagueKeys],
    ageGroupRaws: [...ageGroupRawsByRaw].map(([raw, leagueKey]) => ({ raw, leagueKey })),
  });
});

/** Max rows accepted per roster-intake commit call — the review wizard batches per club
 *  well under this; it exists as a backstop against a runaway request. */
const ROSTER_INTAKE_MAX_ITEMS = 500;
/**
 * Roster-intake rows ONE operator may commit per UTC day (owner decision, Dec 2026: the commit is
 * metered like the clearance and export allowances, takeDailyAllowance). A whole union's
 * onboarding is a few thousand rows; a stolen operator session cannot write tens of thousands of
 * people. Over it: 429 `roster-intake-daily-cap`, counted as UserRateLimited{limiter=roster_intake}.
 */
export const ROSTER_INTAKE_ROWS_PER_DAY = 10_000;

interface RosterIntakeCommitItem {
  clubId?: string;
  rowNumber?: number;
  firstName?: string;
  lastName?: string;
  dob?: string;
  idNumber?: string;
  gender?: string;
  race?: string;
  team?: string;
}

/** One cross-club identity conflict a roster-intake commit excluded rather than
 *  failing the batch over — mirrors RosterIntakeCrossClubConflict (src/types.ts):
 *  `claimedBy` names the other club holding this identity (in-batch or elsewhere);
 *  `alreadyRegisteredAt` is present ONLY for the elsewhere-registered variant — the
 *  discriminant between the two conflict kinds. */
interface RosterIntakeCrossClubConflict {
  rowNumber: number;
  clubId: string;
  playerNaturalKey: string;
  claimedBy: string;
  alreadyRegisteredAt?: string;
}

/** Strict `YYYY-MM-DD` shape check, RE-anchored ('3/4/2020' rejected outright). */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * True only for a real calendar date in strict `YYYY-MM-DD` form. `new Date(str)`
 * alone accepts far more than that (slash-separated dates, out-of-range days that JS
 * silently rolls into the next month — '2020-02-31' becomes March 2nd rather than an
 * Invalid Date) — this re-derives the UTC components after construction and rejects
 * any mismatch, so an out-of-range day/month 400s instead of silently landing on a
 * different date than the one the operator typed.
 */
function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * A player's team must be a real league key in the tenant catalogue, and never a
 * fixtures-only entry (League.fixturesOnly — e.g. a KO Cup): those are competitions the
 * club's existing sides play, not a team a player registers for. An empty catalogue
 * accepts anything (a fresh tenant), as before.
 */
function assertPlayerTeam(cfg: TenantConfig | null | undefined, team: string): void {
  const leagueKeys = new Set((cfg?.leagues ?? []).map((l) => l.key));
  if (leagueKeys.size && !leagueKeys.has(team)) {
    throw new HttpError(400, 'unknown team/league');
  }
  if (isFixturesOnlyLeague(findByKey(cfg?.leagues, team))) {
    throw new HttpError(400, 'team cannot be a fixtures-only competition');
  }
}

/**
 * Validate one roster-intake commit row against already-resolved tenant state. Returns
 * an error string, or null when the row is clean. A non-null result aborts the WHOLE
 * commit before any write (ALL-before-ANY-write) — a malformed row is categorically
 * different from a cross-club identity conflict, which excludes that row but never
 * aborts the batch (see the cross-club handling in the route below).
 */
function validateRosterIntakeItem(
  item: RosterIntakeCommitItem,
  clubIds: Set<string>,
  leagueKeys: Set<string>,
  index: number,
): string | null {
  const at = `item ${index}`;
  if (typeof item.rowNumber !== 'number') return `${at}: rowNumber is required`;
  if (!item.clubId || !clubIds.has(item.clubId)) return `${at}: unknown club`;
  const firstName = (item.firstName ?? '').trim();
  const lastName = (item.lastName ?? '').trim();
  if (!firstName || !lastName) return `${at}: firstName and lastName are required`;
  if (firstName.length > 80 || lastName.length > 80) {
    return `${at}: names must be 80 characters or fewer`;
  }
  if (!isValidIsoDate(item.dob)) {
    return `${at}: dob must be a valid ISO date`;
  }
  if (item.idNumber) {
    if (!luhnValid(item.idNumber)) return `${at}: idNumber fails the checksum`;
    const derived = dobFromSaId(item.idNumber);
    if (!derived || derived !== item.dob) return `${at}: dob does not match the id number`;
  }
  if (item.gender !== undefined && !normalizeGender(item.gender).value) {
    return `${at}: unrecognised gender "${item.gender}"`;
  }
  if (item.race !== undefined && !normalizeRace(item.race).value) {
    return `${at}: unrecognised race "${item.race}"`;
  }
  if (item.team !== undefined && !leagueKeys.has(item.team)) {
    return `${at}: unknown league key "${item.team}"`;
  }
  return null;
}

/**
 * POST /platform/tenants/:slug/roster-intake/commit — flat items, server groups by club.
 * ALL-before-ANY-write: every item is validated before any player is written; a single
 * malformed row 400s the request untouched. Cross-club identity conflicts (in-batch, via
 * the shared findCrossClubDuplicates — see the parity fixture test — PLUS an existing-
 * registration check via repo.findPlayerAcrossClubs) are a SEPARATE, non-fatal category:
 * conflicting rows are excluded from the write and reported structured in
 * `crossClubConflicts`, never abort the rest of the batch. Writes are per-row
 * repo.createPlayer (a ConditionalCheckFailedException is idempotent re-commit, reported
 * as `alreadyPresent`, never an error) followed by exactly ONE repo.reconcilePlayerCount
 * per touched club. Carries PII — always `Cache-Control: no-store`.
 */
app.post('/platform/tenants/:slug/roster-intake/commit', async (c) => {
  const auth = c.get('auth')!;
  const slug = c.req.param('slug');
  const cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  // Intake writes active rows: no new registration while windows are closed (parse/review stay open).
  assertRegistrationOpen(cfg);
  const body = await c.req
    .json<{ items?: RosterIntakeCommitItem[] }>()
    .catch(() => ({}) as { items?: RosterIntakeCommitItem[] });
  // IDs compacted before validation, storage and hashing (a spaced ID is the same person).
  const items = (Array.isArray(body.items) ? body.items : []).map((item) =>
    item && typeof item === 'object' ? { ...item, idNumber: compactIdNumber(item.idNumber) } : item,
  );
  if (items.length > ROSTER_INTAKE_MAX_ITEMS) {
    throw new HttpError(400, `no more than ${ROSTER_INTAKE_MAX_ITEMS} items per request`);
  }

  const clubs = await repo.listClubs(slug);
  const clubIds = new Set(clubs.map((cl) => cl.id));
  const clubsById = new Map(clubs.map((cl) => [cl.id, cl]));
  // A player's team is never a fixtures-only entry (KO Cup) — see assertPlayerTeam.
  const leagueKeys = new Set(
    (cfg.leagues ?? []).filter((l) => !isFixturesOnlyLeague(l)).map((l) => l.key),
  );

  for (let i = 0; i < items.length; i++) {
    const err = validateRosterIntakeItem(items[i], clubIds, leagueKeys, i);
    if (err) throw new HttpError(400, err);
  }
  // Metered per operator (every row, before any write; a refused batch takes nothing).
  if (
    items.length &&
    !(await takeDailyAllowance(auth.sub, 'ROSTER_INTAKE', ROSTER_INTAKE_ROWS_PER_DAY, items.length))
  )
    throw new HttpError(
      429,
      `You can commit at most ${ROSTER_INTAKE_ROWS_PER_DAY} roster rows a day. Try again tomorrow.`,
      { code: 'roster-intake-daily-cap' },
    );

  const runNow = now();
  const yyyymmdd = runNow.slice(0, 10).replace(/-/g, '');
  const registeredBy = `intake:roster:${slug}:${yyyymmdd}:${auth.email}`;

  const built = items.map((item) => {
    const clubId = item.clubId!;
    const firstName = item.firstName!.trim();
    const lastName = item.lastName!.trim();
    const dob = item.dob!;
    const gender = item.gender !== undefined ? normalizeGender(item.gender).value : undefined;
    const race = item.race !== undefined ? normalizeRace(item.race).value : undefined;
    const base: Partial<PlayerRegistration> = {
      clubId,
      firstName,
      lastName,
      dob,
      idType: 'sa-id',
      ...(item.idNumber ? { idNumber: item.idNumber } : {}),
    };
    const player: PlayerRegistration = {
      naturalKey: playerNaturalKey(base),
      clubId,
      firstName,
      lastName,
      dob,
      isMinor: computeIsMinor(dob),
      consentAt: runNow,
      createdAt: runNow,
      registeredVia: 'portal',
      registeredBy,
      status: 'active',
      version: 0,
      ...(item.idNumber ? { idNumber: item.idNumber, idType: 'sa-id' as const } : {}),
      ...(gender ? { gender } : {}),
      ...(race ? { race } : {}),
      ...(item.team ? { team: item.team } : {}),
    };
    return { clubId, clubName: clubsById.get(clubId)!.name, rowNumber: item.rowNumber!, player };
  });

  // In-batch cross-club conflicts: the SAME detector the CLI and the frontend's
  // roster-review.ts hand-port use (parity pinned by the shared JSON fixture test).
  // NOTE: the shipped SPA always sends single-club batches (one club at a time through
  // the review wizard), so this in-batch guard only ever fires for an API-direct caller
  // that sends multiple clubs in one request — contract: flat items, server groups by
  // club. The existing-registration check just below (findPlayerAcrossClubs) is what
  // actually protects the SPA's one-club-at-a-time flow against a player already
  // registered at a DIFFERENT, previously-committed club.
  const { duplicateNaturalKeys } = findCrossClubDuplicates(
    built.map((b) => ({
      clubId: b.clubId,
      clubName: b.clubName,
      row: {
        player: b.player,
        hadRealId: !!b.player.idNumber,
        missingId: false,
        rowNumber: b.rowNumber,
      },
    })),
  );

  // Existing-registration check (elsewhere in the tenant), for every row NOT already
  // excluded as an in-batch conflict above. Deduped to one findPlayerAcrossClubs call
  // per distinct (clubId, naturalKey) pair — a batch can carry the same identity on
  // several rows — and run with bounded parallelism reusing the `clubs` list this route
  // already fetched (repo.findPlayerAcrossClubs no longer pays its own listClubs call),
  // all BEFORE the write loop below.
  const pairKey = (clubId: string, naturalKey: string) => `${clubId}::${naturalKey}`;
  const uniquePairs = new Map<string, { clubId: string; naturalKey: string }>();
  for (const b of built) {
    const key = pairKey(b.clubId, b.player.naturalKey);
    if (duplicateNaturalKeys.has(key) || uniquePairs.has(key)) continue;
    uniquePairs.set(key, { clubId: b.clubId, naturalKey: b.player.naturalKey });
  }
  const CROSS_CLUB_CHECK_CONCURRENCY = 8;
  const elsewhereByPair = new Map<string, Awaited<ReturnType<typeof repo.findPlayerAcrossClubs>>>();
  const pairList = [...uniquePairs.values()];
  for (let i = 0; i < pairList.length; i += CROSS_CLUB_CHECK_CONCURRENCY) {
    const slice = pairList.slice(i, i + CROSS_CLUB_CHECK_CONCURRENCY);
    // eslint-disable-next-line no-await-in-loop -- sequential chunks, each internally
    // parallel; bounded by ROSTER_INTAKE_MAX_ITEMS/CROSS_CLUB_CHECK_CONCURRENCY
    const results = await Promise.all(
      slice.map((p) => repo.findPlayerAcrossClubs(slug, p.naturalKey, p.clubId, clubs)),
    );
    slice.forEach((p, idx) => elsewhereByPair.set(pairKey(p.clubId, p.naturalKey), results[idx]));
  }

  // ID-number dedup guard (the registration core's legacyKeyHit): a row whose compacted ID
  // matches a stored row under a DIFFERENT natural key — e.g. one stored before input
  // compaction as "S 0556434" — is refused, never written as a second row for the person.
  const idIndex = built.some((b) => b.player.idNumber)
    ? await buildIdNumberIndex(slug, clubs)
    : undefined;

  const crossClubConflicts: RosterIntakeCrossClubConflict[] = [];
  const toWrite: typeof built = [];
  for (const b of built) {
    if (duplicateNaturalKeys.has(`${b.clubId}::${b.player.naturalKey}`)) {
      const otherClubNames = [
        ...new Set(
          built
            .filter((x) => x.player.naturalKey === b.player.naturalKey && x.clubId !== b.clubId)
            .map((x) => x.clubName),
        ),
      ];
      crossClubConflicts.push({
        rowNumber: b.rowNumber,
        clubId: b.clubId,
        playerNaturalKey: b.player.naturalKey,
        claimedBy: otherClubNames.join(', '),
      });
      continue;
    }
    const legacy = idIndex ? legacyKeyHit(idIndex, b.player) : undefined;
    if (legacy) {
      crossClubConflicts.push({
        rowNumber: b.rowNumber,
        clubId: b.clubId,
        playerNaturalKey: b.player.naturalKey,
        claimedBy: legacy.clubName,
        alreadyRegisteredAt: legacy.clubName,
      });
      continue;
    }
    const elsewhere = elsewhereByPair.get(pairKey(b.clubId, b.player.naturalKey)) ?? [];
    if (elsewhere.length > 0) {
      crossClubConflicts.push({
        rowNumber: b.rowNumber,
        clubId: b.clubId,
        playerNaturalKey: b.player.naturalKey,
        claimedBy: elsewhere[0].clubName,
        alreadyRegisteredAt: elsewhere[0].clubName,
      });
      continue;
    }
    toWrite.push(b);
  }

  const byClub = new Map<string, typeof built>();
  for (const b of toWrite) {
    const list = byClub.get(b.clubId);
    if (list) list.push(b);
    else byClub.set(b.clubId, [b]);
  }

  // Flat totals (RosterIntakeCommitResponse, src/types.ts) — ALL-before-ANY-write means
  // there is no per-club ok/error to report; an unexpected (non-conditional) repo error
  // propagates to the global error handler rather than being swallowed into a per-club
  // result that no longer exists in this response shape.
  let created = 0;
  let alreadyPresent = 0;
  const playerCount: Record<string, number> = {};
  for (const [clubId, rows] of byClub) {
    for (const { player } of rows) {
      try {
        // eslint-disable-next-line no-await-in-loop -- one club's rows must land as a
        // deterministic sequence (idempotent re-commit checks each row independently)
        await repo.createPlayer(slug, player);
        created++;
        // The first 25 players are named (the scope counts the rest in `truncated`).
        auditPlayer(clubId, null, player, 'create');
      } catch (err) {
        if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
          alreadyPresent++;
          continue;
        }
        throw err;
      }
    }
    // eslint-disable-next-line no-await-in-loop -- one reconcile per touched club, bounded
    // by ROSTER_INTAKE_MAX_ITEMS/byClub.size
    const { actual } = await repo.reconcilePlayerCount(slug, clubId);
    playerCount[clubId] = actual;
  }
  console.log(
    `roster-intake commit: batch=${registeredBy} created=${created} alreadyPresent=${alreadyPresent} clubs=${byClub.size}`,
  );
  auditSet({
    counts: {
      created,
      alreadyPresent,
      crossClubConflicts: crossClubConflicts.length,
      clubs: byClub.size,
    },
  });

  return c.json(
    { batchId: registeredBy, created, alreadyPresent, crossClubConflicts, playerCount },
    200,
    {
      'Cache-Control': 'no-store',
    },
  );
});

// ───────────────────────── Structure intake (ADR 0009 self-serve onboarding) ─────────────────────────

/** Base64 STRING-length cap on an uploaded structure workbook, checked BEFORE decoding
 *  (so an oversized payload never even pays the base64-decode cost) and again implied by
 *  ExcelJS's own read once decoded. No S3 involved — this transport is a direct upload,
 *  not a stored-doc reference (structure workbooks aren't compliance documents). */
const STRUCTURE_MAX_WORKBOOK_BYTES = 2 * 1024 * 1024; // 2 MB
/** Base64 STRING-length cap corresponding to STRUCTURE_MAX_WORKBOOK_BYTES of decoded
 *  bytes (base64 expands by 4/3) — checked against `dataBase64.length`, so the
 *  effective FILE size limit is truly 2MB rather than ~2.66MB of base64 text. */
const STRUCTURE_MAX_WORKBOOK_BASE64_LENGTH = Math.ceil((STRUCTURE_MAX_WORKBOOK_BYTES * 4) / 3);

interface StructureIntakeParseBody {
  filename?: string;
  dataBase64?: string;
}

/**
 * POST /platform/tenants/:slug/structure-intake/parse — scan every sheet of an uploaded
 * workbook via the manifest-free parseStructureWorkbookAllSheets. Returns bare sections
 * only: NO league mapping, NO club resolution — both are operator UI decisions made in a
 * later wizard step (club matching runs client-side via src/intake-match.ts).
 */
app.post('/platform/tenants/:slug/structure-intake/parse', async (c) => {
  const slug = c.req.param('slug');
  const cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const body = await c.req
    .json<StructureIntakeParseBody>()
    .catch(() => ({}) as StructureIntakeParseBody);
  const dataBase64 = body.dataBase64 ?? '';
  if (!dataBase64) throw new HttpError(400, 'dataBase64 is required');
  if (dataBase64.length > STRUCTURE_MAX_WORKBOOK_BASE64_LENGTH) {
    throw new HttpError(
      400,
      `workbook exceeds the ${STRUCTURE_MAX_WORKBOOK_BYTES / (1024 * 1024)}MB limit`,
    );
  }
  const buffer = Buffer.from(dataBase64, 'base64');
  assertWorkbookZipBounded(buffer);
  const wb = new ExcelJS.Workbook();
  try {
    // See the roster-intake parse route for why this cast is needed.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await wb.xlsx.load(buffer as any);
  } catch {
    throw new HttpError(400, 'unable to read the workbook — check the file is a valid .xlsx');
  }
  const scan = parseStructureWorkbookAllSheets(wb);
  return c.json({
    sections: scan.sections,
    sheetsScanned: scan.sheetsScanned,
    sheetsWithSections: scan.sheetsWithSections,
  });
});

/** Max clubs accepted per structure-intake commit call. */
const STRUCTURE_COMMIT_MAX_CLUBS = 100;

interface StructureIntakeTeamSpec {
  name?: string;
  venue?: string;
}
interface StructureIntakeClubPlan {
  leagues?: string[];
  leagueTeams?: Record<string, number>;
  teamRosters?: Record<string, StructureIntakeTeamSpec[]>;
  firstTeamVenue?: string;
}
interface StructureIntakeClubItem {
  clubId?: string;
  overwrite?: boolean;
  plan?: StructureIntakeClubPlan;
}
interface StructureIntakeCommitBody {
  newLeagues?: League[];
  clubs?: StructureIntakeClubItem[];
}

/** Every `tm_…` id currently on a club's team rosters — the ids a fixture-reference guard
 *  must check before an `overwrite:true` regenerates them (see the route below). A single-
 *  team league has no roster entry (the club itself is the team, id === clubId) — those
 *  ids never change on overwrite, so they're deliberately excluded here. */
function currentTeamIds(club: Club): string[] {
  return Object.values(club.teamRosters ?? {}).flatMap((roster) => roster.map((t) => t.id));
}

/**
 * Build the {leagues, leagueTeams, teamRosters, teams/women/juniors, ground} patch for
 * one club's structure-intake plan. Pure over `current` (mirrors buildDocIntakePatch) so
 * it can run again unchanged on a commitClubWithRetry version-conflict retry. Server-
 * generates every team id (`tm_${clubId}_${key}_${n}`) — the client sends names/venues
 * only, keeping the id convention enforceable in exactly one place.
 */
/** Max length for a structure-intake venue string (team-roster `venue` or
 *  `plan.firstTeamVenue`) — mirrors other free-text caps in this file (club/league
 *  names etc). */
const STRUCTURE_INTAKE_VENUE_MAX_LEN = 120;
const STRUCTURE_INTAKE_TEAM_NAME_MAX_LEN = 80;

/**
 * Validate + trim one venue value from a structure-intake plan. `undefined`/absent is
 * fine (the field is optional throughout); present-but-not-a-string, or blank after
 * trim, or over the length cap throws a 400 naming the offending club — this is a
 * per-club validation error, same category as the teamRosters length-mismatch check
 * just above it. Returns the trimmed string, or undefined when the input was absent
 * (an empty/whitespace-only value is DROPPED, not stored as `''`).
 */
/**
 * Validate + trim one team NAME from a structure-intake plan. Unlike venue this is
 * required: absent/blank-after-trim, non-string, or over the length cap throws a 400
 * naming the offending club — the same per-club error category as the venue and
 * teamRosters-length checks beside it, so one bad row 400s just that club, not the
 * whole request. Returns the trimmed name.
 */
function validateStructureIntakeTeamName(value: unknown, clubId: string): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, `club ${clubId}: team name must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new HttpError(400, `club ${clubId}: team name must not be empty`);
  }
  if (trimmed.length > STRUCTURE_INTAKE_TEAM_NAME_MAX_LEN) {
    throw new HttpError(
      400,
      `club ${clubId}: team name must be ${STRUCTURE_INTAKE_TEAM_NAME_MAX_LEN} characters or fewer`,
    );
  }
  return trimmed;
}

function validateStructureIntakeVenue(value: unknown, clubId: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new HttpError(400, `club ${clubId}: venue must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > STRUCTURE_INTAKE_VENUE_MAX_LEN) {
    throw new HttpError(
      400,
      `club ${clubId}: venue must be ${STRUCTURE_INTAKE_VENUE_MAX_LEN} characters or fewer`,
    );
  }
  return trimmed;
}

function buildStructureIntakePatch(
  clubId: string,
  current: Club,
  item: StructureIntakeClubItem,
): Partial<Club> {
  const plan = item.plan!;
  const leagues = plan.leagues ?? [];
  const leagueTeams: Record<string, number> = {};
  const teamRosters: Record<string, { id: string; name: string; venue?: string }[]> = {};
  for (const key of leagues) {
    const count = plan.leagueTeams?.[key] ?? 1;
    leagueTeams[key] = count;
    if (count >= 2) {
      const roster = plan.teamRosters?.[key];
      if (!Array.isArray(roster) || roster.length !== count) {
        throw new HttpError(400, `teamRosters for "${key}" must list exactly ${count} teams`);
      }
      teamRosters[key] = roster.map((t, i) => {
        const name = validateStructureIntakeTeamName(t.name, clubId);
        const venue = validateStructureIntakeVenue(t.venue, clubId);
        return {
          id: `tm_${clubId}_${key}_${i + 1}`,
          name,
          ...(venue ? { venue } : {}),
        };
      });
    }
  }
  const { teams, women, juniors } = deriveTeamPlanCounts(leagueTeams);
  const ground = { ...current.ground };
  const firstTeamVenue = validateStructureIntakeVenue(plan.firstTeamVenue, clubId);
  // Fill-absent only — a structure-intake commit never overwrites a venue the club
  // already has, even under `overwrite:true` (that flag governs the TEAM PLAN, not
  // ground info the club may have entered through a different path).
  if (!ground.venue && firstTeamVenue) ground.venue = firstTeamVenue;
  return { leagues, leagueTeams, teamRosters, teams, women, juniors, ground };
}

/**
 * POST /platform/tenants/:slug/structure-intake/commit — body `{newLeagues?, clubs}`.
 * Ordering:
 *   1. Leagues first, fail-fast WHOLE-REQUEST: IDEMPOTENT — `newLeagues` is first
 *      filtered down to entries that AREN'T an exact re-send of a league already on
 *      `cfg.leagues` (same key AND same label/group/district/note) — a retry of an
 *      already-appended league is silently skipped rather than 409ing the whole
 *      request. A same-KEY-but-different-definition entry is a genuine conflict, not a
 *      retry, so it's left in the filtered list and still 409s via validateLeagues, same
 *      as a duplicate key WITHIN `newLeagues` itself. `current ∪ filtered` then runs
 *      through the same applyTenantConfigPatch/validateLeagues path PUT
 *      /platform/tenants/:slug uses. Nothing else runs if this throws.
 *   2. Each club plan is then validated + committed INDEPENDENTLY (doc-intake's per-club
 *      partial-result shape): existing plan + no `overwrite` → per-club 409; `overwrite:
 *      true` → checked against the tenant's fixture/series data for references to the
 *      club's CURRENT team ids first (an overwrite regenerates every `tm_…` id, which
 *      would otherwise dangle a live fixture) → validateClubPatch against the post-append
 *      league keys → commitClubWithRetry.
 * Provenance (`intake:structure:<slug>:<yyyymmdd>:<operator>`) is appended as a club note,
 * best-effort — it never fails the commit.
 */
app.post('/platform/tenants/:slug/structure-intake/commit', async (c) => {
  const auth = c.get('auth')!;
  const slug = c.req.param('slug');
  let cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const body = await c.req
    .json<StructureIntakeCommitBody>()
    .catch(() => ({}) as StructureIntakeCommitBody);
  const clubItems = Array.isArray(body.clubs) ? body.clubs : [];
  if (clubItems.length > STRUCTURE_COMMIT_MAX_CLUBS) {
    throw new HttpError(400, `no more than ${STRUCTURE_COMMIT_MAX_CLUBS} clubs per request`);
  }
  const seenClubIds = new Set<string>();
  for (const item of clubItems) {
    if (!item?.clubId) throw new HttpError(400, 'every item requires a clubId');
    if (!item.plan) throw new HttpError(400, `item for club ${item.clubId} requires a plan`);
    if (seenClubIds.has(item.clubId)) throw new HttpError(400, `duplicate clubId: ${item.clubId}`);
    seenClubIds.add(item.clubId);
  }

  // Step 1 — leagues first, fail-fast whole-request. Nothing else has run if this throws.
  // Idempotent: drop any incoming league that's an EXACT re-send of one already on the
  // stored catalogue (same key/label/group/district/competitions/setup) BEFORE validating
  // — a retry of an already-appended league must succeed, not 409. A same-KEY-but-
  // DIFFERENT-definition entry is a genuine conflict, not a retry: it's left in place so
  // validateLeagues' uniqueness check on the combined array still 409s it, same as a
  // duplicate WITHIN newLeagues itself (also untouched by this filter).
  const existingLeaguesByKey = new Map((cfg.leagues ?? []).map((l) => [l.key, l]));
  // Intake never mints operator bindings (ADR 0008): overwrite each incoming league's
  // `setup` and deprecated `competitions[]` with whatever is STORED for that key (undefined
  // for a brand-new key), exactly as preserveOperatorBindings does. Otherwise a crafted body
  // could land an unvalidated setup that 400s every later operator save in validateSetups.
  // Done before the idempotency filter so a re-send of an existing league still matches.
  const requestedLeagues = (Array.isArray(body.newLeagues) ? body.newLeagues : []).map(
    (l): League => ({
      ...l,
      competitions: existingLeaguesByKey.get(l?.key)?.competitions,
      setup: existingLeaguesByKey.get(l?.key)?.setup,
    }),
  );
  const sameLeagueDefinition = (a: League, b: League): boolean =>
    a.key === b.key &&
    a.label === b.label &&
    a.group === b.group &&
    a.district === b.district &&
    JSON.stringify(a.competitions ?? null) === JSON.stringify(b.competitions ?? null) &&
    stableStringify(a.setup ?? null) === stableStringify(b.setup ?? null);
  const newLeagues = requestedLeagues.filter((l) => {
    const existing = existingLeaguesByKey.get(l.key);
    return !existing || !sameLeagueDefinition(l, existing);
  });
  let leaguesAppended: string[] = [];
  if (newLeagues.length > 0) {
    const combined = [...(cfg.leagues ?? []), ...newLeagues];
    const cfgBefore = cfg;
    cfg = await applyTenantConfigPatch(slug, { leagues: combined });
    leaguesAppended = newLeagues.map((l) => l.key);
    safeAudit(() =>
      auditTarget({
        type: 'tenant-config',
        id: slug,
        op: 'update',
        changes: tenantConfigChanges(cfgBefore, cfg, ['leagues']),
      }),
    );
  }

  const runNow = now();
  const yyyymmdd = runNow.slice(0, 10).replace(/-/g, '');
  const batchId = `intake:structure:${slug}:${yyyymmdd}:${auth.email}`;
  const validLeagueKeys = new Set((cfg.leagues ?? []).map((l) => l.key));
  const docDefs = resolveRequiredDocs(cfg);
  const validDocKeys = new Set(docDefs.map((d) => d.key));
  const validDistricts = new Set(resolveDistricts(cfg));

  const clubs = await Promise.all(
    clubItems.map(async (item) => {
      const clubId = item.clubId!;
      try {
        const existing = await repo.getClub(slug, clubId);
        if (!existing) throw new HttpError(404, `club not found: ${clubId}`);
        const hasExistingPlan = existing.leagues.length > 0;
        if (hasExistingPlan && item.overwrite !== true) {
          throw new HttpError(
            409,
            'this club already has a team plan — confirm overwrite to replace it',
          );
        }
        if (hasExistingPlan && item.overwrite === true) {
          const ids = new Set(currentTeamIds(existing));
          if (ids.size > 0) {
            const allSeries = await repo.listSeries(slug);
            const referenced = allSeries.some((s) => s.teams.some((t) => ids.has(t)));
            if (referenced) {
              throw new HttpError(
                409,
                'teams are referenced by existing fixtures — resolve or remove those fixtures before overwriting',
              );
            }
          }
        }
        let counts = { teams: 1, women: 0, juniors: 0 };
        let auditBefore: Record<string, unknown> = {};
        const written = await commitClubWithRetry(slug, clubId, auth.email, (current) => {
          if (currentAuditScope()) auditBefore = safeAudit(() => clubAuditView(current)) ?? {};
          const patch = buildStructureIntakePatch(clubId, current, item);
          const err = validateClubPatch(
            patch,
            validLeagueKeys,
            validDocKeys,
            validDistricts,
            docDefs,
            current.docMeta,
            resolveVertical(cfg).sport,
          );
          if (err) throw new HttpError(400, err);
          counts = { teams: patch.teams!, women: patch.women!, juniors: patch.juniors! };
          return patch;
        });
        safeAudit(() =>
          auditTarget({
            type: 'club',
            id: clubId,
            label: written.name,
            op: 'update',
            changes: clubChanges(null, written, { beforeView: auditBefore }),
          }),
        );
        // Provenance note — best-effort, never fails the commit.
        try {
          await repo.appendClubNote(slug, clubId, {
            id: randomUUID(),
            text: `${batchId} — team plan ${hasExistingPlan ? 'overwritten' : 'applied'}`,
            author: auth.email,
            at: runNow,
          });
        } catch (err) {
          console.warn(`structure-intake commit: failed to append note for ${clubId}`, err);
        }
        return {
          clubId,
          ok: true as const,
          teams: counts.teams,
          women: counts.women,
          juniors: counts.juniors,
        };
      } catch (err) {
        // An HttpError is an expected per-club validation/conflict (409 existing plan,
        // 400 bad plan) surfaced to the operator as-is; anything else is unexpected and
        // was previously swallowed into the generic message with no trace — log it, same
        // prefix style as the sibling roster-intake/committee-extract routes.
        if (!(err instanceof HttpError)) {
          console.error(`structure-intake commit: failed to save ${clubId}`, err);
        }
        const error =
          err instanceof HttpError ? err.message : 'failed to save this club’s team plan';
        return { clubId, ok: false as const, error };
      }
    }),
  );

  safeAudit(() =>
    auditSet({
      counts: {
        leaguesAppended: leaguesAppended.length,
        clubs: clubs.filter((x) => x.ok).length,
        clubsFailed: clubs.filter((x) => !x.ok).length,
      },
    }),
  );
  return c.json({ batchId, leaguesAppended, clubs });
});

// ───────────────────────── Rep invites (ADR 0009 self-serve onboarding, plan 1.3) ─────────────────────────

/**
 * GET /platform/tenants/:slug/reps — the coverage table's data: every REP in the tenant
 * (admins EXCLUDED — Team & Access is where those live) enriched from repo.getUser same
 * as GET /admin/users, plus per-club rep counts INCLUDING zero-rep clubs (the coverage
 * table's whole point is surfacing the gaps).
 */
app.get('/platform/tenants/:slug/reps', async (c) => {
  const slug = c.req.param('slug');
  const cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const [clubs, roster] = await Promise.all([repo.listClubs(slug), repo.listTenantUsers(slug)]);
  const enriched = await Promise.all(
    roster.map(async (entry) => {
      const profile = await repo.getUser(entry.sub);
      const membership = profile?.memberships.find((m) => m.tenantId === slug);
      const role = membership?.role ?? (entry.role as 'admin' | 'rep');
      if (role !== 'rep') return null;
      return {
        sub: entry.sub,
        email: profile?.email ?? entry.email,
        clubIds: membership?.clubIds ?? [],
        invitedAt: membership?.invitedAt,
        invitedBy: membership?.invitedBy,
        status: (profile?.lastLoginAt ? 'active' : 'pending') as 'active' | 'pending',
      };
    }),
  );
  const reps = enriched.filter((r): r is NonNullable<typeof r> => r !== null);
  safeAudit(() => auditSet({ counts: { reps: reps.length } }));
  const repCounts = new Map<string, number>();
  for (const rep of reps) {
    for (const clubId of rep.clubIds) repCounts.set(clubId, (repCounts.get(clubId) ?? 0) + 1);
  }
  const coverage = clubs.map((cl) => ({ clubId: cl.id, repCount: repCounts.get(cl.id) ?? 0 }));
  return c.json({ reps, coverage });
});

interface InviteRepBody {
  email?: string;
  clubIds?: string[];
  channels?: Channel[];
  link?: string;
}

/**
 * POST /platform/tenants/:slug/reps — mirror of POST /admin/users pinned to role:'rep',
 * tenant resolved from the slug rather than requestAuth. Tightenings vs the admin route:
 * every clubId is validated against listClubs (an operator can't scope a rep to a club
 * that doesn't exist); a user who already holds an ADMIN membership on this tenant is a
 * 409 ("manage them in Team & Access") rather than a silent demote — adminCount delta is
 * always 0, since this route can never touch the admin tier either way. loginUrl prefers
 * the tenant-canonical origin; a dormant tenant (no canonical origin yet, no explicit
 * `link`) falls back to the request Origin same as resolveLoginUrl always has, but that
 * fallback is now surfaced via a `warning` field instead of shipping silently.
 */
app.post('/platform/tenants/:slug/reps', async (c) => {
  const auth = c.get('auth')!;
  const slug = c.req.param('slug');
  const cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const body = await c.req.json<InviteRepBody>().catch(() => ({}) as InviteRepBody);
  const email = (body.email ?? '').trim().toLowerCase();
  if (!email) throw new HttpError(400, 'email required');
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'valid email required');
  const clubIds = Array.isArray(body.clubIds) ? body.clubIds : [];
  if (clubIds.length === 0) throw new HttpError(400, 'a rep must be scoped to at least one club');
  const validClubIds = new Set((await repo.listClubs(slug)).map((cl) => cl.id));
  const badClub = clubIds.find((id) => !validClubIds.has(id));
  if (badClub) throw new HttpError(400, `unknown club: ${badClub}`);

  if (body.channels !== undefined) validateChannels(body.channels);
  const loginUrl = await resolveLoginUrl(c, slug, body.link);
  // Only the SILENT-fallback case (no explicit link, no canonical origin yet) is
  // surfaced — an operator-supplied link is trusted as-is, and a tenant with a real
  // canonical origin never hits this branch.
  const warning =
    !body.link && !(await tenantWebOrigin(slug))
      ? 'This tenant has no canonical domain yet — the invite link uses the request origin and may need correcting.'
      : undefined;

  const sub = await provisionInviteUser(email);
  const existing = await repo.getUser(sub);
  const others = (existing?.memberships ?? []).filter((m) => m.tenantId !== slug);
  const prior = (existing?.memberships ?? []).find((m) => m.tenantId === slug);
  if (prior?.role === 'admin') {
    throw new HttpError(409, 'this user is a tenant admin — manage them in Team & Access');
  }
  if (prior && existing?.lastLoginAt) {
    throw new HttpError(409, 'user already active — use resend or edit role');
  }

  const membership: Membership = {
    tenantId: slug,
    role: 'rep',
    clubIds,
    invitedAt: prior?.invitedAt ?? now(),
    invitedBy: prior?.invitedBy ?? auth.email,
  };
  const next: UserProfile = {
    // The rest of the profile (displayName, lastLoginAt …) is kept as it was.
    ...existing,
    sub,
    email,
    memberships: [...others, membership],
    onboardingSeen: existing?.onboardingSeen ?? {},
  };
  // adminCount delta is always 0 — a rep invite never touches the admin tier (the
  // admin-membership 409 above is what stops a silent demote, not a delta of -1 here).
  await writeUserGuarded(slug, next, 0);
  await safeAudit(async () =>
    auditTarget({
      type: 'user',
      id: sub,
      label: email,
      op: 'create',
      changes: [
        ...(existing ? [] : diffFields(null, { email }, { fields: ['email'] })),
        ...membershipChanges(
          prior,
          membership,
          await auditClubNames(slug, prior?.clubIds ?? [], clubIds),
        ),
      ],
    }),
  );

  let results: SendResult[] | undefined;
  if (body.channels && body.channels.length > 0) {
    const orgName = await tenantOrgName(slug);
    ({ results } = await sendStaffInvite({
      email,
      orgName,
      channels: body.channels,
      link: loginUrl,
    }));
  }
  return c.json(
    { sub, email, loginUrl, ...(results ? { results } : {}), ...(warning ? { warning } : {}) },
    201,
  );
});

/**
 * POST /platform/tenants/:slug/clubs/:clubId/committee-extract — NEVER invites; produces
 * CANDIDATES for the reps page's prefilled invite form. Same gate order as roster-intake
 * parse: club → role-resolved doc key (409 with guidance) → stored file (409) → size
 * (before any read) → content type (PDF/doc/image/scan → 200 `{status:'unparseable'}`,
 * a designed path, never an error the caller has to branch around). Carries PII (names,
 * emails, cells) — always `Cache-Control: no-store`.
 */
app.post('/platform/tenants/:slug/clubs/:clubId/committee-extract', async (c) => {
  const slug = c.req.param('slug');
  const clubId = c.req.param('clubId');
  const cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const club = await repo.getClub(slug, clubId);
  if (!club) throw new HttpError(404, `club not found: ${clubId}`);

  const catalogue = activeRequiredDocs(cfg);
  const docKey = docKeyForRole(catalogue, 'committee');
  if (!docKey) {
    throw new HttpError(
      409,
      'No document in the catalogue is marked as the committee list — assign the role in Required documents.',
    );
  }
  // Most recent parseable file, not files[0] — see roleSourceFile.
  const stored = roleSourceFile(club.docMeta?.[docKey], 'committee');
  if (!stored?.objectKey) {
    throw new HttpError(
      409,
      'This club has no stored committee list — upload it via document intake first.',
    );
  }
  if (typeof stored.size !== 'number' || stored.size <= 0 || stored.size > MAX_INTAKE_BYTES) {
    throw new HttpError(
      400,
      `stored file exceeds the ${MAX_INTAKE_BYTES / (1024 * 1024)}MB parse limit — replace it via document intake`,
    );
  }
  const noStore = (payload: unknown) => c.json(payload, 200, { 'Cache-Control': 'no-store' });
  if (!looksLikeSpreadsheet(stored.contentType, stored.objectKey)) {
    return noStore({
      status: 'unparseable',
      reason: 'not a spreadsheet (xlsx/xls/csv) — this looks like a scan, PDF, or Word doc',
    });
  }

  let bytes: Buffer;
  try {
    bytes = await readUploadObject(stored.objectKey);
  } catch (err) {
    console.error(`committee-extract: failed to read ${stored.objectKey}`, err);
    return noStore({ status: 'unparseable', reason: 'unable to read the stored file' });
  }
  if (isLegacyXlsBuffer(bytes)) {
    return noStore({
      status: 'unparseable',
      reason:
        "legacy .xls workbook — it can't be read automatically; view the document and type the details in",
    });
  }
  if (looksLikeCsv(stored.contentType, stored.objectKey)) {
    return noStore({
      status: 'unparseable',
      reason:
        "CSV file — it can't be read automatically; view the document and type the details in",
    });
  }
  // Decompression-bomb guard before exceljs inflates the stored file (workbook-zip-guard.ts).
  const zipCheck = checkWorkbookZip(bytes);
  if (!zipCheck.ok) {
    return noStore({
      status: 'unparseable',
      reason:
        zipCheck.kind === 'unreadable'
          ? 'unable to read the workbook — the file may be corrupted'
          : zipCheck.message,
    });
  }
  const wb = new ExcelJS.Workbook();
  try {
    // See the roster-intake parse route for why this cast is needed.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await wb.xlsx.load(bytes as any);
  } catch {
    return noStore({
      status: 'unparseable',
      reason: 'unable to read the workbook — the file may be corrupted',
    });
  }
  const candidates = parseCommitteeWorkbookAllSheets(wb);
  return noStore({ status: 'ok', candidates });
});

/**
 * POST /platform/tenants/:slug/clubs/:clubId/docs/:key/view-url — thin operator twin of
 * POST /clubs/:id/docs/:key/view-url (same on-record objectKey gate: the requested key
 * must already be on the club's docMeta, never an arbitrary bucket key), so the reps page
 * can show a committee PDF beside the manual invite form.
 */
app.post('/platform/tenants/:slug/clubs/:clubId/docs/:key/view-url', async (c) => {
  const slug = c.req.param('slug');
  const clubId = c.req.param('clubId');
  const key = c.req.param('key');
  const cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const club = await repo.getClub(slug, clubId);
  if (!club) throw new HttpError(404, 'club not found');
  const { objectKey: requested } = await c.req
    .json<{ objectKey?: string }>()
    .catch(() => ({}) as { objectKey?: string });
  const docMeta = club.docMeta ?? {};
  const docDef = requireStoredOrCatalogueDoc(cfg, key, club);
  let entry: { objectKey?: string; contentType?: string; size?: number } | undefined;
  if (isMultiFileDoc(docDef, docMeta[key])) {
    const norm = safeguardingMeta(docMeta[key]);
    // No objectKey requested (the reps page's committee preview holds no docMeta): for a
    // role doc, show the file the committee extract actually reads (roleSourceFile — most
    // recent parseable), not the oldest append; any other doc keeps the files[0] default.
    entry = requested
      ? norm.files.find((f) => f.objectKey === requested)
      : docDef?.role && !docDef.archived
        ? roleSourceFile(docMeta[key], docDef.role)
        : norm.files[0];
  } else {
    const meta = docMeta[key] as
      | { objectKey?: string; contentType?: string; size?: number }
      | undefined;
    entry = meta?.objectKey && (!requested || requested === meta.objectKey) ? meta : undefined;
  }
  if (!entry?.objectKey) throw new HttpError(404, 'no file on record for this document');
  // contentType + objectKey + size ride along so the operator committee preview can pick an
  // inline renderer (Word/Excel/PDF/image) and gate oversized files to the download path —
  // it holds no docMeta of its own, unlike the tenant modal.
  if (entry.objectKey.startsWith('local/') && isLocalUploadsMode()) {
    const url = `${new URL(c.req.url).origin}/local-uploads/${entry.objectKey}?ct=${encodeURIComponent(entry.contentType ?? 'application/pdf')}`;
    return c.json({
      viewUrl: url,
      contentType: entry.contentType,
      objectKey: entry.objectKey,
      size: entry.size,
    });
  }
  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: UPLOADS_BUCKET,
      Key: entry.objectKey,
      ResponseContentType: entry.contentType ?? 'application/pdf',
      ResponseContentDisposition: 'inline',
    }),
    { expiresIn: 900 },
  );
  return c.json({
    viewUrl: url,
    contentType: entry.contentType,
    objectKey: entry.objectKey,
    size: entry.size,
  });
});

/**
 * Operator-created shell club, seeded exactly like a self-signup (buildClubFromSpec +
 * the tenant's ACTIVE catalogue) but with NO chair/membership/Cognito provisioning:
 * the bulk doc-intake flow (and, in a later wave, the structure-intake wizard's inline
 * club creation) needs a club to attach uploads/teams to before its chair has ever
 * signed up, and the chair attaches later through the normal club-signup link (or an
 * admin invite). Collision pre-check mirrors POST /club-signup's (id AND name,
 * case-insensitive) so the same "name taken" story applies whether the club arrives
 * via self-signup or the operator console.
 */
async function createOperatorClub(
  slug: string,
  cfg: TenantConfig,
  spec: { name?: string; district?: string },
): Promise<Club> {
  const name = (spec.name ?? '').trim();
  if (!name) throw new HttpError(400, 'name is required');
  if (name.length > 80) throw new HttpError(400, 'name must be 80 characters or fewer');
  // clubIdFromName's output alphabet can collapse an all-punctuation name to ''
  // (see /club-signup) — operator input gets the same guard.
  const id = clubIdFromName(name);
  if (!id) throw new HttpError(400, 'club name must contain letters or numbers');
  const district = spec.district ?? '';
  if (!resolveDistricts(cfg).includes(district))
    throw new HttpError(400, `unknown district: ${district}`);
  const existing = await repo.listClubs(slug);
  const nameKey = name.toLowerCase();
  if (existing.some((cl) => cl.id === id || cl.name.trim().toLowerCase() === nameKey)) {
    throw new HttpError(409, 'a club with this name already exists');
  }
  const club = buildClubFromSpec({ name, district }, resolveRequiredDocs(cfg));
  try {
    await repo.createClub(slug, club);
  } catch (err) {
    // A concurrent create (operator double-click, or a race with a self-signup)
    // won the id between our pre-check and this put.
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new HttpError(409, 'a club with this name already exists');
    }
    throw err;
  }
  return club;
}

/** POST /platform/tenants/:slug/clubs — see createOperatorClub. */
app.post('/platform/tenants/:slug/clubs', async (c) => {
  const slug = c.req.param('slug');
  const cfg = await repo.getTenantConfig(slug);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const body = await c.req
    .json<{ name?: string; district?: string }>()
    .catch(() => ({}) as { name?: string; district?: string });
  const club = await createOperatorClub(slug, cfg, body);
  auditClub(null, club, 'create');
  return c.json(clientClub(club), 201);
});

/**
 * GET /platform/captains-report-scorecards?days=14&status=all — the scorecard answers in
 * captains reports across every tenant, one row per fixture pairing the home and away sides.
 * `days` (1–60, default 14) is the match-date window back from today; `status` keeps rows where
 * EITHER side has that status; `tenant` (optional) reads only that tenant (400 when unknown).
 * Rows are capped (newest first) with `truncated` when cut; `counts` are per status before the
 * status filter, and `tenantOptions` lists every tenant for the picker.
 */
app.get('/platform/captains-report-scorecards', async (c) => {
  const daysRaw = c.req.query('days');
  let days = CONSOLE_DAYS_DEFAULT;
  if (daysRaw !== undefined) {
    const n = Number(daysRaw);
    if (!Number.isInteger(n) || n < 1)
      throw new HttpError(400, 'days must be a positive whole number');
    days = Math.min(n, CONSOLE_DAYS_MAX);
  }
  const statusRaw = c.req.query('status') ?? 'all';
  if (!(CONSOLE_STATUSES as readonly string[]).includes(statusRaw))
    throw new HttpError(400, `status must be one of ${CONSOLE_STATUSES.join(', ')}`);
  const tenant = c.req.query('tenant') || undefined;
  if (tenant && !(await repo.getTenantConfig(tenant))) throw new HttpError(400, 'unknown tenant');
  const payload = await loadScorecardConsole(repo, {
    days,
    status: statusRaw as ConsoleStatusFilter,
    now: new Date(),
    ...(tenant ? { tenant } : {}),
  });
  return c.json(payload);
});

/** The setup milestone, before → after (operator-only entries: who stamped it is kept). */
const setupChanges = (before: TenantConfig, after: TenantConfig) =>
  diffFields(
    before as unknown as Record<string, unknown>,
    after as unknown as Record<string, unknown>,
    { fields: ['setupCompletedAt', 'setupCompletedBy'] },
  );

/**
 * POST /platform/tenants/:slug/setup-complete — stamp the operator's "setup done"
 * milestone (informational only; the client is already publicly live and every setting
 * stays editable). Records who + when. DELETE reopens. Kept OUT of the PUT merge-patch
 * so it's an explicit, audited action.
 */
app.post('/platform/tenants/:slug/setup-complete', async (c) => {
  const auth = c.get('auth')!;
  const slug = c.req.param('slug');
  // Direct put (NOT applyTenantConfigPatch — that strips these fields as a forgery guard).
  const config = await repo.getTenantConfig(slug);
  if (!config) throw new HttpError(404, 'tenant not found');
  const next: TenantConfig = { ...config, setupCompletedAt: now(), setupCompletedBy: auth.email };
  await repo.putTenantConfig(next);
  safeAudit(() =>
    auditTarget({
      type: 'tenant',
      id: slug,
      op: 'setup-complete',
      changes: setupChanges(config, next),
    }),
  );
  return c.json(next);
});

app.delete('/platform/tenants/:slug/setup-complete', async (c) => {
  const slug = c.req.param('slug');
  const config = await repo.getTenantConfig(slug);
  if (!config) throw new HttpError(404, 'tenant not found');
  // Drop the fields to reopen setup (putTenantConfig marshals with removeUndefinedValues).
  const next = { ...config };
  delete next.setupCompletedAt;
  delete next.setupCompletedBy;
  await repo.putTenantConfig(next);
  safeAudit(() =>
    auditTarget({
      type: 'tenant',
      id: slug,
      op: 'setup-reopen',
      changes: setupChanges(config, next),
    }),
  );
  return c.json(next);
});

/* ─── Fixture amendments (operator) ───
   The union's weekly "Summary Reminder Fixtures" workbook, uploaded on the operator console:
   the CLI's own parser, matcher and planner (reminder-fixtures.ts). `preview` writes nothing;
   `confirm` re-plans from the same file and refuses with 409 `plan_changed` (plus the fresh
   preview) when the COMPUTED plan moved since the preview, and 409 `clash_gate` when the plan
   would introduce a venue clash the operator has not acknowledged. The override is explicit:
   `overriddenClashKeys` must name every introduced clash by its pair key (the preview's
   `gate.introduced[].key`); there is no blanket flag, extra keys are ignored, and the backup
   records what was overridden and by whom. The keys stay out of the plan hash, so ticking
   never invalidates a preview. Rows that cannot apply (unmatched,
   ambiguous, unknown ground, played, unknown competition) skip with warnings, never block.
   Writes go through writeSeriesFromSnapshot (version-checked, medicoach outbox). Clubs are
   NOT notified (v1). Same base64 transport as the umpire appointments upload: xlsx, 2 MB. */

const AMENDMENTS_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const AMENDMENTS_MAX_BASE64_LENGTH = Math.ceil((AMENDMENTS_MAX_BYTES * 4) / 3) + 4;
/**
 * Pre-write backups of the series an upload touches, in the private Uploads bucket. The
 * leading underscore keeps the prefix out of reach of every presign/read route: those only
 * serve keys recorded under `<tenant>/<clubId>/` (assertOwnObjectKey) or `local/`, and a
 * tenant slug always starts with a letter (TENANT_SLUG_RE) — a plain `backups/` prefix
 * would be reachable by a tenant slugged "backups".
 */
const AMENDMENTS_BACKUP_PREFIX = repo.FIXTURE_AMENDMENTS_BACKUP_PREFIX;

async function planFixtureAmendmentsUpload(c: Context<HonoEnv>, slug: string) {
  const config = await repo.getTenantConfig(slug);
  if (!config) throw new HttpError(404, 'tenant not found');
  const body = (await c.req.json().catch(() => null)) as {
    filename?: unknown;
    dataBase64?: unknown;
    planHash?: unknown;
    skipRowIds?: unknown;
    relocateDraftClashes?: unknown;
    overriddenClashKeys?: unknown;
  } | null;
  const filename = typeof body?.filename === 'string' ? body.filename : '';
  const dataBase64 = typeof body?.dataBase64 === 'string' ? body.dataBase64 : '';
  if (!dataBase64) throw new HttpError(400, 'dataBase64 is required');
  if (dataBase64.length > AMENDMENTS_MAX_BASE64_LENGTH)
    throw new HttpError(413, 'the workbook is larger than 2 MB');
  if (filename && !/\.xlsx$/i.test(filename))
    throw new HttpError(400, 'upload the reminder fixtures sheet as an Excel .xlsx file');
  const skipRaw = body?.skipRowIds ?? [];
  if (
    !Array.isArray(skipRaw) ||
    skipRaw.length > 1000 ||
    skipRaw.some((x) => typeof x !== 'string' || x.length > 200)
  )
    throw new HttpError(400, 'skipRowIds must be a list of row ids');
  const relocate = body?.relocateDraftClashes ?? false;
  if (typeof relocate !== 'boolean')
    throw new HttpError(400, 'relocateDraftClashes must be true or false');
  // Pair keys of introduced clashes the operator acknowledged. Parsed for preview too (and
  // ignored there) so both routes refuse the same malformed body.
  const overriddenRaw = body?.overriddenClashKeys ?? [];
  if (
    !Array.isArray(overriddenRaw) ||
    overriddenRaw.length > 200 ||
    overriddenRaw.some((x) => typeof x !== 'string' || x.length > 400)
  )
    throw new HttpError(400, 'overriddenClashKeys must be a list of clash keys');
  const overridden = new Set(overriddenRaw as string[]);
  const buffer = Buffer.from(dataBase64, 'base64');
  // Every .xlsx is a zip: anything else (an old .xls, a CSV renamed) is refused unread.
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50)
    throw new HttpError(400, 'that file is not an Excel .xlsx workbook');
  assertWorkbookZipBounded(buffer);
  const rf = await import('./reminder-fixtures.js');
  const wb = new ExcelJS.Workbook();
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await wb.xlsx.load(buffer as any);
  } catch {
    throw new HttpError(400, 'unable to read the workbook — check the file is a valid .xlsx');
  }
  const parsed = await rf.parseReminderWorkbook(wb);
  if (!parsed.rows.length)
    throw new HttpError(400, 'no fixture rows were recognised in the workbook', {
      code: 'no_rows',
      sheets: parsed.sheets,
    });
  const [series, clubs, venues, results, officials] = await Promise.all([
    repo.listSeries(slug),
    repo.listClubs(slug),
    repo.listVenues(slug),
    repo.listFixtureResults(slug),
    repo.listFixtureOfficials(slug),
  ]);
  const aliases = venueAliasesFor(config);
  const rp = rf.planReminderAmendments({
    parsed,
    series,
    clubs,
    venues,
    aliases,
    playedRefs: new Set(
      results.filter((r) => !r.cleared).map((r) => `${r.seriesId}#${r.fixtureId}`),
    ),
    skipRowIds: skipRaw as string[],
    relocateDraftClashes: relocate,
    venueReason: 'Union reminder fixtures upload',
    gateMode: 'introduced',
  });
  const preview = rf.reminderPreview(rp, series, clubs);
  // Umpire appointments on every fixture the plan touches, so they get re-checked.
  const touched = new Set(rp.plan.diffs.map((d) => `${d.seriesId}#${d.fixtureId}`));
  preview.officials = officials
    .filter((o) => touched.has(`${o.seriesId}#${o.fixtureId}`))
    .map((o) => ({
      seriesId: o.seriesId,
      fixtureId: o.fixtureId,
      umpires: (o.umpires ?? []).map((u) => u.name),
      ...(o.referee ? { referee: o.referee.name } : {}),
    }));
  return {
    rf,
    config,
    filename,
    series,
    clubs,
    aliases,
    rp,
    preview,
    planHash: body?.planHash,
    overridden,
  };
}

app.post('/platform/tenants/:slug/fixture-amendments/preview', async (c) => {
  const { preview } = await planFixtureAmendmentsUpload(c, c.req.param('slug'));
  return c.json(preview);
});

app.post('/platform/tenants/:slug/fixture-amendments/confirm', async (c) => {
  const slug = c.req.param('slug');
  const auth = c.get('auth');
  const { rf, config, filename, series, clubs, aliases, rp, preview, planHash, overridden } =
    await planFixtureAmendmentsUpload(c, slug);
  if (typeof planHash !== 'string' || planHash !== rp.planHash)
    throw new HttpError(
      409,
      'The fixtures changed since your preview. Check the updated preview, then confirm again.',
      { code: 'plan_changed', preview },
    );
  // Every introduced clash must be acknowledged by pair key; extra or stale keys are ignored.
  const unacked = rp.introducedPairKeys.filter((k) => !overridden.has(k));
  if (unacked.length)
    throw new HttpError(
      409,
      `Blocked — the amendments would introduce ${unacked.length} venue clash(es) you have not overridden. Tick "Apply anyway" on each clash, or untick the rows involved${
        // Relocation only moves drafts: offer it only when a draft holds a blocking ground.
        preview.gate.introduced.some((x) => x.holderDraft) ? ' (or turn on draft relocation)' : ''
      } and preview again.`,
      { code: 'clash_gate', details: preview.gate },
    );
  if (!rp.gateVerdict.ok)
    throw new HttpError(409, `The plan cannot be applied: ${rp.gateVerdict.errors[0]}`, {
      code: 'plan_errors',
      errors: rp.gateVerdict.errors,
    });
  if (!rp.plan.diffs.length)
    throw new HttpError(400, 'nothing to apply — every row is already correct or skipped', {
      code: 'nothing_to_apply',
    });

  // Pre-write backup of every touched series as read. A failed backup aborts the write.
  const at = now();
  const byId = new Map(series.map((s) => [String(s.id), s]));
  const backupKey = `${AMENDMENTS_BACKUP_PREFIX}/${slug}/${at.replace(/[:.]/g, '-')}.json`;
  const backup = JSON.stringify({
    tenant: slug,
    at,
    by: auth?.email ?? 'unknown',
    filename,
    planHash: rp.planHash,
    ...(preview.gate.introduced.length
      ? {
          overriddenClashes: preview.gate.introduced.map((x) => ({
            key: x.key,
            line: `${x.date}${x.time ? ` ${x.time}` : ''} ${x.ground}: ${x.fixture} — with ${x.with}`,
          })),
        }
      : {}),
    series: rp.plan.touchedSeriesIds.map((id) => byId.get(id)),
  });
  if (isLocalUploadsMode()) {
    const filePath = path.join(process.env.LOCAL_UPLOADS_DIR!, backupKey);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, backup);
  } else {
    await s3.send(
      new PutObjectCommand({
        Bucket: UPLOADS_BUCKET,
        Key: backupKey,
        Body: backup,
        ContentType: 'application/json',
      }),
    );
  }

  const out = await rf.writeReminderPlan(repo, slug, series, rp, clubs, aliases, {
    origin: 'operator-upload',
  });
  const written = new Set(out.results.filter((r) => r.status === 'written').map((r) => r.seriesId));
  // Audit trail: each written series and every fixture it changed, as planned (the scope keeps
  // the first 25 targets and counts the rest).
  if (currentAuditScope())
    for (const next of rp.plan.next)
      if (written.has(String(next.id)) && byId.has(String(next.id)))
        safeAudit(() =>
          auditSeriesWrite(byId.get(String(next.id))!, next, {
            reveal: false,
            setSide: false,
            fixtures: true,
          }),
        );
  safeAudit(() =>
    auditSet({
      counts: {
        fixturesAmended: rp.plan.diffs.filter((d) => d.kind === 'patch' && written.has(d.seriesId))
          .length,
        draftMoves: rp.plan.moves.filter((m) => written.has(m.seriesId)).length,
        clashesOverridden: preview.gate.introduced.length,
      },
    }),
  );
  return c.json({
    backupKey,
    // Sheet amendments only; draft relocations are reported solely as draftMoves.
    fixturesAmended: rp.plan.diffs.filter((d) => d.kind === 'patch' && written.has(d.seriesId))
      .length,
    draftMoves: rp.plan.moves.filter((m) => written.has(m.seriesId)).length,
    clashesOverridden: preview.gate.introduced.length,
    series: out.results,
    splitSlotRisks: out.splitSlotRisks,
    medicoachSync: hasFeature(config, 'medicoachSync'),
    clubsNotified: false,
  });
});

/**
 * Audit trail: the names of the clubs a membership change adds or removes (only those —
 * the symmetric difference of `before` and `after`), for membershipChanges. A club that is
 * gone reads as its id.
 */
async function auditClubNames(
  tenant: string,
  before: readonly string[],
  after: readonly string[],
): Promise<(id: string) => string> {
  const changed = [
    ...before.filter((id) => !after.includes(id)),
    ...after.filter((id) => !before.includes(id)),
  ];
  const names = new Map<string, string>();
  await Promise.all(
    [...new Set(changed)].map(async (id) => {
      // Audit-only: a failed read is reported; the change then shows the id.
      const club = await auditOnlyRead(() => repo.getClub(tenant, id));
      if (auditKnown(club) && club?.name) names.set(id, club.name);
    }),
  );
  return (id) => names.get(id) ?? id;
}

/**
 * GET /admin/users — list every user in the tenant for the Team & Access roster.
 *
 * Lists from the marker GSI, then ENRICHES each via getUser: the markers carry only
 * {sub,email,role} and NOT clubIds, so a rep's club scope has no other source. This is
 * a bounded N+1 (team-sized N) and intentional. POPIA: first endpoint to bulk-return
 * member emails — admin-gated, consistent with the documented invite exception.
 *
 * Shape: [{ sub, email, role, clubIds, invitedAt, status }], status = lastLoginAt
 * ? 'active' : 'pending'.
 */
app.get('/admin/users', async (c) => {
  const ra = c.get('requestAuth')!;
  const roster = await repo.listTenantUsers(ra.tenant);
  const rows = await Promise.all(
    roster.map(async (entry) => {
      const profile = await repo.getUser(entry.sub);
      const membership = profile?.memberships.find((m) => m.tenantId === ra.tenant);
      return {
        sub: entry.sub,
        email: profile?.email ?? entry.email,
        // Authoritative role from memberships; fall back to the marker for a half-written user.
        role: membership?.role ?? (entry.role as 'admin' | 'rep'),
        clubIds: membership?.clubIds ?? [],
        invitedAt: membership?.invitedAt,
        status: profile?.lastLoginAt ? ('active' as const) : ('pending' as const),
      };
    }),
  );
  return c.json(rows);
});

/**
 * POST /admin/users — invite a user (admin): create the Cognito account + USER#
 * membership record, optionally send a staff invite, and return a copyable login link.
 *
 * Email is normalized server-side (trim + lowercase) so the stored email / gsi1sk can't
 * drift from the Cognito username (a casing mismatch would orphan the account on
 * offboard). A re-invite of an ALREADY-ACTIVE user (a membership for this tenant +
 * lastLoginAt set) is a 409, not a silent role/scope reset. Inviting an admin runs the
 * adminCount increment in the same transaction as the user write.
 */
app.post('/admin/users', async (c) => {
  const ra = c.get('requestAuth')!;
  const body = await c.req.json<{
    email?: string;
    role?: 'admin' | 'rep';
    clubIds?: string[];
    channels?: Channel[];
    link?: string;
  }>();
  const email = (body.email ?? '').trim().toLowerCase();
  if (!email) throw new HttpError(400, 'email required');
  // Validate format BEFORE Cognito: an address Cognito rejects ("Username should be an
  // email") would otherwise surface as an opaque 500 instead of a clear 400.
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'valid email required');
  const role: 'admin' | 'rep' = body.role === 'admin' ? 'admin' : 'rep';
  const clubIds = role === 'admin' ? [] : (body.clubIds ?? []);
  if (role === 'rep' && clubIds.length === 0)
    throw new HttpError(400, 'a rep must be scoped to at least one club');

  // Validate the optional invite link up front (so a bad link fails before provisioning).
  // Falls back to the request-derived app origin when no link is supplied.
  const loginUrl = await resolveLoginUrl(c, ra.tenant, body.link);
  if (body.channels !== undefined) validateChannels(body.channels);

  // Create (or reuse, for a multi-union invite) a CONFIRMED passwordless user.
  const sub = await provisionInviteUser(email);
  const existing = await repo.getUser(sub);
  const others = (existing?.memberships ?? []).filter((m) => m.tenantId !== ra.tenant);
  const prior = (existing?.memberships ?? []).find((m) => m.tenantId === ra.tenant);
  // Re-invite of an already-active user must not silently reset their role/clubIds.
  if (prior && existing?.lastLoginAt)
    throw new HttpError(409, 'user already active — use resend or edit role');

  const membership: Membership = {
    tenantId: ra.tenant,
    role,
    clubIds,
    // Keep the original invite stamp on a re-invite of a still-pending user.
    invitedAt: prior?.invitedAt ?? now(),
    invitedBy: prior?.invitedBy ?? ra.email,
  };
  const next: UserProfile = {
    // The rest of the profile (displayName, lastLoginAt …) is kept as it was.
    ...existing,
    sub,
    email,
    memberships: [...others, membership],
    onboardingSeen: existing?.onboardingSeen ?? {},
  };

  // adminCount delta = the admin-tier transition for this tenant: +1 when becoming an
  // admin, -1 when a re-invite demotes a still-pending admin to rep (else 0). The -1 case
  // routes through the transactional guard in writeUserGuarded, so re-inviting the only
  // admin down to rep is correctly blocked (409) instead of silently drifting the counter.
  const wasAdmin = prior?.role === 'admin';
  const delta: -1 | 0 | 1 =
    role === 'admin' && !wasAdmin ? 1 : role !== 'admin' && wasAdmin ? -1 : 0;
  await writeUserGuarded(ra.tenant, next, delta);
  await safeAudit(async () =>
    auditTarget({
      type: 'user',
      id: sub,
      label: email,
      op: 'create',
      changes: [
        ...(existing ? [] : diffFields(null, { email }, { fields: ['email'] })),
        ...membershipChanges(
          prior,
          membership,
          await auditClubNames(ra.tenant, prior?.clubIds ?? [], clubIds),
        ),
      ],
    }),
  );

  let results: SendResult[] | undefined;
  if (body.channels && body.channels.length > 0) {
    const orgName = await tenantOrgName(ra.tenant);
    ({ results } = await sendStaffInvite({
      email,
      orgName,
      channels: body.channels,
      link: loginUrl,
    }));
  }
  return c.json({ sub, email, loginUrl, ...(results ? { results } : {}) }, 201);
});

/**
 * PATCH /admin/users/:sub — change a user's role and/or club scope within THIS tenant.
 *
 * Filter-then-reattach (never replace the whole memberships array — that would strip the
 * user's access in OTHER tenants). Admins force clubIds:[]; reps must keep ≥1 club. A
 * demote (admin→rep) goes through the transactional last-admin guard and is followed by
 * a global sign-out so the just-demoted user can't reuse an elevated token. Returns the
 * updated tenant row.
 */
app.patch('/admin/users/:sub', async (c) => {
  const ra = c.get('requestAuth')!;
  const sub = c.req.param('sub');
  const body = await c.req.json<{ role?: 'admin' | 'rep'; clubIds?: string[] }>();

  const profile = await repo.getUser(sub);
  const current = profile?.memberships.find((m) => m.tenantId === ra.tenant);
  if (!profile || !current) throw new HttpError(404, 'user not found in this tenant');
  auditLabel('user', sub, profile.email);

  const role = body.role ?? current.role;
  if (role !== 'admin' && role !== 'rep') throw new HttpError(400, 'invalid role');
  const clubIds = role === 'admin' ? [] : (body.clubIds ?? current.clubIds);
  if (role === 'rep' && clubIds.length === 0)
    throw new HttpError(400, 'a rep must be scoped to at least one club');

  const others = profile.memberships.filter((m) => m.tenantId !== ra.tenant);
  const updated: Membership = { ...current, role, clubIds };
  const next: UserProfile = { ...profile, memberships: [...others, updated] };

  const demote = current.role === 'admin' && role === 'rep';
  const promote = current.role === 'rep' && role === 'admin';
  const delta: -1 | 0 | 1 = demote ? -1 : promote ? 1 : 0;
  await writeUserGuarded(ra.tenant, next, delta);
  await safeAudit(async () =>
    auditTarget({
      type: 'user',
      id: sub,
      op: 'update',
      changes: membershipChanges(
        current,
        updated,
        await auditClubNames(ra.tenant, current.clubIds, clubIds),
      ),
    }),
  );

  // Kill refresh tokens after a demote so no NEW elevated token can be minted (the
  // current one stays valid until it expires — bounded ≤ pool TTL window).
  if (demote) await adminGlobalSignOut(cognito, USER_POOL_ID, profile.email);

  return c.json({
    sub,
    email: profile.email,
    role,
    clubIds,
    invitedAt: updated.invitedAt,
    status: profile.lastLoginAt ? 'active' : 'pending',
  });
});

/**
 * DELETE /admin/users/:sub — remove a user's access to THIS tenant only.
 *
 * Filter-then-reattach to drop just this tenant's membership (mirrors erase-tenant): if
 * the user has no memberships left, fully offboard (deleteUser + Cognito delete); else
 * putUser with the rest. Removing an admin goes through the transactional last-admin
 * guard (blocks removing the last admin, incl. yourself). Then global sign-out.
 */
app.delete('/admin/users/:sub', async (c) => {
  const ra = c.get('requestAuth')!;
  const sub = c.req.param('sub');

  const profile = await repo.getUser(sub);
  const current = profile?.memberships.find((m) => m.tenantId === ra.tenant);
  if (!profile || !current) throw new HttpError(404, 'user not found in this tenant');
  auditLabel('user', sub, profile.email);

  const remaining = profile.memberships.filter((m) => m.tenantId !== ra.tenant);
  const wasAdmin = current.role === 'admin';

  if (remaining.length === 0) {
    // Full offboard. Guard the admin count BEFORE deleting so the last admin can't be
    // removed; on success drop the META item and the Cognito account. Unlike the PATCH /
    // partial-removal path (writeUserWithAdminDelta is one transaction), this decrement and
    // the deleteUser are NOT atomic — if deleteUser failed after the decrement, adminCount
    // would drift LOW, which only makes the guard stricter (never enables a lockout), so the
    // asymmetry is the safe direction; recountAdmins repairs any drift.
    if (wasAdmin) await guardAdminDecrement(ra.tenant);
    await repo.deleteUser(sub);
    await adminDeleteCognitoUser(cognito, USER_POOL_ID, profile.email);
  } else {
    const next: UserProfile = { ...profile, memberships: remaining };
    await writeUserGuarded(ra.tenant, next, wasAdmin ? -1 : 0);
  }
  await safeAudit(async () =>
    auditTarget({
      type: 'user',
      id: sub,
      op: 'delete',
      changes: membershipChanges(
        current,
        undefined,
        await auditClubNames(ra.tenant, current.clubIds, []),
      ),
    }),
  );
  // Revoke refresh tokens so removed access can't be re-minted on the next refresh.
  await adminGlobalSignOut(cognito, USER_POOL_ID, profile.email);
  return c.json({ ok: true });
});

/**
 * POST /admin/users/:sub/resend — re-send the staff invite (always allowed, even for an
 * active user who wants a fresh link). Returns the per-channel send results.
 */
app.post('/admin/users/:sub/resend', async (c) => {
  const ra = c.get('requestAuth')!;
  const sub = c.req.param('sub');
  const body = await c.req
    .json<{ channels?: Channel[]; link?: string }>()
    .catch(() => ({}) as { channels?: Channel[]; link?: string });

  const profile = await repo.getUser(sub);
  const membership = profile?.memberships.find((m) => m.tenantId === ra.tenant);
  if (!profile || !membership) throw new HttpError(404, 'user not found in this tenant');
  auditLabel('user', sub, profile.email);

  const channels =
    body.channels && body.channels.length > 0 ? body.channels : (['email'] as Channel[]);
  validateChannels(channels);
  const loginUrl = await resolveLoginUrl(c, ra.tenant, body.link);
  const orgName = await tenantOrgName(ra.tenant);
  const { results } = await sendStaffInvite({
    email: profile.email,
    orgName,
    channels,
    link: loginUrl,
  });
  auditSendCounts(results);
  return c.json({ results });
});

/**
 * PATCH /admin/users/:sub/email — correct a mistyped email for a member who hasn't signed
 * in yet, so the right person can log in. The pool uses email as a relocatable alias over
 * the immutable sub (see adminUpdateCognitoUserEmail), so this moves the sign-in identity
 * without touching any USER#{sub} key.
 *
 * Validate everything BEFORE mutating (mirrors POST /admin/users). Update Cognito BEFORE
 * DynamoDB so a DB-write failure still leaves the user able to log in under the new email.
 * Auto-resends the staff invite to the corrected address. Pending-only: an active user
 * already proved their address works (note: lastLoginAt is global to the sub, not per-tenant).
 */
app.patch('/admin/users/:sub/email', async (c) => {
  const ra = c.get('requestAuth')!;
  const sub = c.req.param('sub');
  const body = await c.req.json<{ email?: string; link?: string }>();

  const profile = await repo.getUser(sub);
  const membership = profile?.memberships.find((m) => m.tenantId === ra.tenant);
  if (!profile || !membership) throw new HttpError(404, 'user not found in this tenant');

  // Pending-only: an active user has already signed in, so their address works.
  if (profile.lastLoginAt)
    throw new HttpError(400, 'can only correct the address of a member who has not signed in yet');

  const email = (body.email ?? '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'valid email required');
  if (email === profile.email) throw new HttpError(400, 'email unchanged');

  // Collision: the marker listing already carries email — no per-row getUser fan-out needed.
  const roster = await repo.listTenantUsers(ra.tenant);
  if (roster.some((u) => u.sub !== sub && u.email === email))
    throw new HttpError(409, 'that email is already in use by another member');

  // Resolve link + org name up front so a bad link 400s before any mutation.
  const loginUrl = await resolveLoginUrl(c, ra.tenant, body.link);
  const orgName = await tenantOrgName(ra.tenant);

  // Relocate the Cognito sign-in alias (tries sub, falls back to the current email alias).
  // Map alias collision → 409, a still-bad address → 400, a missing account → 404.
  try {
    await adminUpdateCognitoUserEmail(cognito, USER_POOL_ID, sub, profile.email, email);
  } catch (err: unknown) {
    const name = (err as { name?: string }).name;
    if (name === 'AliasExistsException')
      throw new HttpError(409, 'that email is already in use by another account');
    if (name === 'InvalidParameterException')
      throw new HttpError(400, 'enter a valid email address');
    if (name === 'UserNotFoundException')
      throw new HttpError(404, 'this member’s sign-in account is missing — remove and re-invite');
    throw err;
  }

  // Persist the new email; reconcileUserMarkers refreshes every tenant marker (gsi1sk + email).
  await repo.putUser({ ...profile, email });
  safeAudit(() =>
    auditTarget({
      type: 'user',
      id: sub,
      label: email,
      op: 'email-change',
      changes: diffFields({ email: profile.email }, { email }, { fields: ['email'] }),
    }),
  );

  // Re-send the invite to the corrected address so they receive a working link.
  const { results } = await sendStaffInvite({
    email,
    orgName,
    channels: ['email'],
    link: loginUrl,
  });
  return c.json({ sub, email, status: 'pending', results });
});

// ───────────────── Admin: club self-registration link ─────────────────

/**
 * Whether the tenant has an active club signup link, since when, and when it stops working.
 * Never the token: the SPA reads this on every admin load, so the live credential is handed out
 * only by the audited copy route below. `expiresAt` is always present: a pointer from before
 * link expiry gets its derived date (created + 30 days, signup-links.ts), so the Settings card
 * can say when it stops working.
 */
app.get('/admin/club-signup-link', async (c) => {
  const ra = c.get('requestAuth')!;
  const cfg = await repo.getTenantConfig(ra.tenant);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const link = withLinkExpiry(cfg.clubSignupLink);
  return c.json(
    {
      clubSignupLink: link
        ? { createdAt: link.createdAt, ...(link.expiresAt ? { expiresAt: link.expiresAt } : {}) }
        : null,
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

/**
 * Copy the club signup link: the only read that returns the live token (the SPA builds the
 * /signup?t= URL). Audited as `link.copy`; the token is never recorded or logged. 404 when no
 * link is live: none, or one the public signup page would refuse as expired (signup-links.ts).
 */
app.post('/admin/club-signup-link/copy', async (c) => {
  const ra = c.get('requestAuth')!;
  const cfg = await repo.getTenantConfig(ra.tenant);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const link = cfg.clubSignupLink;
  if (!link?.token || (await signupPointerExpired(link, 'club-signup')))
    throw new HttpError(404, 'no active signup link');
  const shown = withLinkExpiry(link)!;
  return c.json(
    {
      clubSignupLink: {
        token: link.token,
        createdAt: link.createdAt,
        ...(shown.expiresAt ? { expiresAt: shown.expiresAt } : {}),
      },
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

/**
 * Whether a signup-link pointer is past the time the public signup routes stop accepting it, so
 * a copy would hand out a dead link. The same rule as `signupLinkExpired` on the TOKEN# item,
 * read off the pointer and without its use metrics: its own `expiresAt`; for a legacy pointer
 * (none), the kind's stored cutoff when one is set (link-legacy.ts), else created + 30 days.
 */
async function signupPointerExpired(
  link: { createdAt: string; expiresAt?: string },
  kind: 'club-signup' | 'official-signup',
  nowMs = Date.now(),
): Promise<boolean> {
  if (!link.expiresAt) {
    const cutoff = await unexpiringRefusedAfterMs(kind, repo.getLinkLegacyConfig);
    if (cutoff !== undefined) return cutoff <= nowMs;
  }
  const at = withLinkExpiry(link)?.expiresAt;
  const atMs = at ? Date.parse(at) : NaN;
  return Number.isFinite(atMs) && atMs <= nowMs;
}

/** A link pointer with its expiry filled in when it predates `expiresAt` (or null). */
function withLinkExpiry<T extends { createdAt: string; expiresAt?: string }>(
  link: T | undefined,
): T | null {
  if (!link) return null;
  if (link.expiresAt) return link;
  const created = Date.parse(link.createdAt);
  return Number.isFinite(created) ? { ...link, expiresAt: signupLinkExpiry(created).iso } : link;
}

/**
 * Mint a fresh club signup link. Single active link per tenant: the prior token
 * is revoked once the new one is stored, and the CONFIG pointer is written via a
 * targeted update so a concurrent Settings save can't clobber or resurrect it.
 */
app.post('/admin/club-signup-link', async (c) => {
  const ra = c.get('requestAuth')!;
  const cfg = await repo.getTenantConfig(ra.tenant);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const token = randomUUID();
  const createdAt = now();
  // Every new link expires (signup-links.ts): rotation mints a fresh 30 days.
  const expiry = signupLinkExpiry(Date.parse(createdAt));
  await repo.putSignupToken(token, ra.tenant, createdAt, expiry.epochSeconds);
  const oldToken = cfg.clubSignupLink?.token;
  if (oldToken && oldToken !== token) await repo.deleteToken(oldToken);
  const clubSignupLink = { token, createdAt, expiresAt: expiry.iso };
  await repo.updateClubSignupLink(ra.tenant, clubSignupLink);
  return c.json({ clubSignupLink });
});

/** Revoke the club signup link (token + pointer). Idempotent. */
app.delete('/admin/club-signup-link', async (c) => {
  const ra = c.get('requestAuth')!;
  const cfg = await repo.getTenantConfig(ra.tenant);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  if (cfg.clubSignupLink?.token) await repo.deleteToken(cfg.clubSignupLink.token);
  await repo.updateClubSignupLink(ra.tenant, null);
  return c.json({ ok: true });
});

// ───────────────── Admin: pending club signups (security plan Task 1.2) ─────────────────
// A club self-signup waits here until an admin of THIS tenant (requireAdmin on /admin/*, the
// tenant from the request) approves or rejects it. Both decisions are one conditional update
// (repo.claimPendingSignup), so a double click has one effect; a repeat answers 200 as a replay.

/** What the queue shows for one signup. `emailConfirmed`: the rep has signed in once. */
function pendingSignupView(r: PendingClubSignup) {
  return {
    clubId: r.clubId,
    clubName: r.clubName ?? '',
    district: r.district ?? '',
    repName: r.repName ?? '',
    repEmail: r.repEmail ?? '',
    repCell: r.repCell ?? '',
    submittedAt: r.submittedAt,
    emailConfirmed: !!r.emailProvenAt,
    status: r.status,
  };
}

/**
 * The tenant's live undecided club signups, oldest first (expired ones are removed on the way:
 * liveUndecidedSignups). Contact details: no-store.
 */
app.get('/admin/club-signups', async (c) => {
  const ra = c.get('requestAuth')!;
  const rows = (await liveUndecidedSignups(ra.tenant)).sort((a, b) =>
    a.submittedAt.localeCompare(b.submittedAt),
  );
  emitMetric(QUEUE_DEPTH_METRIC, {}, rows.filter((r) => !!r.emailProvenAt).length);
  safeAudit(() => auditSet({ counts: { signups: rows.length } }));
  return c.json(rows.map(pendingSignupView), 200, { 'Cache-Control': 'no-store' });
});

/** Whether `club` is the one this signup's approval wrote (a resumed or racing approve). */
const isClubOfSignup = (club: Club, rec: PendingClubSignup) =>
  club.onboardedVia === 'self-signup' && club.signupConsentAt === rec.submittedAt;

/**
 * Write the club an approved signup describes, built like the old self-signup did (slug id,
 * neutral affiliation, the rep as `exco.chair`, the tenant's active document catalogue) plus
 * the approval provenance. Idempotent: when the id is already taken by the club an earlier or
 * concurrent approve of this signup wrote, that club is returned with `created: false`; when
 * it is taken by any other club, null.
 */
async function writeSignupClub(
  cfg: TenantConfig | null,
  rec: PendingClubSignup,
): Promise<{ club: Club; created: boolean } | null> {
  const club = buildClubFromSpec(
    {
      id: rec.clubId,
      name: rec.clubName,
      district: rec.district,
      chair: rec.repName,
      chairEmail: rec.repEmail,
      chairCell: rec.repCell,
    },
    resolveRequiredDocs(cfg),
  );
  club.onboardedVia = 'self-signup';
  club.signupConsentAt = rec.submittedAt;
  club.signupApprovedAt = rec.decidedAt;
  club.signupApprovedBy = rec.decidedBy;
  club.changedBy = rec.decidedBy;
  try {
    await repo.createClub(rec.tenant, club);
    return { club, created: true };
  } catch (err: unknown) {
    if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    const there = await repo.getClub(rec.tenant, rec.clubId);
    return there && isClubOfSignup(there, rec) ? { club: there, created: false } : null;
  }
}

/** A decision read against one submission, while another has replaced it under the same id. */
const signupChanged = () =>
  new HttpError(
    409,
    'this signup changed since you opened it (a new submission, or another decision): review it again',
    { code: 'signup_changed' },
  );

/** Approvals stop once a tenant is being erased (or is gone): see repo.markTenantErasing. */
const tenantErasing = () =>
  new HttpError(409, 'this union is being erased: no signup can be approved', {
    code: 'tenant_erasing',
  });

const signupNameTaken = () =>
  new HttpError(
    409,
    'a club with that name or id now exists: reject this signup, or rename the existing club first',
    { code: 'name_taken' },
  );

/**
 * Approve a pending signup: write the club, give the rep their `rep` membership for it, and
 * close the row (contact fields removed). Refused (409 `email_unconfirmed`) until the rep has
 * signed in once with the emailed code. A repeat, or a concurrent second click, answers
 * `replayed: true` and changes nothing; an approve cut short half-way is finished by the next.
 */
app.post('/admin/club-signups/:clubId/approve', async (c) => {
  const ra = c.get('requestAuth')!;
  const tenant = ra.tenant;
  const clubId = c.req.param('clubId');
  let rec = await repo.getPendingSignup(tenant, clubId);
  if (!rec) throw new HttpError(404, 'no such club signup');
  if (rec.status === 'rejected')
    throw new HttpError(409, 'this signup was rejected', { code: 'signup_rejected' });
  if (rec.status === 'approved' && !rec.sub) {
    auditNoChange();
    return c.json({ clubId, status: 'approved', replayed: true });
  }
  if (rec.status === 'pending') {
    if (!rec.emailProvenAt)
      throw new HttpError(
        409,
        'the rep has not confirmed their email yet: they need to sign in once with the code we email them',
        { code: 'email_unconfirmed' },
      );
    // The submission this approve checked: the claim lands only on it, never on a new one
    // filed under the same id after a reject.
    const checked = { sub: rec.sub, submittedAt: rec.submittedAt };
    // A club created since the signup (by an admin or the operator) may now own the name or id.
    const nameKey = (rec.clubName ?? '').trim().toLowerCase();
    const taken = (await repo.listClubs(tenant)).find(
      (cl) => cl.id === rec!.clubId || cl.name.trim().toLowerCase() === nameKey,
    );
    if (taken && !isClubOfSignup(taken, rec)) throw signupNameTaken();
    if (!(await repo.tenantAcceptsApprovals(tenant))) throw tenantErasing();
    await repo.claimPendingSignup(tenant, clubId, 'approved', ra.email, now(), checked);
    // Winner or not, re-read: a concurrent approve may have claimed it first (then both finish
    // the same idempotent steps below), or a concurrent reject.
    rec = await repo.getPendingSignup(tenant, clubId);
    if (!rec) throw new HttpError(404, 'no such club signup');
    if (rec.submittedAt !== checked.submittedAt) throw signupChanged();
    if (rec.status === 'rejected')
      throw new HttpError(409, 'this signup was rejected', { code: 'signup_rejected' });
    if (!rec.sub) {
      auditNoChange();
      return c.json({ clubId, status: 'approved', replayed: true });
    }
  }
  // The erasure fence, read strongly just before anything is written: the erase-tenant CLI
  // fences the tenant, then waits out every request already past this check before it lists
  // anything, so an approval either lands before the listing (and is erased with the rest) or
  // is refused here.
  if (!(await repo.tenantAcceptsApprovals(tenant))) throw tenantErasing();
  const written = await writeSignupClub(await repo.getTenantConfig(tenant), rec);
  if (!written) {
    await repo.reopenPendingSignup(tenant, clubId);
    throw signupNameTaken();
  }
  await ensureSignupMembership(tenant, rec.sub, rec.repEmail ?? '', clubId);
  await repo.closePendingSignup(tenant, clubId, rec.sub);
  // One entry for the request that wrote the club; the second of two clicks records nothing.
  if (written.created) auditClub(null, written.club, 'create');
  else auditNoChange();
  return c.json({
    clubId,
    status: 'approved',
    ...(written.created ? {} : { replayed: true }),
  });
});

/**
 * Reject a pending signup: no club is written, the row is closed (contact fields removed),
 * and the rep's login is deleted when nothing else needs it (cleanupSignupLogin). A repeat
 * answers `replayed: true`. An approved signup cannot be rejected (delete the club instead).
 */
app.post('/admin/club-signups/:clubId/reject', async (c) => {
  const ra = c.get('requestAuth')!;
  const tenant = ra.tenant;
  const clubId = c.req.param('clubId');
  const rec = await repo.getPendingSignup(tenant, clubId);
  if (!rec) throw new HttpError(404, 'no such club signup');
  const won =
    rec.status === 'pending' &&
    (await repo.claimPendingSignup(tenant, clubId, 'rejected', ra.email, now(), {
      sub: rec.sub,
      submittedAt: rec.submittedAt,
    }));
  let finishing = rec;
  if (!won) {
    const after = (await repo.getPendingSignup(tenant, clubId)) ?? rec;
    // A new submission filed under this id since the admin opened the old one.
    if (after.status === 'pending' || after.submittedAt !== rec.submittedAt) throw signupChanged();
    if (after.status === 'approved')
      throw new HttpError(409, 'this signup was approved: delete the club instead', {
        code: 'signup_approved',
      });
    // Rejected and closed (no login left on the row): a true replay.
    if (!after.sub) {
      auditNoChange();
      return c.json({ clubId, status: 'rejected', replayed: true });
    }
    // Rejected but not finished (an earlier reject was cut short): finish it below.
    finishing = after;
  }
  // Pointer first (cleanupSignupLogin keeps a login any pointer still names), then the login,
  // then the row: until the row is closed it keeps the login's sub, so a reject cut short at
  // any step is finished by the next one.
  await repo.deleteSignupPointer(tenant, clubId, finishing.sub);
  await cleanupSignupLogin(finishing, 'rejected');
  await repo.closePendingSignup(tenant, clubId, finishing.sub);
  auditTarget({ type: 'club', id: clubId, label: finishing.clubName, op: 'signup-reject' });
  return c.json({ clubId, status: 'rejected' });
});

// ───────────────── Admin: official self-registration links ─────────────────

async function officialSignupUrl(
  c: Context<HonoEnv>,
  tenant: string,
  token: string,
): Promise<string> {
  const url = `${await resolveLoginUrl(c, tenant)}/officials/register?t=${encodeURIComponent(token)}`;
  assertLiveLinkBase(url);
  return url;
}

function signupRoleParam(c: Context<HonoEnv>): SignupRole {
  const role = c.req.param('role');
  if (!isSignupRole(role)) throw new HttpError(404, 'unknown register');
  return role;
}

/**
 * Whether the role has a self-registration link, since when, and when it stops working. Never
 * the URL. `expiresAt` is derived for a pointer from before link expiry (withLinkExpiry).
 */
app.get('/admin/official-signup-link/:role', async (c) => {
  const ra = c.get('requestAuth')!;
  const role = signupRoleParam(c);
  const cfg = await repo.getTenantConfig(ra.tenant);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const link = withLinkExpiry(cfg.officialSignupLinks?.[role]);
  const body = link
    ? {
        active: true,
        createdAt: link.createdAt,
        ...(link.expiresAt ? { expiresAt: link.expiresAt } : {}),
      }
    : { active: false };
  return c.json(body, 200, { 'Cache-Control': 'no-store' });
});

/**
 * Copy the role's self-registration link: the only read that returns the live URL. A bearer
 * credential (no-store), audited as `link.copy`; the token is never recorded or logged. 404 when
 * the role has no live link (none, or expired: signupPointerExpired).
 */
app.post('/admin/official-signup-link/:role/copy', async (c) => {
  const ra = c.get('requestAuth')!;
  const role = signupRoleParam(c);
  const cfg = await repo.getTenantConfig(ra.tenant);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const link = cfg.officialSignupLinks?.[role];
  if (!link?.token || (await signupPointerExpired(link, 'official-signup')))
    throw new HttpError(404, 'no active registration link');
  const shown = withLinkExpiry(link)!;
  return c.json(
    {
      url: await officialSignupUrl(c, ra.tenant, link.token),
      createdAt: link.createdAt,
      ...(shown.expiresAt ? { expiresAt: shown.expiresAt } : {}),
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

/** Mint (or rotate) the role's link; the previous token dies. Pointer via a targeted update. */
app.post('/admin/official-signup-link/:role', async (c) => {
  const ra = c.get('requestAuth')!;
  const role = signupRoleParam(c);
  const cfg = await repo.getTenantConfig(ra.tenant);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const token = randomUUID();
  const createdAt = now();
  const expiry = signupLinkExpiry(Date.parse(createdAt));
  const url = await officialSignupUrl(c, ra.tenant, token);
  await repo.putOfficialSignupToken(token, ra.tenant, role, createdAt, expiry.epochSeconds);
  const old = cfg.officialSignupLinks?.[role]?.token;
  if (old && old !== token) await repo.deleteToken(old);
  await repo.updateOfficialSignupLink(ra.tenant, role, {
    token,
    createdAt,
    expiresAt: expiry.iso,
  });
  auditTarget({ type: 'signup-link', id: role, op: 'mint' });
  return c.json({ url, createdAt, expiresAt: expiry.iso }, 200, { 'Cache-Control': 'no-store' });
});

/** Revoke the role's link (token + pointer). Idempotent. */
app.delete('/admin/official-signup-link/:role', async (c) => {
  const ra = c.get('requestAuth')!;
  const role = signupRoleParam(c);
  const cfg = await repo.getTenantConfig(ra.tenant);
  if (!cfg) throw new HttpError(404, 'tenant not found');
  const old = cfg.officialSignupLinks?.[role]?.token;
  if (old) await repo.deleteToken(old);
  await repo.updateOfficialSignupLink(ra.tenant, role, null);
  auditTarget({ type: 'signup-link', id: role, op: 'revoke' });
  return c.json({ ok: true }, 200, { 'Cache-Control': 'no-store' });
});

// ───────────────────── Admin: player clearances ─────────────────────

/** Every clearance in the tenant (cohort-wide), for the admin console. */
/**
 * Audit a player-register export. The .xlsx is generated client-side from rosters already
 * fetched, so this records only the client-reported event (actor / time / row count / scope)
 * — a best-effort compliance signal, NOT an authoritative or tamper-proof access trail (see
 * ExportLogEntry). Admin-only via the /admin/* middleware. The body is coerced, never
 * rejected: a malformed payload must still produce a record rather than 400 and lose the
 * audit event entirely.
 */
app.post('/admin/export-log', async (c) => {
  const ra = c.get('requestAuth')!;
  const { rowCount, scope, erroredClubs } = await c.req.json<{
    rowCount?: number;
    scope?: string;
    erroredClubs?: number;
  }>();
  await repo.putExportLog(ra.tenant, {
    id: randomUUID(),
    kind: 'player-export',
    by: ra.email,
    sub: ra.sub,
    at: now(),
    rowCount: Number(rowCount) || 0,
    scope: scope === 'filtered' ? 'filtered' : 'all',
    erroredClubs: Number(erroredClubs) || 0,
  });
  return c.json({ ok: true });
});

/**
 * Club-roster exports one admin may download per day (security plan Task 2.2). The register
 * export asks for one club at a time, so a full export of a 50-club union is 50; this allows
 * several full exports a day and stops a script draining the tenant on a loop.
 */
const PLAYER_EXPORT_CLUBS_PER_DAY = 300;

/**
 * The full player rows of one club, for the admin register's spreadsheet export (security plan
 * Task 2.2). The roster LIST no longer carries ID numbers, dates of birth, contacts, addresses or
 * guardians, so the export reads them here instead: admin-only (the /admin/* chain), canaries
 * excluded (fail closed), audited as a read with counts only, metered by the read-breadth meter,
 * and capped per admin per day (429 `export-daily-limit`).
 */
app.get('/admin/clubs/:id/players/export', async (c) => {
  const ra = c.get('requestAuth')!;
  const id = c.req.param('id');
  if (!(await takeDailyAllowance(ra.sub, 'EXPORT', PLAYER_EXPORT_CLUBS_PER_DAY)))
    throw new HttpError(
      429,
      'The daily export limit for your account has been reached. Try again tomorrow.',
      { code: 'export-daily-limit' },
    );
  const club = await repo.getClub(ra.tenant, id);
  if (!club) throw new HttpError(404, 'club not found');
  // Detection on the raw rows, then exclusion (rosterForCaller): an export of a club holding a
  // canary is the alarm, and the canary is never in the file.
  const players = await rosterForCaller('player-export', await repo.listPlayers(ra.tenant, id), {
    tenant: ra.tenant,
    actor: ra.sub,
  });
  safeAudit(() => auditSet({ counts: { players: players.length } }));
  await notePlayersRead(c, players);
  return c.json(players.map((p) => playerResponse(p, ra.membership)));
});

/**
 * Tenant-wide player erasure (POPIA "right to erasure"). Admin-only via the /admin/* chain.
 * Removes the person's rows at EVERY club in this organisation, every clearance naming them
 * (canonical + mirror, deleted outright, with snapshot ID docs + certificate PDFs + CERT#
 * items), registration reviews, veterans requests; scrubs captain's-report mentions; drops
 * pending report-open markers addressed to them. See repo.erasePlayerData.
 *
 * 404 only when NOTHING exists in any category — a person already removed via the per-club
 * delete (or a window-rejected-only registrant) has no player row but still has PII on
 * clearance rows, and that must stay erasable. 409 while a clearance naming them is pending
 * (or a row is clearance-pending), on a lost race with a concurrent clearance, and when a cached
 * scorecard kept changing under its scrub (aborted intact; retry). With the medicoach player
 * sync on (ADR 0019) the erasure queues an `erase` tombstone, so medicoach anonymises the player
 * on the next sync; without it, data already exported to Medicoach is not recalled. Returns
 * per-category counts.
 */
app.delete('/admin/players/:nk', async (c) => {
  const ra = c.get('requestAuth')!;
  try {
    const counts = await repo.erasePlayerData(ra.tenant, c.req.param('nk'), {
      by: ra.email ?? 'unknown',
      at: now(),
    });
    if (!counts) throw new HttpError(404, 'player not found');
    return c.json({ ok: true, counts });
  } catch (err: unknown) {
    // Refused BEFORE anything is touched (the bulk entry still closes as `failed`, as every
    // non-refusal 4xx does).
    if (err instanceof repo.PlayerErasureBlockedError) throw new HttpError(409, err.message);
    // Aborted before anything was deleted (earlier scorecards may already be scrubbed): a
    // plain retry finishes the job. Recorded, so the entry stays as `failed`.
    if (err instanceof repo.ScorecardScrubContentionError) {
      auditSet({ action: 'player.erase' });
      throw new HttpError(409, err.message);
    }
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      // A lost race part-way through the erase: recorded, so the entry stays as `failed`.
      auditSet({ action: 'player.erase' });
      throw new HttpError(409, 'player is mid-transfer — refresh and try again');
    }
    throw err;
  }
});

/**
 * GET /admin/insights/demographics — anonymised cohort histograms (age / gender /
 * race) for the Season Insights dashboard, plus the exact per-league split and the
 * unattributed remainder. Buckets only — no player rows leave the API (the repo
 * read is already projection-limited to the five fields the histograms need).
 * Admin-only via the /admin/* middleware chain. The shape is additive: the
 * top-level fields are a bare DemographicsSummary, so a consumer that ignores
 * perLeague/unattributed still works (no deploy-order break).
 * `unattributed.totalPlayers` is the direct materiality measurement for the
 * backfill-player-team decision (see docs/runbooks/backfill-player-team.md).
 */
app.get('/admin/insights/demographics', async (c) => {
  const ra = c.get('requestAuth')!;
  const [config, clubs] = await Promise.all([
    repo.getTenantConfig(ra.tenant),
    repo.listClubs(ra.tenant),
  ]);
  const players = await repo.listPlayerDemographics(
    ra.tenant,
    clubs.map((cl) => cl.id),
  );
  const leagueKeys = (config?.leagues ?? []).map((l) => l.key);
  const { perLeague, unattributed } = demographicsByLeague(players, clubs, leagueKeys);
  return c.json({ ...summarizeDemographics(players), perLeague, unattributed });
});

app.get('/admin/clearances', async (c) => {
  const ra = c.get('requestAuth')!;
  const list = await repo.listAllClearances(ra.tenant);
  // Two derived, never-stored hints per PENDING clearance, both omitted (never guessed) whenever
  // the evidence is missing — a whole-derivation fault OR a per-row unresolved source probe — and
  // the reject/reassign routes re-derive authoritatively before mutating:
  //
  //  - `predictedRejectCase` — what a reject would do, from the SAME repo.detectRejectCase the
  //    reject itself runs, so the console can label the confirm dialog per case (A / B / B″ /
  //    B′ / C / D) instead of inferring it client-side from a boolean. Computed for every pending
  //    clearance; a request-origin one is always 'A'. In the listing `destPending` is always true,
  //    so a REGISTRATION-origin case is derivable whenever its source probe resolved — absent ⇒
  //    the whole derivation failed, or this row's source probe was unresolved (throttled BatchGet).
  //    The console disables Reject when it is absent (a C/B″ reject creates/replaces a row at
  //    another club — the admin must see which case before confirming). Derived for PENDING only:
  //    a rejected card cannot predict whether Reopen will be blocked — the 409 toast covers that.
  //  - `sourceRostered` — retained for backward compatibility (deploy skew): whether the source
  //    club actually holds this player. Still drives the console's Reallocate offer. Only a
  //    pending REGISTRATION-origin clearance can be sourceless, so that slice is all it decorates.
  //    Omitted (not `false`) for an unresolved probe — "could not check" must never read as
  //    "not rostered", which would falsely offer Reallocate on a real transfer.
  //
  // Both ride on the batched projection repo.getRejectSourceProbes returns (the reject-detection
  // fields only — POPIA data-minimisation), plus a club-existence lookup so detection can tell
  // case C (source club exists, no row) from case D (no source club). Keys the BatchGet could not
  // resolve come back in `unresolved`; those rows get NEITHER hint.
  const pending = list.filter((x) => x.status === 'pending');
  const regPending = pending.filter((x) => x.origin === 'registration');
  let probes = new Map<string, repo.RejectSourceProbe>();
  let unresolved = new Set<string>();
  let clubExists = new Map<string, boolean>();
  let derived = true;
  try {
    ({ probes, unresolved } = await repo.getRejectSourceProbes(
      ra.tenant,
      regPending.map((x) => ({ clubId: x.fromClubId, naturalKey: x.playerNaturalKey })),
    ));
    const srcClubIds = [...new Set(regPending.map((x) => x.fromClubId))];
    const clubs = await Promise.all(srcClubIds.map((id) => repo.getClub(ra.tenant, id)));
    clubExists = new Map(srcClubIds.map((id, i) => [id, !!clubs[i]]));
  } catch (err) {
    derived = false;
    console.error('admin/clearances: predictedRejectCase derivation failed, omitting', err);
  }
  type AdminClearanceRow = AdminClearanceView & { predictedRejectCase?: repo.PredictedRejectCase };
  const view: AdminClearanceRow[] = list.map((x) => {
    if (!derived || x.status !== 'pending') return x;
    const key = `${x.fromClubId}#${x.playerNaturalKey}`;
    // A registration-origin row whose source probe could not be resolved gets NEITHER hint — a
    // guessed absence would mis-predict C/D and offer an action the server refuses.
    if (x.origin === 'registration' && unresolved.has(key)) return x;
    const probe = probes.get(key);
    const detection = repo.detectRejectCase({
      origin: x.origin,
      // A pending clearance's destination row is clearance-pending by construction; the reject
      // route re-reads the live dest row and downgrades a drifted case authoritatively.
      destPending: true,
      sourceRow: probe ?? null,
      sourceClubExists: clubExists.get(x.fromClubId) ?? false,
    });
    const row: AdminClearanceRow = { ...x };
    if (detection.predicted) row.predictedRejectCase = detection.predicted;
    // Legacy compat: source-holds-this-player, for pending registration-origin clearances only.
    if (x.origin === 'registration') row.sourceRostered = !!probe;
    return row;
  });
  safeAudit(() => auditSet({ counts: { clearances: view.length } }));
  return c.json(view);
});

/**
 * Union override: approve a clearance the source club has left unactioned, issuing it
 * on their behalf. Admin-only (the /admin/* middleware enforces it). There is no longer
 * a time window — any still-pending clearance can be overridden.
 *
 * The optional `reason` exists because override is doing double duty. It is also the only exit
 * for a clearance that should never have existed — a junk registration from a leaked link, or
 * a player who named a club they never played for — since reject is refused for sourceless
 * clearances and deletion is blocked while pending. (Disposal is: override, then DELETE the
 * now-active player, which also purges their ID docs from S3.) Without a note the resolved
 * record reads as "the Union approved this transfer" for a transfer that never happened, and
 * this history is read for disputes. The note is how it says otherwise.
 *
 * On success both clubs' chairmen get a best-effort email heads-up that the transfer
 * was issued (notifyClearanceResolved) — never failing the request.
 */
app.post('/admin/clearances/:cid/override', async (c) => {
  const ra = c.get('requestAuth')!;
  const cid = c.req.param('cid');
  const body = await c.req.json<{
    fromClubId?: string;
    version?: number;
    reason?: string;
    issueCertificate?: boolean;
  }>();
  if (!body.fromClubId) throw new HttpError(400, 'fromClubId required');
  // Override completes the transfer (every variant): blocked while windows are closed.
  assertRegistrationOpen(await getTenantConfigCached(c, ra.tenant));
  if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 500)) {
    throw new HttpError(400, 'reason must be a string of at most 500 characters');
  }
  if (body.issueCertificate !== undefined && typeof body.issueCertificate !== 'boolean') {
    throw new HttpError(400, 'issueCertificate must be a boolean');
  }
  // Unticked by admins disposing of a junk clearance (override, then DELETE the player): no
  // certificate may ever assert a transfer that never happened — recorded on the clearance so
  // the lazy issue-on-view path refuses too.
  const declineCertificate = body.issueCertificate === false;
  const current = await repo.getClearance(ra.tenant, body.fromClubId, cid);
  if (!current) throw new HttpError(404, 'clearance not found');
  if (current.status !== 'pending') throw new HttpError(409, 'clearance already resolved');
  try {
    const resolved = await repo.resolveClearance(ra.tenant, body.fromClubId, cid, {
      mode: 'admin',
      at: now(),
      by: ra.email,
      reason: body.reason?.trim() || undefined,
      certificateDeclined: declineCertificate,
      expectedVersion: body.version,
    });
    auditClearance(current, resolved, 'override');
    // Best-effort: email BOTH clubs' chairmen that the union issued the transfer (never fails
    // the request). See notifyClearanceResolved re: email-only, no daily cap, destination chair.
    await notifyClearanceResolved(ra.tenant, resolved, 'approved', ra.email, () =>
      adminClearanceLinkOrigin(c, ra.tenant),
    );
    const cert = declineCertificate ? {} : await issueOnResolve(ra.tenant, resolved);
    return c.json({ ...repo.publicClearance(resolved), ...cert });
  } catch (err) {
    if (err instanceof VersionConflictError) throw new HttpError(409, 'clearance changed; refetch');
    if (err instanceof repo.PlayerExistsAtDestinationError) throw new HttpError(409, err.message);
    if (err instanceof repo.DestinationClubGoneError) throw new HttpError(409, err.message);
    throw err;
  }
});

/** Admin twin of the club certificate view-url (any clearance in the tenant). */
app.post('/admin/clearances/:cid/certificate/view-url', async (c) => {
  const ra = c.get('requestAuth')!;
  const cid = c.req.param('cid');
  const body = await c.req.json<{ fromClubId?: string }>();
  if (!body.fromClubId) throw new HttpError(400, 'fromClubId required');
  const clearance = await repo.getClearance(ra.tenant, body.fromClubId, cid);
  if (!clearance) throw new HttpError(404, 'clearance not found');
  return c.json(await certificateViewUrl(c, ra.tenant, clearance));
});

/**
 * Revoke a clearance's certificate (union admin). The registry item and both clearance rows are
 * marked revoked; the public verify page then shows status only. Irreversible by design — a
 * corrected certificate is a fresh issue, not an un-revoke.
 */
app.post('/admin/clearances/:cid/certificate/revoke', async (c) => {
  const ra = c.get('requestAuth')!;
  const cid = c.req.param('cid');
  const body = await c.req.json<{ fromClubId?: string; reason?: string }>();
  if (!body.fromClubId) throw new HttpError(400, 'fromClubId required');
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason || reason.length > 500) {
    throw new HttpError(400, 'reason is required (at most 500 characters)');
  }
  const clearance = await repo.getClearance(ra.tenant, body.fromClubId, cid);
  if (!clearance) throw new HttpError(404, 'clearance not found');
  const meta = clearance.certificateMeta;
  if (!meta) throw new HttpError(404, 'no certificate has been issued for this clearance');
  // A registry item lost to a mid-issue crash is restored first, so it can be revoked.
  await ensureCertificateRecord(ra.tenant, clearance);
  const record = await repo.revokeCertificate(meta.serial, { by: ra.email, reason, at: now() });
  if (!record) throw new HttpError(409, 'certificate already revoked');
  auditClearance(clearance, clearance, 'revoke-certificate', {
    changes: [
      { field: 'certificateStatus', from: 'issued', to: 'revoked' },
      { field: 'reason', masked: true },
    ],
  });
  return c.json({ serial: record.serial, status: record.status, revokedAt: record.revokedAt });
});

/**
 * Union reallocation: move a SOURCELESS pending clearance to the club the player actually
 * left. Admin-only. Two shapes qualify, and the test is the same for both — the current
 * source club holds no row for this player:
 *   - a directory entry, for a club that has since registered (possibly under a name that
 *     slugs differently from the entry);
 *   - a real on-system club the player named but never played for — a mis-picked club, or
 *     one whose roster the player was never on.
 * After the move the clearance is a normal registration-origin one — the new club's rep sees
 * it in their portal and issues it via the usual flow (or the union office overrides or rejects
 * it; reject is admin-only).
 *
 * Refused once the source club holds the player: the clearance is then genuinely in that
 * club's queue (it may be mid-review) and yanking it out from under them would be wrong.
 * That guard also makes the move safe mechanically — reassignClearanceSource writes a
 * placeholder at the NEW source and never touches the old partition, so a source row left
 * behind would be stranded 'clearance-pending' forever.
 */
app.post('/admin/clearances/:cid/reassign', async (c) => {
  const ra = c.get('requestAuth')!;
  const cid = c.req.param('cid');
  const body = await c.req.json<{
    fromClubId?: string;
    newFromClubId?: string;
    version?: number;
  }>();
  if (!body.fromClubId || !body.newFromClubId) {
    throw new HttpError(400, 'fromClubId and newFromClubId required');
  }
  if (body.newFromClubId === body.fromClubId) {
    throw new HttpError(400, 'the clearance is already assigned to that club');
  }
  const current = await repo.getClearance(ra.tenant, body.fromClubId, cid);
  if (!current) throw new HttpError(404, 'clearance not found');
  if (current.status !== 'pending') throw new HttpError(409, 'clearance already resolved');
  if (current.origin !== 'registration') {
    throw new HttpError(400, 'only registration-origin clearances can be reallocated');
  }
  if (body.newFromClubId === current.toClubId) {
    throw new HttpError(400, 'source cannot be the destination club');
  }
  // A directory entry whose slug a real club has since claimed under the SAME name is almost
  // certainly the club the player meant: the clearance is in that club's queue now (it may be
  // mid-review) and an admin must not yank it out from under them.
  if (current.fromClubDirectory && (await repo.getClub(ra.tenant, current.fromClubId))) {
    throw new HttpError(409, 'that club is now on the system — its rep must action the clearance');
  }
  // Otherwise reallocation is safe exactly when the clearance is SOURCELESS — the current
  // source club holds no row for this player — because reassignClearanceSource writes a
  // placeholder at the NEW source and never touches the old partition, so a source row left
  // behind would be stranded 'clearance-pending' forever. Sourceless also means that club
  // cannot action the clearance on an informed basis, which is what makes reallocation the
  // right tool rather than a yank away from a rep who could have decided.
  if (await repo.getPlayer(ra.tenant, current.fromClubId, current.playerNaturalKey)) {
    throw new HttpError(
      409,
      'that club holds this player on its roster — its rep must action the clearance',
    );
  }
  const newFromClub = await repo.getClub(ra.tenant, body.newFromClubId);
  if (!newFromClub) throw new HttpError(404, 'target club not found');
  try {
    const reassigned = await repo.reassignClearanceSource(
      ra.tenant,
      body.fromClubId,
      cid,
      newFromClub,
      {
        expectedVersion: body.version,
      },
    );
    auditClearance(current, reassigned, 'reassign');
    // The clearance just landed in a NEW club's queue — often a directory clearance
    // finally reaching a real club — so its chairman gets the same heads-up a freshly
    // created clearance would have produced. Best-effort; never fails the reassign.
    const tenantConfig = await getTenantConfigCached(c, ra.tenant).catch(() => null);
    await notifyClearanceOpened(ra.tenant, tenantConfig, newFromClub, reassigned, ra.email, {
      bypassCap: true,
    });
    return c.json(repo.publicClearance(reassigned));
  } catch (err) {
    if (err instanceof VersionConflictError) throw new HttpError(409, 'clearance changed; refetch');
    if (err instanceof repo.PlayerExistsAtSourceError) {
      throw new HttpError(
        409,
        'the player already has a record at that club — use the normal clearance flow or override instead',
      );
    }
    if (err instanceof repo.DestinationClubGoneError) throw new HttpError(409, err.message);
    throw err;
  }
});

/**
 * Union reject: decline a pending clearance on the clubs' behalf. Admin-only (the /admin/*
 * middleware enforces it). Reject now CANCELS THE MOVE — the player ends up active at the source
 * club, whatever shape the clearance is (request / registration / placeholder / directory) — and
 * is REVERSIBLE via POST …/reopen. There is no per-shape guard: repo.rejectClearance detects the
 * case from the live rows and reject is always available on a pending clearance. It writes no
 * terminal `clearance-rejected` row and purges nothing (the snapshot needs the objects). The
 * response carries `rejectOutcome` so the console can toast truthfully. Junk registrations are
 * still disposed of via override-then-delete (reject would hand the registration to the named
 * club) — see the override route and docs/runbooks/backfill-declared-club-clearance.md.
 *
 * On success both clubs' chairmen get a best-effort email heads-up that the transfer was
 * declined (notifyClearanceResolved) — the reason and the per-outcome copy ride the email,
 * and the notify never fails the request.
 */
app.post('/admin/clearances/:cid/reject', async (c) => {
  const ra = c.get('requestAuth')!;
  const cid = c.req.param('cid');
  const body = await c.req.json<{ fromClubId?: string; version?: number; reason?: string }>();
  if (!body.fromClubId) throw new HttpError(400, 'fromClubId required');
  if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 500)) {
    throw new HttpError(400, 'reason must be a string of at most 500 characters');
  }
  const current = await repo.getClearance(ra.tenant, body.fromClubId, cid);
  if (!current) throw new HttpError(404, 'clearance not found');
  if (current.status !== 'pending') throw new HttpError(409, 'clearance already resolved');
  try {
    const rejected = await repo.rejectClearance(ra.tenant, body.fromClubId, cid, {
      at: now(),
      by: ra.email,
      reason: body.reason?.trim() || undefined,
      expectedVersion: body.version,
    });
    auditClearance(current, rejected, 'reject');
    // Best-effort: email BOTH clubs' chairmen that the union declined the transfer (never fails
    // the request). The reject reason rides the email — see notifyClearanceResolved.
    await notifyClearanceResolved(ra.tenant, rejected, 'rejected', ra.email, () =>
      adminClearanceLinkOrigin(c, ra.tenant),
    );
    return c.json(repo.publicClearance(rejected));
  } catch (err) {
    if (err instanceof VersionConflictError) throw new HttpError(409, 'clearance changed; refetch');
    if (err instanceof repo.DestinationClubGoneError) throw new HttpError(409, err.message);
    if (err instanceof repo.SourceClubGoneError) throw new HttpError(409, err.message);
    throw err;
  }
});

/**
 * Union reopen: reverse a rejected clearance (rejected → pending), restoring the pre-reject rows
 * from the snapshot the reject stored. Admin-only. The inverse of reject, and repeatable
 * (reject → reopen → reject → reopen). 404 unknown; 409 if the clearance is not rejected —
 * `clearance is already open` when still pending, `an issued clearance cannot be reopened` for an
 * approved/admin-overridden one. repo.reopenClearance drift errors all map to 409:
 * VersionConflictError → `clearance changed; refetch`; ClearanceReopenBlockedError (rows moved /
 * legacy reject with no snapshot) / PlayerExistsAtDestinationError / DestinationClubGoneError /
 * SourceClubGoneError → `err.message`. On success BOTH chairs get a best-effort `clearance-reopened`
 * notice (source: it must decide again; destination: heads-up only) — never failing the request.
 */
app.post('/admin/clearances/:cid/reopen', async (c) => {
  const ra = c.get('requestAuth')!;
  const cid = c.req.param('cid');
  const body = await c.req.json<{ fromClubId?: string; version?: number }>();
  if (!body.fromClubId) throw new HttpError(400, 'fromClubId required');
  const current = await repo.getClearance(ra.tenant, body.fromClubId, cid);
  if (!current) throw new HttpError(404, 'clearance not found');
  if (current.status !== 'rejected') {
    throw new HttpError(
      409,
      current.status === 'pending'
        ? 'clearance is already open'
        : 'an issued clearance cannot be reopened',
    );
  }
  try {
    const reopened = await repo.reopenClearance(ra.tenant, body.fromClubId, cid, {
      at: now(),
      by: ra.email,
      expectedVersion: body.version,
    });
    auditClearance(current, reopened, 'reopen');
    // Best-effort: tell BOTH clubs' chairmen the union reopened the clearance (never fails the
    // request). Source and destination get different copy — see notifyClearanceReopened.
    const tenantConfig = await getTenantConfigCached(c, ra.tenant).catch(() => null);
    await notifyClearanceReopened(ra.tenant, tenantConfig, reopened, ra.email, () =>
      adminClearanceLinkOrigin(c, ra.tenant),
    );
    return c.json(repo.publicClearance(reopened));
  } catch (err) {
    if (err instanceof VersionConflictError) throw new HttpError(409, 'clearance changed; refetch');
    if (err instanceof repo.ClearanceReopenBlockedError) throw new HttpError(409, err.message);
    if (err instanceof repo.PlayerExistsAtDestinationError) throw new HttpError(409, err.message);
    if (err instanceof repo.DestinationClubGoneError) throw new HttpError(409, err.message);
    if (err instanceof repo.SourceClubGoneError) throw new HttpError(409, err.message);
    throw err;
  }
});

/**
 * Union "Send reminder": re-send the pending-clearance notice (email + WhatsApp when the tenant's
 * `whatsappInvites` is on) to the SOURCE chair. Admin-only. Bypasses the creation daily cap and
 * logs comm-log kind `clearance-reminder` (never `clearance`, so it cannot consume that cap).
 * At most one reminder per clearance per tenant day: the route claims the same INVITE# marker the
 * ClearanceReminders cron uses (see clearance-reminder.ts), so a second click — from any tab — or
 * that day's cron run gets 409. 404 unknown; 409 not pending; 422 when the source club is not on
 * the system (a directory source has no chair to remind).
 *
 * `reminded` is false when every channel skipped (no usable chair contact) or failed: nothing was
 * delivered, so the day's claim is released — fix the chair's details and retry the same day —
 * and the comm-log rows (kept for the audit trail) never count toward the reminder cadence.
 */
app.post('/admin/clearances/:cid/remind', async (c) => {
  const ra = c.get('requestAuth')!;
  const cid = c.req.param('cid');
  const body = await c.req.json<{ fromClubId?: string }>();
  if (!body.fromClubId) throw new HttpError(400, 'fromClubId required');
  const clearance = await repo.getClearance(ra.tenant, body.fromClubId, cid);
  if (!clearance) throw new HttpError(404, 'clearance not found');
  if (clearance.status !== 'pending') throw new HttpError(409, 'clearance already resolved');
  const fromClub = await repo.getClub(ra.tenant, body.fromClubId);
  if (!fromClub) throw new HttpError(422, 'source club is not on the system');
  const tenantConfig = await getTenantConfigCached(c, ra.tenant).catch(() => null);
  // A reminder asks the source chair to complete a transfer they cannot complete while closed.
  assertRegistrationOpen(tenantConfig);
  const channels: Channel[] = hasFeature(tenantConfig, 'whatsappInvites', true)
    ? ['email', 'whatsapp']
    : ['email'];
  // Resolve the link origin BEFORE claiming the day's marker: it reads the public label (ADR
  // 0024), and a throw after the claim would hold it with nothing sent. A failed read degrades
  // to a link-less notice, as notifyClearanceOpened does.
  const linkOrigin = await adminClearanceLinkOrigin(c, ra.tenant).catch((err: unknown) => {
    console.error(`clearance remind: web origin lookup failed for ${ra.tenant}`, err);
    return null;
  });
  const portalLink = clearanceChairLink(linkOrigin, fromClub.id, cid);
  // Canary players are never messaged about (security plan 0.2; fails closed).
  if (await canarySendRefused(ra.tenant, clearance.playerNaturalKey))
    throw new HttpError(422, 'no reminder can be sent for this clearance');
  const today = tenantDate();
  const key = clearanceReminderClaimKey(cid, today);
  const replay = await repo.claimInviteSend(
    ra.tenant,
    fromClub.id,
    key,
    channels,
    'clearance-reminder',
  );
  if (replay) throw new HttpError(409, 'already reminded today');
  let results: SendResult[];
  try {
    ({ results } = await sendClearanceNotice({
      chair: chairContactOf(fromClub),
      fromClubName: fromClub.name,
      playerName: clearance.playerName,
      toClubName: clearance.toClubName,
      ...(portalLink ? { portalLink } : {}),
      channels,
    }));
  } catch (err) {
    await repo.releaseInviteClaim(ra.tenant, fromClub.id, key).catch((releaseErr) => {
      console.error(`clearance remind: could not release ${key}`, releaseErr);
    });
    throw err;
  }
  const reminded = results.some((r) => r.status === 'sent');
  auditSendCounts(results);
  auditClearance(clearance, clearance, 'remind');
  if (reminded) {
    await repo.completeInviteSend(ra.tenant, fromClub.id, key, results);
  } else {
    await repo.releaseInviteClaim(ra.tenant, fromClub.id, key);
  }
  await repo.appendClubCommEvents(
    ra.tenant,
    fromClub.id,
    clearanceReminderCommEvents(clearance, results, today, now(), ra.email),
  );
  return c.json({ results, reminded });
});

// ───────────────────── Admin: player document requests ─────────────────────

/** Most players one "Request ID document" send may address (bounded per-request work). */
const DOC_REQUEST_MAX_PLAYERS = 200;

/** The base a doc-request email link uses: the tenant's canonical origin, never the request's. */
const docRequestLinkOrigin = async (tenant: string) =>
  (await tenantWebOrigin(tenant)) ?? captainsReportLinkBase();

/**
 * Pending/completed document requests for the admin player register's "ID doc requested"
 * indicator. One partition Query; served as {clubId, naturalKey, docKey, status, dates} only.
 */
app.get('/admin/doc-requests', async (c) => {
  const ra = c.get('requestAuth')!;
  const list = await repo.listDocRequests(ra.tenant);
  return c.json(
    list.map((r) => ({
      clubId: r.clubId,
      naturalKey: r.naturalKey,
      docKey: r.docKey,
      status: r.status,
      createdAt: r.createdAt,
      lastSentAt: r.lastSentAt ?? r.createdAt,
      linkExpiresAt: r.linkExpiresAt,
      ...(r.completedAt ? { completedAt: r.completedAt } : {}),
    })),
  );
});

/**
 * "Request ID document": email + WhatsApp each selected player a personal signed link
 * (`/d/<token>`) to upload the document. Admin-only. Targeted reads only (one GetItem per
 * player/club/request — never a scan). Per player: minors and players with no usable channel
 * are skipped and reported (no request is created); a pending request at the same club is
 * extended and re-signed; otherwise a fresh request is minted. Idempotent per
 * (request, `idempotencyKey`) via the NOTIFY#docreq# ledger — a replayed POST sends nothing and
 * reports the stored outcome; a claim whose every channel failed is released for a retry.
 */
app.post('/admin/doc-requests', async (c) => {
  const ra = c.get('requestAuth')!;
  const body = ((await c.req.json().catch(() => null)) ?? {}) as {
    players?: unknown;
    docKey?: unknown;
    idempotencyKey?: unknown;
  };
  const docKey = typeof body.docKey === 'string' ? body.docKey : 'idDoc';
  const doc = DOC_REQUEST_DOCS[docKey];
  if (!doc) throw new HttpError(400, `unknown document "${docKey}"`);
  if (typeof body.idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(body.idempotencyKey))
    throw new HttpError(400, 'idempotencyKey required');
  const idempotencyKey = body.idempotencyKey;
  if (!Array.isArray(body.players) || body.players.length === 0)
    throw new HttpError(400, 'select at least one player');
  if (body.players.length > DOC_REQUEST_MAX_PLAYERS)
    throw new HttpError(400, `at most ${DOC_REQUEST_MAX_PLAYERS} players per request`);
  const targets: Array<{ clubId: string; naturalKey: string }> = [];
  const seen = new Set<string>();
  for (const p of body.players as Array<{ clubId?: unknown; naturalKey?: unknown }>) {
    if (typeof p?.clubId !== 'string' || typeof p?.naturalKey !== 'string' || !p.naturalKey)
      throw new HttpError(400, 'each player needs clubId and naturalKey');
    const k = `${p.clubId}\u0000${p.naturalKey}`;
    if (seen.has(k)) continue;
    seen.add(k);
    targets.push({ clubId: p.clubId, naturalKey: p.naturalKey });
  }

  const cfg = await getTenantConfigCached(c, ra.tenant).catch(() => null);
  const whatsappOn = hasFeature(cfg, 'whatsappInvites', true);
  const whatsappUsable = whatsappOn && playerDocRequestTemplateReady();
  const channels: Channel[] = whatsappOn ? ['email', 'whatsapp'] : ['email'];
  const orgName = cfg ? orgCopy(cfg).name : ra.tenant;
  const origin = await docRequestLinkOrigin(ra.tenant);
  const secret = captainsReportLinkSecret();
  const clubCache = new Map<string, Promise<Club | null>>();
  const clubOf = (id: string) => {
    if (!clubCache.has(id)) clubCache.set(id, repo.getClub(ra.tenant, id));
    return clubCache.get(id)!;
  };

  const results: Array<{
    clubId: string;
    naturalKey: string;
    displayName: string;
    status: DocRequestSendStatus;
  }> = [];
  const perClub = new Map<string, SendResult[]>();
  const nowMs = Date.now();
  const at = new Date(nowMs).toISOString();

  // A canary player is never messaged (security plan 0.2; fails closed): it reads as not found.
  // An unreadable canary config refuses the whole request before anything is claimed or sent
  // (503, retry), never a silent "not found" for a real player.
  const canaryDecisions = await Promise.all(
    targets.map((t) => canarySendDecision(ra.tenant, t.naturalKey)),
  );
  if (canaryDecisions.includes('unavailable'))
    throw new HttpError(503, 'could not check the selected players right now — try again');
  for (const [i, t] of targets.entries()) {
    const player =
      canaryDecisions[i] === 'canary'
        ? null
        : await repo.getPlayer(ra.tenant, t.clubId, t.naturalKey);
    const club = player ? await clubOf(t.clubId) : null;
    if (!player || !club) {
      results.push({ ...t, displayName: 'Unknown player', status: 'skipped_not_found' });
      continue;
    }
    const displayName = `${player.firstName ?? ''} ${player.lastName ?? ''}`.trim() || 'Player';
    const skip = docRequestSkipReason(player, whatsappUsable, (cell) => !!toE164(cell ?? ''));
    if (skip) {
      results.push({ ...t, displayName, status: skip });
      continue;
    }

    // Extend + re-sign a pending request at this club; otherwise mint a fresh one.
    const existing = await repo.getDocRequest(ra.tenant, t.naturalKey, docKey);
    const reuse = existing && existing.status === 'pending' && existing.clubId === t.clubId;
    const requestId = reuse ? existing.requestId : randomUUID();
    if (!(await repo.claimDocRequestNotify(ra.tenant, requestId, idempotencyKey))) {
      // A replay of this exact send: nothing goes out again; report what was recorded.
      const prior = reuse ? (existing.lastSendResults ?? []) : [];
      results.push({
        ...t,
        displayName,
        status: prior.length ? aggregateDocRequestStatus(prior, TEMPLATE_PENDING) : 'sent',
      });
      continue;
    }
    const linkExpiresAt = new Date(nowMs + DOC_REQUEST_LINK_DAYS * 24 * 3600 * 1000).toISOString();
    const request = {
      requestId,
      clubId: t.clubId,
      naturalKey: t.naturalKey,
      docKey,
      docName: doc.name,
      requestedBy: ra.email,
      createdAt: reuse ? existing.createdAt : at,
      linkExpiresAt,
      status: 'pending' as const,
      ...(reuse && existing.lastSendResults ? { lastSendResults: existing.lastSendResults } : {}),
      ...(reuse && existing.lastSentAt ? { lastSentAt: existing.lastSentAt } : {}),
    };
    await repo.putDocRequest(ra.tenant, request);
    safeAudit(() =>
      auditTarget({
        type: 'doc-request',
        id: requestId,
        clubId: t.clubId,
        label: doc.name,
        op: reuse ? 'resend' : 'create',
        changes: reuse
          ? []
          : [
              { field: 'status', to: 'pending' },
              { field: 'document', to: doc.name },
            ],
        mentions: [playerMention(t.naturalKey, displayName, t.clubId)],
      }),
    );
    const token = signDocRequestLinkToken(
      { t: ra.tenant, q: requestId, e: Math.floor(Date.parse(linkExpiresAt) / 1000) },
      secret,
    );
    const { results: sendResults } = await sendDocRequestNotice({
      player: { firstName: player.firstName, email: player.email, cell: player.cell },
      orgName,
      clubName: club.name,
      docName: doc.name,
      link: `${origin}/d/${token}`,
      token,
      expiresText: fmtDocRequestExpiry(linkExpiresAt),
      channels,
    });
    if (sendResults.some((r) => r.status === 'sent')) {
      await repo.completeDocRequestNotify(ra.tenant, requestId, idempotencyKey);
    } else {
      await repo.releaseDocRequestNotify(ra.tenant, requestId, idempotencyKey);
    }
    await repo.setDocRequestSendResults(
      ra.tenant,
      t.naturalKey,
      docKey,
      requestId,
      sendResults,
      at,
    );
    const list = perClub.get(t.clubId) ?? [];
    list.push(...sendResults);
    perClub.set(t.clubId, list);
    results.push({
      ...t,
      displayName,
      status: aggregateDocRequestStatus(sendResults, TEMPLATE_PENDING),
    });
  }

  // Comm log: one PII-free summary row per club per channel (counts only).
  for (const [clubId, sends] of perClub) {
    const events: ClubCommEvent[] = [];
    for (const channel of ['email', 'whatsapp'] as const) {
      const mine = sends.filter((r) => r.channel === channel);
      if (!mine.length) continue;
      const n = (s: SendResult['status']) => mine.filter((r) => r.status === s).length;
      const parts = [
        n('sent') ? `${n('sent')} sent` : '',
        n('skipped') ? `${n('skipped')} skipped` : '',
        n('failed') ? `${n('failed')} failed` : '',
      ].filter(Boolean);
      events.push({
        id: randomUUID(),
        channel,
        status: n('sent') ? 'sent' : n('failed') ? 'failed' : 'skipped',
        at,
        by: ra.email,
        idempotencyKey: `docreq-${idempotencyKey}-${channel}`,
        kind: 'doc-request',
        summary: `${doc.name}: ${parts.join(' · ')}`,
      });
    }
    await repo.appendClubCommEvents(ra.tenant, clubId, events);
  }

  auditSendCounts([...perClub.values()].flat());
  safeAudit(() =>
    auditSet({
      counts: {
        players: results.length,
        playersSkipped: results.filter((r) => r.status.startsWith('skipped')).length,
      },
    }),
  );
  return c.json({ results: results.map(({ naturalKey: _nk, ...r }) => r) });
});

/**
 * Admin "Copy link": mint or extend one player's document request and return its signed link
 * WITHOUT sending anything (no NOTIFY ledger claim, no email/WhatsApp, no comm-log row). The
 * send path's channel/skip rules deliberately don't apply — the admin shares the link by hand.
 * Same reuse rule as a send (a pending request at this club is extended and re-signed; else a
 * fresh one), so copying surfaces the pending badge just like a send would. Audit-logged
 * (never the token or natural key) and never cached.
 */
app.post('/admin/doc-requests/link', async (c) => {
  const ra = c.get('requestAuth')!;
  const body = ((await c.req.json().catch(() => null)) ?? {}) as {
    clubId?: unknown;
    naturalKey?: unknown;
    docKey?: unknown;
  };
  const docKey = typeof body.docKey === 'string' ? body.docKey : 'idDoc';
  const doc = DOC_REQUEST_DOCS[docKey];
  if (!doc) throw new HttpError(400, `unknown document "${docKey}"`);
  if (typeof body.clubId !== 'string' || typeof body.naturalKey !== 'string' || !body.naturalKey)
    throw new HttpError(400, 'clubId and naturalKey required');
  const clubId = body.clubId;
  const naturalKey = body.naturalKey;
  const player = await repo.getPlayer(ra.tenant, clubId, naturalKey);
  if (!player) throw new HttpError(404, 'player not found');
  if (!(await repo.getClub(ra.tenant, clubId))) throw new HttpError(404, 'club not found');
  // No reachability/skip rules: minors and no-contact players are allowed — the admin is the delivery channel.

  // Resolve the link origin (a public-label read, ADR 0024) before the request write, so a
  // failed read fails the copy without leaving a fresh pending request behind.
  const origin = await docRequestLinkOrigin(ra.tenant);
  const nowMs = Date.now();
  const existing = await repo.getDocRequest(ra.tenant, naturalKey, docKey);
  const reuse = existing && existing.status === 'pending' && existing.clubId === clubId;
  const requestId = reuse ? existing.requestId : randomUUID();
  const linkExpiresAt = new Date(nowMs + DOC_REQUEST_LINK_DAYS * 24 * 3600 * 1000).toISOString();
  await repo.putDocRequest(ra.tenant, {
    requestId,
    clubId,
    naturalKey,
    docKey,
    docName: doc.name,
    requestedBy: ra.email,
    createdAt: reuse ? existing.createdAt : new Date(nowMs).toISOString(),
    linkExpiresAt,
    status: 'pending' as const,
    ...(reuse && existing.lastSendResults ? { lastSendResults: existing.lastSendResults } : {}),
    ...(reuse && existing.lastSentAt ? { lastSentAt: existing.lastSentAt } : {}),
  });
  const token = signDocRequestLinkToken(
    { t: ra.tenant, q: requestId, e: Math.floor(Date.parse(linkExpiresAt) / 1000) },
    captainsReportLinkSecret(),
  );
  const url = `${origin}/d/${token}`;
  assertLiveLinkBase(url);
  safeAudit(() =>
    auditTarget({
      type: 'doc-request',
      id: requestId,
      clubId,
      label: doc.name,
      op: 'copy',
      mentions: [playerMention(naturalKey, playerLabel(player), clubId)],
    }),
  );
  return c.json({ url, linkExpiresAt }, 200, { 'Cache-Control': 'no-store' });
});

// ───────────────────── Admin: registration reviews ─────────────────────

/** Every registration review in the tenant — off-system alerts (plus any legacy holds). */
app.get('/admin/registration-reviews', async (c) => {
  const ra = c.get('requestAuth')!;
  return c.json(await repo.listAllReviews(ra.tenant));
});

/**
 * Acknowledge an off-system alert (the player named a club not on the system). Admin-only.
 * Guarded to off-system alerts only. Carries destClubId (like the clearance override route
 * carries fromClubId) to rebuild the canonical key.
 */
app.post('/admin/registration-reviews/:rid/ack', async (c) => {
  const ra = c.get('requestAuth')!;
  const rid = c.req.param('rid');
  const body = await c.req.json<{ destClubId?: string; version?: number }>();
  if (!body.destClubId) throw new HttpError(400, 'destClubId required');
  const destClubId = body.destClubId;
  const current = await repo.getRegistrationReview(ra.tenant, body.destClubId, rid);
  if (!current) throw new HttpError(404, 'registration review not found');
  if (current.kind !== 'off-system-alert')
    throw new HttpError(400, 'only off-system alerts can be acknowledged here');
  if (current.status !== 'open') throw new HttpError(409, 'registration review already resolved');
  try {
    const resolved = await repo.resolveReview(ra.tenant, body.destClubId, rid, {
      resolution: 'acknowledged',
      at: now(),
      by: ra.email,
      expectedVersion: body.version,
    });
    safeAudit(() =>
      auditTarget({
        type: 'registration-review',
        id: rid,
        clubId: destClubId,
        op: 'ack',
        changes: registrationReviewChanges(current, resolved),
        mentions: [playerMention(current.playerNaturalKey, current.playerName, destClubId)],
      }),
    );
    return c.json(resolved);
  } catch (err) {
    if (err instanceof VersionConflictError) throw new HttpError(409, 'review changed; refetch');
    throw err;
  }
});

// ───────────────────── Admin: veterans requests (ADR 0013) ─────────────────────

/** Every veterans request in the tenant — one row each via the gsi1 (public shape). */
app.get('/admin/veterans-requests', async (c) => {
  const ra = c.get('requestAuth')!;
  const list = await repo.listAllVeteransRequests(ra.tenant);
  safeAudit(() => auditSet({ counts: { requests: list.length } }));
  return c.json(list.map(publicVeteransRequest));
});

/**
 * Admin OVERRIDE accept of a veterans request. Carries `primaryClubId` (like the clearance
 * override route carries fromClubId) to rebuild the canonical key. Emails BOTH chairs.
 */
app.post('/admin/veterans-requests/:rid/accept', async (c) => {
  const ra = c.get('requestAuth')!;
  const rid = c.req.param('rid');
  const body = await c.req.json<{ primaryClubId?: string; version?: number }>();
  if (!body.primaryClubId) throw new HttpError(400, 'primaryClubId required');
  try {
    const accepted = await repo.acceptVeteransRequest(ra.tenant, body.primaryClubId, rid, {
      at: now(),
      by: ra.email,
      via: 'admin',
      expectedVersion: body.version,
    });
    const { request } = accepted;
    auditVeteransAccept(accepted);
    await notifyVeteransRequestResolved(ra.tenant, request, 'accepted', ra.email, { both: true });
    return c.json(publicVeteransRequest(request));
  } catch (err) {
    throwVeteransRequestError(err);
  }
});

/** Admin OVERRIDE decline of a veterans request. Emails BOTH chairs. */
app.post('/admin/veterans-requests/:rid/decline', async (c) => {
  const ra = c.get('requestAuth')!;
  const rid = c.req.param('rid');
  const body = await c.req.json<{ primaryClubId?: string; reason?: string; version?: number }>();
  if (!body.primaryClubId) throw new HttpError(400, 'primaryClubId required');
  if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 500)) {
    throw new HttpError(400, 'reason must be a string of at most 500 characters');
  }
  const current = await repo.getVeteransRequest(ra.tenant, body.primaryClubId, rid);
  if (!current) throw new HttpError(404, 'veterans request not found');
  if (current.status !== 'pending') throw new HttpError(409, 'veterans request already resolved');
  try {
    const request = await repo.resolveVeteransRequest(ra.tenant, body.primaryClubId, rid, {
      status: 'declined',
      at: now(),
      by: ra.email,
      via: 'admin',
      ...(body.reason ? { declineReason: body.reason } : {}),
      expectedVersion: body.version,
    });
    auditVeteransRequest(current, request, 'decline', body.primaryClubId);
    await notifyVeteransRequestResolved(ra.tenant, request, 'declined', ra.email, { both: true });
    return c.json(publicVeteransRequest(request));
  } catch (err) {
    throwVeteransRequestError(err);
  }
});

// ───────────────────── User-management helpers ─────────────────────

/** Reject a channels array that's empty or carries an unknown channel (400). */
function validateChannels(channels: Channel[]): void {
  if (!Array.isArray(channels) || channels.length === 0)
    throw new HttpError(400, 'channels required');
  const bad = channels.find((ch) => ch !== 'email' && ch !== 'whatsapp');
  if (bad) throw new HttpError(400, `unknown channel: ${bad}`);
}

/**
 * Resolve the sign-in URL an invite should carry, for a given tenant. A client-supplied
 * `link` is validated STRICTLY against THIS tenant's own origins (originAllowedForTenant)
 * — never another tenant's host or a bare *.cloudfront.net — so an admin can't aim an
 * invite at a phishing clone. With no link, prefers the tenant's canonical origin (its
 * vanity host, else its wildcard host) so links are deterministic and single-host;
 * falls back to the request Origin or a localhost dev default only in the dormant
 * pre-wildcard state for a tenant with no vanity host.
 */
async function resolveLoginUrl(
  c: Context<HonoEnv>,
  tenant: string,
  link?: string,
): Promise<string> {
  // The tenant's CURRENT public label (ADR 0024): its retired address is neither canonical
  // nor an allowed link host.
  const publicLabel = await publicLabelFor(tenant);
  const canonical = canonicalWebOrigin(tenant, publicLabel);
  if (link) {
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      throw new HttpError(400, 'valid link required');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      throw new HttpError(400, 'valid link required');
    // Strict per-tenant validation the moment the tenant HAS a canonical origin (vanity
    // or wildcard) — that closes the phishing hole. A dormant tenant (no vanity, wildcard
    // off) has no origin to enforce against, so fall back to the broad app-origin check to
    // preserve today's behavior (localhost/CloudFront/enumerated).
    const ok = canonical
      ? originAllowedForTenant(url.origin, tenant, publicLabel)
      : originAllowed(url.origin);
    if (!ok) throw new HttpError(400, 'link host not allowed');
    return url.href;
  }
  if (canonical) return canonical;
  const origin = c.req.header('origin') ?? '';
  if (origin && originAllowed(origin)) return origin;
  // No usable origin (e.g. a server-to-server call) — return a harmless localhost
  // default so the response always carries a copyable link; the admin can correct it.
  return 'http://localhost:5173';
}

/**
 * The origin an AUTHENTICATED admin action's clearance-notice links point at (reject/override,
 * reopen, manual remind): the tenant's canonical origin, else — only in the dormant pre-wildcard
 * state (dev stages) — the request Origin when it belongs to THIS tenant (originAllowedForTenant)
 * or is a plain localhost dev origin; else null (no link). Deliberately stricter than the broad
 * CORS check (originAllowed): a `*.cloudfront.net` clone or another tenant's host never becomes a
 * link. A tenant with no canonical origin has no origins of its own, so in practice only
 * localhost passes the fallback — a deployed dev stage (CloudFront) sends link-less notices.
 * Never use this on an anonymous path or in a cron: those take tenantWebOrigin alone, so a
 * caller can never steer the link host (see clearance-links.ts).
 */
async function adminClearanceLinkOrigin(
  c: Context<HonoEnv>,
  tenant: string,
): Promise<string | null> {
  const publicLabel = await publicLabelFor(tenant);
  const canonical = canonicalWebOrigin(tenant, publicLabel);
  if (canonical) return canonical;
  const origin = c.req.header('origin') ?? '';
  if (!origin) return null;
  if (originAllowedForTenant(origin, tenant, publicLabel)) return origin;
  try {
    // Local dev (vite on localhost), which originAllowedForTenant excludes on purpose.
    return new URL(origin).hostname === 'localhost' ? origin : null;
  } catch {
    return null;
  }
}

/**
 * The tenant's display name for invite copy, falling back to the slug. Thin
 * fetch-then-resolve wrapper over orgCopy (branding.ts) — the single fallback chain.
 */
async function tenantOrgName(tenant: string): Promise<string> {
  const cfg = await repo.getTenantConfig(tenant);
  return orgCopy(cfg ?? { tenant }).name;
}

/**
 * Write a user with an adminCount delta, lazily backfilling CONFIG.adminCount from
 * authoritative memberships when it's absent (legacy tenant) so the transactional
 * guard's `adminCount > 1` condition has a real value to compare. Maps the typed
 * last-admin rejection to a 409.
 */
async function writeUserGuarded(
  tenant: string,
  user: UserProfile,
  delta: -1 | 0 | 1,
): Promise<void> {
  if (delta !== 0) await ensureAdminCount(tenant);
  // Before a guarded decrement, prune phantom admins (membership but no Cognito user) so
  // the floor compares against REAL admins — an orphan must not mask the last-admin guard.
  if (delta === -1) await reconcileTenantAdmins(tenant, adminExists);
  try {
    await repo.writeUserWithAdminDelta(user, tenant, delta);
  } catch (err) {
    if (err instanceof LastAdminError) throw new HttpError(409, 'cannot remove the last admin');
    throw err;
  }
}

/**
 * Guard a standalone admin decrement (used on full-offboard DELETE, where there's no
 * user-item write to bundle into the transaction). Backfills adminCount if absent,
 * reconciles phantom admins, then conditionally decrements; a floor hit is the 409.
 */
async function guardAdminDecrement(tenant: string): Promise<void> {
  await ensureAdminCount(tenant);
  await reconcileTenantAdmins(tenant, adminExists);
  try {
    await repo.decrementAdminCount(tenant);
  } catch (err) {
    if (err instanceof LastAdminError) throw new HttpError(409, 'cannot remove the last admin');
    throw err;
  }
}

/** Bound Cognito existence check passed into reconcile (stubbed offline via LOCAL_AUTH). */
const adminExists = (email: string): Promise<boolean> =>
  cognitoUserExists(cognito, USER_POOL_ID, email);

/** Backfill CONFIG.adminCount from authoritative memberships when it's not yet set. */
async function ensureAdminCount(tenant: string): Promise<void> {
  const cfg = await repo.getTenantConfig(tenant);
  if (cfg && typeof cfg.adminCount !== 'number') await repo.recountAdmins(tenant);
}

// ───────────────────────── Helpers ─────────────────────────

async function applyClubPatch(
  tenant: string,
  id: string,
  patch: Partial<Club>,
  changedBy: string,
): Promise<Club> {
  try {
    return await repo.updateClub(tenant, id, patch, changedBy, now());
  } catch (err) {
    if (err instanceof VersionConflictError) throw new HttpError(409, 'club changed; refetch');
    throw err;
  }
}

/** Minimal view of an embedded fixture (the rest of the series payload is opaque here). */
interface FixtureLite {
  home?: string;
  away?: string;
  date?: string;
  round?: number;
  time?: string;
  venueName?: string;
  venueOverride?: string;
  venueLat?: number;
  venueLon?: number;
}

type LatLon = { lat?: number; lon?: number } | undefined;

/** Great-circle distance in km (mirrors the frontend `haversineKm`); 0 when coords are missing. */
function haversineKm(a: LatLon, b: LatLon): number {
  // Finiteness, not null-ness — parity with the web twin (src/data.ts), where an object
  // check let NaN through for a side with no coordinates and printed "NaN km".
  const finite = (p: LatLon): p is { lat: number; lon: number } =>
    !!p && Number.isFinite(p.lat) && Number.isFinite(p.lon);
  if (!finite(a) || !finite(b)) return 0;
  const R = 6371;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

const seasonLabel = (year: number) => `${year}/${String((year + 1) % 100).padStart(2, '0')}`;

/**
 * Resolve the season label dynamically so it scales every year with no code change:
 * prefer a "YYYY/YY" token embedded in a series name (what the UI shows), else use
 * the tenant's configured display `seasonLabel` (e.g. a school league's "2027"), else
 * derive it from the earliest start date, else the current year. Never returns '' — an
 * empty label would break the email copy and (worse) be rejected as an empty WhatsApp
 * template parameter.
 */
function seasonFromSeries(series: Series[], configuredLabel?: string): string {
  for (const s of series) {
    const m = /\b(\d{4}\/\d{2})\b/.exec(typeof s.name === 'string' ? s.name : '');
    if (m) return m[1];
  }
  const configured = configuredLabel?.trim();
  if (configured) return configured;
  const starts = series
    .map((s) => s.startDate)
    .filter((d): d is string => typeof d === 'string' && d.length > 0)
    .sort();
  if (starts[0]) {
    const y = new Date(starts[0]).getUTCFullYear();
    if (!Number.isNaN(y)) return seasonLabel(y);
  }
  return seasonLabel(new Date().getUTCFullYear());
}

function fmtFixtureDate(iso?: string): string {
  if (!iso) return 'Date TBA';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/**
 * Build the plain-text schedule for a club across its released series, mirroring the
 * frontend's ClubFixturesView (round, date, H/A, opponent, venue, away round-trip km).
 * Returns the dynamic season alongside.
 */
export function buildClubSchedule(
  club: Club,
  releasedSeries: Series[],
  clubsById: Map<string, Club>,
  configuredSeasonLabel?: string,
): { text: string; season: string } {
  const season = seasonFromSeries(releasedSeries, configuredSeasonLabel);
  const blocks: string[] = [];
  for (const s of releasedSeries) {
    // A series released with fields withheld (ADR 0011) reaches players the same way it
    // reaches the portal: no ground, no distance, no kick-off. The projection already
    // stripped the fixture keys; these flags drive the substitute copy.
    const hideVenue = isWithheld(s, 'venue');
    const hideTime = isWithheld(s, 'time');
    // Match fixtures against the club's resolved team set (its `tm_…` ids for a
    // multi-team club, else its clubId). A same-club derby (both sides ours) lists
    // once from the home side's view, naming the other side as the opponent.
    const mine = new Set(teamIdsForClub(s, club.id));
    const fixtures = ((s.fixtures as FixtureLite[]) ?? [])
      .filter((f) => (f.home != null && mine.has(f.home)) || (f.away != null && mine.has(f.away)))
      .sort((a, b) => (a.round ?? 0) - (b.round ?? 0));
    if (fixtures.length === 0) continue;
    const lines = [String(s.name ?? 'Series')];
    for (const f of fixtures) {
      const isHome = f.home != null && mine.has(f.home);
      const me = resolveTeam(s, (isHome ? f.home : f.away) ?? '', clubsById);
      const opp = resolveTeam(s, (isHome ? f.away : f.home) ?? '', clubsById);
      // Same precedence as every screen: a HAND-SET ground first, then the allocated
      // one, then the home side's.
      //
      // `venueOverride` is what the fixture editor writes — for the "Secondary ground"
      // pick as much as for "Other" — without touching `venueName`. Reading only the
      // allocated name texted players a different ground from the one the portal was
      // showing them, for the single most common manual venue change there is.
      const override = f.venueOverride?.trim();
      const allocated = f.venueName;
      const venue = hideVenue
        ? 'Venue TBC'
        : override ||
          allocated ||
          (isHome
            ? me.venue || club.ground?.venue || 'Home ground TBA'
            : opp.venue || 'Opponent ground TBA');
      const timePart = !hideTime && f.time ? ` · ${f.time}` : '';
      // Always name our own side, so every line states which team it is for — a multi-side
      // club (Simplex A/B/C, Saints B) can tell its lines apart, and a single-side club's
      // line carries the club name. `me` is already this club's side, resolved above.
      const sidePart = ` · ${me.name}`;
      let line = `  R${f.round ?? '?'} · ${fmtFixtureDate(f.date)}${timePart}${sidePart} · ${isHome ? 'Home' : 'Away'} vs ${opp.name} · ${venue}`;
      // Distance to where the match is actually played; falls back to the opponent's
      // ground for a series that has never been through allocation. Skipped wholesale
      // when the venue is withheld — a round-trip would leak the ground being hidden.
      if (!hideVenue) {
        // Coordinates are only trustworthy when they describe the ground we just NAMED.
        // An override typed after the last allocation leaves the old ground's coordinates
        // behind, and quoting a round trip to a ground nobody is going to is worse than
        // quoting none.
        const coordsMatchVenue = !override || override === allocated;
        const pinnedVenue =
          coordsMatchVenue && Number.isFinite(f.venueLat) && Number.isFinite(f.venueLon);
        if (!isHome || pinnedVenue) {
          const to = pinnedVenue
            ? { lat: f.venueLat, lon: f.venueLon }
            : { lat: opp.lat, lon: opp.lon };
          const km = Math.round(haversineKm(to, club.ground) * 2);
          if (km > 0) line += ` · ${km.toLocaleString()} km round-trip`;
        }
      }
      lines.push(line);
    }
    blocks.push(lines.join('\n'));
  }
  return { text: blocks.join('\n\n'), season };
}

/**
 * Collapse per-recipient fixtures results into <=2 PII-free per-channel rows: one
 * `SendResult` (returned to the chair + stored on the idempotency marker for replay,
 * carrying the count in its dedicated `summary` field — never in `error`) and one
 * matching `ClubCommEvent` (kind: 'fixtures', no recipient `to`). Keeps the
 * marker/comm-log small and free of player PII. The summary counts only — it omits a
 * total denominator so a roster of mostly-minors (all legitimately skipped) doesn't
 * read as a partial failure.
 */
function summarizeFixtures(
  results: SendResult[],
  channels: Channel[],
  by: string,
  idempotencyKey: string,
): { summaryResults: SendResult[]; commEvents: ClubCommEvent[] } {
  const at = now();
  const summaryResults: SendResult[] = [];
  const commEvents: ClubCommEvent[] = [];
  for (const channel of channels) {
    const forCh = results.filter((r) => r.channel === channel);
    const sent = forCh.filter((r) => r.status === 'sent').length;
    const failed = forCh.filter((r) => r.status === 'failed').length;
    const skipped = forCh.filter((r) => r.status === 'skipped').length;
    const status: SendResult['status'] = sent > 0 ? 'sent' : failed > 0 ? 'failed' : 'skipped';
    const parts = [`${sent} sent`];
    if (skipped) parts.push(`${skipped} skipped`);
    if (failed) parts.push(`${failed} failed`);
    const summary = parts.join(' · ');
    summaryResults.push({ channel, status, summary });
    commEvents.push({
      id: randomUUID(),
      channel,
      status,
      at,
      by,
      idempotencyKey,
      kind: 'fixtures',
      summary,
    });
  }
  return { summaryResults, commEvents };
}

function affiliationFieldsTouched(patch: Partial<Club>): boolean {
  return ['affiliation', 'exco', 'coaches', 'ground', 'leagues'].some((k) => k in patch);
}

const COLORS = ['#1B2A4A', '#1D9E75', '#C8A84B', '#D85A30', '#2E4070', '#243356', '#8A6E1C'];

/**
 * Build the initial `exco.chair` from the flat chair contact fields the admin onboard
 * form sends. Returns undefined when no chair fields are present so genuinely-empty
 * creates don't get an empty chair record. Shape matches what the affiliation form
 * reads/writes (`exco.chair = { name, cell, email, ... }`).
 */
function buildInitialExco(spec: ClubSpec): Record<string, unknown> | undefined {
  const name = spec.chair?.trim();
  const email = spec.chairEmail?.trim();
  const cell = spec.chairCell?.trim();
  if (!name && !email && !cell) return undefined;
  return { chair: { name: name ?? '', email: email ?? '', cell: cell ?? '' } };
}

function buildClubFromSpec(spec: ClubSpec, requiredDocs: RequiredDoc[]): Club {
  const id = spec.id ?? clubIdFromName(spec.name ?? 'club');
  return {
    id,
    name: spec.name ?? 'New Club',
    district: spec.district ?? '',
    sub: spec.sub ?? '',
    chair: spec.chair ?? '',
    affiliation: 'not_started',
    cqi: 0,
    // Seeded all-false from the tenant's ACTIVE catalogue (ADR 0009) — archived
    // entries never start on a new club.
    docs: Object.fromEntries(requiredDocs.filter((d) => !d.archived).map((d) => [d.key, false])),
    players: 0,
    teams: 0,
    women: 0,
    juniors: 0,
    color: COLORS[Math.abs(hashCode(id)) % COLORS.length],
    ground: {},
    leagues: [],
    exco: spec.exco ?? buildInitialExco(spec),
    onboardedAt: now(),
    version: 1,
  };
}

function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h << 5) - h + s.charCodeAt(i);
  return h;
}

// ───────────────────────── Audit trail: read API (ADR 0023) ─────────────────────────
// Contract: docs/api/audit.md. Each read writes one `audit.read` entry holding the number of
// entries returned and nothing else (audit-routes.ts). Union admins (the /admin/* chain: requireAdmin) see their own tenant's
// `visibility: 'tenant'` entries; operators (/platform/*) see every visibility of any tenant,
// plus the platform partition. The partition is always built from the caller's own tenant or
// the operator's :slug — never from the query.

const AUDIT_INSTANT_RE = /^\d{4}-\d{2}(-\d{2}(T[0-9:.]+Z?)?)?$/;

/** Query params shared by the feed routes; 400 on a malformed bound or limit. */
function auditQuery(c: Context<HonoEnv>) {
  const q = (k: string) => c.req.query(k) || undefined;
  const from = q('from');
  const to = q('to');
  for (const [k, v] of [
    ['from', from],
    ['to', to],
  ] as const)
    if (v !== undefined && !AUDIT_INSTANT_RE.test(v))
      throw new HttpError(400, `${k} must be an ISO date or instant`);
  const limitRaw = q('limit');
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1))
    throw new HttpError(400, 'limit must be a positive integer');
  // `kind=change` hides read entries (the console's default), `kind=read` shows only them.
  const kindRaw = q('kind');
  if (kindRaw !== undefined && kindRaw !== 'read' && kindRaw !== 'change')
    throw new HttpError(400, 'kind must be read or change');
  const kind: repo.AuditKindFilter | undefined = kindRaw;
  return {
    ...(kind ? { kind } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(q('actor') ? { actor: q('actor') } : {}),
    ...(q('type') ? { type: q('type') } : {}),
    ...(q('cursor') ? { cursor: q('cursor') } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

/** Map an unissued cursor to 400; everything else propagates. */
async function auditRead<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof repo.InvalidAuditCursorError) throw new HttpError(400, 'invalid cursor');
    throw err;
  }
}

const tenantOnly = (items: AuditEntry[]) => items.filter((e) => e.visibility === 'tenant');

/**
 * One record's history. A club's reads its `C#` pointers — every entry naming it as a record,
 * in a label or in a value (each `E#club` pointer is written with a `C#` pointer in the same
 * take, so `C#` is a superset); other types read `E#` only.
 */
async function auditEntityPage(c: Context<HonoEnv>, tenant: string, all: boolean) {
  const { cursor, limit, kind } = auditQuery(c);
  const type = c.req.param('type')!;
  const id = c.req.param('id')!;
  const opts = {
    ...(cursor ? { cursor } : {}),
    ...(limit ? { limit } : {}),
    ...(kind ? { kind } : {}),
  };
  const page = await auditRead(() =>
    type === 'club'
      ? repo.listAuditForClub(tenant, id, opts)
      : repo.listAuditForEntity(tenant, type, id, opts),
  );
  return { ...page, items: all ? page.items : tenantOnly(page.items) };
}

async function auditEntryOr404(tenant: string, at: string, id: string, all: boolean) {
  if (!AUDIT_INSTANT_RE.test(at)) throw new HttpError(404, 'audit entry not found');
  const found = await repo.getAuditEntry(tenant, at, id);
  if (!found || (!all && found.entry.visibility !== 'tenant'))
    throw new HttpError(404, 'audit entry not found');
  return found;
}

/**
 * A feed page. `actor` is an actor key (a sub, `link:…`) or an email: an email resolves through
 * the tenant's user markers (one GSI query) to that member's sub, so their `U#` pointers are
 * read; an email matching no current member (removed, or several) filters the headlines by
 * the actor email snapshot instead, so a removed admin can still be found.
 */
async function auditFeed(
  c: Context<HonoEnv>,
  tenant: string,
  visibility?: AuditEntry['visibility'],
) {
  const { actor, ...query } = auditQuery(c);
  let who: { actor?: string; actorEmail?: string } = actor ? { actor } : {};
  if (actor?.includes('@') && !actor.startsWith('link:')) {
    const email = actor.trim().toLowerCase();
    const subs =
      tenant === PLATFORM_TENANT
        ? []
        : (await repo.listTenantUsers(tenant))
            .filter((u) => u.email.toLowerCase() === email)
            .map((u) => u.sub);
    who = subs.length === 1 ? { actor: subs[0] } : { actorEmail: email };
  }
  return auditRead(() =>
    repo.listAuditFeed(tenant, { ...query, ...who, ...(visibility ? { visibility } : {}) }),
  );
}

/**
 * Record how many entries a read of the audit trail returned (its `audit.read` entry). Counts
 * only: nothing from the entries themselves. Recorded once the page is built, so a refused or
 * failed read records no count.
 */
function countedAuditPage<P extends { items: AuditEntry[] }>(page: P): P {
  safeAudit(() => auditSet({ counts: { entries: page.items.length } }));
  return page;
}

function countedAuditEntry<E>(found: E): E {
  safeAudit(() => auditSet({ counts: { entries: 1 } }));
  return found;
}

/** GET /admin/audit — the tenant's activity feed (union admins; tenant-visible entries). */
app.get('/admin/audit', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  return c.json(countedAuditPage(await auditFeed(c, tenant, 'tenant')));
});

/** GET /admin/audit/entity/:type/:id — one record's history. */
app.get('/admin/audit/entity/:type/:id', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  return c.json(countedAuditPage(await auditEntityPage(c, tenant, false)));
});

/** GET /admin/audit/entry/:at/:id — one entry's headline + detail. */
app.get('/admin/audit/entry/:at/:id', async (c) => {
  const { tenant } = c.get('requestAuth')!;
  return c.json(
    countedAuditEntry(await auditEntryOr404(tenant, c.req.param('at'), c.req.param('id'), false)),
  );
});

/** GET /platform/tenants/:slug/audit — any tenant's feed, every visibility (operators). */
app.get('/platform/tenants/:slug/audit', async (c) => {
  return c.json(countedAuditPage(await auditFeed(c, c.req.param('slug'))));
});

app.get('/platform/tenants/:slug/audit/entity/:type/:id', async (c) => {
  return c.json(countedAuditPage(await auditEntityPage(c, c.req.param('slug'), true)));
});

app.get('/platform/tenants/:slug/audit/entry/:at/:id', async (c) => {
  return c.json(
    countedAuditEntry(
      await auditEntryOr404(c.req.param('slug'), c.req.param('at'), c.req.param('id'), true),
    ),
  );
});

/** GET /platform/audit — platform-level entries (no tenant: e.g. creating a client). */
app.get('/platform/audit', async (c) => {
  return c.json(countedAuditPage(await auditFeed(c, PLATFORM_TENANT)));
});

/** GET /platform/audit/entry/:at/:id — one platform-level entry's headline + detail. */
app.get('/platform/audit/entry/:at/:id', async (c) => {
  return c.json(
    countedAuditEntry(
      await auditEntryOr404(PLATFORM_TENANT, c.req.param('at'), c.req.param('id'), true),
    ),
  );
});

// ───────────────────────── Error handling ─────────────────────────

app.onError((err, c) => {
  if (err instanceof HttpError) {
    // One line per expected 4xx so failures are traceable in the logs. The request body is
    // never logged; err.message may carry staff names, which is accepted. 401/403 are
    // skipped: scanner noise. Token-length path segments are redacted: link routes carry
    // bearer tokens in the path, and those must never reach CloudWatch. (c.req.routePath
    // would give the matched pattern, but it is deprecated on this Hono version.)
    if (err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403)
      console.warn(
        JSON.stringify({
          msg: 'http-error',
          method: c.req.method,
          path: c.req.path.replace(/[A-Za-z0-9_-]{16,}/g, '<redacted>'),
          status: err.status,
          error: err.message,
        }),
      );
    // Details first, `error` last: a structured error (e.g. `{ clashes, code }`) rides along
    // in the same body, but can never clobber the `error` string every existing client reads.
    return c.json({ ...(err.details ?? {}), error: err.message }, err.status as 400);
  }
  // A body that isn't JSON throws SyntaxError out of `c.req.json()`. That is the caller's
  // mistake, not ours: answering 500 blames the server for it AND pages Sentry every time
  // a script sends a truncated payload. Nothing else in a request throws SyntaxError.
  if (err instanceof SyntaxError) return c.json({ error: 'body must be valid JSON' }, 400);
  // A CONFIG write (create, save, seed) on a slug whose erasure has not finished: expected,
  // and the operator's fix is to re-run erase-tenant (repo.TenantErasureUnfinishedError).
  if (err instanceof repo.TenantErasureUnfinishedError)
    return c.json({ code: 'tenant_erasing', error: err.message }, 409);
  // Unexpected (non-HttpError) → report. Tenant/user/role were tagged in authenticate.
  // No-op when Sentry was not initialised (no DSN). 4xx HttpErrors are intentionally
  // excluded above so expected validation/auth failures don't create noise.
  // A 500 is our failure: always error level (the web app's unexplained-code reports are the
  // warnings).
  Sentry.captureException(err, { level: 'error' });
  console.error('unhandled error', err);
  return c.json({ error: 'internal error' }, 500);
});

// wrapHandler is the OUTER wrapper: it flushes queued events (incl. the onError
// capture above) before the Lambda returns, and catches anything that escapes Hono
// entirely (init failures, timeouts — best-effort). No double-capture: onError
// returns a 500 response, so route errors never propagate out to wrapHandler.
export const handler = Sentry.wrapHandler(handle(app));
// Exported so the local dev server (src/local/server.ts) can serve the same app.
export { app };
