/**
 * Repository — all DynamoDB access for the single table. Callers pass a tenant
 * and the repo builds tenant-scoped keys via ./keys, so no handler ever touches
 * a raw key. Club/series writes use optimistic concurrency (version check).
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
  DeleteCommand,
  BatchWriteCommand,
  BatchGetCommand,
  TransactWriteCommand,
  type QueryCommandInput,
} from '@aws-sdk/lib-dynamodb';
import {
  S3Client,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { countObjectVersions, purgeObjectVersions } from './upload-versions.js';
import path from 'node:path';
import {
  clubKey,
  clubInviteKey,
  clubGsi1,
  clubsListGsi1pk,
  seriesKey,
  seriesGsi1,
  seriesListGsi1pk,
  seasonRunKey,
  seasonRunGsi1,
  seasonRunsListGsi1pk,
  venueKey,
  venuesListKey,
  playerKey,
  playersListKey,
  veteransAffiliationKey,
  veteransAffiliationsListKey,
  veteransRequestKey,
  outboundVeteransRequestKey,
  veteransRequestsListKey,
  outboundVeteransRequestsListKey,
  veteransRequestGsi1,
  veteransRequestsListGsi1pk,
  postponementKey,
  outboundPostponementKey,
  postponementsListKey,
  outboundPostponementsListKey,
  postponementGsi1,
  postponementsListGsi1pk,
  clearanceKey,
  inboundClearanceKey,
  clearancesListKey,
  inboundClearancesListKey,
  clearanceGsi1,
  clearancesListGsi1pk,
  registrationReviewKey,
  registrationReviewsListKey,
  registrationReviewGsi1,
  registrationReviewsListGsi1pk,
  tokenKey,
  pendingSignupKey,
  pendingSignupsListKey,
  signupSubKey,
  signupSubPk,
  certKey,
  tenantConfigKey,
  canaryConfigKey,
  userRateKey,
  readBreadthKey,
  readBreadthConfigKey,
  linkLegacyConfigKey,
  tenantErasingKey,
  tenantConfigGsi1,
  tenantsListGsi1pk,
  tenantPublicAddressKey,
  publicLabelKey,
  exportLogKey,
  playerEraseLogKey,
  officialEraseLogKey,
  officialEraseLogsListKey,
  playerEraseLogsListKey,
  exportLogsListKey,
  userKey,
  userTenantMarkerKey,
  userGsi1,
  usersListGsi1pk,
  operatorMarkerKey,
  operatorGsi1,
  OPERATORS_GSI1PK,
  fixtureResultKey,
  fixtureResultsListKey,
  resultConfirmationKey,
  resultConfirmationsListKey,
  pendingCorrectionKey,
  correctionIntentKey,
  correctionOpenKey,
  correctionOpenListKey,
  scorerKey,
  scorerGsi1,
  scorersListGsi1pk,
  fixtureScorecardKey,
  fixtureScorecardsListKey,
  scoutFileKey,
  scoutFilesListKey,
  scoutSettingsKey,
  scoutListKey,
  scoutListsListKey,
  scoutListCountKey,
  scoutShaKey,
  syncCursorKey,
  syncHealthKey,
  mcAwaitKey,
  mcAwaitListKey,
  mcReconKey,
  mcReconLockKey,
  syncLogKey,
  syncLogsListKey,
  syncPartitionPk,
  syncConflictKey,
  syncConflictsListKey,
  pendingSyncKey,
  pendingSyncListKey,
  pendingPlayerSyncKey,
  pendingPlayerSyncListKey,
  playerReviewKey,
  playerReviewsListKey,
  playerDistinctKey,
  playerDistinctListKey,
  playerSyncOptOutKey,
  playerSyncOptOutListKey,
  playerSyncRefV2AckKey,
  playerSyncRefV2AckListKey,
  playerSyncV2OnlyMarkKey,
  playerSyncV2OnlyMarkListKey,
  reportOpenKey,
  reportOpenListKey,
  umpireKey,
  umpireGsi1,
  umpiresListGsi1pk,
  fixtureOfficialsKey,
  fixtureOfficialsListKey,
  officialsNotifyKey,
  officialsNotifyListKey,
  captainsReportKey,
  captainsReportsListKey,
  captainsReportCounterKey,
  captainsReportNotifyKey,
  squadRequestKey,
  squadRequestsListKey,
  squadRequestNotifyKey,
  teamCaptainKey,
  teamCaptainsListKey,
  teamLastCaptainKey,
  teamLastCaptainsListKey,
  squadOpenKey,
  squadOpenListKey,
  pendingSquadSyncKey,
  pendingSquadSyncListKey,
  whatsappMessageKey,
  captainsReportPartitionPk,
  broadcastPartitionPk,
  broadcastDeliveryKey,
  broadcastRunsPk,
  broadcastRunPointerKey,
  docRequestPartitionPk,
  docRequestKey,
  docRequestLinkKey,
  docRequestNotifyKey,
  auditPartitionPk,
  auditMonthOf,
  auditHeadlineKey,
  auditDetailKey,
  auditEntityPointerPrefix,
  auditKeyId,
  auditClubPointerPrefix,
  auditActorPointerPrefix,
  resultPostsEditsKey,
  resultPostsPartitionPk,
  resultPostsWatchKey,
  resultPostsWatchListKey,
} from './keys.js';
import {
  AUDIT_CAPS,
  AUDIT_LAUNCH_MONTH,
  AUDIT_RETENTION_DAYS,
  auditEntryNamesCohort,
  isCohortAuditEntry,
  redactAuditClub,
  scrubAuditCohort,
  scrubAuditEntity,
  type ScrubResult,
} from './audit.js';
import { PLATFORM_TENANT } from './types.js';
import { refs as medicoachRefs } from './medicoach-bundle.js';
import type {
  AuditDetail,
  AuditEntry,
  AuditVisibility,
  Club,
  ClubCommEvent,
  PendingClubSignup,
  SignupLinkPointer,
  ExportLogEntry,
  PlayerEraseLogEntry,
  OfficialEraseLogEntry,
  PlayerErasureCounts,
  League,
  SendResult,
  Series,
  SeasonRun,
  Venue,
  TenantConfig,
  TenantPublicAddress,
  PublicLabelRecord,
  UserProfile,
  PlayerRegistration,
  PlayerStatus,
  VeteransAffiliation,
  VeteransRequest,
  PostponementProposal,
  PostponementRequest,
  PlayerClearance,
  CertificateMeta,
  CertificateRecord,
  RejectOutcome,
  RejectCase,
  RejectSnapshot,
  RegistrationReview,
  RegistrationReviewResolution,
  StoredFixtureResult,
  StoredFixtureScorecard,
  ResultPostsEdits,
  ResultPostsNoticeDelivery,
  ResultPostsWatch,
  SyncHealth,
  McAwaitRow,
  McReconcileStamp,
  McReconcileLease,
  SyncLogEntry,
  SyncConflict,
  PendingScheduleSync,
  PendingPlayerSync,
  PlayerSyncResolution,
  PlayerSyncOptOut,
  PlayerSyncRefV2Ack,
  PlayerSyncV2OnlyMark,
  PlayerParkReason,
  PlayerSyncReview,
  ReportOpenMarker,
  Umpire,
  FixtureOfficials,
  FixtureOfficialsRecord,
  Scorer,
  ResultConfirmation,
  PendingCorrectionConfirmation,
  CorrectionIntent,
  CaptainsReport,
  CaptainsReportDelivery,
  SquadRequest,
  SquadSelection,
  TeamCaptainDesignation,
  TeamLastCaptain,
  SquadOpenMarker,
  PendingSquadSync,
  DocRequest,
  DocRequestLink,
} from './types.js';

import { fromSstResource, tableName } from './env.js';
import { RESERVED_TENANT_SLUGS, TENANT_SLUG_RE } from './tenant-validation.js';
import { teamIdsForClub } from './teams.js';
import { isoInstant } from './medicoach-sync-contract.js';
import { fixtureHighWater } from './fixture-identity.js';
import { playerSyncEnabled } from './medicoach-sync/player-placement.js';
import {
  personSyncRefV2Key,
  SYNC_REF_V1_OFF_FEATURE,
  SYNC_REF_V2_ONLY_FEATURE,
  withSyncRefV2Key,
} from './sync-ref-v2.js';
import { clearPublicAddressCache } from './public-address.js';
import {
  SCOUT_FILE_KINDS,
  SOURCE_CLEARANCE_FIELDS,
  SOURCE_CLUB_FIELDS,
  SOURCE_PLAYER_FIELDS,
  SOURCE_RESULT_FIELDS,
  SOURCE_SCORECARD_FIELDS,
  SOURCE_SERIES_FIELDS,
  toScoutSettings,
  type SourceClearanceRow,
  type SourceClubRow,
  type SourcePlayerRow,
  type SourceResultRow,
  type SourceSeriesRow,
  type ScoutListName,
  type ScoutSettings,
  type StoredScoutFile,
  type StoredScoutListEntry,
} from './scouting-source.js';

const TABLE = tableName();
// DYNAMO_ENDPOINT points at a local DynamoDB (dynalite) for offline dev; any
// credentials are accepted by the local clone. Unset in AWS (uses the role).
const localEndpoint = process.env.DYNAMO_ENDPOINT;
const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient(
    localEndpoint
      ? {
          endpoint: localEndpoint,
          region: 'localhost',
          credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
        }
      : {},
  ),
  { marshallOptions: { removeUndefinedValues: true } },
);

const s3 = new S3Client({});
/**
 * The uploads bucket, resolved like env.ts uploadsBucket(): the Lambda's env var, or the
 * `Uploads` resource SST injects under `sst shell` (erase-tenant runs there). Read per call, not
 * once at import, and `undefined` when neither is set: best-effort callers then skip S3, while a
 * strict caller (tenant erasure) treats it as a failure — never as "nothing to delete".
 */
const uploadsBucketName = (): string | undefined =>
  process.env.UPLOADS_BUCKET || fromSstResource('Uploads', 'name') || undefined;
/** Charset screen for a `local/` key before it is joined onto LOCAL_UPLOADS_DIR. */
const LOCAL_KEY_RE = /^[A-Za-z0-9._/-]+$/;

/**
 * Best-effort delete of stored upload objects (compliance PDFs, player ID docs) during
 * tenant/cohort erasure — so a POPIA "right to erasure" actually removes the files, not
 * just the DynamoDB rows. Best-effort by default: a failed object delete is logged (recoverable
 * via a bucket lifecycle rule) and does not abort the erase. `strict` (tenant erasure) throws
 * {@link UploadDeleteError} instead when any key failed, was refused by validation, or had no
 * bucket to be deleted from. `local/` keys are the no-S3 dev
 * sentinel: skipped, except under dev:local / tests (STAGE=local + LOCAL_UPLOADS_DIR), which
 * remove the on-disk twin — like deleteUploadPrefixes.
 */
export async function deleteUploadObjects(
  objectKeys: string[],
  opts: { strict?: boolean } = {},
): Promise<void> {
  const localDir = process.env.STAGE === 'local' ? process.env.LOCAL_UPLOADS_DIR : undefined;
  const failed: string[] = [];
  for (const key of objectKeys) {
    if (!key) continue;
    if (key.startsWith('local/')) {
      const rel = key.slice('local/'.length);
      // No LOCAL_UPLOADS_DIR: the no-S3 sentinel, nothing stored anywhere.
      if (!localDir) continue;
      if (rel.includes('..') || !LOCAL_KEY_RE.test(rel)) {
        // Refused by validation: the file (if any) was not removed.
        console.warn(`erase: refusing malformed local upload key ${key}`);
        failed.push(key);
        continue;
      }
      await rm(path.join(localDir, rel), { force: true }).catch((err: unknown) => {
        console.warn(`erase: failed to delete local upload ${key}`, err);
        failed.push(key);
      });
      continue;
    }
    const bucket = uploadsBucketName();
    if (!bucket) {
      // Nowhere to delete it from: a strict caller must not take that for success.
      failed.push(key);
      continue;
    }
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    } catch (err) {
      console.warn(`erase: failed to delete upload object ${key}`, err);
      failed.push(key);
    }
  }
  if (opts.strict && failed.length) throw new UploadDeleteError(failed.length);
}

/**
 * A strict upload delete (tenant erasure) left objects behind. The rows that name them were
 * not deleted yet, so re-running the erasure finds and retries them. PII-free (a count).
 */
export class UploadDeleteError extends Error {
  constructor(
    public count: number,
    reason?: string,
  ) {
    super(
      `${count} upload object(s) or prefix(es) could not be deleted${reason ? ` (${reason})` : ''}`,
    );
    this.name = 'UploadDeleteError';
  }
}

type UploadVersionPurge = (
  objectKeys: string[],
  prefixes: string[],
  opts: { strict?: boolean },
) => Promise<unknown>;
let uploadVersionPurgeOverride: UploadVersionPurge | null = null;

/** Tests only: record the erasure's version purge instead of calling S3. Null restores it. */
export function setUploadVersionPurgeForTests(fn: UploadVersionPurge | null): void {
  uploadVersionPurgeOverride = fn;
}

/**
 * Delete every version and delete marker of these upload keys and prefixes (POPIA erasure on the
 * versioned bucket, upload-versions.ts). Skipped under dev:local (the disk sink has no
 * versions). Best-effort by default (person erasure: never throws, a failure is counted and
 * alarmed). `strict` (tenant erasure) throws {@link UploadDeleteError} when any purge failed or
 * there is no bucket, before a row that names the object is deleted, so a re-run retries it.
 */
export async function purgeUploadVersions(
  objectKeys: string[],
  prefixes: string[] = [],
  opts: { strict?: boolean } = {},
): Promise<void> {
  if (uploadVersionPurgeOverride) {
    await uploadVersionPurgeOverride(objectKeys, prefixes, opts);
    return;
  }
  if (process.env.STAGE === 'local' && process.env.LOCAL_UPLOADS_DIR) return;
  const bucket = uploadsBucketName();
  if (!bucket) {
    if (opts.strict) throw new UploadDeleteError(1, 'no uploads bucket is configured');
    return;
  }
  const r = await purgeObjectVersions(s3, bucket, objectKeys, prefixes);
  console.log(
    JSON.stringify({
      msg: 'erase: upload versions purged',
      versions: r.versions,
      deleteMarkers: r.deleteMarkers,
      failures: r.failures,
    }),
  );
  if (opts.strict && r.failures) throw new UploadDeleteError(r.failures, 'old versions');
}

/**
 * How many noncurrent versions and delete markers remain under `prefix` (tenant erasure's final
 * check, next to {@link countUploadPrefix}). 0 under dev:local (no versions on disk). Strict:
 * a prefix that cannot be checked, or no bucket, throws or counts as data left, never as none.
 */
export async function countUploadPrefixVersions(prefix: string): Promise<number> {
  if (!isUploadPrefix(prefix)) return 1;
  if (process.env.STAGE === 'local' && process.env.LOCAL_UPLOADS_DIR) return 0;
  const bucket = uploadsBucketName();
  if (!bucket) throw new UploadDeleteError(1, 'no uploads bucket is configured');
  return countObjectVersions(s3, bucket, prefix);
}

/** The S3 prefix every artifact of one clearance lives under (its certificate PDFs). */
export const clearanceObjectPrefix = (tenant: string, fromClubId: string, clearanceId: string) =>
  `${tenant}/${fromClubId}/clearances/${clearanceId}/`;

const PREFIX_RE = /^[A-Za-z0-9._/-]+\/$/;
const isUploadPrefix = (prefix: string) => PREFIX_RE.test(prefix) && !prefix.includes('..');

/**
 * How many objects {@link deleteUploadPrefixes} would delete under `prefix` (the same
 * validation and the same dev:local twin): erasure's dry run. Read-only; 0 for a refused
 * prefix or when there is no bucket, like the delete.
 */
export async function countUploadPrefix(
  prefix: string,
  opts: { strict?: boolean } = {},
): Promise<number> {
  // Strict (erasure's final check): a prefix that cannot be checked counts as data left.
  if (!isUploadPrefix(prefix)) return opts.strict ? 1 : 0;
  const localDir = process.env.STAGE === 'local' ? process.env.LOCAL_UPLOADS_DIR : undefined;
  if (localDir) {
    try {
      const entries = await readdir(path.join(localDir, prefix), {
        recursive: true,
        withFileTypes: true,
      });
      return entries.filter((e) => e.isFile()).length;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
      throw err;
    }
  }
  const bucket = uploadsBucketName();
  if (!bucket) {
    if (opts.strict) throw new UploadDeleteError(1, 'no uploads bucket is configured');
    return 0;
  }
  let count = 0;
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: token,
      }),
    );
    count += (page.Contents ?? []).filter((o) => o.Key).length;
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return count;
}

/**
 * Best-effort delete of EVERY object under each prefix — erasure's backstop for a
 * certificate PDF orphaned between its S3 put and the pointer write (no row names it).
 * dev:local / tests (STAGE=local + LOCAL_UPLOADS_DIR) remove the on-disk twin instead.
 * Best-effort unless `strict`, like deleteUploadObjects (a refused prefix, a missing bucket or
 * a DeleteObjects `Errors` entry all count as failures).
 */
export async function deleteUploadPrefixes(
  prefixes: string[],
  opts: { strict?: boolean } = {},
): Promise<void> {
  let failed = 0;
  const localDir = process.env.STAGE === 'local' ? process.env.LOCAL_UPLOADS_DIR : undefined;
  for (const prefix of new Set(prefixes)) {
    if (!isUploadPrefix(prefix)) {
      console.warn(`erase: refusing malformed upload prefix ${prefix}`);
      failed += 1;
      continue;
    }
    try {
      if (localDir) {
        await rm(path.join(localDir, prefix), { recursive: true, force: true });
        continue;
      }
      const bucket = uploadsBucketName();
      if (!bucket) {
        failed += 1;
        continue;
      }
      let token: string | undefined;
      do {
        const page = await s3.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
        const objects = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
        if (objects.length) {
          // DeleteObjects answers 200 even when some objects failed: they come back in Errors.
          const out = await s3.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: { Objects: objects, Quiet: true },
            }),
          );
          if (out.Errors?.length) {
            console.warn(`erase: ${out.Errors.length} object(s) under ${prefix} not deleted`);
            failed += out.Errors.length;
          }
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    } catch (err) {
      console.warn(`erase: failed to purge upload prefix ${prefix}`, err);
      failed += 1;
    }
  }
  if (opts.strict && failed) throw new UploadDeleteError(failed);
}

/**
 * Pull every stored objectKey off a club (docMeta) — used to purge S3 on erasure.
 * Safeguarding is the one multi-file doc (`{ files: [...] }` instead of a single
 * `objectKey`), so its per-file keys are collected too — mirroring how the API's
 * assertDocMetaObjectKeys walks a docMeta patch. Missing them would leave
 * safeguarding certificates (PII) in the bucket after an erase. Exported for the
 * test suite — the dynalite harness has no S3, so collection is asserted directly.
 */
export function clubDocObjectKeys(club: Club): string[] {
  const docMeta = (club.docMeta ?? {}) as Record<
    string,
    { objectKey?: string; files?: Array<{ objectKey?: string }> } | undefined
  >;
  const keys: string[] = [];
  for (const m of Object.values(docMeta)) {
    if (typeof m?.objectKey === 'string') keys.push(m.objectKey);
    if (Array.isArray(m?.files)) {
      for (const f of m.files) {
        if (typeof f?.objectKey === 'string') keys.push(f.objectKey);
      }
    }
  }
  return keys;
}

/** Thrown when a version-checked write loses a race. Handlers map this to HTTP 409. */
export class VersionConflictError extends Error {
  constructor() {
    super('version conflict');
    this.name = 'VersionConflictError';
  }
}

/**
 * Thrown when a transactional admin-decrement (demote/remove) would leave a tenant
 * with zero admins — the CONFIG `adminCount > 1` condition failed. Handlers map this
 * to HTTP 409 "cannot remove the last admin".
 */
export class LastAdminError extends Error {
  constructor() {
    super('cannot remove the last admin');
    this.name = 'LastAdminError';
  }
}

const stripKeys = <T>(item: Record<string, unknown> | undefined): T | null => {
  if (!item) return null;
  const { pk, sk, gsi1pk, gsi1sk, ...rest } = item;
  return rest as T;
};

/** A DynamoDB conditional-check failure (single-write form). */
const isCcf = (err: unknown): boolean =>
  (err as { name?: string }).name === 'ConditionalCheckFailedException';

/** Run a best-effort write whose conditional failure is benign (swallowed); rethrow anything else. */
const swallowCcf = async (fn: () => Promise<unknown>): Promise<void> => {
  try {
    await fn();
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
};

/**
 * Drain a Query across LastEvaluatedKey pages. A single Query response is capped at
 * 1 MB, so any enumeration that feeds an erase cascade MUST page — a >1MB partition
 * would otherwise silently truncate to its first page and leave residue an erase
 * promised to remove. Passes the input through untouched, so callers may set `Limit`
 * for smaller pages — the int tests use that to drive multi-page reads against
 * dynalite, where seeding a real >1MB partition isn't practical (hence the export).
 */
export async function queryAll(input: QueryCommandInput): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(new QueryCommand({ ...input, ExclusiveStartKey: startKey }));
    items.push(...(res.Items ?? []));
    startKey = res.LastEvaluatedKey;
  } while (startKey);
  return items;
}

// ── Tenant config ──

export async function getTenantConfig(
  tenant: string,
  opts: { consistent?: boolean } = {},
): Promise<TenantConfig | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: tenantConfigKey(tenant),
      ...(opts?.consistent === true ? { ConsistentRead: true } : {}),
    }),
  );
  return stripKeys<TenantConfig>(res.Item);
}

/** The canary config row (canary.ts), written only by the seeding CLI. */
export interface CanaryConfig {
  /**
   * `HMAC-SHA256(CanaryKeySecret, naturalKey)` of each canary player (canary.ts canaryKeyTag).
   * Never a natural key and never an ID number: a plain hash of an RSA ID can be brute-forced.
   */
  keyTags: string[];
  /**
   * The decoy tenants canaries may live in (owner decision, Dec 2026: a DECOY tenant only, never
   * a real tenant's club). Exclusion runs in these tenants only; the seeding CLI refuses others.
   */
  decoyTenants: string[];
  /** Optimistic-concurrency counter: {@link putCanaryConfig} writes only over the one it read. */
  version: number;
  /** When the newest tags were published (the CLI writes their players CANARY_ACTIVATION_MS later). */
  publishedAt?: string;
  updatedAt: string;
}

/**
 * Read the canary config row. Strongly consistent: a just-seeded canary must not be missed by a
 * lookup that reads a stale replica. Absent row → null (no canaries). `abortSignal` cancels the
 * request (canary.ts bounds every read).
 */
export async function getCanaryConfig(
  opts: { abortSignal?: AbortSignal } = {},
): Promise<CanaryConfig | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: canaryConfigKey(), ConsistentRead: true }),
    opts.abortSignal ? { abortSignal: opts.abortSignal } : {},
  );
  return stripKeys<CanaryConfig>(res.Item);
}

/** Another writer changed the canary config since it was read: re-read and retry. */
export class CanaryConfigConflictError extends Error {
  constructor() {
    super('canary config changed since it was read');
    this.name = 'CanaryConfigConflictError';
  }
}

/**
 * Write the canary config row (the seeding CLI only), over the version that was read:
 * `expectedVersion` 0 means "no row, or a row without a version". `config.version` must be
 * `expectedVersion + 1`. A lost race throws {@link CanaryConfigConflictError}, so two seeding runs
 * can never drop each other's tags.
 */
export async function putCanaryConfig(
  config: CanaryConfig,
  expectedVersion: number,
): Promise<void> {
  if (config.version !== expectedVersion + 1)
    throw new Error('canary config version must be the expected version + 1');
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...canaryConfigKey(), rowType: 'canary-config', ...config },
        ConditionExpression: expectedVersion === 0 ? 'attribute_not_exists(#v)' : '#v = :v',
        ExpressionAttributeNames: { '#v': 'version' },
        ...(expectedVersion === 0 ? {} : { ExpressionAttributeValues: { ':v': expectedVersion } }),
      }),
    );
  } catch (err) {
    if (isCcf(err)) throw new CanaryConfigConflictError();
    throw err;
  }
}

// ── Per-user counters and the read-breadth meter (security plan Task 2.2) ──

/**
 * Count one request against a per-user bucket, refusing past `limit`. ONE conditional UpdateItem
 * and no read: `ADD n 1` under `n < limit` (or no `n` yet), with `expiresAt` set on the bucket's
 * first write so TTL removes it once the window is long closed. Returns false when the bucket is
 * already at the limit (the caller answers 429). Other errors propagate; callers fail open.
 */
export async function bumpUserCounter(
  sub: string,
  bucket: string,
  limit: number,
  expiresAtSec: number,
  amount = 1,
): Promise<boolean> {
  // `amount` units at once (a metered batch): refused whole when they would pass the limit.
  if (amount > limit) return false;
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: userRateKey(sub, bucket),
        UpdateExpression: 'SET expiresAt = if_not_exists(expiresAt, :exp) ADD #n :amt',
        ConditionExpression: 'attribute_not_exists(#n) OR #n <= :max',
        ExpressionAttributeNames: { '#n': 'n' },
        ExpressionAttributeValues: { ':amt': amount, ':max': limit - amount, ':exp': expiresAtSec },
      }),
    );
    return true;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Add to a read-breadth counter item (one UpdateItem ADD, several attributes at once) and return
 * the new totals of the attributes it touched. `adds` maps attribute name → amount; names are
 * built by read-breadth.ts from fixed prefixes and bucket numbers, never from input.
 */
export async function addReadBreadthCounts(
  tenant: string,
  sub: string,
  sk: string,
  adds: Record<string, number>,
  expiresAtSec: number,
): Promise<Record<string, number>> {
  const entries = Object.entries(adds).filter(([, v]) => v > 0);
  if (!entries.length) return {};
  const names: Record<string, string> = {};
  const values: Record<string, number> = { ':exp': expiresAtSec };
  const parts = entries.map(([attr, v], i) => {
    names[`#a${i}`] = attr;
    values[`:v${i}`] = v;
    return `#a${i} :v${i}`;
  });
  const res = await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: readBreadthKey(tenant, sub, sk),
      UpdateExpression: `SET expiresAt = if_not_exists(expiresAt, :exp) ADD ${parts.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: 'UPDATED_NEW',
    }),
  );
  const out: Record<string, number> = {};
  for (const [attr] of entries) {
    const v = res.Attributes?.[attr];
    if (typeof v === 'number') out[attr] = v;
  }
  return out;
}

/**
 * Admit one distinct read-breadth marker: a conditional Put that succeeds only the first time this
 * (person, window bucket, player) is seen. Returns true when the marker is new.
 */
export async function admitReadBreadthMarker(
  tenant: string,
  sub: string,
  sk: string,
  expiresAtSec: number,
): Promise<boolean> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...readBreadthKey(tenant, sub, sk), expiresAt: expiresAtSec },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return true;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * The read-breadth config row, or null when none is stored (the meter then runs in shadow).
 * `consistent` is for the operator script's read-back (scripts/set-read-breadth-mode.ts).
 */
export async function getReadBreadthConfig(
  opts: { consistent?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: readBreadthConfigKey(),
      ...(opts.consistent ? { ConsistentRead: true } : {}),
    }),
  );
  return stripKeys<Record<string, unknown>>(res.Item);
}

/**
 * Write the read-breadth config row: the whole row, so pass every field to keep. Operators change
 * it only through scripts/set-read-breadth-mode.ts (guarded, audited); tests use it directly.
 */
export async function putReadBreadthConfig(config: Record<string, unknown>): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...readBreadthConfigKey(), rowType: 'read-breadth-config', ...config },
    }),
  );
}

/** The stored legacy-link cutoff row (link-legacy.ts), or null when none is stored (off). */
export async function getLinkLegacyConfig(): Promise<Record<string, unknown> | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: linkLegacyConfigKey(), ConsistentRead: true }),
  );
  return stripKeys<Record<string, unknown>>(res.Item);
}

/** Write the legacy-link cutoff row (scripts/set-legacy-link-cutoff.ts; tests use it too). */
export async function putLinkLegacyConfig(config: {
  refuseLegacyAfter: Partial<Record<'capreport' | 'squad' | 'docreq', string>>;
  /** Per UUID-token link kind: when links with no expiry of their own stop (link-legacy.ts). */
  refuseUnexpiringAfter?: Partial<
    Record<'registration' | 'official-signup' | 'club-signup', string>
  >;
  updatedAt: string;
}): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...linkLegacyConfigKey(), rowType: 'link-legacy-config', ...config },
    }),
  );
}

/**
 * Thrown by createTenantConfig when the slug can't be created. Its `name` is
 * ConditionalCheckFailedException on purpose: POST /platform/tenants and seed-core already
 * match that name (409 / 'exists'), so the transactional create keeps their contract. `reason`
 * tells a duplicate CONFIG row apart from a slug that is, or was, a public address (ADR 0024).
 */
export class TenantSlugUnavailableError extends Error {
  constructor(public reason: 'exists' | 'address-in-use') {
    super(
      reason === 'exists'
        ? 'tenant already exists'
        : 'slug is, or was, a public web address and cannot be reused',
    );
    this.name = 'ConditionalCheckFailedException';
  }
}

/**
 * Thrown by createTenantConfig when its transaction lost a race (cancellation code
 * `TransactionConflict`: a concurrent create of the same slug, or an address change claiming
 * the same label). Nothing was written; the caller may retry. Deliberately NOT named
 * ConditionalCheckFailedException, so callers never read it as "already exists".
 */
export class TenantCreateConflictError extends Error {
  constructor() {
    super('another change to this client ID was in progress — try again');
    this.name = 'TenantCreateConflictError';
  }
}

/**
 * Thrown by createTenantConfig and putTenantConfig while the slug carries an erasure fence
 * (markTenantErasing): an erasure of it started and has not run to completion, so rows of the
 * old tenant may still be stored under the slug. Only a finished erasure lifts the fence (its
 * last step), so the way out is to re-run erase-tenant. Nothing was written.
 */
export class TenantErasureUnfinishedError extends Error {
  constructor(public tenant: string) {
    super(
      `the erasure of client ID "${tenant}" has not finished: re-run erase-tenant for it before creating or changing it`,
    );
    this.name = 'TenantErasureUnfinishedError';
  }
}

// ── The erasure fence guard (one guard for every grant) ──
//
// While a tenant's erasure fence is up (markTenantErasing), nothing may CREATE or GRANT in it:
// no CONFIG create or save, no new membership or wider role/clubs, no new signup link. Removing
// access always still works (a revoke, a demotion, an offboard). Every repo function that writes
// a tenant's CONFIG row or a USER# META record either calls assertTenantsNotFenced /
// guardMembershipWrite, or carries a `// fence:` comment saying why it needs no guard; the
// fence-guard test (test/erasure-fence-guard.test.ts) fails for a writer that does neither.
// Inside a transaction use fenceConditionCheck instead, so the check is atomic with the write.

/** Strongly consistent: is the slug's erasure fence up? */
/** Whether `tenant` is fenced for erasure (strongly consistent): API write paths refuse then. */
export const isTenantErasing = (tenant: string): Promise<boolean> => tenantFenced(tenant);

async function tenantFenced(tenant: string): Promise<boolean> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: tenantErasingKey(tenant),
      ConsistentRead: true,
      ProjectionExpression: 'pk',
    }),
  );
  return !!res.Item;
}

/** Refuse (TenantErasureUnfinishedError) when any of these tenants is fenced. */
export async function assertTenantsNotFenced(tenants: Iterable<string>): Promise<void> {
  for (const t of new Set(tenants)) {
    if (t === PLATFORM_TENANT) continue;
    if (await tenantFenced(t)) throw new TenantErasureUnfinishedError(t);
  }
}

/** The transaction item that fails when `tenant` is fenced (the guard, atomically). */
function fenceConditionCheck(tenant: string) {
  return {
    ConditionCheck: {
      TableName: TABLE,
      Key: tenantErasingKey(tenant),
      ConditionExpression: 'attribute_not_exists(pk)',
    },
  };
}

/**
 * The tenants in which `next` grants more than `prev` held: a new membership, a role other than
 * a demotion from admin, or a club the rep was not scoped to. A change that only removes or
 * narrows access grants nothing, so it is never refused by the fence.
 */
export function grantedTenants(prev: UserProfile | null, next: UserProfile): string[] {
  const before = new Map((prev?.memberships ?? []).map((m) => [m.tenantId, m]));
  const out: string[] = [];
  for (const m of next.memberships ?? []) {
    const was = before.get(m.tenantId);
    const grants = !was
      ? true
      : was.role === m.role
        ? m.role !== 'admin' && (m.clubIds ?? []).some((c) => !(was.clubIds ?? []).includes(c))
        : was.role !== 'admin';
    if (grants) out.push(m.tenantId);
  }
  return out;
}

/**
 * The membership guard for a whole-item META write: read the stored profile (strongly) and
 * refuse when the write grants anything in a fenced tenant. Returns the stored profile.
 */
async function guardMembershipWrite(next: UserProfile): Promise<UserProfile | null> {
  const prev = await getUser(next.sub, { consistent: true });
  await assertTenantsNotFenced(grantedTenants(prev, next));
  return prev;
}

/**
 * Create a tenant config; fails if the slug is already taken (collision guard) or if a public
 * label record exists for it (a label in use or retired, ADR 0024 — this also blocks reusing an
 * erased renamed tenant's slug). One transaction: the CONFIG Put plus a ConditionCheck on
 * `PUBLICADDR#<slug>`. The dynalite (offline/test) path has no TransactWriteItems → reads then a
 * conditional Put, throwing the same TenantSlugUnavailableError shapes in the same precedence.
 * A `TransactionConflict` cancellation (a race; checked after both conditions) throws
 * TenantCreateConflictError. A third ConditionCheck refuses a slug whose erasure fence is up
 * (TenantErasureUnfinishedError): left rows of an unfinished erasure must never become the new
 * tenant's. The create never lifts the fence.
 */
export async function createTenantConfig(config: TenantConfig): Promise<void> {
  // A new tenant has nothing acknowledged, so neither sync ref switch can start on: they change
  // only through setSyncRefFeature, behind its gates.
  for (const k of GUARDED_SYNC_REF_FEATURES)
    if ((config.features as Record<string, unknown> | undefined)?.[k] !== undefined)
      throw new SyncRefFeatureGuardedError(config.tenant, k);
  // gsi1 (the platform tenant registry) is derived HERE, at the write choke
  // point: stripKeys removes gsi attrs on read, so a caller round-tripping a
  // read config could never carry them back. Derived keys spread LAST so a
  // config that smuggles pk/sk/gsi1* can never override them.
  const item = { ...config, ...tenantConfigKey(config.tenant), ...tenantConfigGsi1(config.tenant) };
  if (localEndpoint) {
    if (await getTenantConfig(config.tenant)) throw new TenantSlugUnavailableError('exists');
    if (await getPublicLabelRecord(config.tenant))
      throw new TenantSlugUnavailableError('address-in-use');
    await assertTenantsNotFenced([config.tenant]);
    try {
      await ddb.send(
        new PutCommand({
          TableName: TABLE,
          Item: item,
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
    } catch (err) {
      if (isCcf(err)) throw new TenantSlugUnavailableError('exists');
      throw err;
    }
  } else {
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: TABLE,
                Item: item,
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              ConditionCheck: {
                TableName: TABLE,
                Key: publicLabelKey(config.tenant),
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            fenceConditionCheck(config.tenant),
          ],
        }),
      );
    } catch (err) {
      const reasons = cancellationCodes(err);
      if (reasons?.[0] === 'ConditionalCheckFailed') throw new TenantSlugUnavailableError('exists');
      if (reasons?.[1] === 'ConditionalCheckFailed')
        throw new TenantSlugUnavailableError('address-in-use');
      if (reasons?.[2] === 'ConditionalCheckFailed')
        throw new TenantErasureUnfinishedError(config.tenant);
      if (reasons?.some((code) => code === 'TransactionConflict'))
        throw new TenantCreateConflictError();
      throw err;
    }
  }
  invalidatePlayerSyncFlag(config.tenant);
  clearPublicAddressCache();
}

/**
 * The per-item cancellation codes of a cancelled TransactWrite (`ConditionalCheckFailed`,
 * `None`, …), or null when `err` is not a TransactionCanceledException.
 */
function cancellationCodes(err: unknown): Array<string | undefined> | null {
  if ((err as { name?: string }).name !== 'TransactionCanceledException') return null;
  const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
  return (reasons ?? []).map((r) => r?.Code);
}

/**
 * Fence a tenant for erasure: put its fence item (keys.tenantErasingKey, a separate item, so
 * no config save can overwrite it). Signup approval refuses a fenced or missing tenant (see
 * tenantAcceptsApprovals); the erase-tenant CLI then waits out every request already past that
 * check before it lists anything. Idempotent, so a re-run after a failed erasure fences again.
 * eraseTenantData deletes it as its LAST step; a failed run leaves it up (the tenant is half
 * erased, so approvals stay refused until a re-run finishes).
 */
export async function markTenantErasing(tenant: string, at: string): Promise<string> {
  // A re-run keeps the FIRST fence time: erasure's upload wait counts from it
  // (tenant-erasure.ts erasureUploadDeadline), so resuming never restarts the wait.
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...tenantErasingKey(tenant), tenant, at },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return at;
  } catch (err) {
    if (!isCcf(err)) throw err;
    return (await tenantErasingAt(tenant)) ?? at;
  }
}

/** When the stored erasure fence went up (strongly consistent), or null with no fence. */
export async function tenantErasingAt(tenant: string): Promise<string | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: tenantErasingKey(tenant), ConsistentRead: true }),
  );
  return typeof res.Item?.at === 'string' ? res.Item.at : null;
}

/** Lift the erasure fence: eraseTenantData's last step, and nothing else's. */
export async function clearTenantErasing(tenant: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: tenantErasingKey(tenant) }));
}

/**
 * Whether a tenant may still take a signup approval: its CONFIG row exists and it has no
 * erasure fence (markTenantErasing). Both reads are strongly consistent.
 */
export async function tenantAcceptsApprovals(tenant: string): Promise<boolean> {
  const [config, fence] = await Promise.all([
    ddb.send(
      new GetCommand({
        TableName: TABLE,
        Key: tenantConfigKey(tenant),
        ConsistentRead: true,
        ProjectionExpression: 'pk',
      }),
    ),
    ddb.send(
      new GetCommand({
        TableName: TABLE,
        Key: tenantErasingKey(tenant),
        ConsistentRead: true,
        ProjectionExpression: 'pk',
      }),
    ),
  ]);
  return !!config.Item && !fence.Item;
}

/**
 * The sync ref switches (contract §11, §11.6) a CONFIG write may never change: only
 * {@link setSyncRefFeature} does, behind its gates (scripts/set-sync-ref-flags.ts). Switching
 * `syncRefV1Off` on writes system marks that keep people v2-only even after it goes off, so a
 * casual save must not be able to flip it, and a stale whole-row save must not wipe it.
 */
export const GUARDED_SYNC_REF_FEATURES = [
  SYNC_REF_V2_ONLY_FEATURE,
  SYNC_REF_V1_OFF_FEATURE,
] as const;
export type GuardedSyncRefFeature = (typeof GUARDED_SYNC_REF_FEATURES)[number];

/** A CONFIG write tried to change a guarded sync ref switch outside its gated path. */
export class SyncRefFeatureGuardedError extends Error {
  constructor(
    public tenant: string,
    public feature: GuardedSyncRefFeature,
  ) {
    super(
      `features.${feature} changes only through scripts/set-sync-ref-flags.ts, which checks its gate`,
    );
    this.name = 'SyncRefFeatureGuardedError';
  }
}

/** The stored value of each guarded switch (undefined = absent). */
function guardedSyncRefValues(
  config: Pick<TenantConfig, 'features'> | null | undefined,
): Record<GuardedSyncRefFeature, boolean | undefined> {
  const f = (config?.features ?? {}) as Record<string, unknown>;
  const pick = (k: GuardedSyncRefFeature) =>
    typeof f[k] === 'boolean' ? (f[k] as boolean) : undefined;
  return { syncRefV2Only: pick('syncRefV2Only'), syncRefV1Off: pick('syncRefV1Off') };
}

/**
 * Whole-item write of a tenant's CONFIG row. Refused while the slug's erasure fence is up
 * (TenantErasureUnfinishedError), so no save, seed (`--force`) or import can restore a CONFIG
 * row an erasure is removing. A request-scoped save that passed this check finishes within the
 * API Lambda timeout, which the erasure's drain (ERASURE_FENCE_DRAIN_MS) outlasts.
 *
 * The guarded sync ref switches ({@link GUARDED_SYNC_REF_FEATURES}) are carried from the stored
 * row, never from `config`: a save that leaves them out keeps them, and a save that sets a
 * different value is refused ({@link SyncRefFeatureGuardedError}). The Put is conditional on the
 * stored values still being the ones read, so a switch changed meanwhile is never reverted (the
 * save retries on a fresh read).
 */
export async function putTenantConfig(config: TenantConfig): Promise<void> {
  await assertTenantsNotFenced([config.tenant]);
  for (let attempt = 0; ; attempt++) {
    const storedRes = await ddb.send(
      new GetCommand({
        TableName: TABLE,
        Key: tenantConfigKey(config.tenant),
        ConsistentRead: true,
        ProjectionExpression: 'features',
      }),
    );
    const stored = guardedSyncRefValues(storedRes.Item as Pick<TenantConfig, 'features'>);
    const given = guardedSyncRefValues(config);
    const givenRaw = (config.features ?? {}) as Record<string, unknown>;
    for (const k of GUARDED_SYNC_REF_FEATURES)
      if (k in givenRaw && given[k] !== stored[k])
        throw new SyncRefFeatureGuardedError(config.tenant, k);
    const features: Record<string, unknown> = { ...givenRaw };
    for (const k of GUARDED_SYNC_REF_FEATURES) {
      if (stored[k] === undefined) delete features[k];
      else features[k] = stored[k];
    }
    const names: Record<string, string> = { '#f': 'features' };
    const values: Record<string, unknown> = {};
    const conds = GUARDED_SYNC_REF_FEATURES.map((k, i) => {
      names[`#g${i}`] = k;
      if (stored[k] === undefined) return `attribute_not_exists(#f.#g${i})`;
      values[`:g${i}`] = stored[k];
      return `#f.#g${i} = :g${i}`;
    });
    const hasFeatures = config.features !== undefined || Object.keys(features).length > 0;
    try {
      await ddb.send(
        new PutCommand({
          TableName: TABLE,
          // Whole-item Put: re-derive gsi1 so a config save can't delist the tenant
          // from the platform registry (see createTenantConfig). Derived keys spread
          // LAST so a config that smuggles pk/sk/gsi1* can never override them.
          Item: {
            ...config,
            ...(hasFeatures ? { features } : {}),
            ...tenantConfigKey(config.tenant),
            ...tenantConfigGsi1(config.tenant),
          },
          ConditionExpression: conds.join(' AND '),
          ExpressionAttributeNames: names,
          ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
        }),
      );
      break;
    } catch (err) {
      // A guarded switch changed between the read and the Put: read again, never revert it.
      if (isCcf(err) && attempt < 2) continue;
      throw err;
    }
  }
  invalidatePlayerSyncFlag(config.tenant);
}

/**
 * Set one guarded sync ref switch, and nothing else on the row (scripts/set-sync-ref-flags.ts,
 * which runs the gates first). Conditional, so the write lands only when:
 *  - the row exists and the switch still holds `expect` (what the script read and checked);
 *  - `syncRefV1Off` goes on only while `syncRefV2Only` is on;
 *  - `syncRefV2Only` goes off only while `syncRefV1Off` is off.
 * Refused while the erasure fence is up. Returns false when a condition failed (nothing written).
 */
export async function setSyncRefFeature(
  tenant: string,
  feature: GuardedSyncRefFeature,
  value: boolean,
  expect: boolean | undefined,
): Promise<boolean> {
  await assertTenantsNotFenced([tenant]);
  const current = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: tenantConfigKey(tenant),
      ConsistentRead: true,
      ProjectionExpression: 'pk, features',
    }),
  );
  if (!current.Item) return false;
  const hasMap = !!current.Item.features && typeof current.Item.features === 'object';
  const names: Record<string, string> = { '#f': 'features', '#k': feature };
  const values: Record<string, unknown> = {};
  const conds = ['attribute_exists(pk)'];
  if (expect === undefined) conds.push('attribute_not_exists(#f.#k)');
  else {
    conds.push('#f.#k = :expect');
    values[':expect'] = expect;
  }
  if (feature === SYNC_REF_V1_OFF_FEATURE && value) {
    names['#v2'] = SYNC_REF_V2_ONLY_FEATURE;
    values[':true'] = true;
    conds.push('#f.#v2 = :true');
  }
  if (feature === SYNC_REF_V2_ONLY_FEATURE && !value) {
    names['#v1'] = SYNC_REF_V1_OFF_FEATURE;
    values[':false'] = false;
    conds.push('(attribute_not_exists(#f.#v1) OR #f.#v1 = :false)');
  }
  let update: string;
  if (hasMap) {
    update = 'SET #f.#k = :v';
    values[':v'] = value;
    conds.push('attribute_exists(#f)');
  } else {
    update = 'SET #f = :m';
    values[':m'] = { [feature]: value };
    conds.push('attribute_not_exists(#f)');
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: tenantConfigKey(tenant),
        UpdateExpression: update,
        ConditionExpression: conds.join(' AND '),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
  invalidatePlayerSyncFlag(tenant);
  return true;
}

/**
 * Enumerate every tenant's CONFIG row (the platform registry), sorted by slug.
 * Queries the PLATFORM#TENANTS gsi1 partition — rows written before the registry
 * index existed need ensureTenantConfigGsi (backfill-branding runs it).
 */
export async function listTenants(): Promise<TenantConfig[]> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': tenantsListGsi1pk() },
  });
  // gsi1sk = slug, so the query returns slug order already; sort defensively anyway.
  return items
    .map((i) => stripKeys<TenantConfig>(i)!)
    .sort((a, b) => a.tenant.localeCompare(b.tenant));
}

// ── Public address (ADR 0024) ──
//
// The slug is the tenant's fixed internal ID; its web address uses a separate, operator-editable
// label. Two item families, neither on CONFIG (putTenantConfig's whole-item Put would wipe it):
// the tenant address record (TENANT#<t> / PUBLICADDR) and one label record per label ever
// claimed or retired (PUBLICADDR#<label> / PUBLICADDR). See public-address.ts for resolution.

/** The tenant's address record, or null when it is on its own slug (never renamed). */
export async function getTenantPublicAddress(tenant: string): Promise<TenantPublicAddress | null> {
  // Strongly consistent: a stale read right after a change would re-cache the old label for
  // the TTL (and build links to it).
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: tenantPublicAddressKey(tenant), ConsistentRead: true }),
  );
  return stripKeys<TenantPublicAddress>(res.Item);
}

/** The label record for `label` (active or retired), or null if it was never claimed. */
export async function getPublicLabelRecord(label: string): Promise<PublicLabelRecord | null> {
  // Strongly consistent: a stale read right after a change could send a redirected operator to
  // the unavailable screen for the new label.
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: publicLabelKey(label), ConsistentRead: true }),
  );
  return stripKeys<PublicLabelRecord>(res.Item);
}

export type PublicAddressConflict =
  | 'unchanged'
  | 'stale'
  | 'label-active'
  | 'label-retired'
  | 'label-is-tenant';

/** A refused address change. Handlers map `unchanged` to 400 and every other code to 409. */
export class PublicAddressConflictError extends Error {
  constructor(
    public code: PublicAddressConflict,
    message: string,
  ) {
    super(message);
    this.name = 'PublicAddressConflictError';
  }
}

const labelTakenError = (label: string, rec: PublicLabelRecord | null) =>
  rec?.status === 'retired'
    ? new PublicAddressConflictError(
        'label-retired',
        `address "${label}" was used by another client and cannot be reissued`,
      )
    : new PublicAddressConflictError(
        'label-active',
        `address "${label}" is in use by another client`,
      );

const staleAddressError = () =>
  new PublicAddressConflictError(
    'stale',
    'the address was changed by someone else — reload and try again',
  );

/** Retire `label` for `tenant`: creates the tombstone when absent; another tenant's ⇒ CCF. */
const retireLabelUpdate = (tenant: string, label: string, at: string) => ({
  TableName: TABLE,
  Key: publicLabelKey(label),
  UpdateExpression:
    'SET #s = :retired, #ra = :at, #t = :tenant, #l = :label, #ca = if_not_exists(#ca, :at)',
  ConditionExpression: 'attribute_not_exists(pk) OR #t = :tenant',
  ExpressionAttributeNames: {
    '#s': 'status',
    '#ra': 'retiredAt',
    '#t': 'tenant',
    '#l': 'label',
    '#ca': 'claimedAt',
  },
  ExpressionAttributeValues: {
    ':retired': 'retired',
    ':at': at,
    ':tenant': tenant,
    ':label': label,
  },
});

/**
 * Move `tenant`'s web address to label `next` (already validated by the caller). The old label
 * is retired — it stops resolving and is never reissued to another tenant; the first move off
 * the slug writes a retired record for the slug itself. One TransactWrite of up to four items,
 * all distinct (next ≠ current is checked first, and the CONFIG check is skipped when `next` is
 * the tenant's own slug, so no item is ever named twice):
 *   0. claim PUBLICADDR#<next> — absent, or already this tenant's (reclaiming an own old label)
 *   1. ConditionCheck no TENANT#<next> CONFIG row (another tenant's internal ID) — unless own slug
 *   2. the tenant address record — still holding `expectedCurrent` (optimistic concurrency)
 *   3. retire PUBLICADDR#<current>
 * Cancellations map to PublicAddressConflictError (a `TransactionConflict` on any item ⇒
 * `stale`). The dynalite (offline/test) path has no
 * TransactWriteItems → reads, then the same writes in sequence (not atomic; offline only),
 * throwing the same shapes.
 */
export async function setTenantPublicSlug(
  tenant: string,
  next: string,
  expectedCurrent: string,
): Promise<TenantPublicAddress> {
  await assertTenantsNotFenced([tenant]);
  const existing = await getTenantPublicAddress(tenant);
  const current = existing?.publicSlug ?? tenant;
  if (current !== expectedCurrent) throw staleAddressError();
  if (next === current)
    throw new PublicAddressConflictError('unchanged', `the address is already "${next}"`);
  const at = new Date().toISOString();
  const record: TenantPublicAddress = {
    publicSlug: next,
    history: [...(existing?.history ?? []).filter((l) => l !== next && l !== current), current],
    updatedAt: at,
  };
  const claim = {
    TableName: TABLE,
    Item: { ...publicLabelKey(next), label: next, tenant, status: 'active', claimedAt: at },
    ConditionExpression: 'attribute_not_exists(pk) OR #t = :tenant',
    ExpressionAttributeNames: { '#t': 'tenant' },
    ExpressionAttributeValues: { ':tenant': tenant },
  };
  const notTenantId =
    next === tenant
      ? null
      : {
          TableName: TABLE,
          Key: tenantConfigKey(next),
          ConditionExpression: 'attribute_not_exists(pk)',
        };
  const address = {
    TableName: TABLE,
    Item: { ...tenantPublicAddressKey(tenant), ...record },
    ...(existing
      ? {
          ConditionExpression: 'publicSlug = :exp',
          ExpressionAttributeValues: { ':exp': expectedCurrent },
        }
      : { ConditionExpression: 'attribute_not_exists(pk)' }),
  };
  const retire = retireLabelUpdate(tenant, current, at);

  if (localEndpoint) {
    const held = await getPublicLabelRecord(next);
    if (held && held.tenant !== tenant) throw labelTakenError(next, held);
    if (notTenantId && (await getTenantConfig(next)))
      throw new PublicAddressConflictError(
        'label-is-tenant',
        `address "${next}" is another client's internal ID`,
      );
    try {
      await ddb.send(new PutCommand(address));
    } catch (err) {
      if (isCcf(err)) throw staleAddressError();
      throw err;
    }
    try {
      await ddb.send(new PutCommand(claim));
    } catch (err) {
      if (isCcf(err)) throw labelTakenError(next, await getPublicLabelRecord(next));
      throw err;
    }
    await ddb.send(new UpdateCommand(retire));
  } else {
    const items = [
      { Put: claim },
      ...(notTenantId ? [{ ConditionCheck: notTenantId }] : []),
      { Put: address },
      { Update: retire },
    ];
    const idx = { claim: 0, tenantId: notTenantId ? 1 : -1, address: notTenantId ? 2 : 1 };
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (err) {
      const codes = cancellationCodes(err);
      if (codes?.[idx.claim] === 'ConditionalCheckFailed')
        throw labelTakenError(next, await getPublicLabelRecord(next));
      if (idx.tenantId >= 0 && codes?.[idx.tenantId] === 'ConditionalCheckFailed')
        throw new PublicAddressConflictError(
          'label-is-tenant',
          `address "${next}" is another client's internal ID`,
        );
      if (codes?.[idx.address] === 'ConditionalCheckFailed') throw staleAddressError();
      // Lost a race (another operator's change, or a tenant create, on an item this transaction
      // touches): nothing was written, so it reads as a stale address — reload and retry.
      if (codes?.some((code) => code === 'TransactionConflict')) throw staleAddressError();
      // A failed retire means PUBLICADDR#<current> belongs to another tenant — an integrity
      // fault, not a user conflict: surface it (500/Sentry).
      throw err;
    }
  }
  clearPublicAddressCache();
  return record;
}

/**
 * Erase-time half of ADR 0024: retire every label the tenant holds (current + history) — label
 * records are tombstones and are never deleted. Idempotent (a re-run re-retires the same
 * records), so a partial erase can be retried: eraseTenantData calls this BEFORE it deletes the
 * address record. A label recorded as another tenant's is left alone (logged).
 */
async function retireTenantLabels(tenant: string, address: TenantPublicAddress): Promise<void> {
  const at = new Date().toISOString();
  for (const label of new Set([address.publicSlug, ...address.history])) {
    try {
      await ddb.send(new UpdateCommand(retireLabelUpdate(tenant, label, at)));
    } catch (err) {
      if (!isCcf(err)) throw err;
      console.warn(`erase: label "${label}" belongs to another tenant; left as is`);
    }
  }
}

/**
 * Idempotent registry-index backfill: SET the PLATFORM#TENANTS gsi1 attrs on an
 * EXISTING CONFIG row (no-op when already present — same values every time).
 * Throws ConditionalCheckFailedException when the row doesn't exist (callers
 * read first, so that only fires on a delete race).
 */
export async function ensureTenantConfigGsi(tenant: string): Promise<void> {
  // fence: index repair only (attribute_exists, sets the registry keys of an existing row).
  const gsi = tenantConfigGsi1(tenant);
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: tenantConfigKey(tenant),
      UpdateExpression: 'SET gsi1pk = :p, gsi1sk = :s',
      ConditionExpression: 'attribute_exists(pk)',
      ExpressionAttributeValues: { ':p': gsi.gsi1pk, ':s': gsi.gsi1sk },
    }),
  );
}

/**
 * Update only the support-contact copy slot. Uses a targeted UpdateExpression
 * (not a whole-config read-modify-write) so it physically cannot clobber a
 * concurrent leagues/deadline write — TenantConfig has no version guard.
 * Throws ConditionalCheckFailedException if the config row doesn't exist
 * (handler maps that to 404).
 *
 * Precondition: the `branding.copy` map must already exist on the row — setting
 * a nested path can't create its parent. This holds for every config we write
 * (the TenantConfig type makes `branding.copy` required and seed-core always
 * populates it), so a missing parent would mean a malformed/hand-edited row; it
 * would surface as a ValidationException → unmapped 500 rather than the 404.
 */
export async function updateSupportCopy(tenant: string, support: string): Promise<void> {
  await assertTenantsNotFenced([tenant]);
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: tenantConfigKey(tenant),
      UpdateExpression: 'SET #b.#c.#s = :v',
      ConditionExpression: 'attribute_exists(pk)',
      ExpressionAttributeNames: { '#b': 'branding', '#c': 'copy', '#s': 'support' },
      ExpressionAttributeValues: { ':v': support },
    }),
  );
}

/**
 * Targeted SET of the league catalogue (leaves branding/deadline/knownClubs/adminCount
 * untouched), guarded so a concurrent admin save can't be clobbered: by default the write
 * only lands while the stored catalogue is still ABSENT or EMPTY. Returns true if written,
 * false if the guard failed (raced to populated, or the CONFIG row vanished). The CALLER
 * decides whether to attempt this based on a prior read (see seedLeaguesOnly) — this is the
 * race net, not the policy. `force` drops the empty-array half of the guard so an explicitly
 * forced repair can overwrite a present-but-empty catalogue.
 */
export async function backfillLeagues(
  tenant: string,
  leagues: League[],
  force = false,
): Promise<boolean> {
  await assertTenantsNotFenced([tenant]);
  const guard = force
    ? 'attribute_exists(pk)'
    : 'attribute_exists(pk) AND (attribute_not_exists(#l) OR size(#l) = :zero)';
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: tenantConfigKey(tenant),
        UpdateExpression: 'SET #l = :v',
        ConditionExpression: guard,
        ExpressionAttributeNames: { '#l': 'leagues' },
        ExpressionAttributeValues: force ? { ':v': leagues } : { ':v': leagues, ':zero': 0 },
      }),
    );
    return true;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Targeted SET of the league catalogue to a caller-computed MERGED list, guarded so a
 * concurrent admin save can't be clobbered: the write only lands while the stored catalogue
 * still has exactly the size the caller read (or is absent). Returns false if the guard fired
 * (raced) — the caller re-reads and reports. The additive-merge policy lives in the caller
 * (seed-core's mergeSnapshotLeagues); this is just the race net, mirroring backfillLeagues.
 */
export async function mergeLeagues(
  tenant: string,
  leagues: League[],
  expectedCount: number,
): Promise<boolean> {
  await assertTenantsNotFenced([tenant]);
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: tenantConfigKey(tenant),
        UpdateExpression: 'SET #l = :v',
        ConditionExpression:
          'attribute_exists(pk) AND (attribute_not_exists(#l) OR size(#l) = :expected)',
        ExpressionAttributeNames: { '#l': 'leagues' },
        ExpressionAttributeValues: { ':v': leagues, ':expected': expectedCount },
      }),
    );
    return true;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/** The branding-only merge patch backfill-branding.ts writes. All parts optional. */
export interface BrandingMergePatch {
  /** Full caller-merged color map (existing tokens + seed tokens, seed winning). */
  colors?: Record<string, string>;
  /** Individual copy slots to SET — only these slots are touched, never the map. */
  copySlots?: Record<string, string>;
  faviconUrl?: string;
  logoUrl?: string;
}

/**
 * Targeted merge-patch of a tenant's branding (backfill-branding CLI). Uses a
 * single UpdateExpression that SETs only `branding.colors`, the named
 * `branding.copy.<slot>` paths, and (optionally) faviconUrl/logoUrl — so it
 * physically cannot clobber adminCount, clubSignupLink, leagues, deadline, or
 * admin-edited copy slots like `copy.support` (same isolation rationale as
 * updateSupportCopy above, which also documents the `branding.copy`-must-exist
 * precondition). Guarded on row existence: throws
 * ConditionalCheckFailedException for a missing tenant (caller reads first, so
 * this only fires on a delete race).
 */
export async function mergeBrandingPatch(tenant: string, patch: BrandingMergePatch): Promise<void> {
  await assertTenantsNotFenced([tenant]);
  const sets: string[] = [];
  const names: Record<string, string> = { '#b': 'branding' };
  const values: Record<string, unknown> = {};
  if (patch.colors) {
    names['#colors'] = 'colors';
    values[':colors'] = patch.colors;
    sets.push('#b.#colors = :colors');
  }
  const slots = Object.entries(patch.copySlots ?? {});
  if (slots.length > 0) names['#copy'] = 'copy';
  slots.forEach(([slot, value], i) => {
    names[`#s${i}`] = slot;
    values[`:s${i}`] = value;
    sets.push(`#b.#copy.#s${i} = :s${i}`);
  });
  if (patch.faviconUrl) {
    names['#fav'] = 'faviconUrl';
    values[':fav'] = patch.faviconUrl;
    sets.push('#b.#fav = :fav');
  }
  if (patch.logoUrl) {
    names['#logo'] = 'logoUrl';
    values[':logo'] = patch.logoUrl;
    sets.push('#b.#logo = :logo');
  }
  if (sets.length === 0) return;
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: tenantConfigKey(tenant),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ConditionExpression: 'attribute_exists(pk)',
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }),
  );
}

// ── Clubs ──

export async function listClubs(tenant: string): Promise<Club[]> {
  // queryAll, not a single Query: the gsi1 projects full club items (ALL), so a growing
  // cohort crosses the 1MB page cap at roughly 50–200 clubs — a single page would
  // silently truncate every count and dashboard derived from this list.
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': clubsListGsi1pk(tenant) },
  });
  return items.map((i) => stripKeys<Club>(i)!);
}

export async function getClub(tenant: string, clubId: string): Promise<Club | null> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: clubKey(tenant, clubId) }));
  return stripKeys<Club>(res.Item);
}

/** Insert a new club (used by onboarding + seed). Fails if the id already exists. */
export async function createClub(tenant: string, club: Club): Promise<Club> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...clubKey(tenant, club.id),
        ...clubGsi1(tenant, club.name),
        ...club,
        version: club.version ?? 1,
      },
      ConditionExpression: 'attribute_not_exists(pk)',
    }),
  );
  return club;
}

/**
 * Delete just a club's META item (no cascade). Only for undoing a {@link createClub} made
 * moments earlier in the same request, before anything else refers to the club: the club
 * signup route uses it when its link was revoked mid-request. To remove a real club, use
 * {@link eraseClubData}.
 */
export async function deleteClubItem(tenant: string, clubId: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: clubKey(tenant, clubId) }));
}

/** Upsert a club (used by seed; overwrites, no version guard). */
export async function putClub(tenant: string, club: Club): Promise<void> {
  // The structure hook needs the prior state; read it only when the player sync is on.
  const before = (await playerSyncOnSafe(tenant)) ? await getClub(tenant, club.id) : undefined;
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...clubKey(tenant, club.id),
        ...clubGsi1(tenant, club.name),
        ...club,
        version: club.version ?? 1,
      },
    }),
  );
  // A brand-new club has no players yet; an overwrite that moved its structure re-places them.
  if (before && clubStructureKey(before) !== clubStructureKey(club))
    await recordClubStructureSyncChange(tenant, [club.id]);
}

/**
 * Apply a partial update to a club under optimistic concurrency. Reads the current
 * record, merges, and writes with a version guard — a lost race throws
 * VersionConflictError (→ 409). Always re-derives gsi1 from the (possibly new) name.
 */
export async function updateClub(
  tenant: string,
  clubId: string,
  patch: Partial<Club>,
  changedBy: string,
  changedAt: string,
): Promise<Club> {
  const current = await getClub(tenant, clubId);
  if (!current) throw new Error('club not found');
  // Honor a client-supplied expected version (true optimistic concurrency);
  // fall back to the current version for callers that don't send one.
  const expectedVersion = patch.version ?? current.version ?? 0;
  // Shallow merge: a patch key (e.g. `docMeta`) REPLACES the current value
  // wholesale, it is not deep-merged per sub-key. The client's reversible
  // "Mark as compliant" revert relies on this — it omits a doc key from the
  // docMeta it sends to remove an override. Deep-merging here would resurrect
  // those removed keys and silently break revert.
  const next: Club = {
    ...current,
    ...patch,
    id: clubId,
    version: expectedVersion + 1,
    changedBy,
    changedAt,
  };
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...clubKey(tenant, clubId),
          ...clubGsi1(tenant, next.name),
          ...next,
        },
        // Update of an existing row: guard strictly on version. (No
        // attribute_not_exists OR — that would resurrect a concurrently-deleted
        // row and weakens the conflict check.)
        ConditionExpression: 'version = :v',
        ExpressionAttributeValues: { ':v': expectedVersion },
      }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new VersionConflictError();
    }
    throw err;
  }
  if (clubStructureKey(current) !== clubStructureKey(next))
    await recordClubStructureSyncChange(tenant, [clubId]);
  return next;
}

/**
 * Append a note to a club's communication log. Uses a DynamoDB `list_append`
 * UpdateExpression (not read-modify-write) so concurrent note posts compose
 * instead of clobbering each other — there is no version guard precisely so two
 * simultaneous appends both land. The version still bumps for audit/OCC of other
 * writers. Guards on row existence (handler does the 404 with a clearer message).
 *
 * Caveat: because the bump is unconditional (no `version = :v` guard), an append
 * can invalidate the OCC token of a concurrent version-guarded updateClub, handing
 * it a spurious 409. The UI mitigates this by seeding its club caches from this
 * function's ALL_NEW response right after a note add, so the next edit carries the
 * bumped version.
 */
export async function appendClubNote(
  tenant: string,
  clubId: string,
  note: { id: string; text: string; author: string; at: string },
): Promise<Club> {
  const res = await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: clubKey(tenant, clubId),
      UpdateExpression:
        'SET notes = list_append(if_not_exists(notes, :empty), :new), ' +
        'version = if_not_exists(version, :zero) + :one, changedBy = :by, changedAt = :at',
      ConditionExpression: 'attribute_exists(pk)',
      ExpressionAttributeValues: {
        ':empty': [],
        ':new': [note],
        ':zero': 0,
        ':one': 1,
        ':by': note.author,
        ':at': note.at,
      },
      ReturnValues: 'ALL_NEW',
    }),
  );
  return stripKeys<Club>(res.Attributes) as Club;
}

/**
 * Append real onboarding-invite send events to a club's comm log. Same `list_append`
 * strategy as appendClubNote (no version guard) so concurrent appends compose. Best
 * effort from the caller's perspective: the messages already went out before this
 * runs, so a failure here must not be treated as a send failure.
 */
export async function appendClubCommEvents(
  tenant: string,
  clubId: string,
  events: ClubCommEvent[],
): Promise<Club> {
  if (events.length === 0) return (await getClub(tenant, clubId)) as Club;
  const stampedBy = events[events.length - 1].by;
  const stampedAt = events[events.length - 1].at;
  const res = await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: clubKey(tenant, clubId),
      UpdateExpression:
        'SET commLog = list_append(if_not_exists(commLog, :empty), :new), ' +
        'version = if_not_exists(version, :zero) + :one, changedBy = :by, changedAt = :at',
      ConditionExpression: 'attribute_exists(pk)',
      ExpressionAttributeValues: {
        ':empty': [],
        ':new': events,
        ':zero': 0,
        ':one': 1,
        ':by': stampedBy,
        ':at': stampedAt,
      },
      ReturnValues: 'ALL_NEW',
    }),
  );
  return stripKeys<Club>(res.Attributes) as Club;
}

/**
 * What an INVITE#-keyspace idempotency marker guards. `fixture-reminder` is the FixtureReminders
 * cron's once-per-(club, match date, send date) marker (key
 * `fixture-reminder:<targetDate>:<sendDate>`). `clearance-reminder` is the once-per-(clearance,
 * tenant day) reminder marker under the SOURCE club (key `clearance-reminder:<clearanceId>:<date>`),
 * shared by the admin "Send reminder" route and the ClearanceReminders cron. `broadcast` is a
 * one-off CLI broadcast's once-per-person marker (send-dolphins-welcome-broadcast.ts, key
 * `welcome-broadcast-<email|cell>`).
 */
export type InviteSendKind =
  | 'invite'
  | 'fixtures'
  | 'staff-invite'
  | 'fixture-reminder'
  | 'clearance-reminder'
  | 'broadcast';

/** Outcome of a duplicate idempotency claim: prior results + whether the first attempt is still running. */
export interface InviteSendReplay {
  pending: boolean;
  results: SendResult[];
}

/**
 * Server-side idempotency for invite sends. Atomically claims an idempotency key by
 * writing a marker item (separate sk in the club's collection) under
 * `attribute_not_exists(pk)`. Returns:
 *   - `null` when the claim succeeds → the caller proceeds to send.
 *   - an {@link InviteSendReplay} when the key was already claimed → the caller
 *     short-circuits. `pending` is true when the first attempt hasn't completed yet
 *     (no results to replay), so the UI can say "already sending" rather than showing
 *     a silent no-op.
 * This stops a lost-response retry (or a second tab/admin) from re-sending the same
 * keyed attempt. Each fresh admin click uses a new key, so genuine retries still send.
 */
export async function claimInviteSend(
  tenant: string,
  clubId: string,
  idempotencyKey: string,
  channels: string[],
  kind: InviteSendKind = 'invite',
): Promise<InviteSendReplay | null> {
  const startedAt = new Date().toISOString();
  // TTL (epoch seconds): the marker only needs to outlive a lost-response retry window,
  // so let DynamoDB reap it after ~72h instead of accumulating one item per send forever.
  // (Tenant/cohort erasure still deletes any that haven't expired — see listClubInviteKeys.)
  const expiresAt = Math.floor(Date.now() / 1000) + 72 * 60 * 60;
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...clubInviteKey(tenant, clubId, idempotencyKey),
          // Markers for both sends share the INVITE# sk prefix (so erasure finds both);
          // `kind` keeps a fixtures marker distinguishable from an onboarding invite.
          kind,
          channels,
          status: 'in_progress',
          startedAt,
          expiresAt,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return null;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      const res = await ddb.send(
        new GetCommand({ TableName: TABLE, Key: clubInviteKey(tenant, clubId, idempotencyKey) }),
      );
      const item = res.Item as
        | { status?: string; results?: SendResult[]; kind?: string }
        | undefined;
      // The invite/fixtures markers share the INVITE# keyspace; `kind` disambiguates them.
      // A key reused across kinds must never replay the wrong send's results — refuse it.
      const priorKind = (item?.kind as InviteSendKind) ?? 'invite';
      if (priorKind !== kind) {
        throw new Error(
          `idempotency key ${idempotencyKey} already used for a ${priorKind} send (got ${kind})`,
        );
      }
      return { pending: item?.status !== 'completed', results: item?.results ?? [] };
    }
    throw err;
  }
}

/**
 * Delete an idempotency marker so the key can be reclaimed fresh. Used when a send
 * aborts AFTER the claim but BEFORE completion (e.g. a validation 409), so the failed
 * attempt doesn't poison a legitimate retry for the full 72h TTL.
 *
 * Safe to call unconditionally: only the request that WON the `attribute_not_exists`
 * claim reaches this path. A concurrent retry on the same key lost the claim (got a
 * pending/completed replay) and never created a marker of its own, so there is no
 * sibling marker for this delete to clobber — the shared key serializes ownership.
 */
export async function releaseInviteClaim(
  tenant: string,
  clubId: string,
  idempotencyKey: string,
): Promise<void> {
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: clubInviteKey(tenant, clubId, idempotencyKey) }),
  );
}

/** Record the outcome on the idempotency marker so a replay returns the same results. */
export async function completeInviteSend(
  tenant: string,
  clubId: string,
  idempotencyKey: string,
  results: SendResult[],
): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: clubInviteKey(tenant, clubId, idempotencyKey),
      UpdateExpression: 'SET #r = :r, #s = :done, completedAt = :at',
      ExpressionAttributeNames: { '#r': 'results', '#s': 'status' },
      ExpressionAttributeValues: {
        ':r': results,
        ':done': 'completed',
        ':at': new Date().toISOString(),
      },
    }),
  );
}

/**
 * Keys of all invite-idempotency markers for a club (sk begins `INVITE#`). These items
 * carry recipient contact in their stored results, so tenant/cohort erasure must delete
 * them too — they're not reachable via the gsi1 club listing that the erase paths use.
 */
async function listClubInviteKeys(
  tenant: string,
  clubId: string,
): Promise<Array<{ pk: string; sk: string }>> {
  const { pk } = clubKey(tenant, clubId);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': 'INVITE#' },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

// ── Export audit log ──

/**
 * Record one player-register export. The sk carries the ISO timestamp then a uuid,
 * so a fresh item is written per export (uuid ⇒ no collision, no condition needed)
 * and history sorts chronologically under the tenant pk.
 */
export async function putExportLog(tenant: string, entry: ExportLogEntry): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...exportLogKey(tenant, entry.at, entry.id), ...entry },
    }),
  );
}

/** The tenant's medicoach bundle exports (export-medicoach --confirm), oldest first. */
export async function listMedicoachExportLogs(tenant: string): Promise<ExportLogEntry[]> {
  const { pk, skPrefix } = exportLogsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items
    .map((i) => stripKeys<ExportLogEntry>(i)!)
    .filter((e) => e.kind === 'medicoach-export');
}

/** Enumerate a tenant's export-log item keys (for erasure — these sit above the pk-prefix sweep). */
async function listExportLogKeys(tenant: string): Promise<Array<{ pk: string; sk: string }>> {
  const { pk, skPrefix } = exportLogsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

/** Record one player erasure (PII-free: actor + counts). A fresh item per erasure, like EXPORT#. */
export async function putPlayerEraseLog(tenant: string, entry: PlayerEraseLogEntry): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...playerEraseLogKey(tenant, entry.at, entry.id), ...entry },
    }),
  );
}

/** A tenant's player-erasure audit rows, oldest first. */
export async function listPlayerEraseLogs(tenant: string): Promise<PlayerEraseLogEntry[]> {
  const { pk, skPrefix } = playerEraseLogsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<PlayerEraseLogEntry>(i)!);
}

/** Enumerate a tenant's player-erasure audit keys (tenant erasure — above the pk-prefix sweep). */
async function listPlayerEraseLogKeys(tenant: string): Promise<Array<{ pk: string; sk: string }>> {
  const { pk, skPrefix } = playerEraseLogsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

/** Record one official erase run (PII-free). A fresh item per run, like PLAYERERASE#. */
export async function putOfficialEraseLog(
  tenant: string,
  entry: OfficialEraseLogEntry,
): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...officialEraseLogKey(tenant, entry.erasedAt, entry.id), ...entry },
    }),
  );
}

/** A tenant's official-erasure audit rows, oldest first. */
export async function listOfficialEraseLogs(tenant: string): Promise<OfficialEraseLogEntry[]> {
  const { pk, skPrefix } = officialEraseLogsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<OfficialEraseLogEntry>(i)!);
}

/** Enumerate a tenant's official-erasure audit keys (tenant erasure — above the prefix sweep). */
async function listOfficialEraseLogKeys(
  tenant: string,
): Promise<Array<{ pk: string; sk: string }>> {
  const { pk, skPrefix } = officialEraseLogsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

// ── Series ──

export async function listSeries(tenant: string): Promise<Series[]> {
  // Paginate: each series embeds its fixtures array, so a tenant's series can exceed a single
  // 1 MB Query page. A truncated list would silently strand dead-club references in the club-
  // removal sweep (eraseClubData), so page through every result.
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': seriesListGsi1pk(tenant) },
  });
  return items.map((i) => stripKeys<Series>(i)!);
}

export async function getSeries(tenant: string, seriesId: string): Promise<Series | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: seriesKey(tenant, seriesId) }),
  );
  return stripKeys<Series>(res.Item);
}

/**
 * The stored `maxFixtureIdEver` for a series about to be replaced by a caller that did not
 * carry it (a freshly built series object): one projected point read, so a whole-item put
 * never lowers the mark (hardening #1). Undefined when the caller already carries it.
 */
async function storedFixtureHighWater(
  tenant: string,
  series: Series,
  before: Series | null | undefined,
): Promise<number | undefined> {
  if (before !== undefined && before !== null) return Number(before.maxFixtureIdEver) || 0;
  if (typeof series.maxFixtureIdEver === 'number') return undefined;
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: seriesKey(tenant, series.id),
      ProjectionExpression: 'maxFixtureIdEver',
    }),
  );
  return Number(res.Item?.maxFixtureIdEver) || 0;
}

export async function putSeries(tenant: string, series: Series): Promise<Series> {
  const on = await playerSyncOnSafe(tenant);
  const before = on ? await getSeries(tenant, series.id) : null;
  // Mutates the caller's object: it gets the stored high-water mark too.
  series.maxFixtureIdEver = fixtureHighWater(
    series,
    await storedFixtureHighWater(tenant, series, on ? before : undefined),
  );
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...seriesKey(tenant, series.id),
        ...seriesGsi1(tenant, series.startDate),
        ...series,
        version: series.version ?? 1,
      },
    }),
  );
  if (on) await recordSeriesStructureChange(tenant, before, series);
  return series;
}

/**
 * Replace a series ONLY while the stored item is still at `expectedVersion` — the version a
 * CLI read when it built its working copy (`null` ⇒ the series must not exist yet;
 * `undefined` ⇒ a legacy item stored without a version). Throws
 * VersionConflictError when the series drifted (an admin edit, a medicoach apply) since that
 * read, so a bulk CLI can never overwrite a newer write with a stale snapshot.
 */
export async function putSeriesIfVersion(
  tenant: string,
  series: Series,
  expectedVersion: number | null | undefined,
): Promise<Series> {
  const on = await playerSyncOnSafe(tenant);
  // `null` ⇒ a create: there is no prior state to read.
  const before = on && expectedVersion !== null ? await getSeries(tenant, series.id) : null;
  // Mutates the caller's object: it gets the stored high-water mark too.
  series.maxFixtureIdEver = fixtureHighWater(
    series,
    expectedVersion === null
      ? 0
      : await storedFixtureHighWater(tenant, series, on ? before : undefined),
  );
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...seriesKey(tenant, series.id),
          ...seriesGsi1(tenant, series.startDate),
          ...series,
          version: series.version ?? 1,
        },
        ...(expectedVersion === null
          ? { ConditionExpression: 'attribute_not_exists(pk)' }
          : expectedVersion === undefined
            ? { ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(version)' }
            : {
                ConditionExpression: 'version = :v',
                ExpressionAttributeValues: { ':v': expectedVersion },
              }),
      }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException')
      throw new VersionConflictError();
    throw err;
  }
  if (on) await recordSeriesStructureChange(tenant, before, series);
  return series;
}

/** Version-checked replace of a series (fixtures embedded). 409 on conflict. */
export async function updateSeries(
  tenant: string,
  seriesId: string,
  patch: Partial<Series>,
): Promise<Series> {
  const current = await getSeries(tenant, seriesId);
  if (!current) throw new Error('series not found');
  const expectedVersion = (patch.version as number | undefined) ?? current.version ?? 0;
  const next: Series = {
    ...current,
    ...patch,
    id: seriesId,
    version: expectedVersion + 1,
  };
  next.maxFixtureIdEver = fixtureHighWater(next, current.maxFixtureIdEver);
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...seriesKey(tenant, seriesId),
          ...seriesGsi1(tenant, next.startDate),
          ...next,
        },
        ConditionExpression: 'version = :v',
        ExpressionAttributeValues: { ':v': expectedVersion },
      }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new VersionConflictError();
    }
    throw err;
  }
  // Fixture-only edits (the common case) move no placement and skip the hook entirely.
  if (seriesStructureClubIds(current, next).length)
    await recordSeriesStructureChange(tenant, current, next);
  return next;
}

export async function deleteSeries(tenant: string, seriesId: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: seriesKey(tenant, seriesId) }));
}

// ── Medicoach sync: fixture results, cursor, audit log (ADR 0016) ──

/** Every stored result (tombstones included) for a tenant — one Query on one partition. */
export async function listFixtureResults(tenant: string): Promise<StoredFixtureResult[]> {
  const { pk, skPrefix } = fixtureResultsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<StoredFixtureResult>(i)!);
}

export async function getFixtureResult(
  tenant: string,
  seriesId: string,
  fixtureId: string,
): Promise<StoredFixtureResult | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: fixtureResultKey(tenant, seriesId, fixtureId) }),
  );
  return stripKeys<StoredFixtureResult>(res.Item);
}

/**
 * Write a result (or a clear tombstone) ONLY if its `orderAt` is strictly newer than the
 * stored one — the conditional Put is the ordering guarantee, so two concurrent pulls (cron
 * + "Sync now") can never let an older change win. Returns false when the stored item is
 * as new or newer (a replay or an out-of-order change), which is not an error.
 */
export async function putFixtureResultIfNewer(
  tenant: string,
  result: StoredFixtureResult,
): Promise<boolean> {
  // Never persist a player ref on the result (POPIA), whatever the caller passed.
  const { captainRef: _playerRef, ...rest } = result as StoredFixtureResult & {
    captainRef?: unknown;
  };
  // One canonical spelling: the condition below compares strings (ADR 0016).
  const item = { ...rest, orderAt: isoInstant(rest.orderAt) };
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...item, ...fixtureResultKey(tenant, result.seriesId, result.fixtureId) },
        ConditionExpression: 'attribute_not_exists(pk) OR orderAt < :o',
        ExpressionAttributeValues: { ':o': item.orderAt },
      }),
    );
    return true;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Store a newer result that only adds scores to a no-result (puller,
 * `isNoResultScoresOnlyUpdate`), carrying the office's confirmation of the previous version
 * forward to it, atomically: in one transaction the result is put (only if newer, as
 * `putFixtureResultIfNewer`) and the confirmation's `recordedAt` moves from the previous stamp to
 * the new one (only if it still names the previous stamp). Its confirmer, time, note and
 * `correctedAt` are kept. So no read ever sees the new result with a confirmation of the old one.
 *
 * No confirmation of the previous stamp (none, withdrawn, or of another version): a plain
 * `putFixtureResultIfNewer`. If the confirmation changed between the read and the write
 * (withdrawn or re-confirmed meanwhile), the result is stored plainly, as without one.
 * Returns whether the result was stored.
 */
export async function putNoResultScoresCarryingConfirmation(
  tenant: string,
  result: StoredFixtureResult,
  previousRecordedAt: string,
  /** The wait before a conflict retry: 25–100 ms, jittered. Tests pass `() => 0`. */
  retryDelayMs: () => number = () => 25 + Math.floor(Math.random() * 76),
): Promise<boolean> {
  const { captainRef: _playerRef, ...rest } = result as StoredFixtureResult & {
    captainRef?: unknown;
  };
  const item = { ...rest, orderAt: isoInstant(rest.orderAt) };
  const put = {
    TableName: TABLE,
    Item: { ...item, ...fixtureResultKey(tenant, result.seriesId, result.fixtureId) },
    ConditionExpression: 'attribute_not_exists(pk) OR orderAt < :o',
    ExpressionAttributeValues: { ':o': item.orderAt },
  };
  const carry = {
    TableName: TABLE,
    Key: resultConfirmationKey(tenant, result.seriesId, result.fixtureId),
    UpdateExpression: 'SET recordedAt = :new',
    ConditionExpression: 'attribute_exists(pk) AND recordedAt = :old',
    ExpressionAttributeValues: { ':new': item.recordedAt, ':old': previousRecordedAt },
  };
  // A TransactionConflict (another write to either item in flight: the office confirming, a
  // second sync run) is retried, re-reading the confirmation, at most twice more.
  for (let attempt = 0; attempt < 3; attempt++) {
    // Back off before a retry, jittered so two racing writers do not collide again in step.
    if (attempt > 0) {
      const wait = retryDelayMs();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    const conf = await getResultConfirmation(tenant, result.seriesId, result.fixtureId);
    if (!conf || conf.recordedAt !== previousRecordedAt)
      return putFixtureResultIfNewer(tenant, result);
    if (localEndpoint) {
      // dynalite has no TransactWriteItems: the result (conditional), then the carry
      // (conditional).
      try {
        await ddb.send(new PutCommand(put));
      } catch (err) {
        if (isCcf(err)) return false;
        throw err;
      }
      try {
        await ddb.send(new UpdateCommand(carry));
      } catch (err) {
        if (!isCcf(err)) throw err;
      }
      return true;
    }
    try {
      await ddb.send(
        new TransactWriteCommand({ TransactItems: [{ Put: put }, { Update: carry }] }),
      );
      return true;
    } catch (err) {
      const reasons = cancellationCodes(err);
      if (!reasons) throw err;
      // Not newer after all (a later result is already stored): nothing to write.
      if (reasons[0] === 'ConditionalCheckFailed') return false;
      // The confirmation moved on meanwhile (withdrawn, or the office confirmed again): store
      // the result as any newer one, leaving the confirmation as the office left it.
      if (reasons[1] === 'ConditionalCheckFailed') return putFixtureResultIfNewer(tenant, result);
      if (!reasons.some((code) => code === 'TransactionConflict')) throw err;
    }
  }
  // Still conflicting: the scores matter more than the carry. Store them plainly (the office
  // may have to confirm this version again).
  return putFixtureResultIfNewer(tenant, result);
}

/** Scrub a player ref a pre-POPIA-fix result item may still carry (idempotent). */
export async function removeFixtureResultCaptainRef(
  tenant: string,
  seriesId: string,
  fixtureId: string,
): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: fixtureResultKey(tenant, seriesId, fixtureId),
        UpdateExpression: 'REMOVE captainRef',
        ConditionExpression: 'attribute_exists(pk)',
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

/** Every key in the results partition: the results AND the office's confirmations of them. */
async function listFixtureResultKeys(tenant: string): Promise<Array<{ pk: string; sk: string }>> {
  const { pk } = fixtureResultsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p',
    ExpressionAttributeValues: { ':p': pk },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

// ── Result confirmations (the union office's "checked and validated") ──

export async function listResultConfirmations(tenant: string): Promise<ResultConfirmation[]> {
  const { pk, skPrefix } = resultConfirmationsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<ResultConfirmation>(i)!);
}

export async function getResultConfirmation(
  tenant: string,
  seriesId: string,
  fixtureId: string,
): Promise<ResultConfirmation | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: resultConfirmationKey(tenant, seriesId, fixtureId) }),
  );
  return stripKeys<ResultConfirmation>(res.Item);
}

/** Replace a fixture's confirmation (one per fixture; the newest confirmation wins). */
export async function putResultConfirmation(
  tenant: string,
  conf: ResultConfirmation,
): Promise<ResultConfirmation> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...resultConfirmationKey(tenant, conf.seriesId, conf.fixtureId), ...conf },
    }),
  );
  return conf;
}

export async function deleteResultConfirmation(
  tenant: string,
  seriesId: string,
  fixtureId: string,
): Promise<void> {
  await ddb.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: resultConfirmationKey(tenant, seriesId, fixtureId),
    }),
  );
}

/**
 * One series' confirmations (RESULTCONF#) and pending corrections (RESULTCORR#): two Queries
 * of the results partition, by the series' sort-key prefix. For the confirmer backfill.
 */
export async function listSeriesResultConfirmers(
  tenant: string,
  seriesId: string,
): Promise<{
  confirmations: ResultConfirmation[];
  pending: PendingCorrectionConfirmation[];
}> {
  const { pk } = resultConfirmationsListKey(tenant);
  const q = (prefix: string) =>
    queryAll({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': pk, ':s': `${prefix}${seriesId}#` },
    });
  const [confs, pending] = await Promise.all([q('RESULTCONF#'), q('RESULTCORR#')]);
  return {
    confirmations: confs.map((i) => stripKeys<ResultConfirmation>(i)!),
    pending: pending.map((i) => stripKeys<PendingCorrectionConfirmation>(i)!),
  };
}

/**
 * Replace a confirmation's `confirmedBy` (the confirmer backfill), only while it still holds
 * `from`. Returns whether it was rewritten.
 */
export async function rewriteResultConfirmer(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  from: string,
  to: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: resultConfirmationKey(tenant, seriesId, fixtureId),
        UpdateExpression: 'SET confirmedBy = :to',
        ConditionExpression: 'confirmedBy = :from',
        ExpressionAttributeValues: { ':from': from, ':to': to },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** The same for a pending correction's `correctedBy`. */
export async function rewritePendingCorrector(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  from: string,
  to: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingCorrectionKey(tenant, seriesId, fixtureId),
        UpdateExpression: 'SET correctedBy = :to',
        ConditionExpression: 'correctedBy = :from',
        ExpressionAttributeValues: { ':from': from, ':to': to },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

// ── Result corrections (contract §9): the pending "confirm for the admin" ──

export async function getPendingCorrection(
  tenant: string,
  seriesId: string,
  fixtureId: string,
): Promise<PendingCorrectionConfirmation | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: pendingCorrectionKey(tenant, seriesId, fixtureId) }),
  );
  return stripKeys<PendingCorrectionConfirmation>(res.Item);
}

/**
 * Write the fixture's pending correction, only when there is none, or ANOTHER correction's row
 * names an OLDER corrected result (`expectedRecordedAt`, canonical ISO, so the string compare is
 * chronological). The newest correction wins: a delayed retry of an older correction never
 * replaces a newer one's row. This correction's own row (same key) is NEVER rewritten: it carries
 * the once-only claims (`auditedAt`, `appliedAt`) that a concurrent caller may already have set,
 * and a rewrite would wipe them. Returns whether the row was written; on `false` the caller
 * re-reads the row to learn whether it is this correction's.
 */
export async function putPendingCorrection(
  tenant: string,
  pending: PendingCorrectionConfirmation,
): Promise<boolean> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...pendingCorrectionKey(tenant, pending.seriesId, pending.fixtureId), ...pending },
        ConditionExpression:
          'attribute_not_exists(sk) OR (idempotencyKey <> :k AND expectedRecordedAt < :e)',
        ExpressionAttributeValues: {
          ':k': pending.idempotencyKey,
          ':e': pending.expectedRecordedAt,
        },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Claim the audit of a pending correction: sets `auditedAt` only while it is still the same
 * correction and not yet audited. Returns whether this call claimed it (and so must audit).
 */
export async function markPendingCorrectionAudited(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  idempotencyKey: string,
  auditedAt: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingCorrectionKey(tenant, seriesId, fixtureId),
        UpdateExpression: 'SET auditedAt = :a',
        ConditionExpression: 'idempotencyKey = :k AND attribute_not_exists(auditedAt)',
        ExpressionAttributeValues: { ':a': auditedAt, ':k': idempotencyKey },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Release a claim taken by {@link markPendingCorrectionAudited} whose entry could not be written:
 * removes `auditedAt` only while it is still THIS claim's stamp (same key, same instant), so the
 * next attempt claims and records it. Best effort; returns whether it released.
 */
export async function releasePendingCorrectionAudit(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  idempotencyKey: string,
  auditedAt: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingCorrectionKey(tenant, seriesId, fixtureId),
        UpdateExpression: 'REMOVE auditedAt',
        ConditionExpression: 'idempotencyKey = :k AND auditedAt = :a',
        ExpressionAttributeValues: { ':a': auditedAt, ':k': idempotencyKey },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Mark a pending correction applied, only while it is still the same correction and not yet
 * applied (a newer correction, or a concurrent sync run that got there first, wins). Returns
 * whether this call applied it.
 */
export async function markPendingCorrectionApplied(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  idempotencyKey: string,
  appliedAt: string,
  appliedRecordedAt: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingCorrectionKey(tenant, seriesId, fixtureId),
        UpdateExpression: 'SET appliedAt = :a, appliedRecordedAt = :r',
        ConditionExpression: 'idempotencyKey = :k AND attribute_not_exists(appliedAt)',
        ExpressionAttributeValues: {
          ':a': appliedAt,
          ':r': appliedRecordedAt,
          ':k': idempotencyKey,
        },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** Delete a stale pending correction, only while it is still that correction and unapplied. */
export async function deletePendingCorrectionIfUnapplied(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  idempotencyKey: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: pendingCorrectionKey(tenant, seriesId, fixtureId),
        ConditionExpression: 'idempotencyKey = :k AND attribute_not_exists(appliedAt)',
        ExpressionAttributeValues: { ':k': idempotencyKey },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** A correction's intent snapshot lives this long (medicoach binds a key for 30 days). */
export const CORRECTION_INTENT_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * Store a correction's intent snapshot (the "before"), once per idempotency key: a retry with
 * the same key keeps the first snapshot. Returns the snapshot that is stored, this one or the
 * first. Self-expires (DynamoDB TTL on `expiresAt`).
 *
 * In the same transaction, an open-index row (`correctionOpenKey`, same TTL) records that the
 * correction's outcome is not known yet: the sync's reconcile sweep reads that index, so a
 * correction medicoach applied but whose answer never reached smart club is still recorded.
 */
export async function putCorrectionIntent(
  tenant: string,
  intent: CorrectionIntent,
): Promise<CorrectionIntent> {
  const key = correctionIntentKey(tenant, intent.seriesId, intent.fixtureId, intent.idempotencyKey);
  const expiresAt = Math.floor(Date.parse(intent.at) / 1000) + CORRECTION_INTENT_TTL_SECONDS;
  const snapshot = {
    TableName: TABLE,
    Item: { ...key, ...intent, expiresAt },
    ConditionExpression: 'attribute_not_exists(sk)',
  };
  const open = {
    TableName: TABLE,
    Item: {
      ...correctionOpenKey(
        tenant,
        intent.at,
        intent.seriesId,
        intent.fixtureId,
        intent.idempotencyKey,
      ),
      seriesId: intent.seriesId,
      fixtureId: intent.fixtureId,
      idempotencyKey: intent.idempotencyKey,
      at: intent.at,
      expiresAt,
    },
  };
  let taken = false;
  if (localEndpoint) {
    // dynalite has no TransactWriteItems: the snapshot (conditional), then its open row.
    try {
      await ddb.send(new PutCommand(snapshot));
      await ddb.send(new PutCommand(open));
      return intent;
    } catch (err) {
      if (!isCcf(err)) throw err;
      taken = true;
    }
  }
  if (!taken)
    try {
      await ddb.send(
        new TransactWriteCommand({ TransactItems: [{ Put: snapshot }, { Put: open }] }),
      );
      return intent;
    } catch (err) {
      const codes = cancellationCodes(err);
      if (!codes || codes[0] !== 'ConditionalCheckFailed') throw err;
    }
  const existing = await getCorrectionIntent(
    tenant,
    intent.seriesId,
    intent.fixtureId,
    intent.idempotencyKey,
  );
  // Gone between the refused put and the read (deleted, or expired): this one stands in.
  return existing ?? intent;
}

export async function getCorrectionIntent(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  idempotencyKey: string,
): Promise<CorrectionIntent | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: correctionIntentKey(tenant, seriesId, fixtureId, idempotencyKey),
    }),
  );
  if (!res.Item) return null;
  const { expiresAt: _ttl, ...rest } = stripKeys<CorrectionIntent & { expiresAt?: number }>(
    res.Item,
  )!;
  return rest;
}

/**
 * Drop a correction's intent snapshot, only while it is the one taken at `at` (medicoach
 * refused the correction, so the next attempt with this key snapshots afresh).
 */
export async function deleteCorrectionIntent(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  idempotencyKey: string,
  at: string,
): Promise<void> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: correctionIntentKey(tenant, seriesId, fixtureId, idempotencyKey),
        ConditionExpression: '#at = :at',
        ExpressionAttributeNames: { '#at': 'at' },
        ExpressionAttributeValues: { ':at': at },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
  // The open-index row of the snapshot taken at `at`: the outcome is now known.
  await deleteCorrectionOpen(tenant, { seriesId, fixtureId, idempotencyKey, at });
}

/** One row of the open index of correction intents (see `correctionOpenKey`). */
export interface CorrectionOpenRow {
  seriesId: string;
  fixtureId: string;
  idempotencyKey: string;
  /** The intent snapshot's `at`. */
  at: string;
  /** TTL (epoch seconds): the snapshot's. */
  expiresAt: number;
  /** Set once the sweep has warned that this row is over 24 hours old. */
  warnedAt?: string;
}

/**
 * One page of the open correction intents snapshotted before `before` (ISO), oldest first, at
 * most `limit`, continuing after `startKey` (the previous page's `lastKey`). ONE Query on the
 * sort key's instant prefix (no scan, no filter). `lastKey` is absent on the last page.
 */
export async function pageCorrectionOpensBefore(
  tenant: string,
  before: string,
  limit = 50,
  startKey?: Record<string, unknown>,
): Promise<{ rows: CorrectionOpenRow[]; lastKey?: Record<string, unknown> }> {
  const { pk, skPrefix } = correctionOpenListKey(tenant);
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND sk BETWEEN :lo AND :hi',
      ExpressionAttributeValues: { ':p': pk, ':lo': skPrefix, ':hi': `${skPrefix}${before}` },
      Limit: limit,
      ...(startKey ? { ExclusiveStartKey: startKey } : {}),
    }),
  );
  return {
    rows: (res.Items ?? []).map((i) => stripKeys<CorrectionOpenRow>(i)!),
    ...(res.LastEvaluatedKey ? { lastKey: res.LastEvaluatedKey } : {}),
  };
}

/**
 * Put an open-index row back after its claim was taken but the audit entry could not be
 * written, so the next sweep asks again. Only if the row is absent (idempotent). `warnedAt`,
 * from the caller's read of the row, is kept so the row is not warned about a second time.
 */
export async function restoreCorrectionOpen(
  tenant: string,
  row: Pick<CorrectionOpenRow, 'seriesId' | 'fixtureId' | 'idempotencyKey' | 'at' | 'warnedAt'>,
): Promise<void> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...correctionOpenKey(tenant, row.at, row.seriesId, row.fixtureId, row.idempotencyKey),
          seriesId: row.seriesId,
          fixtureId: row.fixtureId,
          idempotencyKey: row.idempotencyKey,
          at: row.at,
          expiresAt: Math.floor(Date.parse(row.at) / 1000) + CORRECTION_INTENT_TTL_SECONDS,
          ...(row.warnedAt ? { warnedAt: row.warnedAt } : {}),
        },
        ConditionExpression: 'attribute_not_exists(sk)',
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

/**
 * Claim an open correction intent: delete its row only if it is still there. Returns whether
 * this call deleted it, so exactly one caller (a route's retry or the sweep) records a
 * correction that has no pending row to claim.
 */
export async function claimCorrectionOpen(
  tenant: string,
  row: Pick<CorrectionOpenRow, 'seriesId' | 'fixtureId' | 'idempotencyKey' | 'at'>,
): Promise<boolean> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: correctionOpenKey(tenant, row.at, row.seriesId, row.fixtureId, row.idempotencyKey),
        ConditionExpression: 'attribute_exists(sk)',
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** Drop an open correction intent's row (idempotent). */
export async function deleteCorrectionOpen(
  tenant: string,
  row: Pick<CorrectionOpenRow, 'seriesId' | 'fixtureId' | 'idempotencyKey' | 'at'>,
): Promise<void> {
  await ddb.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: correctionOpenKey(tenant, row.at, row.seriesId, row.fixtureId, row.idempotencyKey),
    }),
  );
}

/** Note that the sweep warned about this row (so it warns once), if the row is still there. */
export async function markCorrectionOpenWarned(
  tenant: string,
  row: Pick<CorrectionOpenRow, 'seriesId' | 'fixtureId' | 'idempotencyKey' | 'at'>,
  warnedAt: string,
): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: correctionOpenKey(tenant, row.at, row.seriesId, row.fixtureId, row.idempotencyKey),
        UpdateExpression: 'SET warnedAt = :w',
        ConditionExpression: 'attribute_exists(sk)',
        ExpressionAttributeValues: { ':w': warnedAt },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

// ── Medicoach sync: fixture scorecards (FIXSCORECARD#) ──

/** Store (replace) a fixture's scorecard row — the latest fetch always wins. */
export async function putFixtureScorecard(
  tenant: string,
  scorecard: StoredFixtureScorecard,
): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...scorecard,
        ...fixtureScorecardKey(tenant, scorecard.seriesId, scorecard.fixtureId),
      },
    }),
  );
}

/**
 * A re-fetch found no card (404 / `available: false`) while an AVAILABLE card is stored:
 * keep the card and only note when it was last checked. Conditional on the row still being
 * the card fetched at `fetchedAt` — a concurrent fetch that stored a newer one wins.
 */
export async function touchFixtureScorecardCheckedAt(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  fetchedAt: string,
  checkedAt: string,
): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: fixtureScorecardKey(tenant, seriesId, fixtureId),
        UpdateExpression: 'SET lastCheckedAt = :c',
        ConditionExpression: 'fetchedAt = :f',
        ExpressionAttributeValues: { ':c': checkedAt, ':f': fetchedAt },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

export async function getFixtureScorecard(
  tenant: string,
  seriesId: string,
  fixtureId: string,
): Promise<StoredFixtureScorecard | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: fixtureScorecardKey(tenant, seriesId, fixtureId) }),
  );
  return stripKeys<StoredFixtureScorecard>(res.Item);
}

/** Every stored scorecard for a tenant — one Query on one partition. */
export async function listFixtureScorecards(tenant: string): Promise<StoredFixtureScorecard[]> {
  const { pk, skPrefix } = fixtureScorecardsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<StoredFixtureScorecard>(i)!);
}

/** Delete a fixture's scorecard row (idempotent — a missing row is fine). */
export async function deleteFixtureScorecard(
  tenant: string,
  seriesId: string,
  fixtureId: string,
): Promise<void> {
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: fixtureScorecardKey(tenant, seriesId, fixtureId) }),
  );
}

/**
 * Which of the given fixtures have a stored scorecard row and its `available` flag — keyed
 * `<seriesId>#<fixtureId>`. BatchGet over the exact pairs, projecting only the key fields and
 * that flag (never the innings, which carry player names). Chunks of 100 run at most
 * `concurrency` at a time; UnprocessedKeys are retried after a short jittered backoff, and any
 * still unanswered after that THROW rather than read as "no card" (the operator console must
 * not mislabel a match).
 */
export async function getFixtureScorecardAvailability(
  tenant: string,
  pairs: Array<{ seriesId: string; fixtureId: string }>,
  concurrency = 4,
): Promise<Map<string, { available: boolean }>> {
  const out = new Map<string, { available: boolean }>();
  const unique = [...new Map(pairs.map((p) => [`${p.seriesId}#${p.fixtureId}`, p])).values()];
  const chunks: Array<typeof unique> = [];
  for (let i = 0; i < unique.length; i += 100) chunks.push(unique.slice(i, i + 100));
  const runChunk = async (chunk: typeof unique) => {
    let batch = chunk.map((p) => fixtureScorecardKey(tenant, p.seriesId, p.fixtureId));
    for (let attempt = 0; attempt < 3 && batch.length; attempt++) {
      if (attempt > 0)
        await new Promise((r) => setTimeout(r, (50 + Math.random() * 100) * attempt));
      const res = await ddb.send(
        new BatchGetCommand({
          RequestItems: {
            [TABLE]: {
              Keys: batch,
              ProjectionExpression: 'seriesId, fixtureId, #a',
              ExpressionAttributeNames: { '#a': 'available' },
            },
          },
        }),
      );
      for (const item of res.Responses?.[TABLE] ?? [])
        out.set(`${item.seriesId}#${item.fixtureId}`, { available: item.available === true });
      batch = (res.UnprocessedKeys?.[TABLE]?.Keys ?? []) as typeof batch;
    }
    if (batch.length)
      throw new Error(`scorecard availability: ${batch.length} keys unprocessed after retries`);
  };
  for (let i = 0; i < chunks.length; i += concurrency)
    await Promise.all(chunks.slice(i, i + concurrency).map(runChunk));
  return out;
}

async function listFixtureScorecardKeys(
  tenant: string,
): Promise<Array<{ pk: string; sk: string }>> {
  const { pk, skPrefix } = fixtureScorecardsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

/**
 * One page of a tenant's AVAILABLE scorecards for the operator Scouting source, in sk order,
 * starting AFTER `afterSk` (exclusive). The caller pages by a byte budget, so it reads small
 * DynamoDB pages and carries the last sk in its own cursor; `nextSk` is absent once the partition
 * is done. Projected to the fields toSourceScorecard reads (no medicoach ids), and
 * `available = true` is filtered server-side. Both cut what crosses the wire, not the read
 * capacity: DynamoDB bills a Query by the items it reads before filtering and projection. With
 * the filter a page can hold fewer than `limit` items (even none) and still carry a `nextSk`.
 */
export async function listFixtureScorecardsPage(
  tenant: string,
  afterSk: string | undefined,
  limit: number,
): Promise<{ items: StoredFixtureScorecard[]; skOf: string[]; nextSk?: string }> {
  const { pk, skPrefix } = fixtureScorecardsListKey(tenant);
  const proj = projectionOf(['sk', ...SOURCE_SCORECARD_FIELDS]);
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      FilterExpression: '#av = :true',
      ...proj,
      ExpressionAttributeNames: { ...proj.ExpressionAttributeNames, '#av': 'available' },
      ExpressionAttributeValues: { ':p': pk, ':s': skPrefix, ':true': true },
      Limit: limit,
      // The pk is rebuilt here from the tenant, never taken from a cursor.
      ...(afterSk ? { ExclusiveStartKey: { pk, sk: afterSk } } : {}),
    }),
  );
  const raw = res.Items ?? [];
  const lastSk = res.LastEvaluatedKey?.sk;
  return {
    items: raw.map((i) => stripKeys<StoredFixtureScorecard>(i)!),
    skOf: raw.map((i) => String(i.sk)),
    ...(typeof lastSk === 'string' ? { nextSk: lastSk } : {}),
  };
}

// ── Operator Scouting (ADR 0025): projected reads for the derived source ──

/**
 * A ProjectionExpression naming exactly `fields`, every name aliased (`name`, `status` and
 * friends are reserved words).
 */
function projectionOf(fields: readonly string[]): {
  ProjectionExpression: string;
  ExpressionAttributeNames: Record<string, string>;
} {
  const names: Record<string, string> = {};
  fields.forEach((f, i) => {
    names[`#p${i}`] = f;
  });
  return { ProjectionExpression: Object.keys(names).join(', '), ExpressionAttributeNames: names };
}

/** `fn` over `items` with at most `limit` in flight; results in input order. */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Every club of a tenant, projected to id + name (listClubs reads whole club items). */
export async function listScoutClubs(tenant: string): Promise<SourceClubRow[]> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': clubsListGsi1pk(tenant) },
    ...projectionOf(SOURCE_CLUB_FIELDS),
  });
  return items as SourceClubRow[];
}

/**
 * Every series of a tenant, projected to what toSourceFixtures reads. `fixtures` and
 * `participants` come back whole: a ProjectionExpression can name list elements only by index.
 */
export async function listScoutSeries(tenant: string): Promise<SourceSeriesRow[]> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': seriesListGsi1pk(tenant) },
    ...projectionOf(SOURCE_SERIES_FIELDS),
  });
  return items as SourceSeriesRow[];
}

/** Every stored result of a tenant, projected to the score fields (no medicoach ids or refs). */
export async function listScoutFixtureResults(tenant: string): Promise<SourceResultRow[]> {
  const { pk, skPrefix } = fixtureResultsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ...projectionOf(SOURCE_RESULT_FIELDS),
  });
  return items as SourceResultRow[];
}

/** Season run id → its league key (the only run fields the fixtures part reads). */
export async function listScoutSeasonRunLeagueKeys(tenant: string): Promise<Map<string, string>> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': seasonRunsListGsi1pk(tenant) },
    ...projectionOf(['id', 'leagueKey']),
  });
  return new Map(items.map((r) => [String(r.id), String(r.leagueKey)]));
}

/** Every clearance of a tenant, projected to the register / clearances fields. */
export async function listScoutClearances(tenant: string): Promise<SourceClearanceRow[]> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': clearancesListGsi1pk(tenant) },
    ...projectionOf(SOURCE_CLEARANCE_FIELDS),
  });
  return items as SourceClearanceRow[];
}

/** Concurrent per-club roster reads for the register part. */
const SCOUT_REGISTER_CONCURRENCY = 8;

/**
 * Each club's registrations projected to the register fields (name, status, placeholder,
 * createdAt; the natural key from the sort key) — no ID number, contact, date of birth or
 * document metadata is read. One Query per club partition, at most
 * SCOUT_REGISTER_CONCURRENCY at a time; rosters come back in `clubIds` order.
 */
export async function listScoutRegisterRows(
  tenant: string,
  clubIds: readonly string[],
): Promise<SourcePlayerRow[][]> {
  return mapBounded(clubIds, SCOUT_REGISTER_CONCURRENCY, async (clubId) => {
    const { pk, skPrefix } = playersListKey(tenant, clubId);
    const items = await queryAll({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
      ...projectionOf(['sk', ...SOURCE_PLAYER_FIELDS]),
    });
    return items.map((i) => {
      const { sk, ...rest } = i;
      return { ...rest, naturalKey: String(sk).slice(skPrefix.length) } as SourcePlayerRow;
    });
  });
}

// ── Operator Scouting (ADR 0025): uploaded files manifest + settings ──

/** The manifest (SCOUTFILE# rows only: the partition's SCOUTSHA# index rows are not read). */
export async function listScoutFiles(tenant: string): Promise<StoredScoutFile[]> {
  const { pk, skPrefix } = scoutFilesListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<StoredScoutFile>(i)!);
}

export async function getScoutFile(
  tenant: string,
  kind: string,
  fileId: string,
): Promise<StoredScoutFile | null> {
  // Strongly consistent: the commit's idempotency check and its post-race re-read decide on it.
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: scoutFileKey(tenant, kind, fileId),
      ConsistentRead: true,
    }),
  );
  return stripKeys<StoredScoutFile>(res.Item);
}

/**
 * The manifest row for `fileId` whatever its kind (the delete route has no kind): one BatchGet
 * of the SCOUT_FILE_KINDS keys instead of reading the whole manifest.
 */
export async function findScoutFile(
  tenant: string,
  fileId: string,
): Promise<StoredScoutFile | null> {
  let keys: Array<Record<string, unknown>> = SCOUT_FILE_KINDS.map((k) =>
    scoutFileKey(tenant, k, fileId),
  );
  for (let attempt = 0; attempt < 3 && keys.length; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, (50 + Math.random() * 100) * attempt));
    // Strongly consistent: the delete route acts on what it finds.
    const res = await ddb.send(
      new BatchGetCommand({ RequestItems: { [TABLE]: { Keys: keys, ConsistentRead: true } } }),
    );
    const hit = res.Responses?.[TABLE]?.[0];
    if (hit) return stripKeys<StoredScoutFile>(hit);
    keys = res.UnprocessedKeys?.[TABLE]?.Keys ?? [];
  }
  if (keys.length) throw new Error(`findScoutFile: ${keys.length} keys unprocessed after retries`);
  return null;
}

/** The file already holding these bytes in a client's manifest (its SCOUTSHA# row), or null. */
async function getScoutFileBySha(
  tenant: string,
  sha256: string,
): Promise<{ fileId: string; name: string } | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: scoutShaKey(tenant, sha256), ConsistentRead: true }),
  );
  return res.Item ? { fileId: String(res.Item.fileId), name: String(res.Item.name) } : null;
}

export type ScoutFileCommit =
  | { ok: true }
  /** This fileId is already in the manifest (an idempotent re-commit). */
  | { ok: false; reason: 'exists' }
  /** The same bytes are already in the manifest as another file. */
  | { ok: false; reason: 'duplicate'; existing: { fileId: string; name: string } };

/**
 * Store a manifest row and claim its sha256 (the SCOUTSHA# row) in one TransactWriteItems,
 * both `attribute_not_exists(pk)`: the duplicate check is one conditional write whatever the
 * manifest's size, and of two concurrent commits of the same bytes exactly one lands. Neither
 * row is ever overwritten. A TransactionConflict (another commit on the same rows mid-flight)
 * is retried; the retry then sees that commit's rows.
 *
 * The dynalite (offline/test) path has no TransactWriteItems: it claims the sha row first
 * (conditional Put — the same exactly-one guarantee), then writes the manifest row. A claim
 * already naming this fileId (an earlier commit that stopped between the two writes) is ours.
 */
export async function commitScoutFile(
  tenant: string,
  file: StoredScoutFile,
): Promise<ScoutFileCommit> {
  const manifestPut = {
    TableName: TABLE,
    Item: { ...file, ...scoutFileKey(tenant, file.kind, file.fileId) },
    ConditionExpression: 'attribute_not_exists(pk)',
  };
  const shaPut = {
    TableName: TABLE,
    Item: { fileId: file.fileId, name: file.name, ...scoutShaKey(tenant, file.sha256) },
    ConditionExpression: 'attribute_not_exists(pk)',
  };
  const duplicate = async (): Promise<ScoutFileCommit | null> => {
    const existing = await getScoutFileBySha(tenant, file.sha256);
    return existing && existing.fileId !== file.fileId
      ? { ok: false, reason: 'duplicate', existing }
      : null;
  };
  if (localEndpoint) {
    try {
      await ddb.send(new PutCommand(shaPut));
    } catch (err) {
      if (!isCcf(err)) throw err;
      const dup = await duplicate();
      if (dup) return dup;
    }
    try {
      await ddb.send(new PutCommand(manifestPut));
      return { ok: true };
    } catch (err) {
      if (isCcf(err)) return { ok: false, reason: 'exists' };
      throw err;
    }
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await ddb.send(
        new TransactWriteCommand({ TransactItems: [{ Put: manifestPut }, { Put: shaPut }] }),
      );
      return { ok: true };
    } catch (err) {
      const codes = cancellationCodes(err);
      if (!codes) throw err;
      if (codes[0] === 'ConditionalCheckFailed') return { ok: false, reason: 'exists' };
      const context = `commitScoutFile ${tenant}/${file.kind}/${file.fileId} (cancellation: ${codes.map((c) => c ?? '-').join(', ')})`;
      if (codes[1] === 'ConditionalCheckFailed') {
        const dup = await duplicate();
        if (dup) return dup;
        // The claim names this fileId (or vanished before the read) while its manifest row is
        // absent: not reachable through the API (delete removes the manifest row with or
        // before the claim); refuse rather than guess.
        throw new Error(`${context}: the sha256 claim is taken but names no other file`, {
          cause: err,
        });
      }
      if (!codes.includes('TransactionConflict') || attempt >= 2)
        throw new Error(`${context}: transaction cancelled after ${attempt + 1} attempt(s)`, {
          cause: err,
        });
      await new Promise((r) => setTimeout(r, 25 + Math.random() * 50));
    }
  }
}

/**
 * Delete a manifest row and its SCOUTSHA# claim together. The claim goes only while it still
 * names this fileId; when it names another file (or is absent) the manifest row is deleted on
 * its own, so a mismatched claim can never wedge a delete. A TransactionConflict is retried.
 */
export async function deleteScoutFile(tenant: string, file: StoredScoutFile): Promise<void> {
  const manifestDelete = { TableName: TABLE, Key: scoutFileKey(tenant, file.kind, file.fileId) };
  const shaDelete = {
    TableName: TABLE,
    Key: scoutShaKey(tenant, file.sha256),
    ConditionExpression: 'attribute_not_exists(pk) OR fileId = :f',
    ExpressionAttributeValues: { ':f': file.fileId },
  };
  if (localEndpoint) {
    await ddb.send(new DeleteCommand(manifestDelete));
    await swallowCcf(() => ddb.send(new DeleteCommand(shaDelete)));
    return;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [{ Delete: manifestDelete }, { Delete: shaDelete }],
        }),
      );
      return;
    } catch (err) {
      const codes = cancellationCodes(err);
      if (!codes) throw err;
      if (codes[1] === 'ConditionalCheckFailed') {
        // The claim belongs to another file: leave it, remove this file's row.
        await ddb.send(new DeleteCommand(manifestDelete));
        return;
      }
      if (!codes.includes('TransactionConflict') || attempt >= 2)
        throw new Error(
          `deleteScoutFile ${tenant}/${file.kind}/${file.fileId} (cancellation: ${codes.map((c) => c ?? '-').join(', ')}): transaction cancelled after ${attempt + 1} attempt(s)`,
          { cause: err },
        );
      await new Promise((r) => setTimeout(r, 25 + Math.random() * 50));
    }
  }
}

/** The client's Scouting settings, defaults filled when none are stored. */
export async function getScoutSettings(tenant: string): Promise<ScoutSettings> {
  return (await getScoutSettingsVersioned(tenant)).settings;
}

/**
 * The settings and their `version` (0 when none are stored, or for a row written before
 * versions existed). Strongly consistent: the PUT reads it to check and to condition on.
 */
export async function getScoutSettingsVersioned(
  tenant: string,
): Promise<{ settings: ScoutSettings; version: number }> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: scoutSettingsKey(tenant), ConsistentRead: true }),
  );
  const version = Number(res.Item?.version ?? 0);
  return {
    settings: toScoutSettings(stripKeys<Partial<ScoutSettings>>(res.Item)),
    version: Number.isInteger(version) && version > 0 ? version : 0,
  };
}

/**
 * Store the settings as version `expectedVersion + 1`, only while the stored row is still at
 * `expectedVersion` (0: no row, or a row with no version). Answers the new version, or null
 * when another write landed first.
 */
export async function putScoutSettings(
  tenant: string,
  settings: ScoutSettings,
  by: string,
  expectedVersion: number,
): Promise<number | null> {
  const version = expectedVersion + 1;
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...toScoutSettings(settings),
          version,
          updatedAt: new Date().toISOString(),
          updatedBy: by,
          ...scoutSettingsKey(tenant),
        },
        ...(expectedVersion > 0
          ? {
              ConditionExpression: '#v = :v',
              ExpressionAttributeNames: { '#v': 'version' },
              ExpressionAttributeValues: { ':v': expectedVersion },
            }
          : {
              ConditionExpression: 'attribute_not_exists(#v)',
              ExpressionAttributeNames: { '#v': 'version' },
            }),
      }),
    );
    return version;
  } catch (err) {
    if (isCcf(err)) return null;
    throw err;
  }
}

// ── Shared Scouting lists (watchlist / shortlist / tracking), one item per entry ──
//
// Each list keeps a COUNT#<list> row ({ n }) next to its entries. Adding an entry and bumping
// `n` (only while `n < max`) is one transaction, as is removing one and decrementing — so the
// cap is exact under concurrency and no add ever counts the list.

/** Every entry of every list of the tenant (LIST# rows only: the COUNT# rows are not read). */
export async function listScoutListEntries(tenant: string): Promise<StoredScoutListEntry[]> {
  const { pk, skPrefix } = scoutListsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<StoredScoutListEntry>(i)!);
}

export async function getScoutListEntry(
  tenant: string,
  list: ScoutListName,
  key: string,
): Promise<StoredScoutListEntry | null> {
  // Strongly consistent: every caller reads it to decide a conditional write.
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: scoutListKey(tenant, list, key),
      ConsistentRead: true,
    }),
  );
  return stripKeys<StoredScoutListEntry>(res.Item);
}

/** A list's stored count (0 when it has none) — for tests and checks; adds never call it. */
export async function getScoutListCount(tenant: string, list: ScoutListName): Promise<number> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: scoutListCountKey(tenant, list) }),
  );
  return Number(res.Item?.n ?? 0);
}

/**
 * Add a NEW entry to a list holding fewer than `max`: the entry Put (`attribute_not_exists`)
 * and `ADD n :1` (only while `attribute_not_exists(n) OR n < :max`) in one transaction.
 * `full` when the list is at `max`; `exists` when the key is already on the list (a concurrent
 * add won — the caller re-reads). The dynalite path (no TransactWriteItems) reserves the slot
 * first, then puts the entry, handing the slot back when the key turned out to exist.
 */
export async function addScoutListEntry(
  tenant: string,
  entry: StoredScoutListEntry,
  max: number,
): Promise<'added' | 'full' | 'exists'> {
  const put = {
    TableName: TABLE,
    Item: { ...entry, ...scoutListKey(tenant, entry.list, entry.key) },
    ConditionExpression: 'attribute_not_exists(pk)',
  };
  const bump = {
    TableName: TABLE,
    Key: scoutListCountKey(tenant, entry.list),
    UpdateExpression: 'ADD n :one',
    ConditionExpression: 'attribute_not_exists(n) OR n < :max',
    ExpressionAttributeValues: { ':one': 1, ':max': max },
  };
  if (localEndpoint) {
    try {
      await ddb.send(new UpdateCommand(bump));
    } catch (err) {
      if (isCcf(err)) return 'full';
      throw err;
    }
    try {
      await ddb.send(new PutCommand(put));
      return 'added';
    } catch (err) {
      await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: scoutListCountKey(tenant, entry.list),
          UpdateExpression: 'ADD n :minus',
          ExpressionAttributeValues: { ':minus': -1 },
        }),
      );
      if (isCcf(err)) return 'exists';
      throw err;
    }
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: [{ Put: put }, { Update: bump }] }));
      return 'added';
    } catch (err) {
      const codes = cancellationCodes(err);
      if (!codes) throw err;
      if (codes[0] === 'ConditionalCheckFailed') return 'exists';
      if (codes[1] === 'ConditionalCheckFailed') return 'full';
      if (!codes.includes('TransactionConflict') || attempt >= 2) throw err;
      await new Promise((r) => setTimeout(r, 25 + Math.random() * 50));
    }
  }
}

/**
 * Replace an entry that is ON the list (a tracking status change): a conditional Put, no
 * count change. Answers the entry it replaced, or null when the entry is gone (removed
 * concurrently — the caller adds it instead).
 */
export async function replaceScoutListEntry(
  tenant: string,
  entry: StoredScoutListEntry,
): Promise<StoredScoutListEntry | null> {
  try {
    const res = await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...entry, ...scoutListKey(tenant, entry.list, entry.key) },
        ConditionExpression: 'attribute_exists(pk)',
        ReturnValues: 'ALL_OLD',
      }),
    );
    return stripKeys<StoredScoutListEntry>(res.Attributes);
  } catch (err) {
    if (isCcf(err)) return null;
    throw err;
  }
}

/**
 * Remove a known entry and decrement its list's count together (Delete `attribute_exists` +
 * `ADD n :-1` in one transaction). False when the entry was already gone (nothing changes).
 * The dynalite path deletes, then decrements only when a row was actually removed.
 */
async function removeScoutListEntry(
  tenant: string,
  list: ScoutListName,
  key: string,
): Promise<boolean> {
  const del = {
    TableName: TABLE,
    Key: scoutListKey(tenant, list, key),
    ConditionExpression: 'attribute_exists(pk)',
  };
  const drop = {
    TableName: TABLE,
    Key: scoutListCountKey(tenant, list),
    UpdateExpression: 'ADD n :minus',
    ExpressionAttributeValues: { ':minus': -1 },
  };
  if (localEndpoint) {
    try {
      await ddb.send(new DeleteCommand(del));
    } catch (err) {
      if (isCcf(err)) return false;
      throw err;
    }
    await ddb.send(new UpdateCommand(drop));
    return true;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await ddb.send(
        new TransactWriteCommand({ TransactItems: [{ Delete: del }, { Update: drop }] }),
      );
      return true;
    } catch (err) {
      const codes = cancellationCodes(err);
      if (!codes) throw err;
      if (codes[0] === 'ConditionalCheckFailed') return false;
      if (!codes.includes('TransactionConflict') || attempt >= 2) throw err;
      await new Promise((r) => setTimeout(r, 25 + Math.random() * 50));
    }
  }
}

/** Delete one entry (idempotent); answers the entry removed, or null when there was none. */
export async function deleteScoutListEntry(
  tenant: string,
  list: ScoutListName,
  key: string,
): Promise<StoredScoutListEntry | null> {
  const existing = await getScoutListEntry(tenant, list, key);
  if (!existing) return null;
  return (await removeScoutListEntry(tenant, list, key)) ? existing : null;
}

/**
 * Every Scouting row of a tenant, per partition — for erasure: the manifest + sha index
 * (SCOUTFILE), the shared lists + counts (SCOUTLIST) and the settings (SCOUTCFG, when stored).
 */
async function listScoutPartitionKeys(tenant: string): Promise<{
  files: Array<{ pk: string; sk: string }>;
  lists: Array<{ pk: string; sk: string }>;
  settings: Array<{ pk: string; sk: string }>;
}> {
  const partition = async (pk: string) =>
    (
      await queryAll({
        TableName: TABLE,
        KeyConditionExpression: 'pk = :p',
        ExpressionAttributeValues: { ':p': pk },
        ProjectionExpression: 'pk, sk',
      })
    ).map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
  return {
    files: await partition(scoutFilesListKey(tenant).pk),
    lists: await partition(scoutListsListKey(tenant).pk),
    settings: await partition(scoutSettingsKey(tenant).pk),
  };
}

/** The Uploads prefix every scouting CSV of a tenant lives under (the local sink maps it too). */
export const scoutObjectPrefix = (tenant: string) => `${tenant}/scouting/`;

/**
 * The Uploads prefix a tenant's presigned scouting PUTs land under before their commit
 * (`scouting-pending/<tenant>/<kind>/<fileId>.csv`). Top-level so one bucket lifecycle rule
 * (sst.config.ts, 1 day) expires every tenant's uncommitted uploads; the local sink maps it
 * under its own dir. `scouting-pending` is a reserved tenant slug, so no tenant's own prefix
 * can fall under that rule.
 */
export const scoutPendingPrefix = (tenant: string) => `scouting-pending/${tenant}/`;

/** Every Uploads object of a tenant that is not in a top-level folder sits under this. */
export const tenantUploadPrefix = (tenant: string) => `${tenant}/`;

/**
 * Pre-write backups of a tenant's fixture amendments (index.ts planFixtureAmendmentsUpload).
 * The leading underscore keeps it out of reach of every tenant route (a slug starts with a
 * letter), and puts it outside `<tenant>/`, so erasure lists it by name.
 */
export const FIXTURE_AMENDMENTS_BACKUP_PREFIX = '_backups/fixture-amendments';
export const fixtureAmendmentsBackupPrefix = (tenant: string) =>
  `${FIXTURE_AMENDMENTS_BACKUP_PREFIX}/${tenant}/`;

// ── Results posts: download watch (RESULTPOSTS#<from>) ──

/** Most downloaders one weekend remembers (the newest are kept). */
export const RESULT_POSTS_MAX_DOWNLOADERS = 20;
/** Most change lines kept in `pendingChanges.lines`. */
export const RESULT_POSTS_MAX_PENDING_LINES = 10;
/** Days after `watchUntil` that DynamoDB's TTL deletes a download watch (`expiresAt`). */
export const RESULT_POSTS_WATCH_TTL_DAYS = 30;
/**
 * How far back a still-watched weekend can start: `watchUntil` is `to` + 7 days and `to` is at
 * most 14 days after `from`, so a weekend watched today started at most 21 days ago (+1 spare).
 */
export const RESULT_POSTS_WATCH_LOOKBACK_DAYS = 22;

/** The watch's TTL (epoch seconds): RESULT_POSTS_WATCH_TTL_DAYS after `watchUntil`. */
function resultPostsWatchExpiresAt(watchUntil: string): number | undefined {
  const ms = Date.parse(watchUntil);
  if (!Number.isFinite(ms)) return undefined;
  return Math.floor(ms / 1000) + RESULT_POSTS_WATCH_TTL_DAYS * 24 * 60 * 60;
}

export async function getResultPostsWatch(
  tenant: string,
  from: string,
): Promise<ResultPostsWatch | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: resultPostsWatchKey(tenant, from) }),
  );
  return stripKeys<ResultPostsWatch>(res.Item);
}

/**
 * Record a download: replace the fingerprint, add the downloader (de-duplicated, newest last,
 * capped), set `watchUntil` and the TTL (`expiresAt`, RESULT_POSTS_WATCH_TTL_DAYS later), and
 * clear the pending changes, the handled mark and the notified signatures (they were about the
 * previous fingerprint: the same change against the new baseline is news again). The per-
 * recipient `lastNotifiedAt` (the 12-hour throttle) and the notices' comm log are kept.
 * Read-modify-write guarded by `rev`, retried on a concurrent download.
 */
export async function putResultPostsDownload(
  tenant: string,
  d: Pick<
    ResultPostsWatch,
    'from' | 'to' | 'fingerprint' | 'downloadedAt' | 'downloadedBy' | 'watchUntil'
  >,
): Promise<ResultPostsWatch> {
  for (let attempt = 0; ; attempt++) {
    const prev = await getResultPostsWatch(tenant, d.from);
    const downloaders = [
      ...(prev?.downloaders ?? []).filter((s) => s !== d.downloadedBy.sub),
      d.downloadedBy.sub,
    ].slice(-RESULT_POSTS_MAX_DOWNLOADERS);
    const expiresAt = resultPostsWatchExpiresAt(d.watchUntil);
    const next: ResultPostsWatch = {
      ...(prev?.lastNotifiedAt ? { lastNotifiedAt: prev.lastNotifiedAt } : {}),
      // The notices' comm log outlives a new baseline (it records what was sent, not the diff).
      ...(prev?.notices?.length ? { notices: prev.notices } : {}),
      from: d.from,
      to: d.to,
      fingerprint: d.fingerprint,
      downloadedAt: d.downloadedAt,
      downloadedBy: d.downloadedBy,
      downloaders,
      watchUntil: d.watchUntil,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      rev: (prev?.rev ?? 0) + 1,
    };
    try {
      await ddb.send(
        new PutCommand({
          TableName: TABLE,
          Item: { ...next, ...resultPostsWatchKey(tenant, d.from) },
          ...(prev
            ? { ConditionExpression: 'rev = :r', ExpressionAttributeValues: { ':r': prev.rev } }
            : { ConditionExpression: 'attribute_not_exists(pk)' }),
        }),
      );
      return next;
    } catch (err) {
      if (!isCcf(err) || attempt >= 4) throw err;
    }
  }
}

/** Every download watch in a tenant (all weekends, final ones included). */
export async function listResultPostsWatches(tenant: string): Promise<ResultPostsWatch[]> {
  const { pk, skPrefix } = resultPostsWatchListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<ResultPostsWatch>(i)!);
}

/**
 * The weekends still watched at `nowIso` (`watchUntil >= now`), oldest first. Reads only the
 * weekends that could still be watched (sort key from RESULT_POSTS_WATCH_LOOKBACK_DAYS ago),
 * not every download ever made.
 */
export async function listWatchedResultPosts(
  tenant: string,
  nowIso: string,
): Promise<ResultPostsWatch[]> {
  const { pk, skPrefix } = resultPostsWatchListKey(tenant);
  const since = new Date(Date.parse(nowIso));
  since.setUTCDate(since.getUTCDate() - RESULT_POSTS_WATCH_LOOKBACK_DAYS);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND sk BETWEEN :lo AND :hi',
    ExpressionAttributeValues: {
      ':p': pk,
      ':lo': `${skPrefix}${since.toISOString().slice(0, 10)}`,
      ':hi': `${skPrefix}\uffff`,
    },
  });
  return items.map((i) => stripKeys<ResultPostsWatch>(i)!).filter((w) => w.watchUntil >= nowIso);
}

/**
 * Store the latest check's change summary (null clears it). `pending.lines` must name no
 * player (the diff's `stored` lines). Conditional on the watch still holding the fingerprint
 * downloaded at `downloadedAt`: a check that raced a new download must not pin the old diff on
 * the new fingerprint. Clears `checkDue` too unless `keepCheckDue` (a notice still to be sent:
 * the caller clears it with `clearResultPostsCheckDue` once the notice step is done). Returns
 * false when the condition failed (or the weekend has no watch).
 */
export async function setResultPostsPendingChanges(
  tenant: string,
  from: string,
  downloadedAt: string,
  pending: { count: number; lines: string[]; signature: string; checkedAt: string } | null,
  opts: { keepCheckDue?: boolean } = {},
): Promise<boolean> {
  const removeCheckDue = opts.keepCheckDue ? '' : ' REMOVE checkDue';
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: resultPostsWatchKey(tenant, from),
        ConditionExpression: 'attribute_exists(pk) AND downloadedAt = :d',
        // A check clears `checkDue` (a skipped check's marker): this one ran.
        ...(pending
          ? {
              UpdateExpression: `SET pendingChanges = :p${removeCheckDue}`,
              ExpressionAttributeValues: {
                ':d': downloadedAt,
                ':p': { ...pending, lines: pending.lines.slice(0, RESULT_POSTS_MAX_PENDING_LINES) },
              },
            }
          : {
              UpdateExpression: opts.keepCheckDue
                ? 'REMOVE pendingChanges'
                : 'REMOVE pendingChanges, checkDue',
              ExpressionAttributeValues: { ':d': downloadedAt },
            }),
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Flag a weekend whose change check was skipped for lack of time ("Sync now" deadline): the
 * next cron run re-checks it even when it pulled nothing. Conditional on the same download
 * still being stored; false otherwise.
 */
export async function markResultPostsCheckDue(
  tenant: string,
  from: string,
  downloadedAt: string,
  at: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: resultPostsWatchKey(tenant, from),
        UpdateExpression: 'SET checkDue = :at',
        ConditionExpression: 'attribute_exists(pk) AND downloadedAt = :d',
        ExpressionAttributeValues: { ':d': downloadedAt, ':at': at },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Clear `checkDue` once a check AND its notice step finished (`setResultPostsPendingChanges`
 * with `keepCheckDue` left it). Conditional on the same download; false otherwise.
 */
export async function clearResultPostsCheckDue(
  tenant: string,
  from: string,
  downloadedAt: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: resultPostsWatchKey(tenant, from),
        UpdateExpression: 'REMOVE checkDue',
        ConditionExpression: 'attribute_exists(pk) AND downloadedAt = :d',
        ExpressionAttributeValues: { ':d': downloadedAt },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** Most rows the results-posts notices' comm log keeps (`ResultPostsWatch.notices`). */
export const RESULT_POSTS_MAX_NOTICES = 60;

/**
 * Claim a results-posts change notice BEFORE sending it: record, per recipient about to be
 * notified, when (`lastNotifiedAt`) and which signature (`notifiedSignatures`), and — once no
 * recipient is still held — the weekend's `lastNotifiedSignature`. Guarded by the `rev` and
 * `downloadedAt` the caller read, and bumps `rev`: of two checks racing (the cron and an
 * admin's confirmation) only one wins, so nobody gets the same notice twice. False when the
 * guard failed (another check or a new download got there first); the caller sends nothing.
 */
export async function claimResultPostsNotice(
  tenant: string,
  from: string,
  guard: { rev: number; downloadedAt: string },
  claim: {
    lastNotifiedAt: Record<string, string>;
    notifiedSignatures: Record<string, string>;
    lastNotifiedSignature?: string;
  },
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: resultPostsWatchKey(tenant, from),
        UpdateExpression:
          'SET lastNotifiedAt = :at, notifiedSignatures = :ns, rev = rev + :one' +
          (claim.lastNotifiedSignature ? ', lastNotifiedSignature = :s' : ''),
        ConditionExpression: 'attribute_exists(pk) AND rev = :r AND downloadedAt = :d',
        ExpressionAttributeValues: {
          ':at': claim.lastNotifiedAt,
          ':ns': claim.notifiedSignatures,
          ':one': 1,
          ':r': guard.rev,
          ':d': guard.downloadedAt,
          ...(claim.lastNotifiedSignature ? { ':s': claim.lastNotifiedSignature } : {}),
        },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Append a notice's delivery rows to the weekend's comm log (`notices`), keeping the newest
 * RESULT_POSTS_MAX_NOTICES. Read-modify-write on `rev` (retried); best-effort for the caller —
 * the messages already went. False when the weekend has no watch any more.
 */
export async function appendResultPostsNotices(
  tenant: string,
  from: string,
  rows: ResultPostsNoticeDelivery[],
): Promise<boolean> {
  if (!rows.length) return true;
  for (let attempt = 0; ; attempt++) {
    const prev = await getResultPostsWatch(tenant, from);
    if (!prev) return false;
    const notices = [...(prev.notices ?? []), ...rows].slice(-RESULT_POSTS_MAX_NOTICES);
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: resultPostsWatchKey(tenant, from),
          UpdateExpression: 'SET notices = :n, rev = rev + :one',
          ConditionExpression: 'attribute_exists(pk) AND rev = :r',
          ExpressionAttributeValues: { ':n': notices, ':one': 1, ':r': prev.rev },
        }),
      );
      return true;
    } catch (err) {
      if (!isCcf(err) || attempt >= 4) throw err;
    }
  }
}

/**
 * Mark `signature` as handled (the in-app dot clears). Bumps `rev`, so a change check that read
 * the watch before this and is about to claim a notice loses its claim (`claimResultPostsNotice`
 * is guarded on `rev`): nobody is alerted about changes an admin already handled. False when
 * the weekend has no watch.
 */
export async function markResultPostsHandled(
  tenant: string,
  from: string,
  signature: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: resultPostsWatchKey(tenant, from),
        UpdateExpression: 'SET handledSignature = :s, rev = rev + :one',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':s': signature, ':one': 1 },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

// ── Results posts: shared slide edits (RESULTPOSTEDITS#<from>) ──

export async function getResultPostsEdits(
  tenant: string,
  from: string,
): Promise<ResultPostsEdits | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: resultPostsEditsKey(tenant, from) }),
  );
  return stripKeys<ResultPostsEdits>(res.Item);
}

/**
 * Write a weekend's edits, guarded on the rev the caller read (`expectedRev` 0 ⇒ none stored
 * yet). The stored item gets `rev: expectedRev + 1`. False when another write got there first
 * (the caller re-reads: retries or answers 409).
 */
export async function putResultPostsEdits(
  tenant: string,
  edits: Omit<ResultPostsEdits, 'rev'>,
  expectedRev: number,
): Promise<ResultPostsEdits | null> {
  const next: ResultPostsEdits = { ...edits, rev: expectedRev + 1 };
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...next, ...resultPostsEditsKey(tenant, edits.from) },
        ...(expectedRev > 0
          ? { ConditionExpression: 'rev = :r', ExpressionAttributeValues: { ':r': expectedRev } }
          : { ConditionExpression: 'attribute_not_exists(pk)' }),
      }),
    );
    return next;
  } catch (err) {
    if (isCcf(err)) return null;
    throw err;
  }
}

/**
 * Every key in a tenant's results-posts partition — download watches (RESULTPOSTS#) and shared
 * slide edits (RESULTPOSTEDITS#) — for tenant erasure and cohort clear.
 */
async function listResultPostsKeys(tenant: string): Promise<Array<{ pk: string; sk: string }>> {
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p',
    ExpressionAttributeValues: { ':p': resultPostsPartitionPk(tenant) },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

/** The puller's cursor, or null before the first pull (⇒ a full resync). */
export async function getSyncCursor(tenant: string): Promise<string | null> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: syncCursorKey(tenant) }));
  const cursor = res.Item?.cursor;
  return typeof cursor === 'string' ? cursor : null;
}

/** The cursor with its last-moved time (admin sync page). */
export async function getSyncCursorRow(
  tenant: string,
): Promise<{ cursor: string; updatedAt?: string } | null> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: syncCursorKey(tenant) }));
  const cursor = res.Item?.cursor;
  if (typeof cursor !== 'string') return null;
  const updatedAt = res.Item?.updatedAt;
  return { cursor, ...(typeof updatedAt === 'string' ? { updatedAt } : {}) };
}

export async function putSyncCursor(tenant: string, cursor: string): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...syncCursorKey(tenant), cursor, updatedAt: new Date().toISOString() },
    }),
  );
}

/** The sync's last success/failure (admin page), or null before the first run. */
export async function getSyncHealth(tenant: string): Promise<SyncHealth | null> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: syncHealthKey(tenant) }));
  return stripKeys<SyncHealth>(res.Item);
}

/** Merge `patch` into the tenant's SYNCHEALTH# row (only the fields given are written). */
export async function putSyncHealth(tenant: string, patch: SyncHealth): Promise<void> {
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  if (!entries.length) return;
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: syncHealthKey(tenant),
      UpdateExpression: `SET ${entries.map(([k]) => `#${k} = :${k}`).join(', ')}`,
      ExpressionAttributeNames: Object.fromEntries(entries.map(([k]) => [`#${k}`, k])),
      ExpressionAttributeValues: Object.fromEntries(entries.map(([k, v]) => [`:${k}`, v])),
    }),
  );
}

// ── Medicoach connection console: awaiting carry + reconciliation (ADR 0020) ──

/** A tenant's MCAWAIT# rows (series with fixtures medicoach does not have). */
export async function listMcAwait(tenant: string): Promise<McAwaitRow[]> {
  const { pk, skPrefix } = mcAwaitListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<McAwaitRow>(i)!);
}

/**
 * Record fixtures of one series as awaiting a medicoach carry. `refs` are UNIONED with the
 * row's existing refs (the write path only ever adds), or REPLACE them with `replace` (the
 * reconciliation, whose answer is the whole truth for the series). `firstSeen` is kept,
 * `lastSeen` is `now`. Read-merge-write: the reconciliation re-derives the set daily, so a
 * union lost to a concurrent write heals.
 */
export async function upsertMcAwait(
  tenant: string,
  entry: { seriesId: string; seriesName?: string; leagueKey?: string; refs: string[] },
  opts: { now: string; replace?: boolean },
): Promise<McAwaitRow> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: mcAwaitKey(tenant, entry.seriesId) }),
  );
  const existing = stripKeys<McAwaitRow>(res.Item);
  const refs = [...new Set([...(opts.replace ? [] : (existing?.refs ?? [])), ...entry.refs])];
  const seriesName = entry.seriesName || existing?.seriesName;
  const leagueKey = entry.leagueKey || existing?.leagueKey;
  const row: McAwaitRow = {
    seriesId: entry.seriesId,
    ...(seriesName ? { seriesName } : {}),
    ...(leagueKey ? { leagueKey } : {}),
    refs,
    count: refs.length,
    firstSeen: existing?.firstSeen ?? opts.now,
    lastSeen: opts.now,
  };
  await ddb.send(
    new PutCommand({ TableName: TABLE, Item: { ...row, ...mcAwaitKey(tenant, entry.seriesId) } }),
  );
  return row;
}

/**
 * Take refs OUT of a series' MCAWAIT# row — medicoach now has them (a `created` push answer).
 * The row is deleted when no ref is left. Read-modify-write like `upsertMcAwait` (the daily
 * reconciliation re-derives the set, so a lost race heals). Returns the refs left.
 */
export async function removeMcAwaitRefs(
  tenant: string,
  seriesId: string,
  refs: string[],
  opts: { now: string },
): Promise<string[]> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: mcAwaitKey(tenant, seriesId) }),
  );
  const existing = stripKeys<McAwaitRow>(res.Item);
  if (!existing) return [];
  const drop = new Set(refs);
  const left = (existing.refs ?? []).filter((r) => !drop.has(r));
  if (left.length === (existing.refs ?? []).length) return left;
  if (!left.length) {
    await deleteMcAwait(tenant, seriesId);
    return [];
  }
  const row: McAwaitRow = { ...existing, refs: left, count: left.length, lastSeen: opts.now };
  await ddb.send(
    new PutCommand({ TableName: TABLE, Item: { ...row, ...mcAwaitKey(tenant, seriesId) } }),
  );
  return left;
}

export async function deleteMcAwait(tenant: string, seriesId: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: mcAwaitKey(tenant, seriesId) }));
}

/** The tenant's last reconciliation stamp, or null before the first one. */
export async function getMcReconcile(tenant: string): Promise<McReconcileStamp | null> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: mcReconKey(tenant) }));
  return stripKeys<McReconcileStamp>(res.Item);
}

/** Replace the tenant's reconciliation stamp (each run's stamp stands alone). */
export async function putMcReconcile(tenant: string, stamp: McReconcileStamp): Promise<void> {
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...stamp, ...mcReconKey(tenant) } }));
}

/**
 * Take the tenant's reconciliation lease (MCRECONLOCK#) for `leaseMs` from `now`: a conditional
 * put that succeeds only when no lease exists or the existing one has expired. Returns the
 * lease taken, or null while another run holds an unexpired one. Throws any other failure.
 */
export async function acquireMcReconcileLease(
  tenant: string,
  opts: { now: Date; leaseMs: number },
): Promise<McReconcileLease | null> {
  const nowMs = opts.now.getTime();
  const lease: McReconcileLease = {
    token: randomUUID(),
    acquiredAt: opts.now.toISOString(),
    expiresAt: Math.ceil((nowMs + opts.leaseMs) / 1000),
  };
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...lease, ...mcReconLockKey(tenant) },
        ConditionExpression: 'attribute_not_exists(pk) OR expiresAt < :now',
        ExpressionAttributeValues: { ':now': Math.floor(nowMs / 1000) },
      }),
    );
  } catch (err) {
    if (isCcf(err)) return null;
    throw err;
  }
  return lease;
}

/**
 * Extend a held lease to `leaseMs` from `now`: an update of `expiresAt` conditioned on the
 * holder's own `token`. Returns false when the lease is no longer this holder's (it expired
 * and another run took it, or it is gone) — nothing is written then. Throws any other failure.
 */
export async function renewMcReconcileLease(
  tenant: string,
  lease: McReconcileLease,
  opts: { now: Date; leaseMs: number },
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: mcReconLockKey(tenant),
        UpdateExpression: 'SET expiresAt = :e',
        ConditionExpression: '#token = :t',
        ExpressionAttributeNames: { '#token': 'token' },
        ExpressionAttributeValues: {
          ':e': Math.ceil((opts.now.getTime() + opts.leaseMs) / 1000),
          ':t': lease.token,
        },
      }),
    );
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
  return true;
}

/**
 * Release a lease taken by `acquireMcReconcileLease`: a delete conditioned on the holder's own
 * `token`, so a holder whose lease expired and was taken over never deletes the new
 * holder's. Returns false when the lease was no longer this holder's (nothing deleted).
 */
export async function releaseMcReconcileLease(
  tenant: string,
  lease: McReconcileLease,
): Promise<boolean> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: mcReconLockKey(tenant),
        ConditionExpression: '#token = :t',
        ExpressionAttributeNames: { '#token': 'token' },
        ExpressionAttributeValues: { ':t': lease.token },
      }),
    );
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
  return true;
}

/** SYNCLOG# rows self-expire after this long (DynamoDB TTL on `expiresAt`). */
const SYNC_LOG_TTL_SECONDS = 90 * 24 * 3600;

export async function putSyncLog(tenant: string, entry: SyncLogEntry): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...entry,
        ...syncLogKey(tenant, entry.at, entry.id),
        expiresAt: Math.floor(Date.parse(entry.at) / 1000) + SYNC_LOG_TTL_SECONDS,
      },
    }),
  );
}

/** A tenant's sync audit rows, newest first. */
export async function listSyncLogs(tenant: string, limit = 50): Promise<SyncLogEntry[]> {
  const { pk, skPrefix } = syncLogsListKey(tenant);
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
      ScanIndexForward: false,
      Limit: limit,
    }),
  );
  return (res.Items ?? []).map((i) => {
    const { expiresAt: _ttl, ...rest } = stripKeys<SyncLogEntry & { expiresAt?: number }>(i)!;
    return rest;
  });
}

// ── Medicoach sync: conflicts, outbox, report-open markers (ADR 0016, Slices 3–4) ──
// All three live in the tenant's SYNC partition, so erasure and cohort clearing (which
// enumerate that partition) already remove them.

export async function getSyncConflict(tenant: string, ref: string): Promise<SyncConflict | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: syncConflictKey(tenant, ref) }),
  );
  return stripKeys<SyncConflict>(res.Item);
}

export async function putSyncConflict(tenant: string, conflict: SyncConflict): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...conflict, ...syncConflictKey(tenant, conflict.ref) },
    }),
  );
}

export async function listSyncConflicts(tenant: string): Promise<SyncConflict[]> {
  const { pk, skPrefix } = syncConflictsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<SyncConflict>(i)!);
}

export async function deleteSyncConflict(tenant: string, ref: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: syncConflictKey(tenant, ref) }));
}

/**
 * Enqueue (or collapse onto) a fixture's outbox row: the latest snapshot wins. Conditional on
 * the stored row's `schedule.changedAt` being OLDER, so a slower writer holding an older
 * snapshot (two concurrent edits, a CLI racing an admin) can never replace a newer one. An
 * older snapshot is a silent no-op — the newer one already in the row goes out.
 *
 * Op-aware (2026-10-18, hardening #2) — a DynamoDB condition, not caller logic, because
 * writers race:
 *   - a stored `delete` row is replaced ONLY by a newer `create` (a re-add), never by an
 *     upsert, whatever its `changedAt` (an upsert landing on it would be dropped by the next
 *     flush for a gone series → a permanent medicoach phantom);
 *   - a `delete` replaces any stored upsert, and a create/delete no newer than itself;
 *   - a same-millisecond tie goes to the superseding op (upsert < create < delete), so it is
 *     never dropped; an equal snapshot of the same op stays a no-op.
 * Returns false when the condition kept the stored row.
 */
export async function putPendingSync(
  tenant: string,
  pending: PendingScheduleSync,
): Promise<boolean> {
  // One canonical spelling: the condition compares strings (ADR 0016).
  const row = {
    ...pending,
    schedule: { ...pending.schedule, changedAt: isoInstant(pending.schedule.changedAt) },
  };
  const op = row.op;
  const condition =
    op === 'delete'
      ? // Any upsert; an older create/delete; a create at the same instant.
        'attribute_not_exists(pk) OR attribute_not_exists(#op) OR #sch.changedAt < :c OR ' +
        '(#op = :cre AND #sch.changedAt = :c)'
      : op === 'create'
        ? // Newer anything (a delete included: the re-add); an upsert at the same instant.
          'attribute_not_exists(pk) OR #sch.changedAt < :c OR ' +
          '(attribute_not_exists(#op) AND #sch.changedAt = :c)'
        : // A plain upsert never replaces a delete row.
          'attribute_not_exists(pk) OR ((attribute_not_exists(#op) OR #op <> :del) AND ' +
          '#sch.changedAt < :c)';
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...row, ...pendingSyncKey(tenant, row.ref) },
        ConditionExpression: condition,
        ExpressionAttributeNames: { '#sch': 'schedule', '#op': 'op' },
        ExpressionAttributeValues: {
          ':c': row.schedule.changedAt,
          ...(op === 'delete' ? { ':cre': 'create' } : {}),
          ...(op === undefined ? { ':del': 'delete' } : {}),
        },
      }),
    );
    return true;
  } catch (err) {
    if (!isCcf(err)) throw err;
    return false;
  }
}

/** One outbox row by ref (the collapse helper reads it before it writes). */
export async function getPendingSync(
  tenant: string,
  ref: string,
): Promise<PendingScheduleSync | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: pendingSyncKey(tenant, ref) }),
  );
  return stripKeys<PendingScheduleSync>(res.Item);
}

/** The op a sent row had, for the snapshot-scoped writes below (`upsert` = no stored op). */
export type PendingSyncOp = 'upsert' | 'create' | 'delete';
export const pendingSyncOp = (row: Pick<PendingScheduleSync, 'op'>): PendingSyncOp =>
  row.op ?? 'upsert';

/** `#op` condition for one op, or null (any op) when none is given. */
const sameOp = (op: PendingSyncOp | undefined) =>
  !op
    ? null
    : op === 'upsert'
      ? { expr: ' AND attribute_not_exists(#op)', values: {} }
      : { expr: ' AND #op = :op', values: { ':op': op } };

export async function listPendingSync(tenant: string): Promise<PendingScheduleSync[]> {
  const { pk, skPrefix } = pendingSyncListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<PendingScheduleSync>(i)!);
}

/**
 * Delete an outbox row ONLY while it still holds the snapshot that was sent (`changedAt`):
 * an edit enqueued while the push was in flight overwrote the row and must still go out.
 * Returns false when the row moved on (or is gone).
 */
export async function deletePendingSyncIfUnchanged(
  tenant: string,
  ref: string,
  changedAt: string,
  /** The sent row's op: a same-instant row of another op (a superseding delete) is kept. */
  op?: PendingSyncOp,
): Promise<boolean> {
  const scoped = sameOp(op);
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: pendingSyncKey(tenant, ref),
        ConditionExpression: `#sch.changedAt = :c${scoped?.expr ?? ''}`,
        ExpressionAttributeNames: { '#sch': 'schedule', ...(scoped ? { '#op': 'op' } : {}) },
        ExpressionAttributeValues: { ':c': changedAt, ...(scoped?.values ?? {}) },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Mark (or clear) THIS snapshot as held until the series' withheld venue/time is revealed
 * (ADR 0011 × 0016). A row that moved on (a newer snapshot) or is gone is left alone.
 */
export async function setPendingSyncHeld(
  tenant: string,
  ref: string,
  changedAt: string,
  held: boolean,
): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingSyncKey(tenant, ref),
        UpdateExpression: held ? 'SET heldUntilReveal = :t' : 'REMOVE heldUntilReveal',
        ConditionExpression: 'attribute_exists(pk) AND #sch.changedAt = :c',
        ExpressionAttributeNames: { '#sch': 'schedule' },
        ExpressionAttributeValues: { ':c': changedAt, ...(held ? { ':t': true } : {}) },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

/** Record a failed push of THIS snapshot (attempts + 1, lastError); a newer row is left alone. */
export async function markPendingSyncFailed(
  tenant: string,
  ref: string,
  changedAt: string,
  error: string,
  at: string,
  /** The sent row's op: a same-instant row of another op is left alone. */
  op?: PendingSyncOp,
): Promise<void> {
  const scoped = sameOp(op);
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingSyncKey(tenant, ref),
        UpdateExpression:
          'SET attempts = if_not_exists(attempts, :zero) + :one, lastError = :e, lastAttemptAt = :at',
        ConditionExpression: `attribute_exists(pk) AND #sch.changedAt = :c${scoped?.expr ?? ''}`,
        ExpressionAttributeNames: { '#sch': 'schedule', ...(scoped ? { '#op': 'op' } : {}) },
        ExpressionAttributeValues: {
          ':zero': 0,
          ':one': 1,
          ':e': error.slice(0, 300),
          ':at': at,
          ':c': changedAt,
          ...(scoped?.values ?? {}),
        },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

/**
 * Restart THIS snapshot's attempt count (the admin's "Retry" on a stuck row): it is sent on
 * the flush that follows and only shows as stuck again after five more failures.
 */
export async function resetPendingSyncAttempts(
  tenant: string,
  ref: string,
  changedAt: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingSyncKey(tenant, ref),
        UpdateExpression: 'SET attempts = :zero REMOVE lastError, lastAttemptAt',
        ConditionExpression: 'attribute_exists(pk) AND #sch.changedAt = :c',
        ExpressionAttributeNames: { '#sch': 'schedule' },
        ExpressionAttributeValues: { ':zero': 0, ':c': changedAt },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

// ── Medicoach PLAYER sync: outbox, reviews, distinct pairs (ADR 0019) ──
// All in the tenant's SYNC partition, so tenant erasure and cohort clearing (which delete that
// whole partition) remove them. Natural keys are hashed ID numbers: never log one.

/** Fields a fresh change clears from a row (a parked / failed / tombstoned row starts over). */
const PLAYER_ROW_RESET =
  'parked, parkedAt, parkedReason, refusedRefV2Key, missingTeamRefs, lastError, lastAttemptAt, ' +
  'changedWhileParkedAt';

/**
 * A row parked for a §11.2 alias refusal (`ref-alias-refused`): a new change never releases it.
 * Only an admin does: the bulk Retry (a conflict, after medicoach's repoint script ran) or "Send
 * with v2 ref only" (own-row). The newer change is recorded on the row and goes out then.
 */
const ALIAS_HELD = '(parked = :held AND parkedReason = :rar)';
const ALIAS_HELD_VALUES = { ':held': true, ':rar': 'ref-alias-refused' };

/** True when the stored row is parked for a §11.2 alias refusal (see {@link ALIAS_HELD}). */
const isAliasHeld = (r: Record<string, unknown> | undefined) =>
  r?.parked === true && r.parkedReason === 'ref-alias-refused';

/**
 * Enqueue (or collapse onto) a person's outbox row: "this player changed at `changedAt`".
 * Conditional on the stored `changedAt` being OLDER, so a slower writer never rewinds a newer
 * row; an equal or older change is a silent no-op (the newer row goes out and is rebuilt
 * from live data anyway). A newer change un-parks the row and restarts its attempts.
 *
 * A row that is an `erase` tombstone is REPLACED (the person registered again after the
 * erasure): it becomes a plain change flagged `eraseFirst`, so the flush still sends the erase
 * before the new registration's upsert. A stored `resolution` rides along unless `resolution`
 * is passed (null clears it).
 */
export async function putPendingPlayerSync(
  tenant: string,
  naturalKey: string,
  changedAt: string,
  opts: { resolution?: PlayerSyncResolution | null; requeued?: boolean } = {},
): Promise<void> {
  const c = isoInstant(changedAt);
  // An admin's action (a resolution, or `requeued`) marks the row "queued" for the panel.
  const resolutionSet =
    (opts.resolution ? ', resolution = :r' : '') +
    (opts.resolution || opts.requeued ? ', requeuedAt = :c' : '');
  const resolutionRemove = opts.resolution === null ? ', resolution' : '';
  const values: Record<string, unknown> = { ':nk': naturalKey, ':c': c, ':zero': 0 };
  if (opts.resolution) values[':r'] = opts.resolution;
  // A tombstone first: replace it, remembering that the erase must still go out.
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingPlayerSyncKey(tenant, naturalKey),
        UpdateExpression:
          `SET naturalKey = :nk, changedAt = :c, enqueuedAt = :c, attempts = :zero, ` +
          `eraseFirst = :t${resolutionSet} REMOVE #op, ${PLAYER_ROW_RESET}${resolutionRemove}`,
        ConditionExpression: `#op = :erase AND changedAt < :c AND NOT ${ALIAS_HELD}`,
        ExpressionAttributeNames: { '#op': 'op' },
        ExpressionAttributeValues: {
          ...values,
          ...ALIAS_HELD_VALUES,
          ':t': true,
          ':erase': 'erase',
        },
      }),
    );
    return;
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingPlayerSyncKey(tenant, naturalKey),
        UpdateExpression:
          `SET naturalKey = :nk, changedAt = :c, enqueuedAt = :c, attempts = :zero` +
          `${resolutionSet} REMOVE ${PLAYER_ROW_RESET}${resolutionRemove}`,
        ConditionExpression:
          'attribute_not_exists(pk) OR (changedAt < :c AND (attribute_not_exists(#op) OR ' +
          `#op <> :erase) AND NOT ${ALIAS_HELD})`,
        ExpressionAttributeNames: { '#op': 'op' },
        ExpressionAttributeValues: { ...values, ...ALIAS_HELD_VALUES, ':erase': 'erase' },
      }),
    );
    return;
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
  // Neither applied: an equal / older change (a no-op), or a row held for a §11.2 alias refusal.
  // One read tells them apart, so the extra cost falls on those rows only.
  const held = (
    await ddb.send(
      new GetCommand({
        TableName: TABLE,
        Key: pendingPlayerSyncKey(tenant, naturalKey),
        ConsistentRead: true,
        ProjectionExpression: 'parked, parkedReason, changedAt, #op',
        ExpressionAttributeNames: { '#op': 'op' },
      }),
    )
  ).Item;
  if (!isAliasHeld(held) || !(String(held?.changedAt ?? '') < c)) return;
  // Still parked, never resent by itself: the row takes the newer `changedAt` (the flush rebuilds
  // the latest state when an admin releases it) and records that a change is waiting. A held
  // erase tombstone a re-registration replaces still sends the erase first. No `requeuedAt`: the
  // row is not queued.
  const erase = held?.op === 'erase';
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingPlayerSyncKey(tenant, naturalKey),
        UpdateExpression:
          'SET changedAt = :c, enqueuedAt = :c, attempts = :zero, changedWhileParkedAt = :c' +
          (erase ? ', eraseFirst = :t' : '') +
          (opts.resolution ? ', resolution = :r' : '') +
          (erase || opts.resolution === null
            ? ` REMOVE ${[erase ? '#op' : '', opts.resolution === null ? 'resolution' : '']
                .filter(Boolean)
                .join(', ')}`
            : ''),
        ConditionExpression:
          `${ALIAS_HELD} AND changedAt < :c AND ` +
          (erase ? '#op = :erase' : '(attribute_not_exists(#op) OR #op <> :erase)'),
        ExpressionAttributeNames: { '#op': 'op' },
        ExpressionAttributeValues: {
          ':c': c,
          ':zero': 0,
          ':erase': 'erase',
          ...ALIAS_HELD_VALUES,
          ...(erase ? { ':t': true } : {}),
          ...(opts.resolution ? { ':r': opts.resolution } : {}),
        },
      }),
    );
  } catch (err) {
    // Released or replaced since the read: that writer's state stands (as for any lost race).
    if (!isCcf(err)) throw err;
  }
}

/**
 * The POPIA erasure tombstone (erasePlayerData only): REPLACES whatever row the person had,
 * so the flush pushes `erase` rather than a rebuild (the source rows are already gone).
 */
export async function putPlayerSyncTombstone(
  tenant: string,
  naturalKey: string,
  changedAt: string,
  opts: { syncRefV2Key?: string | null } = {},
): Promise<void> {
  const c = isoInstant(changedAt);
  const key = pendingPlayerSyncKey(tenant, naturalKey);
  const row: PendingPlayerSync = {
    naturalKey,
    changedAt: c,
    enqueuedAt: c,
    attempts: 0,
    op: 'erase',
    // Contract §11: the rows that carry the v2 key are gone; the erase still sends it.
    ...(opts.syncRefV2Key ? { syncRefV2Key: opts.syncRefV2Key } : {}),
  };
  // A row held for a §11.2 alias refusal stays held: the erase is recorded but waits for the
  // admin (Send with v2 ref only for own-row; Retry after medicoach's fix for a conflict). The
  // condition keeps the read and the write together; a lost race is retried once.
  for (let attempt = 0; attempt < 2; attempt++) {
    const prev = (
      await ddb.send(new GetCommand({ TableName: TABLE, Key: key, ConsistentRead: true }))
    ).Item as (PendingPlayerSync & Record<string, unknown>) | undefined;
    const held = isAliasHeld(prev);
    // A row released for a dual-write resend (an alias Retry, §11.2) keeps that stamp through
    // the erase: under features.syncRefV1Off it is what stops the erase going out under a key
    // medicoach holds no alias for (or the alias of someone else). The condition below pins it.
    const resend = !held && prev?.resendDualWrite === true;
    const keep: Partial<PendingPlayerSync> = resend
      ? { resendDualWrite: true }
      : held
        ? {
            parked: true,
            parkedReason: 'ref-alias-refused',
            changedWhileParkedAt: c,
            ...(prev?.parkedAt ? { parkedAt: prev.parkedAt } : {}),
            ...(prev?.refusedRefV2Key ? { refusedRefV2Key: prev.refusedRefV2Key } : {}),
            ...(prev?.lastError ? { lastError: prev.lastError } : {}),
            ...(prev?.lastAttemptAt ? { lastAttemptAt: prev.lastAttemptAt } : {}),
          }
        : {};
    try {
      await ddb.send(
        new PutCommand({
          TableName: TABLE,
          Item: { ...row, ...keep, ...key },
          ConditionExpression: held
            ? ALIAS_HELD
            : `(attribute_not_exists(pk) OR NOT ${ALIAS_HELD}) AND ` +
              (resend ? 'resendDualWrite = :held' : 'attribute_not_exists(resendDualWrite)'),
          ExpressionAttributeValues: ALIAS_HELD_VALUES,
        }),
      );
      return;
    } catch (err) {
      if (!isCcf(err) || attempt === 1) throw err;
    }
  }
}

export async function listPendingPlayerSync(tenant: string): Promise<PendingPlayerSync[]> {
  const { pk, skPrefix } = pendingPlayerSyncListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<PendingPlayerSync>(i)!);
}

export async function getPendingPlayerSync(
  tenant: string,
  naturalKey: string,
): Promise<PendingPlayerSync | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: pendingPlayerSyncKey(tenant, naturalKey) }),
  );
  return stripKeys<PendingPlayerSync>(res.Item);
}

/** Run a conditional write on a player-outbox row; false when the row moved on (or is gone). */
async function updatePlayerRowIf(
  tenant: string,
  naturalKey: string,
  changedAt: string,
  update: string,
  values: Record<string, unknown> = {},
  names: Record<string, string> = {},
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingPlayerSyncKey(tenant, naturalKey),
        UpdateExpression: update,
        ConditionExpression: 'attribute_exists(pk) AND changedAt = :c',
        ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
        ExpressionAttributeValues: { ...values, ':c': changedAt },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Delete a person's outbox row ONLY while it still holds the change that was sent: a change
 * enqueued while the push was in flight moved `changedAt` on and must still go out.
 */
export async function deletePendingPlayerSyncIfUnchanged(
  tenant: string,
  naturalKey: string,
  changedAt: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: pendingPlayerSyncKey(tenant, naturalKey),
        ConditionExpression: 'changedAt = :c',
        ExpressionAttributeValues: { ':c': changedAt },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** Drop a person's outbox row whatever it holds (review dismissed: do not sync). */
export async function deletePendingPlayerSync(tenant: string, naturalKey: string): Promise<void> {
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: pendingPlayerSyncKey(tenant, naturalKey) }),
  );
}

/** A failed push of THIS change: attempts + 1, lastError (field paths only — never a value). */
export async function markPendingPlayerSyncFailed(
  tenant: string,
  naturalKey: string,
  changedAt: string,
  error: string,
  at: string,
): Promise<void> {
  await updatePlayerRowIf(
    tenant,
    naturalKey,
    changedAt,
    'SET attempts = if_not_exists(attempts, :zero) + :one, lastError = :e, lastAttemptAt = :at',
    { ':zero': 0, ':one': 1, ':e': error.slice(0, 300), ':at': at },
  );
}

/**
 * Park THIS change: resending every run would only repeat the personal data. By default
 * medicoach lacks one of the player's teams (retried by the admin's retry or after a bundle
 * top-up); `opts.reason` names an operator refusal instead (contract §10 sync key, §11.2 ref
 * alias), with its technical message (codes and statuses only — never a value) as `lastError`.
 * A new change to the person un-parks the row (`PLAYER_ROW_RESET`).
 */
export async function parkPendingPlayerSync(
  tenant: string,
  naturalKey: string,
  changedAt: string,
  missingTeamRefs: string[],
  at: string,
  opts: { reason?: PlayerParkReason; error?: string; refusedRefV2Key?: string | null } = {},
): Promise<void> {
  const reason = opts.reason ?? 'unmapped-team';
  // The refused v2 key only rides on a §11.2 alias refusal; any other park clears it.
  const key = reason === 'ref-alias-refused' ? opts.refusedRefV2Key : null;
  await updatePlayerRowIf(
    tenant,
    naturalKey,
    changedAt,
    'SET parked = :t, parkedAt = :at, parkedReason = :r, missingTeamRefs = :m, lastAttemptAt = :at' +
      (opts.error ? ', lastError = :e' : '') +
      (key ? ', refusedRefV2Key = :k' : '') +
      ' REMOVE requeuedAt, changedWhileParkedAt, resendDualWrite' +
      (key ? '' : ', refusedRefV2Key'),
    {
      ':t': true,
      ':at': at,
      ':r': reason,
      ':m': missingTeamRefs.slice(0, 20),
      ...(opts.error ? { ':e': opts.error.slice(0, 300) } : {}),
      ...(key ? { ':k': key } : {}),
    },
  );
}

/**
 * Contract §11.6: a row the flush held unsent (features.syncRefV1Off) records why, for the admin
 * page, without counting an attempt or touching its dual-write stamp. Only while the row is
 * unchanged.
 */
export async function notePendingPlayerSyncHeld(
  tenant: string,
  naturalKey: string,
  changedAt: string,
  error: string,
  at: string,
): Promise<boolean> {
  return updatePlayerRowIf(
    tenant,
    naturalKey,
    changedAt,
    'SET lastError = :e, lastAttemptAt = :at',
    {
      ':e': error.slice(0, 300),
      ':at': at,
    },
  );
}

/** The erase that preceded a re-registration went out: the row is now a plain change. */
export async function clearPendingPlayerSyncEraseFirst(
  tenant: string,
  naturalKey: string,
  changedAt: string,
): Promise<boolean> {
  return updatePlayerRowIf(tenant, naturalKey, changedAt, 'REMOVE eraseFirst');
}

/**
 * Un-park and restart a row (the admin's Retry): it goes out on the next flush with the same
 * `changedAt` (medicoach never applied it). Returns false when there is no such row.
 */
export async function retryPendingPlayerSync(
  tenant: string,
  naturalKey: string,
  opts: { dualWrite?: boolean } = {},
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingPlayerSyncKey(tenant, naturalKey),
        // `dualWrite`: a row released from a §11.2 alias refusal goes out dual-write next.
        UpdateExpression:
          'SET attempts = :zero, requeuedAt = :at' +
          (opts.dualWrite ? ', resendDualWrite = :t' : '') +
          ` REMOVE ${PLAYER_ROW_RESET}`,
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: {
          ':zero': 0,
          ':at': new Date().toISOString(),
          ...(opts.dualWrite ? { ':t': true } : {}),
        },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** PLAYERREVIEW# rows self-expire after this long (they hold medicoach candidates' PII). */
export const PLAYER_REVIEW_TTL_SECONDS = 60 * 24 * 3600;

export async function putPlayerReview(tenant: string, review: PlayerSyncReview): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...review,
        ...playerReviewKey(tenant, review.naturalKey),
        expiresAt: Math.floor(Date.parse(review.detectedAt) / 1000) + PLAYER_REVIEW_TTL_SECONDS,
      },
    }),
  );
}

/** Strip the TTL attribute, and treat an expired-but-not-yet-swept row as gone. */
function liveReview(item: Record<string, unknown> | undefined): PlayerSyncReview | null {
  const row = stripKeys<PlayerSyncReview & { expiresAt?: number }>(item);
  if (!row) return null;
  const { expiresAt, ...rest } = row;
  if (typeof expiresAt === 'number' && expiresAt * 1000 < Date.now()) return null;
  return rest;
}

export async function getPlayerReview(
  tenant: string,
  naturalKey: string,
): Promise<PlayerSyncReview | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: playerReviewKey(tenant, naturalKey) }),
  );
  return liveReview(res.Item);
}

export async function listPlayerReviews(tenant: string): Promise<PlayerSyncReview[]> {
  const { pk, skPrefix } = playerReviewsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map(liveReview).filter((r): r is PlayerSyncReview => r !== null);
}

export async function deletePlayerReview(tenant: string, naturalKey: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: playerReviewKey(tenant, naturalKey) }));
}

/** Record that two natural keys are different people (never flagged as duplicates again). */
export async function putPlayerDistinct(tenant: string, a: string, b: string): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...playerDistinctKey(tenant, a, b),
        a: a < b ? a : b,
        b: a < b ? b : a,
        at: new Date().toISOString(),
      },
    }),
  );
}

/** Every confirmed-distinct pair, as `${a}#${b}` with a < b. */
export async function listPlayerDistinctPairs(tenant: string): Promise<Set<string>> {
  const { pk, skPrefix } = playerDistinctListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ProjectionExpression: 'sk',
  });
  return new Set(items.map((i) => String(i.sk).slice(skPrefix.length)));
}

export async function putPlayerSyncOptOut(tenant: string, optOut: PlayerSyncOptOut): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...optOut, ...playerSyncOptOutKey(tenant, optOut.naturalKey) },
    }),
  );
}

export async function getPlayerSyncOptOut(
  tenant: string,
  naturalKey: string,
): Promise<PlayerSyncOptOut | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: playerSyncOptOutKey(tenant, naturalKey) }),
  );
  return stripKeys<PlayerSyncOptOut>(res.Item);
}

export async function deletePlayerSyncOptOut(tenant: string, naturalKey: string): Promise<void> {
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: playerSyncOptOutKey(tenant, naturalKey) }),
  );
}

/** The natural keys of every person opted out of the player sync. */
export async function listPlayerSyncOptOuts(tenant: string): Promise<Set<string>> {
  const { pk, skPrefix } = playerSyncOptOutListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ProjectionExpression: 'sk',
  });
  return new Set(items.map((i) => String(i.sk).slice(skPrefix.length)));
}

/**
 * Record that medicoach acknowledged this person's dual-write under `syncRefV2Key` (contract
 * §11). Unconditional: the newest acknowledgement wins (a re-key after a pepper rotation).
 */
export async function putPlayerSyncRefV2Ack(
  tenant: string,
  ack: PlayerSyncRefV2Ack,
): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...ack, ...playerSyncRefV2AckKey(tenant, ack.naturalKey) },
    }),
  );
}

export async function deletePlayerSyncRefV2Ack(tenant: string, naturalKey: string): Promise<void> {
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: playerSyncRefV2AckKey(tenant, naturalKey) }),
  );
}

/**
 * Record an admin's "Send with v2 ref only" for a person (contract §11.2 `own-row`), or the
 * flush's own mark for a person first sent v2-only under `features.syncRefV1Off` (§11.6).
 * Unconditional: the newest choice wins.
 */
export async function putPlayerSyncV2OnlyMark(
  tenant: string,
  mark: PlayerSyncV2OnlyMark,
): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...mark, ...playerSyncV2OnlyMarkKey(tenant, mark.naturalKey) },
    }),
  );
}

export async function deletePlayerSyncV2OnlyMark(
  tenant: string,
  naturalKey: string,
): Promise<void> {
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: playerSyncV2OnlyMarkKey(tenant, naturalKey) }),
  );
}

/** Every person an admin chose v2-only for: natural key → mark. One SYNC-partition Query. */
export async function listPlayerSyncV2OnlyMarks(
  tenant: string,
): Promise<Map<string, PlayerSyncV2OnlyMark>> {
  const { pk, skPrefix } = playerSyncV2OnlyMarkListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  const out = new Map<string, PlayerSyncV2OnlyMark>();
  for (const i of items) {
    const mark = stripKeys<PlayerSyncV2OnlyMark>(i);
    if (mark?.naturalKey && mark.syncRefV2Key) out.set(mark.naturalKey, mark);
  }
  return out;
}

/** Every acknowledged person, natural key → acknowledgement. One Query of the SYNC partition. */
export async function listPlayerSyncRefV2Acks(
  tenant: string,
): Promise<Map<string, PlayerSyncRefV2Ack>> {
  const { pk, skPrefix } = playerSyncRefV2AckListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  const out = new Map<string, PlayerSyncRefV2Ack>();
  for (const i of items) {
    const ack = stripKeys<PlayerSyncRefV2Ack>(i);
    if (ack?.naturalKey && ack.syncRefV2Key) out.set(ack.naturalKey, ack);
  }
  return out;
}

/** Every opt-out record (reason, note, who, when) — the admin page lists them. */
export async function listPlayerSyncOptOutRecords(tenant: string): Promise<PlayerSyncOptOut[]> {
  const { pk, skPrefix } = playerSyncOptOutListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<PlayerSyncOptOut>(i)!).filter(Boolean);
}

/**
 * Note that this person changed, for the medicoach player sync (ADR 0019). Called from every
 * repo write that changes a player row, so routes AND import CLIs are covered. A no-op unless
 * the tenant has the player sync on. Best-effort: a failed enqueue never fails the write that
 * already landed (the backfill CLI re-enqueues everyone) — it warns with no player data.
 */
/**
 * The player-sync flag per tenant, cached in-process for a few seconds so a burst of player
 * writes (a roster import, a club erase) doesn't read the tenant config once per row — and a
 * flag-off tenant pays almost nothing. This process's own config writes invalidate it at once;
 * another container's switch-on lands within the TTL (the backfill covers that window).
 */
const PLAYER_SYNC_FLAG_TTL_MS = 15_000;
const playerSyncFlagCache = new Map<string, { on: boolean; at: number }>();

export function invalidatePlayerSyncFlag(tenant?: string): void {
  if (tenant === undefined) playerSyncFlagCache.clear();
  else playerSyncFlagCache.delete(tenant);
}

async function playerSyncOn(tenant: string): Promise<boolean> {
  const hit = playerSyncFlagCache.get(tenant);
  if (hit && Date.now() - hit.at < PLAYER_SYNC_FLAG_TTL_MS) return hit.on;
  const on = playerSyncEnabled(await getTenantConfig(tenant));
  playerSyncFlagCache.set(tenant, { on, at: Date.now() });
  return on;
}

export async function recordPlayerSyncChange(
  tenant: string,
  naturalKeys: string | string[],
  opts: { config?: TenantConfig | null; at?: string } = {},
): Promise<number> {
  const keys = [...new Set(Array.isArray(naturalKeys) ? naturalKeys : [naturalKeys])].filter(
    Boolean,
  );
  if (!keys.length) return 0;
  try {
    // A caller that holds the config passes it (no read); everyone else uses the short cache.
    const on =
      opts.config !== undefined ? playerSyncEnabled(opts.config) : await playerSyncOn(tenant);
    if (!on) return 0;
    const at = opts.at ?? new Date().toISOString();
    // Bounded parallel slices (club erasure / backfill can touch hundreds of people).
    for (let i = 0; i < keys.length; i += 8)
      // eslint-disable-next-line no-await-in-loop -- sequential slices, each internally parallel
      await Promise.all(keys.slice(i, i + 8).map((nk) => putPendingPlayerSync(tenant, nk, at)));
    return keys.length;
  } catch (err) {
    console.warn(
      `[medicoach-sync] ${tenant}: player sync enqueue failed for ${keys.length} player(s) — ` +
        `${err instanceof Error ? err.name : 'error'}; re-run enqueue-players to recover`,
    );
    return 0;
  }
}

/* ── Structure hook: the club / series / season-run writes that move placement ── */
// Placement (incl. fan-out, medicoach-sync/player-placement.ts) reads a club's `leagues`,
// `leagueTeams`, `teamRosters` and the series it plays in (leagueKey via the series or its
// season run). A change there changes the desired teams of the club's players with no player
// write, so these hooks enqueue them. A season carry that mints new series under existing league
// keys therefore fills the new sides without anyone running enqueue-players.

type ClubStructure = Pick<Club, 'leagues' | 'leagueTeams' | 'teamRosters'>;

/** The placement-relevant shape of a club (roster names/venues do not move a ref; ids do). */
function clubStructureKey(c: ClubStructure | null | undefined): string {
  if (!c) return '';
  const rosters: Record<string, string[]> = {};
  for (const [k, list] of Object.entries(c.teamRosters ?? {}))
    rosters[k] = (Array.isArray(list) ? list : []).map((t) => String(t?.id ?? ''));
  const sorted = <T>(o: Record<string, T>) =>
    Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify([
    Array.isArray(c.leagues) ? [...c.leagues].sort() : [],
    sorted(c.leagueTeams ?? {}),
    sorted(rosters),
  ]);
}

/** `leagueKey` is read the way placement reads it (an untyped legacy field on Series). */
type SeriesStructure = Pick<Series, 'seasonRunId' | 'participants' | 'teams'> & {
  id?: string;
  leagueKey?: unknown;
};

/** `teamId|clubId` per participant (legacy `teams` lists use the id for both). */
function seriesParticipantKeys(s: SeriesStructure | null | undefined): Set<string> {
  if (!s) return new Set();
  const list = Array.isArray(s.participants)
    ? s.participants
    : (s.teams ?? []).map((id) => ({ teamId: id, clubId: id }));
  return new Set(list.filter((p) => p?.teamId && p.clubId).map((p) => `${p.teamId}|${p.clubId}`));
}

/**
 * The clubs whose placement a series write moves: every participant's club on a create or a
 * league move (leagueKey / seasonRunId), else the clubs of the participants added or dropped.
 */
export function seriesStructureClubIds(
  before: SeriesStructure | null | undefined,
  after: SeriesStructure | null | undefined,
): string[] {
  const a = seriesParticipantKeys(before);
  const b = seriesParticipantKeys(after);
  const moved =
    !before ||
    !after ||
    before.leagueKey !== after.leagueKey ||
    before.seasonRunId !== after.seasonRunId;
  const keys = moved
    ? [...a, ...b]
    : [...[...a].filter((k) => !b.has(k)), ...[...b].filter((k) => !a.has(k))];
  return [...new Set(keys.map((k) => k.slice(k.indexOf('|') + 1)))].sort();
}

/**
 * Queue the players a structure change can move: every ACTIVE, non-placeholder player row of
 * these clubs, plus their veterans affiliates (whose veterans side lives on the club). Never more
 * than `enqueue-players` would queue (an active row always means an upsert intent). Same outbox
 * and dedupe as {@link recordPlayerSyncChange} (one row per person), a no-op unless the player
 * sync is on, and best-effort: it never fails the structure write that already landed.
 */
export async function recordClubStructureSyncChange(
  tenant: string,
  clubIds: string[],
  opts: { config?: TenantConfig | null; at?: string } = {},
): Promise<number> {
  const ids = [...new Set(clubIds)].filter(Boolean);
  if (!ids.length) return 0;
  try {
    const on =
      opts.config !== undefined ? playerSyncEnabled(opts.config) : await playerSyncOn(tenant);
    if (!on) return 0;
    const keys = new Set<string>();
    for (const clubId of ids) {
      // eslint-disable-next-line no-await-in-loop -- a handful of clubs per structure write
      const [rows, affs] = await Promise.all([
        listPlayers(tenant, clubId),
        listVeteransAffiliations(tenant, clubId),
      ]);
      for (const r of rows)
        if (r.placeholder !== true && (r.status ?? 'active') === 'active') keys.add(r.naturalKey);
      for (const a of affs) if (a.naturalKey) keys.add(a.naturalKey);
    }
    return await recordPlayerSyncChange(tenant, [...keys], { config: opts.config, at: opts.at });
  } catch (err) {
    console.warn(
      `[medicoach-sync] ${tenant}: structure-change enqueue failed for ${ids.length} club(s) — ` +
        `${err instanceof Error ? err.name : 'error'}; re-run enqueue-players to recover`,
    );
    return 0;
  }
}

/** The player-sync flag, never throwing (a structure write must not fail on it). */
async function playerSyncOnSafe(tenant: string): Promise<boolean> {
  try {
    return await playerSyncOn(tenant);
  } catch {
    return false;
  }
}

/** Hook for a series write: `before` is null for a create. */
async function recordSeriesStructureChange(
  tenant: string,
  before: SeriesStructure | null,
  after: SeriesStructure,
): Promise<void> {
  // Recipe knockouts add no teams (placement skips them too).
  if (String(after.id ?? '').startsWith('s-mc-ko-')) return;
  const clubIds = seriesStructureClubIds(before, after);
  if (clubIds.length) await recordClubStructureSyncChange(tenant, clubIds);
}

/**
 * Hook for a season-run write: a create or a league move re-places the clubs of every series
 * already on the run (series created later fire their own hook).
 */
async function recordSeasonRunStructureChange(
  tenant: string,
  before: Pick<SeasonRun, 'leagueKey'> | null,
  after: SeasonRun,
): Promise<void> {
  if (before && before.leagueKey === after.leagueKey) return;
  if (!(await playerSyncOnSafe(tenant))) return;
  try {
    const onRun = (await listSeries(tenant)).filter((s) => s.seasonRunId === after.id);
    const clubIds = onRun.flatMap((s) => seriesStructureClubIds(null, s));
    if (clubIds.length) await recordClubStructureSyncChange(tenant, clubIds);
  } catch (err) {
    console.warn(
      `[medicoach-sync] ${tenant}: season-run structure enqueue failed — ` +
        `${err instanceof Error ? err.name : 'error'}; re-run enqueue-players to recover`,
    );
  }
}

/**
 * The erasure counterpart (erasePlayerData only): an `erase` tombstone when the sync is on,
 * and the person's review, distinct-pair and opt-out markers deleted ALWAYS (they name the
 * person). Unlike the change hook this throws — an erasure must not report success with PII left.
 */
export async function recordPlayerSyncErase(
  tenant: string,
  naturalKey: string,
  at: string,
  opts: { syncRefV2Key?: string | null } = {},
): Promise<void> {
  await deletePlayerReview(tenant, naturalKey);
  await deletePlayerSyncOptOut(tenant, naturalKey);
  // Another person's possible-duplicate review that lists THIS person as a candidate names
  // them too: drop it, and re-queue that person so the guard re-evaluates without them.
  const requeue: string[] = [];
  for (const r of await listPlayerReviews(tenant)) {
    if (!r.candidates.some((c) => c.naturalKey === naturalKey)) continue;
    await deletePlayerReview(tenant, r.naturalKey);
    requeue.push(r.naturalKey);
  }
  await recordPlayerSyncChange(tenant, requeue, { at });
  const { pk, skPrefix } = playerDistinctListKey(tenant);
  const markers = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ProjectionExpression: 'pk, sk',
  });
  for (const m of markers) {
    const [a, b] = String(m.sk).slice(skPrefix.length).split('#');
    if (a === naturalKey || b === naturalKey)
      await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { pk: m.pk, sk: m.sk } }));
  }
  if (playerSyncEnabled(await getTenantConfig(tenant)))
    await putPlayerSyncTombstone(tenant, naturalKey, at, opts);
  else {
    await deletePendingPlayerSync(tenant, naturalKey);
    // No erase goes out to clear it, and it names the person (a hash of the ID number).
    await deletePlayerSyncRefV2Ack(tenant, naturalKey);
    await deletePlayerSyncV2OnlyMark(tenant, naturalKey);
  }
}

export async function putReportOpenMarker(tenant: string, marker: ReportOpenMarker): Promise<void> {
  await ddb.send(
    new PutCommand({ TableName: TABLE, Item: { ...marker, ...reportOpenKey(tenant, marker.ref) } }),
  );
}

export async function listReportOpenMarkers(tenant: string): Promise<ReportOpenMarker[]> {
  const { pk, skPrefix } = reportOpenListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<ReportOpenMarker>(i)!);
}

export async function deleteReportOpenMarker(tenant: string, ref: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: reportOpenKey(tenant, ref) }));
}

/**
 * Drop a pending marker's `captainRef` (player erasure), keeping the marker itself: the retry
 * still opens the fixture's reports, and with no captain ref the scoring side's report goes to the
 * club chair (`resolveCaptain` → null). False when the marker vanished meanwhile (it opened, or
 * the retry gave up) — nothing left to scrub.
 */
export async function scrubReportOpenMarkerCaptainRef(
  tenant: string,
  ref: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportOpenKey(tenant, ref),
        UpdateExpression: 'REMOVE captainRef',
        ConditionExpression: 'attribute_exists(pk)',
      }),
    );
    return true;
  } catch (err: unknown) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** One failed attempt to open/notify a marker's reports. */
export async function markReportOpenFailed(
  tenant: string,
  ref: string,
  error: string,
  at: string,
): Promise<number> {
  // Conditional on the marker still existing: a concurrent run that already finished (and
  // deleted) it must not have it resurrected as a bare attempts row. 0 = already handled.
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportOpenKey(tenant, ref),
        UpdateExpression:
          'SET attempts = if_not_exists(attempts, :zero) + :one, lastError = :e, lastAttemptAt = :at',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':zero': 0, ':one': 1, ':e': error.slice(0, 300), ':at': at },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    return Number(res.Attributes?.attempts ?? 0);
  } catch (err) {
    if (isCcf(err)) return 0;
    throw err;
  }
}

async function listSyncPartitionKeys(tenant: string): Promise<Array<{ pk: string; sk: string }>> {
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p',
    ExpressionAttributeValues: { ':p': syncPartitionPk(tenant) },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

// ── Umpires + fixture officials ──
// The registry is a handful of rows per tenant; officials are one small item per fixture
// in a single tenant partition (see fixtureOfficialsKey), never inside the Series item.

export class UmpireExistsError extends Error {
  constructor() {
    super('umpire id already exists');
    this.name = 'UmpireExistsError';
  }
}

export async function listUmpires(tenant: string): Promise<Umpire[]> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': umpiresListGsi1pk(tenant) },
  });
  return items.map((i) => stripKeys<Umpire>(i)!);
}

export async function getUmpire(tenant: string, umpireId: string): Promise<Umpire | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: umpireKey(tenant, umpireId) }),
  );
  return stripKeys<Umpire>(res.Item);
}

/** Insert a NEW umpire; throws UmpireExistsError if the id is taken. */
export async function createUmpire(tenant: string, umpire: Umpire): Promise<Umpire> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...umpireKey(tenant, umpire.id),
          ...umpireGsi1(tenant, umpire.displayName),
          ...umpire,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
  } catch (err) {
    if (isCcf(err)) throw new UmpireExistsError();
    throw err;
  }
  return umpire;
}

/** Replace an umpire record (last write wins — a small, rarely contended row). */
export async function putUmpire(tenant: string, umpire: Umpire): Promise<Umpire> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...umpireKey(tenant, umpire.id),
        ...umpireGsi1(tenant, umpire.displayName),
        ...umpire,
      },
    }),
  );
  return umpire;
}

/** A pending registration changed (resubmitted) since the admin read it. */
export class RegistrationChangedError extends Error {
  constructor() {
    super('this registration was resubmitted since you opened it');
    this.name = 'RegistrationChangedError';
  }
}

/**
 * Write an official record only while the stored one is still the pending submission the
 * admin reviewed (`submittedAt` unchanged); throws RegistrationChangedError otherwise.
 */
export async function putOfficialIfSubmittedAt(
  tenant: string,
  role: 'umpire' | 'scorer',
  record: Umpire | Scorer,
  submittedAt: string,
): Promise<void> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item:
          role === 'umpire'
            ? {
                ...umpireKey(tenant, record.id),
                ...umpireGsi1(tenant, record.displayName),
                ...record,
              }
            : {
                ...scorerKey(tenant, record.id),
                ...scorerGsi1(tenant, record.displayName),
                ...record,
              },
        ConditionExpression: 'submittedAt = :s',
        ExpressionAttributeValues: { ':s': submittedAt },
      }),
    );
  } catch (err) {
    if (isCcf(err)) throw new RegistrationChangedError();
    throw err;
  }
}

/** Hard-delete a pending official only while `submittedAt` is unchanged (see above). */
export async function deleteOfficialIfSubmittedAt(
  tenant: string,
  role: 'umpire' | 'scorer',
  id: string,
  submittedAt: string,
): Promise<void> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: role === 'umpire' ? umpireKey(tenant, id) : scorerKey(tenant, id),
        ConditionExpression: 'submittedAt = :s',
        ExpressionAttributeValues: { ':s': submittedAt },
      }),
    );
  } catch (err) {
    if (isCcf(err)) throw new RegistrationChangedError();
    throw err;
  }
}

/**
 * Hard-delete an umpire record. Callers decide when this is safe (a pending self-registration
 * with no references); an erase of an appointed official keeps the stub instead.
 */
export async function deleteUmpire(tenant: string, umpireId: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: umpireKey(tenant, umpireId) }));
}

export async function listFixtureOfficials(tenant: string): Promise<FixtureOfficialsRecord[]> {
  const { pk, skPrefix } = fixtureOfficialsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<FixtureOfficialsRecord>(i)!);
}

export async function getFixtureOfficials(
  tenant: string,
  seriesId: string,
  fixtureId: string,
): Promise<FixtureOfficialsRecord | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: fixtureOfficialsKey(tenant, seriesId, fixtureId) }),
  );
  return stripKeys<FixtureOfficialsRecord>(res.Item);
}

/** Write one fixture's officials. An empty appointment deletes the item. */
export async function putFixtureOfficials(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  officials: FixtureOfficials,
): Promise<void> {
  const key = fixtureOfficialsKey(tenant, seriesId, fixtureId);
  if (!officials.umpires.length && !officials.referee && !officials.scorers?.length) {
    await ddb.send(new DeleteCommand({ TableName: TABLE, Key: key }));
    return;
  }
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...key, ...officials, seriesId, fixtureId },
    }),
  );
}

/** Drop every officials item for a series (the series itself is being deleted). */
export async function deleteFixtureOfficialsForSeries(
  tenant: string,
  seriesId: string,
): Promise<number> {
  const keys = (await listFixtureOfficials(tenant))
    .filter((o) => o.seriesId === seriesId)
    .map((o) => fixtureOfficialsKey(tenant, o.seriesId, o.fixtureId));
  // The series' appointment-notice ledger goes with it (a queued row would otherwise point
  // the cron at a series that no longer exists).
  const ledger = await listOfficialsNotifyKeys(tenant, seriesId);
  if (keys.length || ledger.length) await batchDelete([...keys, ...ledger]);
  return keys.length;
}

/**
 * Drop the officials of specific fixtures (they were removed from their series). Without this
 * the appointments outlive the fixture — invisible, since the join is by fixture id, but kept.
 */
export async function deleteFixtureOfficialsFor(
  tenant: string,
  seriesId: string,
  fixtureIds: string[],
): Promise<void> {
  if (fixtureIds.length)
    await batchDelete(fixtureIds.map((f) => fixtureOfficialsKey(tenant, seriesId, f)));
}

export class ScorerExistsError extends Error {
  constructor() {
    super('scorer id already exists');
    this.name = 'ScorerExistsError';
  }
}

export async function listScorers(tenant: string): Promise<Scorer[]> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': scorersListGsi1pk(tenant) },
  });
  return items.map((i) => stripKeys<Scorer>(i)!);
}

export async function getScorer(tenant: string, scorerId: string): Promise<Scorer | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: scorerKey(tenant, scorerId) }),
  );
  return stripKeys<Scorer>(res.Item);
}

/** Insert a NEW scorer; throws ScorerExistsError if the id is taken. */
export async function createScorer(tenant: string, scorer: Scorer): Promise<Scorer> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...scorerKey(tenant, scorer.id),
          ...scorerGsi1(tenant, scorer.displayName),
          ...scorer,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
  } catch (err) {
    if (isCcf(err)) throw new ScorerExistsError();
    throw err;
  }
  return scorer;
}

/** Replace a scorer record (last write wins, like umpires). */
export async function putScorer(tenant: string, scorer: Scorer): Promise<Scorer> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...scorerKey(tenant, scorer.id),
        ...scorerGsi1(tenant, scorer.displayName),
        ...scorer,
      },
    }),
  );
  return scorer;
}

/** Hard-delete a scorer record (see deleteUmpire for when this is safe). */
export async function deleteScorer(tenant: string, scorerId: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: scorerKey(tenant, scorerId) }));
}

/** pk/sk pairs for every umpire, scorer + officials item — the erasure sweep needs keys. */
async function listUmpireAndOfficialsKeys(
  tenant: string,
): Promise<Array<{ pk: string; sk: string }>> {
  const umpires = [
    ...(await listUmpires(tenant)).map((u) => umpireKey(tenant, u.id)),
    ...(await listScorers(tenant)).map((x) => scorerKey(tenant, x.id)),
  ];
  const officials = (await listFixtureOfficials(tenant)).map((o) =>
    fixtureOfficialsKey(tenant, o.seriesId, o.fixtureId),
  );
  // The appointment-notice ledger (statuses only, but keyed by umpire id) shares the partition.
  const ledger = await listOfficialsNotifyKeys(tenant);
  return [...umpires, ...officials, ...ledger];
}

// ── Official appointment notices (NOTIFY#officials ledger-as-queue) ──
// The two appointment routes enqueue one `queued` row per (fixture, role, official) with a
// conditional put; the OfficialNotices cron drains them. A row that already exists (queued,
// completed or exhausted) absorbs a re-save, so an identical re-appointment never re-sends;
// removing an official deletes the row, so a later re-appointment sends again.

/** `umpireId` on a ledger row is the registry id for the role (a scorer id for 'scorer'). */
export type OfficialRole = 'umpire' | 'referee' | 'scorer';
export type OfficialsNotifyStatus = 'queued' | 'completed' | 'exhausted';
/**
 * Why a row reads as not sent. 'backfill' is STORED (a pre-feature appointment the backfill
 * CLI claimed as completed). 'expired' is DERIVED, never stored: GET …/officials/notify-status
 * reports it for a still-queued row whose fixture date has passed (the cron holds such rows
 * queued, so a re-dated fixture still sends).
 */
export type OfficialsNotifyReason = 'backfill' | 'expired';

export interface OfficialsNotifyRow {
  seriesId: string;
  fixtureId: string;
  role: OfficialRole;
  umpireId: string;
  status: OfficialsNotifyStatus;
  attempts: number;
  queuedAt: string;
  /** Why a row was completed without a send. */
  reason?: OfficialsNotifyReason;
  completedAt?: string;
  lastError?: string;
  results?: Array<{ channel: string; status: string; error?: string }>;
}

/** Ledger rows outlive a season comfortably, then self-expire. */
const OFFICIALS_NOTIFY_TTL_SECONDS = 400 * 24 * 3600;

/**
 * Enqueue a notice for one appointed official. True ⇒ a new row was written; false ⇒ a row
 * already exists (queued, sent or exhausted) and nothing changes. `initial` lets the backfill
 * CLI claim a pre-feature appointment as already `completed` so the cron never sends it.
 */
export async function queueOfficialsNotify(
  tenant: string,
  pair: { seriesId: string; fixtureId: string; role: OfficialRole; umpireId: string },
  initial: { status: 'queued' } | { status: 'completed'; reason: 'backfill' } = {
    status: 'queued',
  },
): Promise<boolean> {
  const at = new Date().toISOString();
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...officialsNotifyKey(tenant, pair.seriesId, pair.fixtureId, pair.role, pair.umpireId),
          seriesId: pair.seriesId,
          fixtureId: pair.fixtureId,
          role: pair.role,
          umpireId: pair.umpireId,
          status: initial.status,
          attempts: 0,
          queuedAt: at,
          ...(initial.status === 'completed' ? { reason: initial.reason, completedAt: at } : {}),
          expiresAt: Math.floor(Date.now() / 1000) + OFFICIALS_NOTIFY_TTL_SECONDS,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

async function listOfficialsNotifyRows(
  tenant: string,
  seriesId?: string,
): Promise<OfficialsNotifyRow[]> {
  const { pk, skPrefix } = officialsNotifyListKey(tenant, seriesId);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => {
    const { expiresAt: _ttl, ...rest } = stripKeys<OfficialsNotifyRow & { expiresAt?: number }>(i)!;
    return rest;
  });
}

/** Every ledger row in a tenant (any status) — tests and the backfill report read this. */
export async function listOfficialsNotify(tenant: string): Promise<OfficialsNotifyRow[]> {
  return listOfficialsNotifyRows(tenant);
}

/** One series' ledger rows (any status) — the officials editor's notice-status badges. */
export async function listOfficialsNotifyForSeries(
  tenant: string,
  seriesId: string,
): Promise<OfficialsNotifyRow[]> {
  return listOfficialsNotifyRows(tenant, seriesId);
}

/** The rows still waiting for the cron. One partition Query, no scan. */
export async function listQueuedOfficialsNotify(tenant: string): Promise<OfficialsNotifyRow[]> {
  return (await listOfficialsNotifyRows(tenant)).filter((r) => r.status === 'queued');
}

const rowKey = (
  tenant: string,
  r: Pick<OfficialsNotifyRow, 'seriesId' | 'fixtureId' | 'role' | 'umpireId'>,
) => officialsNotifyKey(tenant, r.seriesId, r.fixtureId, r.role, r.umpireId);

/** Mark a row sent (per-channel statuses only — never addresses). */
export async function completeOfficialsNotify(
  tenant: string,
  row: Pick<OfficialsNotifyRow, 'seriesId' | 'fixtureId' | 'role' | 'umpireId'>,
  results: Array<{ channel: string; status: string; error?: string }>,
): Promise<void> {
  await ddb
    .send(
      new UpdateCommand({
        TableName: TABLE,
        Key: rowKey(tenant, row),
        UpdateExpression: 'SET #s = :done, #res = :r, completedAt = :at',
        ExpressionAttributeNames: { '#s': 'status', '#res': 'results' },
        ExpressionAttributeValues: {
          ':done': 'completed',
          ':r': results.map((r) => ({
            channel: r.channel,
            status: r.status,
            ...(r.error ? { error: r.error } : {}),
          })),
          ':at': new Date().toISOString(),
        },
        // A row deleted meanwhile (official removed) must not be resurrected by the update.
        ConditionExpression: 'attribute_exists(pk)',
      }),
    )
    .catch((err) => {
      if (!isCcf(err)) throw err;
    });
}

/**
 * Count one failed/undeliverable drain attempt. At `cap` the row is marked `exhausted` (the
 * cron stops retrying it). Returns the new attempt count, or null when the row is gone.
 */
export async function bumpOfficialsNotifyAttempt(
  tenant: string,
  row: Pick<OfficialsNotifyRow, 'seriesId' | 'fixtureId' | 'role' | 'umpireId' | 'attempts'>,
  cap: number,
  lastError: string,
): Promise<number | null> {
  const attempts = (row.attempts ?? 0) + 1;
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: rowKey(tenant, row),
        UpdateExpression: 'SET attempts = :n, lastError = :e, #s = :st',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':n': attempts,
          ':e': lastError,
          ':st': attempts >= cap ? 'exhausted' : 'queued',
        },
        ConditionExpression: 'attribute_exists(pk)',
      }),
    );
    return attempts;
  } catch (err) {
    if (isCcf(err)) return null;
    throw err;
  }
}

/** Drop a ledger row (the official was removed from the fixture, or the row went stale). */
export async function deleteOfficialsNotify(
  tenant: string,
  row: Pick<OfficialsNotifyRow, 'seriesId' | 'fixtureId' | 'role' | 'umpireId'>,
): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: rowKey(tenant, row) }));
}

/** Ledger keys for sweeps (a whole tenant, or one series). */
async function listOfficialsNotifyKeys(
  tenant: string,
  seriesId?: string,
): Promise<Array<{ pk: string; sk: string }>> {
  return (await listOfficialsNotifyRows(tenant, seriesId)).map((r) => rowKey(tenant, r));
}

// ── Captain's reports (ADR 0016, Slice 2) ──
// One tenant partition: the reports, the CR-YYYY-NNNN counters and the NOTIFY# ledger.

/** A report write refused because the report is not in the state the caller expected. */
export class CaptainsReportStateError extends Error {
  constructor(message = "captain's report is no longer open") {
    super(message);
    this.name = 'CaptainsReportStateError';
  }
}

const reportKeyOf = (
  tenant: string,
  r: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
) => captainsReportKey(tenant, r.seriesId, r.fixtureId, r.clubId);

export async function getCaptainsReport(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  clubId: string,
): Promise<CaptainsReport | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: captainsReportKey(tenant, seriesId, fixtureId, clubId),
    }),
  );
  return stripKeys<CaptainsReport>(res.Item);
}

/** Every report in the tenant (a few per fixture weekend — one Query on one partition). */
export async function listCaptainsReports(tenant: string): Promise<CaptainsReport[]> {
  const { pk, skPrefix } = captainsReportsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<CaptainsReport>(i)!);
}

/** Both sides' reports for one fixture (the trailing `#` keeps f1 from matching f10). */
export async function listCaptainsReportsForFixture(
  tenant: string,
  seriesId: string,
  fixtureId: string,
): Promise<CaptainsReport[]> {
  const { pk, skPrefix } = captainsReportsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': `${skPrefix}${seriesId}#${fixtureId}#` },
  });
  return items.map((i) => stripKeys<CaptainsReport>(i)!);
}

/**
 * Store a NEW report, or re-open a VOID one (a result cleared and then re-recorded). Returns
 * false when a pending or submitted report already exists — opening is idempotent per
 * fixture + club.
 */
export async function openCaptainsReportIfAbsent(
  tenant: string,
  report: CaptainsReport,
): Promise<boolean> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...report, ...reportKeyOf(tenant, report) },
        ConditionExpression: 'attribute_not_exists(pk) OR #s = :void',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':void': 'void' },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** Create a report a club files by hand; refuses (false) if one exists for that side. */
export async function createCaptainsReport(
  tenant: string,
  report: CaptainsReport,
): Promise<boolean> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...report, ...reportKeyOf(tenant, report) },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** The editable fields of a report (what a draft save or a submit writes). */
export type CaptainsReportFields = Pick<
  CaptainsReport,
  'captainName' | 'umpires' | 'general' | 'declaration' | 'scorecard'
>;

/**
 * The scorecard answer's part of a fields write: SET it when given, REMOVE it when not — the
 * SET list is fixed, so a cleared answer must be removed explicitly or the old one survives.
 */
function scorecardFieldWrite(fields: CaptainsReportFields): {
  set: string;
  remove: string;
  values: Record<string, unknown>;
} {
  const sc = fields.scorecard;
  if (!sc) return { set: '', remove: ' REMOVE scorecard', values: {} };
  return {
    set: ', scorecard = :sc',
    remove: '',
    values: {
      ':sc': {
        action: sc.action,
        ...(sc.feedback ? { feedback: sc.feedback } : {}),
        ...(sc.againstFetchedAt ? { againstFetchedAt: sc.againstFetchedAt } : {}),
        ...(sc.stale ? { stale: true } : {}),
      },
    },
  };
}

/**
 * Save a draft. Only a PENDING report takes it — and when `memberId` is given (the link
 * path), only while the report is still addressed to that recipient.
 */
export async function saveCaptainsReportDraft(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
  fields: CaptainsReportFields,
  opts: { memberId?: string } = {},
): Promise<CaptainsReport> {
  const sc = scorecardFieldWrite(fields);
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportKeyOf(tenant, key),
        UpdateExpression:
          'SET captainName = :c, umpires = :u, #gen = :g, declaration = :d, updatedAt = :at' +
          sc.set +
          sc.remove,
        ConditionExpression:
          'attribute_exists(pk) AND #s = :pending' +
          (opts.memberId ? ' AND (recipient.memberId = :m OR chairMemberId = :m)' : ''),
        ExpressionAttributeNames: { '#s': 'status', '#gen': 'general' },
        ExpressionAttributeValues: {
          ':c': fields.captainName,
          ':u': fields.umpires,
          ':g': fields.general,
          ':d': !!fields.declaration,
          ':at': new Date().toISOString(),
          ':pending': 'pending',
          ...sc.values,
          ...(opts.memberId ? { ':m': opts.memberId } : {}),
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return stripKeys<CaptainsReport>(res.Attributes)!;
  } catch (err) {
    if (isCcf(err)) throw new CaptainsReportStateError();
    throw err;
  }
}

/** The next `CR-YYYY-NNNN` for a tenant/year — an atomic ADD on the counter item. */
export async function nextCaptainsReportRef(tenant: string, year: string): Promise<string> {
  const res = await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: captainsReportCounterKey(tenant, year),
      UpdateExpression: 'ADD n :one',
      ExpressionAttributeValues: { ':one': 1 },
      ReturnValues: 'UPDATED_NEW',
    }),
  );
  const n = Number(res.Attributes?.n ?? 0);
  return `CR-${year}-${String(n).padStart(4, '0')}`;
}

/**
 * Submit a report — FIRST SUBMIT WINS. The conditional update only succeeds while the report
 * is pending (and, on the link path, still addressed to `memberId`); a second submit, from the
 * portal or the link, gets CaptainsReportStateError.
 *
 * The CR-<year>-NNNN number is allocated only AFTER that conditional write succeeded (unless
 * the caller passes `ref`), so a losing or failed submit never burns a number.
 */
export async function submitCaptainsReport(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'> & { matchDate?: string },
  fields: CaptainsReportFields,
  meta: { ref?: string; submittedBy: string; via: 'portal' | 'link'; memberId?: string },
): Promise<CaptainsReport> {
  const submitted = await submitCaptainsReportFields(tenant, key, fields, meta);
  if (meta.ref) return submitted;
  const year = (submitted.matchDate ?? key.matchDate ?? new Date().toISOString()).slice(0, 4);
  const ref = await nextCaptainsReportRef(tenant, year);
  const res = await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: reportKeyOf(tenant, key),
      UpdateExpression: 'SET #ref = :ref',
      ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(#ref)',
      ExpressionAttributeNames: { '#ref': 'ref' },
      ExpressionAttributeValues: { ':ref': ref },
      ReturnValues: 'ALL_NEW',
    }),
  );
  return stripKeys<CaptainsReport>(res.Attributes)!;
}

/** The first-submit-wins write itself (with `ref` only when the caller supplied one). */
async function submitCaptainsReportFields(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
  fields: CaptainsReportFields,
  meta: { ref?: string; submittedBy: string; via: 'portal' | 'link'; memberId?: string },
): Promise<CaptainsReport> {
  const at = new Date().toISOString();
  const sc = scorecardFieldWrite(fields);
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportKeyOf(tenant, key),
        UpdateExpression:
          'SET captainName = :c, umpires = :u, #gen = :g, declaration = :d, #s = :submitted, ' +
          (meta.ref ? '#ref = :ref, ' : '') +
          'submittedBy = :by, submittedVia = :via, submittedAt = :at, updatedAt = :at' +
          sc.set +
          sc.remove,
        ConditionExpression:
          'attribute_exists(pk) AND #s = :pending' +
          (meta.memberId ? ' AND (recipient.memberId = :m OR chairMemberId = :m)' : ''),
        ExpressionAttributeNames: {
          '#s': 'status',
          '#gen': 'general',
          ...(meta.ref ? { '#ref': 'ref' } : {}),
        },
        ExpressionAttributeValues: {
          ':c': fields.captainName,
          ':u': fields.umpires,
          ':g': fields.general,
          ':d': !!fields.declaration,
          ':submitted': 'submitted',
          ':pending': 'pending',
          ...(meta.ref ? { ':ref': meta.ref } : {}),
          ':by': meta.submittedBy,
          ':via': meta.via,
          ':at': at,
          ...sc.values,
          ...(meta.memberId ? { ':m': meta.memberId } : {}),
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return stripKeys<CaptainsReport>(res.Attributes)!;
  } catch (err) {
    if (isCcf(err)) throw new CaptainsReportStateError("captain's report already submitted");
    throw err;
  }
}

/**
 * A scorecard was (re)fetched at `fetchedAt`: flag the scorecard answer of every SUBMITTED
 * report for the fixture `stale` when it was given against an older card — its
 * `againstFetchedAt` when recorded, else its `submittedAt`. Reports without an answer (filed
 * before the card was attached, or before answers existed) are never flagged. One keyed Query
 * on the fixture's two reports. Returns how many were flagged.
 */
export async function flagStaleCaptainsReportScorecards(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  fetchedAt: string,
): Promise<number> {
  let n = 0;
  for (const r of await listCaptainsReportsForFixture(tenant, seriesId, fixtureId)) {
    const sc = r.scorecard;
    if (r.status !== 'submitted' || !sc?.action || sc.stale) continue;
    const against = sc.againstFetchedAt ?? r.submittedAt;
    if (!against || against >= fetchedAt) continue;
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: reportKeyOf(tenant, r),
          UpdateExpression: 'SET scorecard.stale = :t, updatedAt = :at',
          ConditionExpression:
            '#s = :submitted AND attribute_exists(scorecard.#a) AND attribute_not_exists(scorecard.stale)',
          ExpressionAttributeNames: { '#s': 'status', '#a': 'action' },
          ExpressionAttributeValues: {
            ':t': true,
            ':submitted': 'submitted',
            ':at': new Date().toISOString(),
          },
        }),
      );
      n++;
    } catch (err) {
      if (!isCcf(err)) throw err;
    }
  }
  return n;
}

/**
 * A corrected result: a still-PENDING report takes the new summary. Submitted and void
 * reports are left exactly as they are (false).
 */
export async function updatePendingCaptainsReportSummary(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
  resultSummary: string | null,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportKeyOf(tenant, key),
        UpdateExpression: 'SET resultSummary = :r, updatedAt = :at',
        ConditionExpression: 'attribute_exists(pk) AND #s = :pending',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':r': resultSummary,
          ':pending': 'pending',
          ':at': new Date().toISOString(),
        },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Void a PENDING report (its link dies with it), recording why. Any other status is left
 * untouched — a submitted report is never changed here. True when it was voided.
 */
export async function voidPendingCaptainsReport(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
  reason: string,
): Promise<boolean> {
  const at = new Date().toISOString();
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportKeyOf(tenant, key),
        UpdateExpression: 'SET #s = :void, voidedAt = :at, voidReason = :r, updatedAt = :at',
        ConditionExpression: 'attribute_exists(pk) AND #s = :pending',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':void': 'void',
          ':pending': 'pending',
          ':r': reason,
          ':at': at,
        },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * A fixture's result was cleared: a PENDING report becomes void (its link dies with it); a
 * SUBMITTED one is kept and flagged for the admin. Returns what happened.
 */
export async function voidOrFlagCaptainsReport(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
  reason: string,
): Promise<'voided' | 'flagged' | 'none'> {
  if (await voidPendingCaptainsReport(tenant, key, reason)) return 'voided';
  const at = new Date().toISOString();
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportKeyOf(tenant, key),
        UpdateExpression: 'SET flagged = :f, updatedAt = :at',
        ConditionExpression: 'attribute_exists(pk) AND #s = :submitted',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':submitted': 'submitted', ':f': { reason, at }, ':at': at },
      }),
    );
    return 'flagged';
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
  return 'none';
}

/**
 * Append notice outcomes (one per channel) to a report. `notifiedAt` is set only the first
 * time a channel was actually sent; `reminderSentAt` stamps the one pre-expiry reminder.
 */
export async function recordCaptainsReportDeliveries(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
  deliveries: CaptainsReportDelivery[],
  opts: { notifiedAt?: string; reminderSentAt?: string } = {},
): Promise<void> {
  const at = new Date().toISOString();
  const sets = [
    'deliveries = list_append(if_not_exists(deliveries, :empty), :d)',
    'updatedAt = :at',
  ];
  const values: Record<string, unknown> = { ':d': deliveries, ':empty': [], ':at': at };
  if (opts.notifiedAt) {
    sets.push('notifiedAt = if_not_exists(notifiedAt, :n)');
    values[':n'] = opts.notifiedAt;
  }
  if (opts.reminderSentAt) {
    sets.push('reminderSentAt = :rs');
    values[':rs'] = opts.reminderSentAt;
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportKeyOf(tenant, key),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: values,
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err; // the report was erased meanwhile: nothing to record on
  }
}

/** WAMSG# lookups live 30 days — Meta's statuses arrive within minutes to days. */
const WHATSAPP_MESSAGE_TTL_SECONDS = 30 * 24 * 3600;

export interface WhatsAppMessageRef {
  tenant: string;
  seriesId: string;
  fixtureId: string;
  clubId: string;
}

/** Remember which report a WhatsApp message id belongs to (for the status webhook). */
export async function putWhatsAppMessageRef(wamid: string, ref: WhatsAppMessageRef): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...whatsappMessageKey(wamid),
        ...ref,
        kind: 'captains-report',
        expiresAt: Math.floor(Date.now() / 1000) + WHATSAPP_MESSAGE_TTL_SECONDS,
      },
    }),
  );
}

/** The captain's-report lookup for a wamid; null for none, or for a broadcast lookup. */
export async function getWhatsAppMessageRef(wamid: string): Promise<WhatsAppMessageRef | null> {
  const lookup = await getWhatsAppMessageLookup(wamid);
  return lookup?.kind === 'captains-report' ? lookup.ref : null;
}

/**
 * What a `WAMSG#<wamid>` lookup points at, by its `kind` discriminator. Lookups written before
 * the discriminator mattered (no `kind`, or `'captains-report'`) are captain's-report refs.
 */
export type WhatsAppMessageLookup =
  | { kind: 'captains-report'; ref: WhatsAppMessageRef }
  | { kind: 'squad-request'; ref: SquadWhatsAppMessageRef }
  | { kind: 'broadcast'; tenant: string; runId: string };

/** Which squad request a WhatsApp message id belongs to (kind 'squad-request'). */
export interface SquadWhatsAppMessageRef {
  tenant: string;
  seriesId: string;
  fixtureId: string;
  teamId: string;
}

/** Remember which squad request a WhatsApp message id belongs to (for the status webhook). */
export async function putSquadWhatsAppMessageRef(
  wamid: string,
  ref: SquadWhatsAppMessageRef,
): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...whatsappMessageKey(wamid),
        tenant: ref.tenant,
        seriesId: ref.seriesId,
        fixtureId: ref.fixtureId,
        teamId: ref.teamId,
        kind: 'squad-request',
        expiresAt: Math.floor(Date.now() / 1000) + WHATSAPP_MESSAGE_TTL_SECONDS,
      },
    }),
  );
}

export async function getWhatsAppMessageLookup(
  wamid: string,
): Promise<WhatsAppMessageLookup | null> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: whatsappMessageKey(wamid) }));
  if (!res.Item) return null;
  const item = res.Item as Record<string, string>;
  if (item.kind === 'broadcast')
    return { kind: 'broadcast', tenant: item.tenant, runId: item.runId };
  if (item.kind === 'squad-request') {
    const { tenant, seriesId, fixtureId, teamId } = item;
    return { kind: 'squad-request', ref: { tenant, seriesId, fixtureId, teamId } };
  }
  const { tenant, seriesId, fixtureId, clubId } = item;
  return { kind: 'captains-report', ref: { tenant, seriesId, fixtureId, clubId } };
}

// ── One-off broadcast delivery records (send-dolphins-welcome-broadcast.ts) ──

/** Broadcast delivery rows carry recipient contact (PII): kept 180 days, then self-expire. */
const BROADCAST_DELIVERY_TTL_SECONDS = 180 * 24 * 3600;

export type BroadcastProviderStatus = 'sent' | 'delivered' | 'read' | 'failed';

/** One WhatsApp message a broadcast run sent, with Meta's latest delivery status. */
export interface BroadcastDelivery {
  runId: string;
  wamid: string;
  /** E.164 recipient. */
  to: string;
  /** Template / message kind, e.g. 'dolphins_player_welcome'. */
  messageKind: string;
  recipientName: string;
  /** The recipient's ledger contact (email, else cell). */
  recipientContact: string;
  providerStatus: BroadcastProviderStatus;
  sentAt: string;
  /** When Meta reported `providerStatus` (absent until the first webhook status). */
  providerAt?: string;
  providerError?: string;
}

/**
 * Record a broadcast WhatsApp send: the run pointer, the delivery row and the `WAMSG#<wamid>`
 * lookup (kind 'broadcast') the status webhook resolves it through, in ONE transaction with the
 * erasure fence check. So a delivery row never exists without its pointer (tenant erasure,
 * {@link listBroadcastErasureKeys}, always reaches it), and nothing is written once the tenant is
 * fenced for erasure ({@link TenantErasureUnfinishedError}). The pointer's expiry is renewed on
 * each write, so it outlives every row of its run.
 */
export async function putBroadcastDelivery(tenant: string, d: BroadcastDelivery): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + BROADCAST_DELIVERY_TTL_SECONDS;
  const pointer = {
    ...broadcastRunPointerKey(tenant, d.runId),
    runId: d.runId,
    lastWrittenAt: new Date(now * 1000).toISOString(),
    expiresAt,
  };
  const row = { ...broadcastDeliveryKey(tenant, d.runId, d.wamid), ...d, expiresAt };
  const lookup = {
    ...whatsappMessageKey(d.wamid),
    kind: 'broadcast',
    tenant,
    runId: d.runId,
    expiresAt: now + WHATSAPP_MESSAGE_TTL_SECONDS,
  };
  if (localEndpoint) {
    // dynalite has no TransactWriteItems: the same guard, then the pointer before the row.
    await assertTenantsNotFenced([tenant]);
    for (const Item of [pointer, row, lookup])
      await ddb.send(new PutCommand({ TableName: TABLE, Item }));
    return;
  }
  const put = (Item: Record<string, unknown>) => ({ Put: { TableName: TABLE, Item } });
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [fenceConditionCheck(tenant), put(pointer), put(row), put(lookup)],
      }),
    );
  } catch (err) {
    if (cancellationCodes(err)?.[0] === 'ConditionalCheckFailed')
      throw new TenantErasureUnfinishedError(tenant);
    throw err;
  }
}

export async function getBroadcastDelivery(
  tenant: string,
  runId: string,
  wamid: string,
): Promise<BroadcastDelivery | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: broadcastDeliveryKey(tenant, runId, wamid) }),
  );
  return res.Item ? (stripKeys<BroadcastDelivery>(res.Item) as BroadcastDelivery) : null;
}

/**
 * When broadcast run pointers started being written. Delivery rows written before then have no
 * pointer: tenant erasure cannot list them, and they self-expire 180 days after they were sent.
 */
export const BROADCAST_RUN_POINTERS_SINCE = '2026-12-24';

/**
 * What tenant erasure cannot reach among broadcast deliveries, said plainly, or null once every
 * row older than the pointers has expired (180 days after {@link BROADCAST_RUN_POINTERS_SINCE}).
 */
export function broadcastResidueNote(now: Date = new Date()): string | null {
  const allExpiredAt = new Date(
    Date.parse(`${BROADCAST_RUN_POINTERS_SINCE}T00:00:00Z`) + BROADCAST_DELIVERY_TTL_SECONDS * 1000,
  );
  if (now >= allExpiredAt) return null;
  return (
    `note: broadcast delivery rows written before ${BROADCAST_RUN_POINTERS_SINCE} have no run ` +
    `pointer, so this erasure cannot list them. They hold a recipient's name and number and ` +
    `expire on their own within 180 days of sending (all gone by ` +
    `${allExpiredAt.toISOString().slice(0, 10)}).`
  );
}

/**
 * Every broadcast key of a tenant, for tenant erasure: each run pointer and every row of the run
 * it names. One Query of the pointer partition, then one per run; no scan. Both reads are strongly
 * consistent, so a pointer or row written just before is listed. Deletion order is erasureTiers'
 * job, not this list's: one BatchWrite deletes its keys in no set order, so the delivery rows go
 * in an earlier tier than their pointers ({@link isBroadcastDeliveryKey}).
 */
async function listBroadcastErasureKeys(
  tenant: string,
): Promise<Array<{ pk: string; sk: string }>> {
  const pointers = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': broadcastRunsPk(tenant), ':s': 'RUN#' },
    ProjectionExpression: 'pk, sk, runId',
    ConsistentRead: true,
  });
  const keys: Array<{ pk: string; sk: string }> = [];
  for (const p of pointers) {
    const rows = await queryAll({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p',
      ExpressionAttributeValues: { ':p': broadcastPartitionPk(tenant, String(p.runId)) },
      ProjectionExpression: 'pk, sk',
      ConsistentRead: true,
    });
    for (const r of rows) keys.push({ pk: r.pk as string, sk: r.sk as string });
    keys.push({ pk: p.pk as string, sk: p.sk as string });
  }
  return keys;
}

/**
 * Whether `key` is one of the tenant's broadcast delivery rows (`<t>#BCAST#<runId>`), never its
 * `<t>#BCASTRUNS` pointers: the prefix ends in `#BCAST#`, which `#BCASTRUNS` does not match.
 */
function isBroadcastDeliveryKey(tenant: string, key: { pk: string }): boolean {
  return key.pk.startsWith(broadcastPartitionPk(tenant, ''));
}

/** Every delivery row of one broadcast run. */
export async function listBroadcastDeliveries(
  tenant: string,
  runId: string,
): Promise<BroadcastDelivery[]> {
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': broadcastPartitionPk(tenant, runId), ':s': 'WA#' },
  });
  return items.map((i) => stripKeys<BroadcastDelivery>(i) as BroadcastDelivery);
}

/**
 * Set Meta's status on a broadcast delivery, only while it still holds `prevStatus` (a
 * concurrent webhook that already moved it wins). False when the row is gone or moved.
 */
export async function setBroadcastDeliveryStatus(
  tenant: string,
  runId: string,
  wamid: string,
  prevStatus: BroadcastProviderStatus,
  update: { providerStatus: BroadcastProviderStatus; providerAt: string; providerError?: string },
): Promise<boolean> {
  const sets = ['providerStatus = :s', 'providerAt = :pa'];
  const values: Record<string, unknown> = {
    ':s': update.providerStatus,
    ':pa': update.providerAt,
    ':prev': prevStatus,
  };
  if (update.providerError) {
    sets.push('providerError = :pe');
    values[':pe'] = update.providerError;
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: broadcastDeliveryKey(tenant, runId, wamid),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: 'attribute_exists(pk) AND providerStatus = :prev',
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Set Meta's delivery status on one WhatsApp delivery of a report (by list position, only
 * while that position still holds the message id). False when it no longer does.
 */
export async function setCaptainsReportProviderStatus(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
  index: number,
  messageId: string,
  update: Pick<CaptainsReportDelivery, 'providerStatus' | 'providerAt' | 'providerError'>,
): Promise<boolean> {
  if (!Number.isInteger(index) || index < 0) return false;
  const p = `deliveries[${index}]`;
  const sets = [`${p}.providerStatus = :s`, `${p}.providerAt = :pa`];
  const values: Record<string, unknown> = {
    ':s': update.providerStatus,
    ':pa': update.providerAt,
    ':id': messageId,
  };
  if (update.providerError) {
    sets.push(`${p}.providerError = :pe`);
    values[':pe'] = update.providerError;
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportKeyOf(tenant, key),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: `attribute_exists(pk) AND ${p}.messageId = :id`,
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** Why a "Send to captain" write was refused (re-read to tell the caller which). */
export class CaptainsReportForwardConflict extends Error {
  constructor() {
    super('the report changed while it was being sent on');
    this.name = 'CaptainsReportForwardConflict';
  }
}

/**
 * Re-address a PENDING report to the captain the chair picked. Conditional on the report
 * still being pending, still addressed to `expectedMemberId` (no concurrent forward) and
 * under `maxForwards`. Returns the updated report.
 */
export async function forwardCaptainsReport(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
  next: {
    recipient: CaptainsReport['recipient'];
    chairMemberId?: string;
    recipientContact: NonNullable<CaptainsReport['recipientContact']>;
    captainName: string;
  },
  guard: { expectedMemberId: string; maxForwards: number },
): Promise<CaptainsReport> {
  const sets = [
    'recipient = :r',
    'recipientContact = :rc',
    'captainName = :cn',
    'forwardCount = if_not_exists(forwardCount, :zero) + :one',
    'updatedAt = :at',
  ];
  const values: Record<string, unknown> = {
    ':r': next.recipient,
    ':rc': next.recipientContact,
    ':cn': next.captainName,
    ':zero': 0,
    ':one': 1,
    ':at': new Date().toISOString(),
    ':pending': 'pending',
    ':m': guard.expectedMemberId,
    ':max': guard.maxForwards,
  };
  if (next.chairMemberId) {
    sets.push('chairMemberId = :cm');
    values[':cm'] = next.chairMemberId;
  }
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportKeyOf(tenant, key),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression:
          'attribute_exists(pk) AND #s = :pending AND recipient.memberId = :m AND ' +
          '(attribute_not_exists(forwardCount) OR forwardCount < :max)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    );
    return stripKeys<CaptainsReport>(res.Attributes)!;
  } catch (err) {
    if (isCcf(err)) throw new CaptainsReportForwardConflict();
    throw err;
  }
}

/**
 * Ops re-address of a PENDING report (resend-captains-report-notices): a new recipient (fresh
 * memberId ⇒ new link + new NOTIFY# slot), with or without a captain contact. Conditional on
 * the report still being pending and addressed to `expectedMemberId`. Unlike a chair's
 * forward it never touches `forwardCount` (an ops resend must not use up the chair's
 * forwards), and it clears `reminderSentAt` so the new recipient still gets the one reminder.
 */
export async function readdressCaptainsReport(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
  next: {
    recipient: CaptainsReport['recipient'];
    /** Omitted ⇒ REMOVE (the chair is reached through the club record). */
    recipientContact?: NonNullable<CaptainsReport['recipientContact']>;
    captainName?: string;
    chairMemberId?: string;
    linkExpiresAt?: string;
  },
  guard: { expectedMemberId: string },
): Promise<CaptainsReport> {
  const sets = ['recipient = :r', 'updatedAt = :at'];
  const removes = ['reminderSentAt'];
  const values: Record<string, unknown> = {
    ':r': next.recipient,
    ':at': new Date().toISOString(),
    ':pending': 'pending',
    ':m': guard.expectedMemberId,
  };
  if (next.recipientContact) {
    sets.push('recipientContact = :rc');
    values[':rc'] = next.recipientContact;
  } else removes.push('recipientContact');
  if (next.captainName !== undefined) {
    sets.push('captainName = :cn');
    values[':cn'] = next.captainName;
  }
  if (next.chairMemberId) {
    sets.push('chairMemberId = :cm');
    values[':cm'] = next.chairMemberId;
  }
  if (next.linkExpiresAt) {
    sets.push('linkExpiresAt = :le');
    values[':le'] = next.linkExpiresAt;
  }
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportKeyOf(tenant, key),
        UpdateExpression: `SET ${sets.join(', ')} REMOVE ${removes.join(', ')}`,
        ConditionExpression: 'attribute_exists(pk) AND #s = :pending AND recipient.memberId = :m',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    );
    return stripKeys<CaptainsReport>(res.Attributes)!;
  } catch (err) {
    if (isCcf(err)) throw new CaptainsReportForwardConflict();
    throw err;
  }
}

/**
 * The union office attributes a free-text umpire entry of a SUBMITTED report to a registry
 * umpire. Conditional on the entry still being that free-text name with no umpire id.
 */
export async function attributeCaptainsReportUmpire(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
  index: number,
  freeTextName: string,
  entry: CaptainsReport['umpires'][number],
): Promise<CaptainsReport> {
  const p = `umpires[${index}]`;
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: reportKeyOf(tenant, key),
        UpdateExpression: `SET ${p} = :e, updatedAt = :at`,
        ConditionExpression:
          `attribute_exists(pk) AND #s = :submitted AND attribute_exists(${p}) AND ` +
          `attribute_not_exists(${p}.umpireId) AND ${p}.#n = :name`,
        ExpressionAttributeNames: { '#s': 'status', '#n': 'name' },
        ExpressionAttributeValues: {
          ':e': entry,
          ':at': new Date().toISOString(),
          ':submitted': 'submitted',
          ':name': freeTextName,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return stripKeys<CaptainsReport>(res.Attributes)!;
  } catch (err) {
    if (isCcf(err)) throw new CaptainsReportStateError('that umpire entry has changed');
    throw err;
  }
}

/**
 * Official erasure: scrub erased umpire ids from one captain's report with targeted,
 * per-element conditional writes (never a whole-item put, so a concurrent draft save or
 * submission is not overwritten).
 *
 * Every touched element is conditioned on still carrying the same `umpireId` at that index;
 * a draft save that reshuffled the `umpires` list in between fails the condition, and the
 * report is re-read and re-planned (bounded retries). Names are rewritten to `placeholder`
 * on `umpiresSnapshot[]`, `umpires[]` and `umpires[].attributed.freeTextName`. With
 * `dropFromPending` (the fixture is not yet played) a PENDING report instead loses the
 * snapshot entry and the matching `umpires[]` card, so no captain is asked to rate the
 * placeholder. Any PENDING report also drops a substitute card (not in the snapshot) naming
 * an erased id. Every removal is additionally conditioned on `status = pending`.
 *
 * Returns true when the report was changed.
 */
export async function scrubCaptainsReportUmpires(
  tenant: string,
  key: Pick<CaptainsReport, 'seriesId' | 'fixtureId' | 'clubId'>,
  ids: ReadonlySet<string>,
  placeholder: string,
  dropFromPending: boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const report = await getCaptainsReport(tenant, key.seriesId, key.fixtureId, key.clubId);
    if (!report) return false;
    const isPending = report.status === 'pending';
    const drop = dropFromPending && isPending;
    // On an open (pending) report a SUBSTITUTE card naming an erased id must go: the captain's
    // next save would otherwise fail the substitute check ("unknown umpire").
    const appointed = new Set((report.umpiresSnapshot ?? []).map((u) => u.umpireId));
    let pendingOnly = drop;
    const set: string[] = [];
    const remove: string[] = [];
    const cond: string[] = ['attribute_exists(pk)'];
    const values: Record<string, unknown> = {};
    const names: Record<string, string> = {};
    let n = 0;
    const guard = (path: string, id: string) => {
      const v = `:id${n++}`;
      values[v] = id;
      cond.push(`${path}.umpireId = ${v}`);
    };
    (report.umpiresSnapshot ?? []).forEach((u, i) => {
      if (!ids.has(u.umpireId)) return;
      const path = `umpiresSnapshot[${i}]`;
      if (drop) remove.push(path);
      else if (u.name !== placeholder) set.push(`${path}.#n = :ph`);
      else return;
      guard(path, u.umpireId);
    });
    (report.umpires ?? []).forEach((u, i) => {
      if (!u.umpireId || !ids.has(u.umpireId)) return;
      const path = `umpires[${i}]`;
      let touched = false;
      if (drop || (isPending && !appointed.has(u.umpireId))) {
        pendingOnly = true;
        remove.push(path);
        touched = true;
      } else {
        if (u.name !== placeholder) {
          set.push(`${path}.#n = :ph`);
          touched = true;
        }
        if (u.attributed && u.attributed.freeTextName !== placeholder) {
          set.push(`${path}.attributed.freeTextName = :ph`);
          touched = true;
        }
      }
      if (touched) guard(path, u.umpireId);
    });
    if (!set.length && !remove.length) return false;
    if (pendingOnly) {
      cond.push('#s = :pending');
      names['#s'] = 'status';
      values[':pending'] = 'pending';
    }
    if (set.some((x) => x.includes('#n'))) names['#n'] = 'name';
    if (set.length) values[':ph'] = placeholder;
    set.push('updatedAt = :at');
    values[':at'] = new Date().toISOString();
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: reportKeyOf(tenant, key),
          UpdateExpression:
            `SET ${set.join(', ')}` + (remove.length ? ` REMOVE ${remove.join(', ')}` : ''),
          ConditionExpression: cond.join(' AND '),
          ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
          ExpressionAttributeValues: values,
        }),
      );
      return true;
    } catch (err) {
      if (!isCcf(err)) throw err;
      // The report moved under us (a draft save, a submission): re-read and re-plan.
    }
  }
  throw new CaptainsReportStateError('the report kept changing; re-run the erase');
}

/** NOTIFY# rows outlive the reports' 14-day opening window comfortably, then self-expire. */
const NOTIFY_LEDGER_TTL_SECONDS = 120 * 24 * 3600;

/**
 * Claim the right to notify `audience` about a report. True ⇒ the caller sends; false ⇒ a
 * send was already claimed (a replay, a retried run) and nothing must go out again.
 */
export async function claimCaptainsReportNotify(
  tenant: string,
  reportId: string,
  audience: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...captainsReportNotifyKey(tenant, reportId, audience),
          status: 'in_progress',
          startedAt: new Date().toISOString(),
          expiresAt: Math.floor(Date.now() / 1000) + NOTIFY_LEDGER_TTL_SECONDS,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** One NOTIFY# ledger row (status + start time only), or null. A single GetItem — no scan. */
export async function getCaptainsReportNotify(
  tenant: string,
  reportId: string,
  audience: string,
): Promise<{ status: string; startedAt?: string } | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: captainsReportNotifyKey(tenant, reportId, audience),
      ProjectionExpression: '#s, startedAt',
      ExpressionAttributeNames: { '#s': 'status' },
    }),
  );
  if (!res.Item) return null;
  return {
    status: String(res.Item.status),
    ...(res.Item.startedAt ? { startedAt: String(res.Item.startedAt) } : {}),
  };
}

/** Record a claimed send's per-channel outcome (status only — no addresses). */
export async function completeCaptainsReportNotify(
  tenant: string,
  reportId: string,
  audience: string,
  results: Array<{ channel: string; status: string; error?: string }>,
): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: captainsReportNotifyKey(tenant, reportId, audience),
      UpdateExpression: 'SET #s = :done, #res = :r, completedAt = :at',
      ExpressionAttributeNames: { '#s': 'status', '#res': 'results' },
      ExpressionAttributeValues: {
        ':done': 'completed',
        ':r': results,
        ':at': new Date().toISOString(),
      },
    }),
  );
}

/**
 * Release a claimed send that reached nobody (every channel failed), so the REPORTOPEN#
 * retry can claim it again. Only an `in_progress` claim is released — a completed one stays.
 */
export async function releaseCaptainsReportNotify(
  tenant: string,
  reportId: string,
  audience: string,
): Promise<void> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: captainsReportNotifyKey(tenant, reportId, audience),
        ConditionExpression: '#s = :p',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':p': 'in_progress' },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

/** One report's NOTIFY# ledger keys (every audience) — for club erasure. */
async function listCaptainsReportNotifyKeys(
  tenant: string,
  reportId: string,
): Promise<Array<{ pk: string; sk: string }>> {
  const prefix = captainsReportNotifyKey(tenant, reportId, '');
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': prefix.pk, ':s': prefix.sk },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

/**
 * A deleted series' medicoach-sync state (ADR 0016): its FIXRESULT# results and FIXSCORECARD#
 * scorecards, the outbox rows (PENDINGSYNC#), held conflicts (SYNCCONFLICT#) and report-open
 * markers (REPORTOPEN#) of its fixtures are deleted, and its still-PENDING captain's reports are voided (their links die;
 * submitted ones are kept as filed). Idempotent.
 */
export async function deleteSeriesSyncState(
  tenant: string,
  seriesId: string,
): Promise<{ deleted: number; voided: number }> {
  const results = fixtureResultsListKey(tenant);
  const keys = (
    await queryAll({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: {
        ':p': results.pk,
        ':s': `${results.skPrefix}${seriesId}#`,
      },
      ProjectionExpression: 'pk, sk',
    })
  ).map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
  // The office's confirmations of those results go with them, and any pending correction.
  for (const c of await listResultConfirmations(tenant))
    if (c.seriesId === seriesId) keys.push(resultConfirmationKey(tenant, c.seriesId, c.fixtureId));
  for (const prefix of [`RESULTCORR#${seriesId}#`, `RESULTCORRINTENT#${seriesId}#`])
    for (const i of await queryAll({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': results.pk, ':s': prefix },
      ProjectionExpression: 'pk, sk',
    }))
      keys.push({ pk: i.pk as string, sk: i.sk as string });
  // The open index is sorted by instant, not series: one Query of the (small) index, kept to
  // this series' rows.
  for (const i of await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': results.pk, ':s': correctionOpenListKey(tenant).skPrefix },
    ProjectionExpression: 'pk, sk, seriesId',
  }))
    if (i.seriesId === seriesId) keys.push({ pk: i.pk as string, sk: i.sk as string });
  const scorecards = fixtureScorecardsListKey(tenant);
  for (const i of await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: {
      ':p': scorecards.pk,
      ':s': `${scorecards.skPrefix}${seriesId}#`,
    },
    ProjectionExpression: 'pk, sk',
  }))
    keys.push({ pk: i.pk as string, sk: i.sk as string });
  const [pending, conflicts, markers, reports] = await Promise.all([
    listPendingSync(tenant),
    listSyncConflicts(tenant),
    listReportOpenMarkers(tenant),
    listCaptainsReports(tenant),
  ]);
  for (const p of pending) if (p.seriesId === seriesId) keys.push(pendingSyncKey(tenant, p.ref));
  for (const x of conflicts) if (x.seriesId === seriesId) keys.push(syncConflictKey(tenant, x.ref));
  for (const m of markers) if (m.seriesId === seriesId) keys.push(reportOpenKey(tenant, m.ref));
  if (keys.length) await batchDelete(uniqueKeys(keys));
  let voided = 0;
  for (const r of reports)
    if (r.seriesId === seriesId && r.status === 'pending')
      if ((await voidOrFlagCaptainsReport(tenant, r, 'series deleted')) === 'voided') voided++;
  return { deleted: keys.length, voided };
}

/** Every key in the captain's-report partition (reports, counters, ledger) — for erasure. */
async function listCaptainsReportPartitionKeys(
  tenant: string,
): Promise<Array<{ pk: string; sk: string }>> {
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p',
    ExpressionAttributeValues: { ':p': captainsReportPartitionPk(tenant) },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

/** One veterans affiliation (VETAFFIL#) by veterans club + the player's natural key. */
export async function getVeteransAffiliation(
  tenant: string,
  vetsClubId: string,
  naturalKey: string,
): Promise<VeteransAffiliation | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: veteransAffiliationKey(tenant, vetsClubId, naturalKey),
    }),
  );
  return stripKeys<VeteransAffiliation>(res.Item);
}

// ── Season runs (ADR 0008) ──
// Same shape as Series, one level up: a run orchestrates the stages, the Series each
// stage-group materialises into still owns the fixtures. A run therefore stays small
// (it holds group memberships and an audit trail, never a fixture list), so unlike
// listSeries this needs no pagination note — but it uses queryAll anyway for symmetry.

export async function listSeasonRuns(tenant: string): Promise<SeasonRun[]> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': seasonRunsListGsi1pk(tenant) },
  });
  return items.map((i) => stripKeys<SeasonRun>(i)!);
}

export async function getSeasonRun(tenant: string, runId: string): Promise<SeasonRun | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: seasonRunKey(tenant, runId) }),
  );
  return stripKeys<SeasonRun>(res.Item);
}

export async function putSeasonRun(tenant: string, run: SeasonRun): Promise<SeasonRun> {
  const before = (await playerSyncOnSafe(tenant)) ? await getSeasonRun(tenant, run.id) : null;
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...seasonRunKey(tenant, run.id),
        ...seasonRunGsi1(tenant, run.seasonLabel),
        ...run,
        version: run.version ?? 1,
      },
    }),
  );
  await recordSeasonRunStructureChange(tenant, before, run);
  return run;
}

/**
 * Version-checked replace. Two admins resolving the same stage's entrants is a real
 * scenario (one confirms the swap while the other is still looking at the prefill), so
 * this carries the same optimistic concurrency as Series — 409 and refetch, never a
 * silent last-write-wins over a relegation decision.
 */
export async function updateSeasonRun(
  tenant: string,
  runId: string,
  patch: Partial<SeasonRun>,
): Promise<SeasonRun> {
  const current = await getSeasonRun(tenant, runId);
  if (!current) throw new Error('season run not found');
  const expectedVersion = (patch.version as number | undefined) ?? current.version ?? 0;
  const next: SeasonRun = {
    ...current,
    ...patch,
    id: runId,
    version: expectedVersion + 1,
  };
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...seasonRunKey(tenant, runId),
          ...seasonRunGsi1(tenant, next.seasonLabel),
          ...next,
        },
        ConditionExpression: 'version = :v',
        ExpressionAttributeValues: { ':v': expectedVersion },
      }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new VersionConflictError();
    }
    throw err;
  }
  await recordSeasonRunStructureChange(tenant, current, next);
  return next;
}

export async function deleteSeasonRun(tenant: string, runId: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: seasonRunKey(tenant, runId) }));
}

// ── Venues (ADR 0008 phase 2) ──
// One item per ground, co-located with the tenant CONFIG row. Unlike series there is no
// optimistic concurrency: a venue is a small, rarely-contended record, and a lost update
// on an availability window is recoverable in a way a lost fixture list is not.

export async function listVenues(tenant: string): Promise<Venue[]> {
  const { pk, skPrefix } = venuesListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<Venue>(i)!);
}

/**
 * The Connection Console rows at pk `TENANT#<t>` (ADR 0020): MCAWAIT# per series, the last
 * reconciliation and its lease. Above the tenant partitions, with no gsi1/META listing, so
 * erasure enumerates them like the venues and export logs beside them.
 */
async function listMcConsoleKeys(tenant: string): Promise<Array<{ pk: string; sk: string }>> {
  const { pk, skPrefix } = mcAwaitListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ProjectionExpression: 'pk, sk',
  });
  // The two fixed rows are deleted by key whether or not they are stored (harmless if absent),
  // but only stored ones are counted, so the dry run and the final check stay truthful.
  const fixed = [mcReconKey(tenant), mcReconLockKey(tenant)];
  const stored = await Promise.all(
    fixed.map((Key) =>
      ddb.send(new GetCommand({ TableName: TABLE, Key, ProjectionExpression: 'pk' })),
    ),
  );
  return [
    ...items.map((i) => ({ pk: i.pk as string, sk: i.sk as string })),
    ...fixed.filter((_, i) => !!stored[i].Item),
  ];
}

/** pk/sk pairs for a tenant's venues — the erasure sweep needs keys, not records. */
async function listVenueKeys(tenant: string): Promise<Array<{ pk: string; sk: string }>> {
  const { pk, skPrefix } = venuesListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

export async function getVenue(tenant: string, venueId: string): Promise<Venue | null> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: venueKey(tenant, venueId) }));
  return stripKeys<Venue>(res.Item);
}

export async function putVenue(tenant: string, venue: Venue): Promise<Venue> {
  await ddb.send(
    new PutCommand({ TableName: TABLE, Item: { ...venueKey(tenant, venue.id), ...venue } }),
  );
  return venue;
}

export async function deleteVenue(tenant: string, venueId: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: venueKey(tenant, venueId) }));
}

/**
 * Strip a removed club from ONE draft series (used by eraseClubData). Re-reads the series so a
 * retry after a version conflict recomputes against the latest state (never clobbering a
 * concurrent edit). Removes the club from teams[] and drops any fixture that references it as
 * home/away, then re-opens the approval gate — same rule PATCH /series applies to a fixture edit.
 * No-op (returns false) if the series was already released or already cleaned by the time we read.
 * Released series are intentionally left alone elsewhere; this asserts it again defensively.
 * Stripping is keyed on the `home`/`away` fields only — if the fixture shape ever carries club
 * references elsewhere (e.g. a nested team pair), this filter would not catch them.
 */
async function stripClubFromDraftSeries(
  tenant: string,
  seriesId: string,
  clubId: string,
): Promise<boolean> {
  const cur = await getSeries(tenant, seriesId);
  if (!cur || cur.released === true) return false;
  // A multi-team club participates under its `tm_…` ids — strip the club's whole team
  // set (and its participant snapshot entries), not just a bare clubId.
  const mine = new Set(teamIdsForClub(cur, clubId));
  if (!cur.teams.some((t) => mine.has(t))) return false;
  const teams = cur.teams.filter((t) => !mine.has(t));
  const fixtures = (cur.fixtures as Array<{ home?: string; away?: string } | null>).filter(
    (f) => !f || (!mine.has(f.home ?? '') && !mine.has(f.away ?? '')),
  );
  const patch: Record<string, unknown> = { teams, fixtures, approved: false, approvedAt: null };
  if (Array.isArray(cur.participants)) {
    patch.participants = cur.participants.filter((p) => p.clubId !== clubId);
  }
  await updateSeries(tenant, seriesId, patch);
  return true;
}

// ── Player registrations ──

export async function listPlayers(tenant: string, clubId: string): Promise<PlayerRegistration[]> {
  const { pk, skPrefix } = playersListKey(tenant, clubId);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<PlayerRegistration>(i)!);
}

/**
 * A club's roster PROJECTED to the identity fields a name + dob match needs (ADR 0019's
 * registration-time warning): no ID number, contact or document metadata leaves DynamoDB.
 */
export async function listPlayerNameDobRows(
  tenant: string,
  clubId: string,
): Promise<
  Array<Pick<PlayerRegistration, 'naturalKey' | 'firstName' | 'lastName' | 'dob' | 'placeholder'>>
> {
  const { pk, skPrefix } = playersListKey(tenant, clubId);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ProjectionExpression: 'sk, firstName, lastName, dob, placeholder',
  });
  return items.map((i) => ({
    naturalKey: String(i.sk).slice(skPrefix.length),
    firstName: String(i.firstName ?? ''),
    lastName: String(i.lastName ?? ''),
    dob: String(i.dob ?? ''),
    ...(i.placeholder === true ? { placeholder: true as const } : {}),
  }));
}

/**
 * A club's roster PROJECTED to natural key + ID (number, type, nationality) + placeholder flag — the registration
 * ID-number dedup guard (register-player.ts buildIdNumberIndex): a person re-registering whose
 * normalised ID matches a row stored under a DIFFERENT natural key (a legacy slug key). The ID
 * fields are all the match needs (passports are namespaced by nationality, as in the natural
 * key); no name, contact or document metadata is read.
 */
export async function listPlayerIdRows(
  tenant: string,
  clubId: string,
): Promise<
  Array<
    Pick<PlayerRegistration, 'naturalKey' | 'idNumber' | 'idType' | 'nationality' | 'placeholder'>
  >
> {
  const { pk, skPrefix } = playersListKey(tenant, clubId);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ProjectionExpression: 'sk, idNumber, idType, nationality, placeholder',
  });
  return items.map((i) => ({
    naturalKey: String(i.sk).slice(skPrefix.length),
    ...(typeof i.idNumber === 'string' ? { idNumber: i.idNumber } : {}),
    ...(i.idType === 'passport' || i.idType === 'sa-id' ? { idType: i.idType } : {}),
    ...(typeof i.nationality === 'string' ? { nationality: i.nationality } : {}),
    ...(i.placeholder === true ? { placeholder: true as const } : {}),
  }));
}

/**
 * Batch-fetch the {@link RejectSourceProbe} fields for a set of source (clubId, naturalKey)
 * pairs — the projection the admin listing uses to compute `predictedRejectCase` via
 * {@link detectRejectCase} without reading whole player rows.
 *
 * Returns BOTH the probes found (a Map keyed `clubId#naturalKey`) AND the keys that could not be
 * answered (`unresolved`, the same key form). The split matters: a missing source row and an
 * UNANSWERED one are different states. A key absent from `probes` but NOT in `unresolved` means
 * the source row genuinely does not exist (detection reads `sourceRow: probe ?? null`); a key in
 * `unresolved` means "we could not check", and the caller must NOT fold it into "not rostered" —
 * doing so would mis-predict C/D for a real transfer and state a confident answer on no evidence.
 *
 * BatchGet over the EXACT pairs rather than a query per club: the caller knows precisely which
 * rows it is asking about, so reading whole rosters to extract a key set would scale with roster
 * size instead of with the question, and would pull idNumbers, addresses and contact fields into
 * Lambda memory to throw them away. Projects only the six detection fields (POPIA
 * data-minimisation — no idNumbers/addresses reach Lambda here), like listPlayerDemographics.
 *
 * Chunks (DynamoDB caps BatchGet at 100 keys) run in parallel, each retried once for
 * UnprocessedKeys — throttling returns them rather than failing. Anything still unprocessed
 * after that is reported as unresolved, never as absent.
 */
export async function getRejectSourceProbes(
  tenant: string,
  pairs: Array<{ clubId: string; naturalKey: string }>,
): Promise<{ probes: Map<string, RejectSourceProbe>; unresolved: Set<string> }> {
  const probes = new Map<string, RejectSourceProbe>();
  const unresolved = new Set<string>();
  const unique = new Map(pairs.map((p) => [`${p.clubId}#${p.naturalKey}`, p]));
  const all = [...unique.values()];
  const chunks: Array<typeof all> = [];
  for (let i = 0; i < all.length; i += 100) chunks.push(all.slice(i, i + 100));

  await Promise.all(
    chunks.map(async (chunk) => {
      let batch = chunk.map((p) => playerKey(tenant, p.clubId, p.naturalKey));
      for (let attempt = 0; attempt < 2 && batch.length; attempt++) {
        const res = await ddb.send(
          new BatchGetCommand({
            RequestItems: {
              [TABLE]: {
                Keys: batch,
                ProjectionExpression:
                  'pk, sk, #s, placeholder, idDocMeta, cell, email, registeredVia',
                ExpressionAttributeNames: { '#s': 'status' },
              },
            },
          }),
        );
        for (const item of res.Responses?.[TABLE] ?? []) {
          const clubId = String(item.pk).split('#CLUB#')[1];
          if (!clubId) continue;
          const nk = String(item.sk).slice('PLAYER#'.length);
          const { pk, sk, ...rest } = item;
          probes.set(`${clubId}#${nk}`, rest as RejectSourceProbe);
        }
        batch = (res.UnprocessedKeys?.[TABLE]?.Keys ?? []) as typeof batch;
      }
      for (const key of batch) {
        const clubId = String(key.pk).split('#CLUB#')[1];
        if (clubId) unresolved.add(`${clubId}#${String(key.sk).slice('PLAYER#'.length)}`);
      }
    }),
  );
  return { probes, unresolved };
}

/**
 * Batch point-read whole player rows for (clubId, naturalKey) pairs — BatchGetItem, 100 keys
 * per call, chunks in parallel, UnprocessedKeys retried (up to 3 attempts). Keys still
 * unprocessed after that are returned in `unresolved`, never reported as absent.
 */
export async function batchGetPlayers(
  tenant: string,
  pairs: Array<{ clubId: string; naturalKey: string }>,
): Promise<{ rows: PlayerRegistration[]; unresolved: number }> {
  const unique = new Map(pairs.map((p) => [`${p.clubId}#${p.naturalKey}`, p]));
  const all = [...unique.values()];
  const rows: PlayerRegistration[] = [];
  let unresolved = 0;
  const chunks: Array<typeof all> = [];
  for (let i = 0; i < all.length; i += 100) chunks.push(all.slice(i, i + 100));
  await Promise.all(
    chunks.map(async (chunk) => {
      let batch = chunk.map((p) => playerKey(tenant, p.clubId, p.naturalKey));
      for (let attempt = 0; attempt < 3 && batch.length; attempt++) {
        const res = await ddb.send(
          new BatchGetCommand({ RequestItems: { [TABLE]: { Keys: batch } } }),
        );
        for (const item of res.Responses?.[TABLE] ?? []) {
          const row = stripKeys<PlayerRegistration>(item);
          if (row) rows.push(row);
        }
        batch = (res.UnprocessedKeys?.[TABLE]?.Keys ?? []) as typeof batch;
      }
      unresolved += batch.length;
    }),
  );
  return { rows, unresolved };
}

/**
 * The demographics projection of every player row across the given clubs — a
 * parallel per-club fan-out of the listPlayers Query, flattened. Cohorts are
 * hundreds of players and the fleet is small, so the fan-out matches the
 * existing fleet-rollup precedent (GET /platform/tenants) — revisit with a
 * bounded batch once tenants grow past a few dozen clubs.
 *
 * The ProjectionExpression is a POPIA data-minimisation measure, not an
 * optimisation: the insights endpoints only build anonymised histograms, so no
 * idNumbers/addresses/contact fields ever enter Lambda memory here. `clubId`
 * IS a stored attribute on every row (written by createPlayer), so no pk
 * parsing is needed.
 */
export async function listPlayerDemographics(
  tenant: string,
  clubIds: string[],
): Promise<Array<Pick<PlayerRegistration, 'clubId' | 'dob' | 'gender' | 'race' | 'team'>>> {
  const lists = await Promise.all(
    clubIds.map((clubId) => {
      const { pk, skPrefix } = playersListKey(tenant, clubId);
      return queryAll({
        TableName: TABLE,
        KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
        ProjectionExpression: '#c, #d, #g, #r, #t',
        // Alias every projected attribute (same convention as the '#s' status
        // alias in deletePlayer) so none can ever collide with a reserved word.
        ExpressionAttributeNames: {
          '#c': 'clubId',
          '#d': 'dob',
          '#g': 'gender',
          '#r': 'race',
          '#t': 'team',
        },
        ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
      });
    }),
  );
  return lists.flat() as Array<
    Pick<PlayerRegistration, 'clubId' | 'dob' | 'gender' | 'race' | 'team'>
  >;
}

/**
 * The exact ProjectionExpression the veterans finder reads (ADR 0013). Exported so a test can
 * assert it NEVER carries idNumber/dob/cell/email — the finder is a tenant-wide name search, so
 * data minimisation is a correctness property, not an optimisation. `#s` aliases the reserved
 * word `status`; `sk` carries `PLAYER#<naturalKey>`, the only place the natural key is read from
 * (to compute the candidate HMAC handle) — it never leaves the API.
 */
export const PLAYER_FINDER_PROJECTION = 'sk, firstName, lastName, #s, veteransClubId, team, clubId';

/** One finder row: the projection above, with the natural key parsed off the sk. */
export type PlayerFinderRow = Pick<
  PlayerRegistration,
  'clubId' | 'firstName' | 'lastName' | 'status' | 'veteransClubId' | 'team'
> & { naturalKey: string };

/**
 * The veterans-finder projection of every player row across the given clubs — a parallel
 * per-club fan-out of the listPlayers Query, flattened, mirroring listPlayerDemographics. The
 * projection ({@link PLAYER_FINDER_PROJECTION}) is a POPIA data-minimisation measure: only the
 * fields the finder needs to display a name + primary club and apply its exclusions ever enter
 * Lambda memory — no idNumber/dob/contact. The natural key is parsed off the sk purely to mint
 * the opaque candidate handle; it is never returned to the caller.
 */
export async function listPlayerFinderRows(
  tenant: string,
  clubIds: string[],
): Promise<PlayerFinderRow[]> {
  const lists = await Promise.all(
    clubIds.map((clubId) => {
      const { pk, skPrefix } = playersListKey(tenant, clubId);
      return queryAll({
        TableName: TABLE,
        KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
        ProjectionExpression: PLAYER_FINDER_PROJECTION,
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
      });
    }),
  );
  return lists.flat().map((i) => ({
    naturalKey: String(i.sk).slice('PLAYER#'.length),
    clubId: i.clubId as string,
    firstName: i.firstName as string,
    lastName: i.lastName as string,
    status: i.status as PlayerRegistration['status'],
    veteransClubId: i.veteransClubId as string | undefined,
    team: i.team as string | undefined,
  }));
}

/**
 * Recompute a club's denormalized `playerCount` from the source-of-truth PLAYER# rows and
 * correct any drift with an ATOMIC delta bump (`ADD playerCount :delta`) — never a whole-value
 * SET. The delta is strictly safer than a SET: a registration whose `ADD playerCount` lands
 * entirely after our `listPlayers` read composes with our bump (a SET would clobber it). It is
 * NOT perfectly exact under live traffic, though — `getClub` (reads `previous`) and
 * `listPlayers` (reads `actual`) are two separate reads, so a registration straddling that gap
 * can leave a ±1; that self-heals on any later quiescent run. Intended as an OUT-OF-BAND healer
 * (backfill-player-counts), not a live-path correction. Idempotent: a no-drift club skips the
 * write. Returns the counts so callers can report what changed.
 */
export async function reconcilePlayerCount(
  tenant: string,
  clubId: string,
): Promise<{ actual: number; previous: number; delta: number }> {
  const club = await getClub(tenant, clubId);
  if (!club) throw new Error('club not found');
  const previous = (club as { playerCount?: number }).playerCount ?? 0;
  const actual = (await listPlayers(tenant, clubId)).length;
  const delta = actual - previous;
  if (delta !== 0) {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: clubKey(tenant, clubId),
        UpdateExpression: 'ADD playerCount :d',
        // Guard on the club still existing so a reconcile racing a club delete can't
        // resurrect a phantom item (same invariant createPlayer's bump protects).
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':d': delta },
      }),
    );
  }
  return { actual, previous, delta };
}

/**
 * Insert a registration (dedup on (club, naturalKey) via attribute_not_exists)
 * and atomically bump the club's denormalized `playerCount`. The count is read
 * straight off the club item on list/get, so the admin dashboard avoids an N+1
 * of COUNT queries. Throws ConditionalCheckFailedException on a duplicate.
 *
 * The two writes aren't transactional: a crash between them under-counts, but
 * `playerCount` is a display-only denormalization — the source of truth is the
 * PLAYER# items, so it's recomputable from `listPlayers` if it ever drifts.
 */
async function createPlayerUnsynced(tenant: string, player: PlayerRegistration): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...playerKey(tenant, player.clubId, player.naturalKey), ...withSyncRefV2Key(player) },
      ConditionExpression: 'attribute_not_exists(sk)',
    }),
  );
  // Only reached if the registration was new (the put above didn't throw).
  // Conditioned on the club still existing: a bare ADD UPSERTS, so an in-flight
  // registration racing an admin club delete would resurrect a phantom club item
  // (pk + playerCount only) and break the re-deletable invariant. The count is
  // display-only and recomputable, so the failed bump is swallowed; the orphaned
  // PLAYER# row is the accepted race residue (the route's getClub check bounds it).
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: clubKey(tenant, player.clubId),
        UpdateExpression: 'ADD playerCount :one',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':one': 1 },
      }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
  }
}

/**
 * Backfill helper (backfill-player-team): set a player's `team` league key ONLY
 * when the row has no `team` attribute at all. The `attribute_not_exists(team)`
 * guard makes overwriting a stored value impossible — orphaned keys included:
 * they are registration-time source data and re-attributing them would be a
 * separate, explicitly-consented migration. `attribute_exists(pk)` stops a
 * bare Update from resurrecting a phantom row for a concurrently-deleted
 * player. Returns false (instead of throwing) when the guard fails — the row
 * already has a team, or vanished — so the backfill can count skips cheaply.
 */
async function setPlayerTeamIfAbsentUnsynced(
  tenant: string,
  clubId: string,
  naturalKey: string,
  team: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: playerKey(tenant, clubId, naturalKey),
        UpdateExpression: 'SET #t = :t',
        ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(#t)',
        ExpressionAttributeNames: { '#t': 'team' },
        ExpressionAttributeValues: { ':t': team },
      }),
    );
    return true;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Backfill (contract §11, scripts/backfill-sync-ref-v2.ts): store a player row's v2 key when it
 * has none. Conditional — the row must exist and still lack the key, so a re-run (or a row that
 * gained one on a write meanwhile) writes nothing. No sync hook: the push derives the same key
 * from the row either way, so what medicoach is sent does not change. False when it lost.
 */
export async function setPlayerSyncRefV2KeyIfAbsent(
  tenant: string,
  clubId: string,
  naturalKey: string,
  syncRefV2Key: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: playerKey(tenant, clubId, naturalKey),
        UpdateExpression: 'SET #k = :k',
        ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(#k)',
        ExpressionAttributeNames: { '#k': 'syncRefV2Key' },
        ExpressionAttributeValues: { ':k': syncRefV2Key },
      }),
    );
    return true;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Hard-delete a player registration and purge its uploaded ID document (POPIA).
 *
 * The delete is conditional — the row must still exist AND not be mid-transfer
 * (`status <> 'clearance-pending'`). This closes a TOCTOU race: `createClearance`
 * atomically flips the source player to `clearance-pending` and writes a cross-club
 * mirror, so a clearance created between the route's status read and this delete would
 * otherwise leave that clearance pointing at a deleted player. On a lost race the
 * condition fails (ConditionalCheckFailedException → the route maps it to 409) and
 * nothing — including the S3 doc — is touched.
 *
 * Ordering: the conditional delete runs FIRST with `ReturnValues: 'ALL_OLD'`, then the
 * ID doc is purged from the returned attributes. Doing S3 first would delete a
 * mid-transfer player's ID doc when the race is lost; ALL_OLD keeps the objectKey
 * discoverable so the purge still happens on the success path, and a failed purge is
 * logged + recoverable via the bucket lifecycle rule (see deleteUploadObjects).
 *
 * `playerCount` is decremented only after a confirmed removal — the true inverse of
 * createPlayer's post-insert bump. The `attribute_exists(sk)` condition means a second
 * concurrent delete of the same player THROWS ConditionalCheckFailedException (the route
 * maps it to 409) before reaching the decrement, so the count can't be driven negative;
 * the `!removed` guard below is belt-and-suspenders for that already-impossible path.
 *
 * `opts.keepDocs` (resolve-duplicate-players only) skips the S3 ID-document purge: the caller
 * has already carried the row's `idDocMeta`/`previousIdDocMeta` onto the surviving duplicate,
 * so those objects are still referenced. Absent ⇒ the purge runs exactly as before.
 */
async function deletePlayerUnsynced(
  tenant: string,
  player: PlayerRegistration,
  opts: { keepDocs?: boolean } = {},
): Promise<void> {
  const res = await ddb.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: playerKey(tenant, player.clubId, player.naturalKey),
      ConditionExpression: 'attribute_exists(sk) AND #s <> :pending',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':pending': 'clearance-pending' },
      ReturnValues: 'ALL_OLD',
    }),
  );
  // A missing/already-deleted row throws ConditionalCheckFailedException above rather than
  // returning here, so in practice `removed` is always present — this is a defensive stop
  // that keeps the count untouched if that ever changes.
  const removed = res.Attributes as PlayerRegistration | undefined;
  if (!removed) return;
  // Both the row's own doc and any previous club's doc carried over by a
  // registration-origin clearance (nothing else references either).
  const objectKeys = [removed.idDocMeta?.objectKey, removed.previousIdDocMeta?.objectKey].filter(
    (k): k is string => !!k,
  );
  if (objectKeys.length && !opts.keepDocs) await deleteUploadObjects(objectKeys);
  // Write-on-activation invariant: the row is gone, so its VETAFFIL record (if any) must go too.
  // Best-effort — the record is a denormalised index. (deletePlayer refuses clearance-pending
  // rows, which never carry a record under write-on-activation, so this only fires for active ones.)
  if (removed.veteransClubId) {
    await swallowRecordSync(
      () => deleteVeteransAffiliation(tenant, removed.veteransClubId!, removed.naturalKey),
      removed.naturalKey,
    );
  }
  // Mirror of createPlayer's count bump: display-only, recomputable, so a failed
  // decrement (club already gone) is swallowed rather than aborting the delete.
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: clubKey(tenant, player.clubId),
        UpdateExpression: 'ADD playerCount :neg1',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':neg1': -1 },
      }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
  }
}

export async function getPlayer(
  tenant: string,
  clubId: string,
  naturalKey: string,
): Promise<PlayerRegistration | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: playerKey(tenant, clubId, naturalKey) }),
  );
  return stripKeys<PlayerRegistration>(res.Item);
}

/**
 * Every club in the tenant where this exact person (same `playerNaturalKey`) is already
 * registered, excluding one club (the destination). Used at self-registration time to route a
 * transfer to the player's REAL current club rather than the one they typed, and to stop the
 * same person being active at two clubs at once. O(clubs) point-gets in parallel; the public
 * register endpoint is token-gated + rate-limited so the fan-out is bounded. Matches on
 * naturalKey — the same key the clearance machinery addresses both rows by, so a divergent key
 * (e.g. a passport nationality respelling) won't match, exactly as a clearance couldn't anyway.
 *
 * `preFetchedClubs`, when passed, is used INSTEAD of an internal `listClubs` call — a caller
 * that already has the tenant's club list (e.g. the roster-intake commit route, checking many
 * rows in one request) passes it through so this doesn't re-fetch it on every single call.
 */
export async function findPlayerAcrossClubs(
  tenant: string,
  naturalKey: string,
  excludeClubId: string,
  preFetchedClubs?: Array<{ id: string; name: string }>,
): Promise<Array<{ clubId: string; clubName: string; status: PlayerRegistration['status'] }>> {
  const clubs = preFetchedClubs ?? (await listClubs(tenant));
  const hits = await Promise.all(
    clubs
      .filter((c) => c.id !== excludeClubId)
      .map(async (c) => {
        const p = await getPlayer(tenant, c.id, naturalKey);
        return p ? { clubId: c.id, clubName: c.name, status: p.status } : null;
      }),
  );
  return hits.filter((h): h is NonNullable<typeof h> => h !== null);
}

/**
 * Apply a partial update to a player registration under optimistic concurrency
 * (same version convention as updateClub: a client may pass an expected version;
 * legacy rows without one are treated as 0). Used by the ID-doc mark and roster
 * edits. A lost race throws VersionConflictError (→ 409).
 */
async function updatePlayerUnsynced(
  tenant: string,
  clubId: string,
  naturalKey: string,
  patch: Partial<PlayerRegistration>,
  outPreImage?: { value?: PlayerRegistration },
): Promise<PlayerRegistration> {
  const current = await getPlayer(tenant, clubId, naturalKey);
  if (!current) throw new Error('player not found');
  // Expose the OCC pre-image (the row the version guard is checked against) so a caller that
  // needs the OLD field values reads exactly this read, not a separate earlier one that could
  // race the write.
  if (outPreImage) outPreImage.value = current;
  const expectedVersion = patch.version ?? current.version ?? 0;
  const next: PlayerRegistration = {
    ...current,
    ...patch,
    naturalKey,
    clubId,
    version: expectedVersion + 1,
  };
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...playerKey(tenant, clubId, naturalKey), ...withSyncRefV2Key(next) },
        ConditionExpression:
          'attribute_exists(sk) AND (version = :v OR attribute_not_exists(version))',
        ExpressionAttributeValues: { ':v': expectedVersion },
      }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new VersionConflictError();
    }
    throw err;
  }
  return next;
}

// ── Veterans second-club affiliations ──
//
// A denormalised index off a player row's `veteransClubId`, partitioned under the VETERANS club
// so its portal can list affiliates with one own-partition Query. The core correctness rule is
// WRITE-ON-ACTIVATION: a VETAFFIL record exists ⇔ the primary player row carrying
// `veteransClubId` is `active`. It is never the source of truth (the player row is), so every
// record write is best-effort at the call sites that ride a committed lifecycle change — a
// failed sync warns and returns rather than unwinding the write that already landed.

/** Idempotent Put of an affiliation record under its veterans club. */
export async function putVeteransAffiliation(
  tenant: string,
  a: VeteransAffiliation,
): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...veteransAffiliationKey(tenant, a.veteransClubId, a.naturalKey), ...a },
    }),
  );
}

/** Delete an affiliation record. Idempotent (a missing row is a no-op, not an error). */
export async function deleteVeteransAffiliation(
  tenant: string,
  vetsClubId: string,
  naturalKey: string,
): Promise<void> {
  await ddb.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: veteransAffiliationKey(tenant, vetsClubId, naturalKey),
    }),
  );
}

/** Every affiliate of a veterans club (its own-partition Query). Paged so a large club can't truncate. */
export async function listVeteransAffiliations(
  tenant: string,
  vetsClubId: string,
): Promise<VeteransAffiliation[]> {
  const { pk, skPrefix } = veteransAffiliationsListKey(tenant, vetsClubId);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<VeteransAffiliation>(i)!);
}

// ── Veterans squad-selection requests (ADR 0013) ──
//
// A request/confirm flow: a veterans club FINDS a player tenant-wide and asks the player's PRIMARY
// club to confirm. Two rows, mirroring clearances — a canonical under the primary club (gsi1 for
// the admin listing, carries playerNaturalKey) and a mirror under the veterans club (no gsi1, no
// playerNaturalKey). Accept rides the existing setPlayerVeteransClub, so the VETAFFIL#
// write-on-activation invariant is untouched.

/** Raised on an accept whose live player row no longer permits the affiliation (→ 409). */
export class VeteransRequestConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VeteransRequestConflictError';
  }
}

/** Raised when the canonical veterans request row cannot be found (→ 404). */
export class VeteransRequestNotFoundError extends Error {
  constructor(message = 'veterans request not found') {
    super(message);
    this.name = 'VeteransRequestNotFoundError';
  }
}

/**
 * The canonical (primary club) + mirror (veterans club) put items for a request. The MIRROR is
 * stripped of `playerNaturalKey`: it lives in the veterans-club partition, and that club must
 * never receive the player's identity key (the finder only ever handed it the opaque handle).
 */
function veteransRequestItems(tenant: string, r: VeteransRequest) {
  const { playerNaturalKey: _omit, ...mirrorBody } = r;
  return {
    canonical: {
      ...veteransRequestKey(tenant, r.primaryClubId, r.id),
      ...veteransRequestGsi1(tenant, r.requestedAt),
      ...r,
    },
    mirror: {
      ...outboundVeteransRequestKey(tenant, r.veteransClubId, r.id),
      ...mirrorBody,
    },
  };
}

/**
 * Create a pending veterans request: write the canonical + mirror atomically. No player-status
 * flip (an affiliation is a second-club pointer, not a transfer), so — unlike createClearance —
 * there is no dedup guard here; the route's own pending-check is the duplicate gate. The
 * canonical put's attribute_not_exists stops a replayed id from double-writing. The dynalite
 * (offline/test) path has no TransactWriteItems → sequential fallback, as createClearance.
 */
export async function createVeteransRequest(tenant: string, r: VeteransRequest): Promise<void> {
  const { canonical, mirror } = veteransRequestItems(tenant, r);
  if (localEndpoint) {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: canonical,
        ConditionExpression: 'attribute_not_exists(sk)',
      }),
    );
    await ddb.send(new PutCommand({ TableName: TABLE, Item: mirror }));
    return;
  }
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: TABLE,
            Item: canonical,
            ConditionExpression: 'attribute_not_exists(sk)',
          },
        },
        { Put: { TableName: TABLE, Item: mirror } },
      ],
    }),
  );
}

/** The canonical request (under the primary club) — carries the playerNaturalKey. */
export async function getVeteransRequest(
  tenant: string,
  primaryClubId: string,
  id: string,
): Promise<VeteransRequest | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: veteransRequestKey(tenant, primaryClubId, id) }),
  );
  return stripKeys<VeteransRequest>(res.Item);
}

/** The mirror request (under the veterans club) — no playerNaturalKey. */
export async function getOutboundVeteransRequest(
  tenant: string,
  vetsClubId: string,
  id: string,
): Promise<VeteransRequest | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: outboundVeteransRequestKey(tenant, vetsClubId, id) }),
  );
  return stripKeys<VeteransRequest>(res.Item);
}

/** Requests a club must action (it is the primary club) — canonical rows in its own partition. */
export async function listVeteransRequestsForPrimary(
  tenant: string,
  primaryClubId: string,
): Promise<VeteransRequest[]> {
  const { pk, skPrefix } = veteransRequestsListKey(tenant, primaryClubId);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<VeteransRequest>(i)!);
}

/** Requests a club has made (it is the veterans club) — mirror rows in its own partition. */
export async function listOutboundVeteransRequests(
  tenant: string,
  vetsClubId: string,
): Promise<VeteransRequest[]> {
  const { pk, skPrefix } = outboundVeteransRequestsListKey(tenant, vetsClubId);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<VeteransRequest>(i)!);
}

/** Every veterans request in the tenant (admin console) — one row per request via the gsi1. */
export async function listAllVeteransRequests(tenant: string): Promise<VeteransRequest[]> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': veteransRequestsListGsi1pk(tenant) },
  });
  return items.map((i) => stripKeys<VeteransRequest>(i)!);
}

/** Terminal fields shared by resolve — 90-day epoch-seconds TTL beyond `at`. */
const REQUEST_TTL_DAYS = 90;
function veteransExpiresAt(at: string): number {
  const ms = Date.parse(at);
  const base = Number.isNaN(ms) ? Date.now() : ms;
  return Math.floor(base / 1000) + REQUEST_TTL_DAYS * 24 * 60 * 60;
}

/**
 * Flip a pending request to a terminal status (`accepted` | `declined` | `withdrawn`) on BOTH
 * rows, version-guarded. The canonical is the OCC gate (`version = :v AND status = pending`); the
 * mirror gets the same terminal fields best-effort (a stale mirror is a cosmetic drift, not a
 * correctness break — the canonical is the source of truth). Both rows get `expiresAt` (+90d) so
 * a resolved request self-expires. A double-action loses the guard → VersionConflictError → 409.
 */
export async function resolveVeteransRequest(
  tenant: string,
  primaryClubId: string,
  id: string,
  opts: {
    status: 'accepted' | 'declined' | 'withdrawn';
    at: string;
    by: string;
    via: 'portal' | 'admin';
    declineReason?: string;
    expectedVersion?: number;
  },
): Promise<VeteransRequest> {
  const current = await getVeteransRequest(tenant, primaryClubId, id);
  if (!current) throw new VeteransRequestNotFoundError();
  const expectedVersion = opts.expectedVersion ?? current.version ?? 0;
  const expiresAt = veteransExpiresAt(opts.at);
  const setParts = [
    '#st = :status',
    'resolvedAt = :at',
    'resolvedBy = :by',
    'resolvedVia = :via',
    'expiresAt = :exp',
    'version = :nv',
  ];
  // Only the SET values; the canonical adds the OCC guard values (:v, :pending) on top.
  const setValues: Record<string, unknown> = {
    ':status': opts.status,
    ':at': opts.at,
    ':by': opts.by,
    ':via': opts.via,
    ':exp': expiresAt,
    ':nv': expectedVersion + 1,
  };
  if (opts.declineReason) {
    setParts.push('declineReason = :reason');
    setValues[':reason'] = opts.declineReason;
  }
  const updateExpression = 'SET ' + setParts.join(', ');
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: veteransRequestKey(tenant, primaryClubId, id),
        UpdateExpression: updateExpression,
        ConditionExpression: 'attribute_exists(sk) AND version = :v AND #st = :pending',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: { ...setValues, ':v': expectedVersion, ':pending': 'pending' },
        ReturnValues: 'ALL_NEW',
      }),
    );
    const updated = stripKeys<VeteransRequest>(res.Attributes)!;
    // Mirror: same terminal fields, no OCC (the canonical is the gate). Best-effort. The
    // `attribute_exists(sk)` guard means a missing mirror is never upserted as a phantom row —
    // a ConditionalCheckFailedException just logs the best-effort miss, same as any other drift.
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: outboundVeteransRequestKey(tenant, updated.veteransClubId, id),
          UpdateExpression: updateExpression,
          ConditionExpression: 'attribute_exists(sk)',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: setValues,
        }),
      );
    } catch (err) {
      console.warn(`veterans-request mirror resolve failed for ${id}`, err);
    }
    return updated;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new VersionConflictError();
    }
    throw err;
  }
}

/**
 * Accept a request (idempotent). Ordering (PLAYER-FIRST so a crash leaves a retryable pending
 * request): read canonical (must be pending) → read the primary player row → 409 if it is
 * missing / not active (e.g. clearance-pending) / already affiliated to a DIFFERENT club →
 * setPlayerVeteransClub (skipped when the row already points at this veterans club — the
 * post-crash retry case) → resolveVeteransRequest('accepted'). No hooks in the delete/clearance
 * paths; accept re-validates against the LIVE row (parity with the VETAFFIL pendency transient).
 */
export async function acceptVeteransRequest(
  tenant: string,
  primaryClubId: string,
  id: string,
  opts: { at: string; by: string; via: 'portal' | 'admin'; expectedVersion?: number },
): Promise<{
  request: VeteransRequest;
  player: PlayerRegistration;
  /** The request and the player row as read before the accept (the audit trail's "before"). */
  previous: { request: VeteransRequest; player: PlayerRegistration };
}> {
  const current = await getVeteransRequest(tenant, primaryClubId, id);
  if (!current) throw new VeteransRequestNotFoundError();
  if (current.status !== 'pending') {
    throw new VeteransRequestConflictError('veterans request already resolved');
  }
  if (!current.playerNaturalKey) {
    throw new Error('canonical veterans request is missing playerNaturalKey');
  }
  const player = await getPlayer(tenant, primaryClubId, current.playerNaturalKey);
  if (!player) {
    throw new VeteransRequestConflictError('player is no longer registered at their club');
  }
  if (!isActiveRow(player)) {
    throw new VeteransRequestConflictError('player is not active (a transfer may be pending)');
  }
  if (player.veteransClubId && player.veteransClubId !== current.veteransClubId) {
    throw new VeteransRequestConflictError(
      'player already plays veterans cricket for another club',
    );
  }
  const source: VeteransAffiliation['source'] = opts.via === 'admin' ? 'admin' : 'portal';
  // Did THIS call write the affiliation? Only when the pre-image had none — not the crash-retry
  // case where the row already points here (a truthy veteransClubId). Compensation below is
  // gated on this so we never clear an affiliation we didn't create.
  const wroteAffiliation = !player.veteransClubId;
  let updatedPlayer = player;
  // Skip the write when it already points here — the retry-after-crash case.
  if (player.veteransClubId !== current.veteransClubId) {
    updatedPlayer = await setPlayerVeteransClub(
      tenant,
      primaryClubId,
      current.playerNaturalKey,
      { id: current.veteransClubId, name: current.veteransClubName },
      source,
    );
  }
  // TOCTOU: the affiliation is written ABOVE, before resolveVeteransRequest's OCC guard
  // (version = :v AND status = pending). A decline/withdraw landing in between fails the guard —
  // and without compensation a live VETAFFIL# would linger on a request that never accepted while
  // the caller still gets a 409. On conflict, re-read the canonical: if WE wrote the affiliation
  // and the request ended up declined/withdrawn (or vanished), undo it. Critically, if a RACING
  // accept won (canonical is now `accepted`), that winner's affiliation is exactly the one we would
  // otherwise clear — so leave it and just rethrow the conflict unchanged.
  let request: VeteransRequest;
  try {
    request = await resolveVeteransRequest(tenant, primaryClubId, id, {
      status: 'accepted',
      at: opts.at,
      by: opts.by,
      via: opts.via,
      expectedVersion: opts.expectedVersion,
    });
  } catch (err) {
    if (
      wroteAffiliation &&
      (err instanceof VersionConflictError || err instanceof VeteransRequestConflictError)
    ) {
      const latest = await getVeteransRequest(tenant, primaryClubId, id);
      if (!latest || latest.status === 'declined' || latest.status === 'withdrawn') {
        await setPlayerVeteransClub(tenant, primaryClubId, current.playerNaturalKey, null, source);
      }
    }
    throw err;
  }
  return { request, player: updatedPlayer, previous: { request: current, player } };
}

/**
 * Set (or clear, when `vet` is null) a player's veterans club from the admin/portal edit routes.
 *
 * `updatePlayer` is the OCC gate and also yields its pre-image (`pre.value`), so the OLD
 * veterans-club pointer is read from the SAME read the version guard checked — not a separate
 * earlier read that could race the write. Clearing passes `undefined` for both fields, which
 * `removeUndefinedValues` drops from the marshalled item, so a clear genuinely removes the
 * attributes. Only after the row write commits do we reconcile the denormalised record(s): drop
 * the old club's record if the pointer changed, then — honouring write-on-activation — write the
 * new one ONLY if the row is `active`. Record writes are best-effort (the row is the source of
 * truth); the OCC `VersionConflictError` from updatePlayer propagates unchanged (→ 409).
 */
export async function setPlayerVeteransClub(
  tenant: string,
  clubId: string,
  naturalKey: string,
  vet: { id: string; name: string } | null,
  source: VeteransAffiliation['source'],
): Promise<PlayerRegistration> {
  const pre: { value?: PlayerRegistration } = {};
  const updated = await updatePlayer(
    tenant,
    clubId,
    naturalKey,
    {
      veteransClub: vet ? vet.name : undefined,
      veteransClubId: vet ? vet.id : undefined,
    },
    pre,
  );
  const oldVetId = pre.value?.veteransClubId;
  // The pointer moved (or was cleared) — the old club's record no longer describes this player.
  if (oldVetId && oldVetId !== vet?.id) {
    await swallowRecordSync(
      () => deleteVeteransAffiliation(tenant, oldVetId, naturalKey),
      naturalKey,
    );
  }
  if (vet && isActiveRow(updated)) {
    // The player row does not carry its own club name — read it for the record's primaryClubName.
    const primaryClub = await getClub(tenant, clubId).catch(() => null);
    await swallowRecordSync(
      () =>
        putVeteransAffiliation(tenant, {
          naturalKey,
          playerName: playerFullName(updated),
          veteransClubId: vet.id,
          primaryClubId: clubId,
          primaryClubName: primaryClub?.name ?? '',
          createdAt: new Date().toISOString(),
          source,
        }),
      naturalKey,
    );
  } else if (vet && !isActiveRow(updated)) {
    // Row is pending/inactive → invariant forbids a record. A stale one under the NEW club (rare:
    // re-pointing a pending row) is dropped so the invariant holds.
    await swallowRecordSync(
      () => deleteVeteransAffiliation(tenant, vet.id, naturalKey),
      naturalKey,
    );
  }
  return updated;
}

/** A row counts as `active` when its status is 'active' or absent (legacy rows default active). */
export function isActiveRow(row: Pick<PlayerRegistration, 'status'>): boolean {
  return row.status === undefined || row.status === 'active';
}

const playerFullName = (row: Pick<PlayerRegistration, 'firstName' | 'lastName'>): string =>
  `${row.firstName} ${row.lastName}`.trim();

/** Run a best-effort affiliation-record write; a failure warns (the record is an index) and returns. */
const swallowRecordSync = async (fn: () => Promise<unknown>, naturalKey: string): Promise<void> => {
  try {
    await fn();
  } catch (err) {
    console.warn(`veterans-affiliation sync failed for ${naturalKey}`, err);
  }
};

/**
 * Post-commit reconciliation of a player row's VETAFFIL record with the write-on-activation
 * invariant (a record exists ⇔ the row carrying `veteransClubId` is `active`). Shared by every
 * clearance exit that lands or un-lands a row — resolveClearance (all three exit branches),
 * rejectClearance (cases C/D that leave a row active) and reopenClearance (rows pending again) —
 * so the invariant holds identically across the local and prod-transaction branches (the latter
 * untestable under dynalite). Best-effort throughout: the lifecycle write has already committed.
 *
 * `row` is the player row in its POST-commit state (its `clubId` is the new primary club):
 *   - no `veteransClubId`                → nothing to do;
 *   - not active                         → drop the record (invariant: no record for a non-active row);
 *   - `veteransClubId === clubId`        → transferred INTO the veterans club: drop the record AND
 *                                          scrub the two fields off the row (own club ⇒ meaningless);
 *   - active, different club             → (re-)write the record with the row's current primary club.
 */
async function syncVeteransAffiliation(
  tenant: string,
  row: PlayerRegistration | null | undefined,
  opts: { primaryClubName: string; source: VeteransAffiliation['source']; at: string },
): Promise<void> {
  const vetId = row?.veteransClubId;
  if (!row || !vetId) return;
  const nk = row.naturalKey;
  if (!isActiveRow(row)) {
    await swallowRecordSync(() => deleteVeteransAffiliation(tenant, vetId, nk), nk);
    return;
  }
  if (vetId === row.clubId) {
    await swallowRecordSync(async () => {
      await deleteVeteransAffiliation(tenant, vetId, nk);
      // OCC-guarded field scrub (updatePlayer bumps version); tolerate a lost race — best-effort.
      await updatePlayer(tenant, row.clubId, nk, {
        veteransClub: undefined,
        veteransClubId: undefined,
      });
    }, nk);
    return;
  }
  await swallowRecordSync(
    () =>
      putVeteransAffiliation(tenant, {
        naturalKey: nk,
        playerName: playerFullName(row),
        veteransClubId: vetId,
        primaryClubId: row.clubId,
        primaryClubName: opts.primaryClubName,
        createdAt: opts.at,
        source: opts.source,
      }),
    nk,
  );
}

// ── Fixture postponement requests (ADR 0015) ──
//
// A negotiation between the two clubs of a released fixture: the requesting club proposes a new
// date, the sides counter until one accepts, and the route applies the agreed date to the fixture
// through `applySeriesPatch`. Two rows, mirroring veterans requests — a canonical under the
// OPPOSING club (gsi1 for the admin listing) and a mirror under the REQUESTING club (no gsi1).
// Unlike veterans requests, EVERY transition rewrites both rows in ONE transaction conditioned on
// the canonical, so the requesting club's view can never go stale on a partial failure.

/** Raised when the canonical postponement request row cannot be found (→ 404). */
export class PostponementNotFoundError extends Error {
  constructor(message = 'postponement request not found') {
    super(message);
    this.name = 'PostponementNotFoundError';
  }
}

/** Raised when a counter/accept arrives from the side that is NOT awaited (→ 409 not_your_turn). */
export class PostponementTurnError extends Error {
  constructor(message = 'it is not your turn to respond to this postponement') {
    super(message);
    this.name = 'PostponementTurnError';
  }
}

/** Raised when a transition targets a request whose status no longer permits it (→ 409). */
export class PostponementClosedError extends Error {
  constructor(message = 'postponement request is no longer open') {
    super(message);
    this.name = 'PostponementClosedError';
  }
}

/** The canonical (opposing club, gsi1) + mirror (requesting club, no gsi1) put items. */
function postponementItems(tenant: string, r: PostponementRequest) {
  return {
    canonical: {
      ...postponementKey(tenant, r.opposingClubId, r.id),
      ...postponementGsi1(tenant, r.requestedAt),
      ...r,
    },
    mirror: {
      ...outboundPostponementKey(tenant, r.requestingClubId, r.id),
      ...r,
    },
  };
}

/** Terminal postponement rows self-expire 90 days after resolution (epoch seconds). */
function postponementExpiresAt(at: string): number {
  const ms = Date.parse(at);
  const base = Number.isNaN(ms) ? Date.now() : ms;
  return Math.floor(base / 1000) + REQUEST_TTL_DAYS * 24 * 60 * 60;
}

/**
 * Open a postponement request: write the canonical + mirror atomically. The canonical put's
 * attribute_not_exists stops a replayed id from double-writing; the route's own open-request check
 * is the per-fixture duplicate gate. The dynalite (offline/test) path has no TransactWriteItems →
 * sequential fallback, as createVeteransRequest.
 */
export async function createPostponementRequest(
  tenant: string,
  r: PostponementRequest,
): Promise<void> {
  const { canonical, mirror } = postponementItems(tenant, r);
  if (localEndpoint) {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: canonical,
        ConditionExpression: 'attribute_not_exists(sk)',
      }),
    );
    await ddb.send(new PutCommand({ TableName: TABLE, Item: mirror }));
    return;
  }
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: TABLE,
            Item: canonical,
            ConditionExpression: 'attribute_not_exists(sk)',
          },
        },
        { Put: { TableName: TABLE, Item: mirror } },
      ],
    }),
  );
}

/** The canonical request (under the opposing club). */
export async function getPostponement(
  tenant: string,
  opposingClubId: string,
  id: string,
): Promise<PostponementRequest | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: postponementKey(tenant, opposingClubId, id) }),
  );
  return stripKeys<PostponementRequest>(res.Item);
}

/** The mirror request (under the requesting club). */
export async function getOutboundPostponement(
  tenant: string,
  requestingClubId: string,
  id: string,
): Promise<PostponementRequest | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: outboundPostponementKey(tenant, requestingClubId, id),
    }),
  );
  return stripKeys<PostponementRequest>(res.Item);
}

/**
 * A club's postponement requests, both directions, each from its OWN partition: `inbound` are the
 * canonical rows (the club is opposing), `outbound` the mirrors (the club opened them).
 */
export async function listPostponementsForClub(
  tenant: string,
  clubId: string,
): Promise<{ inbound: PostponementRequest[]; outbound: PostponementRequest[] }> {
  const query = (pk: string, skPrefix: string) =>
    queryAll({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    });
  const inboundKey = postponementsListKey(tenant, clubId);
  const outboundKey = outboundPostponementsListKey(tenant, clubId);
  const [inbound, outbound] = await Promise.all([
    query(inboundKey.pk, inboundKey.skPrefix),
    query(outboundKey.pk, outboundKey.skPrefix),
  ]);
  return {
    inbound: inbound.map((i) => stripKeys<PostponementRequest>(i)!),
    outbound: outbound.map((i) => stripKeys<PostponementRequest>(i)!),
  };
}

/** Every postponement request in the tenant (admin console) — one row per request via the gsi1. */
export async function listPostponementsForTenant(tenant: string): Promise<PostponementRequest[]> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': postponementsListGsi1pk(tenant) },
  });
  return items.map((i) => stripKeys<PostponementRequest>(i)!);
}

/**
 * Write a transition: whole-item Put of the canonical (conditioned on its stored `version`, its
 * `status` being one of `fromStatuses`, and — for a turn-based move — its `awaiting` side) plus the
 * mirror, in ONE transaction. Both puts require the row to exist so a request erased mid-flight is
 * never resurrected as a phantom. Dynalite has no TransactWriteItems → the same sequential fallback
 * as create (conditional canonical first, then the mirror). A lost condition → VersionConflictError.
 */
async function writePostponementTransition(
  tenant: string,
  next: PostponementRequest,
  cond: {
    expectedVersion: number;
    fromStatuses: PostponementRequest['status'][];
    awaiting?: string;
  },
): Promise<void> {
  const { canonical, mirror } = postponementItems(tenant, next);
  const values: Record<string, unknown> = { ':v': cond.expectedVersion };
  const statusKeys = cond.fromStatuses.map((s, i) => {
    values[`:s${i}`] = s;
    return `:s${i}`;
  });
  let condition = `attribute_exists(sk) AND version = :v AND #st IN (${statusKeys.join(', ')})`;
  if (cond.awaiting) {
    condition += ' AND awaiting = :aw';
    values[':aw'] = cond.awaiting;
  }
  const canonicalPut = {
    TableName: TABLE,
    Item: canonical,
    ConditionExpression: condition,
    ExpressionAttributeNames: { '#st': 'status' },
    ExpressionAttributeValues: values,
  };
  const mirrorPut = {
    TableName: TABLE,
    Item: mirror,
    ConditionExpression: 'attribute_exists(sk)',
  };
  if (localEndpoint) {
    try {
      await ddb.send(new PutCommand(canonicalPut));
    } catch (err) {
      if (isCcf(err)) throw new VersionConflictError();
      throw err;
    }
    await ddb.send(new PutCommand(mirrorPut));
    return;
  }
  try {
    await ddb.send(
      new TransactWriteCommand({ TransactItems: [{ Put: canonicalPut }, { Put: mirrorPut }] }),
    );
  } catch (err: unknown) {
    const name = (err as { name?: string }).name;
    if (name === 'TransactionCanceledException') {
      const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> })
        .CancellationReasons;
      // The canonical lost its OCC guard → a concurrent transition won. A cancellation for any
      // other reason (throttling, a missing mirror, TransactionConflict) is not a lost race —
      // surface it rather than masking it as a version conflict.
      if (reasons?.[0]?.Code === 'ConditionalCheckFailed') throw new VersionConflictError();
    }
    throw err;
  }
}

/** Read the canonical and check the caller's expected version (when supplied) up front. */
async function loadPostponementForWrite(
  tenant: string,
  opposingClubId: string,
  id: string,
  expectedVersion: number | undefined,
): Promise<PostponementRequest> {
  const current = await getPostponement(tenant, opposingClubId, id);
  if (!current) throw new PostponementNotFoundError();
  if (expectedVersion !== undefined && expectedVersion !== current.version)
    throw new VersionConflictError();
  return current;
}

/**
 * Counter-propose: only the AWAITED side may move, and only while `open`. Appends the proposal and
 * flips `awaiting` to the other side. Conditioned on `status = open AND version AND awaiting`.
 */
export async function counterPostponement(
  tenant: string,
  opposingClubId: string,
  id: string,
  opts: {
    side: 'requesting' | 'opposing';
    proposal: PostponementProposal;
    expectedVersion?: number;
  },
): Promise<PostponementRequest> {
  const current = await loadPostponementForWrite(tenant, opposingClubId, id, opts.expectedVersion);
  if (current.status !== 'open') throw new PostponementClosedError();
  if (current.awaiting !== opts.side) throw new PostponementTurnError();
  const next: PostponementRequest = {
    ...current,
    proposals: [...(current.proposals ?? []), opts.proposal],
    awaiting: opts.side === 'requesting' ? 'opposing' : 'requesting',
    version: current.version + 1,
  };
  await writePostponementTransition(tenant, next, {
    expectedVersion: current.version,
    fromStatuses: ['open'],
    awaiting: opts.side,
  });
  return next;
}

/**
 * Terminal transition (`applied` | `admin-final` | `declined` | `withdrawn`). Conditioned on the
 * stored status being one of `fromStatuses` (default: `open` only — an admin override passes the
 * wider set it may overrule) and the version. Sets `awaiting: none`, the resolution audit and the
 * 90-day TTL. An admin ruling may append its own `proposal` and always resets `acknowledgements`
 * (each new ruling needs fresh acknowledgement from both chairs).
 */
export async function resolvePostponement(
  tenant: string,
  opposingClubId: string,
  id: string,
  opts: {
    status: 'applied' | 'admin-final' | 'declined' | 'withdrawn';
    at: string;
    by: string;
    via: 'portal' | 'admin';
    declineReason?: string;
    proposal?: PostponementProposal;
    fromStatuses?: PostponementRequest['status'][];
    expectedVersion?: number;
  },
): Promise<PostponementRequest> {
  const fromStatuses = opts.fromStatuses ?? ['open'];
  const current = await loadPostponementForWrite(tenant, opposingClubId, id, opts.expectedVersion);
  if (!fromStatuses.includes(current.status)) throw new PostponementClosedError();
  const next: PostponementRequest = {
    ...current,
    ...(opts.proposal ? { proposals: [...(current.proposals ?? []), opts.proposal] } : {}),
    awaiting: 'none',
    status: opts.status,
    resolvedAt: opts.at,
    resolvedBy: opts.by,
    resolvedVia: opts.via,
    ...(opts.declineReason ? { declineReason: opts.declineReason } : {}),
    expiresAt: postponementExpiresAt(opts.at),
    version: current.version + 1,
  };
  if (opts.status === 'admin-final') next.acknowledgements = {};
  await writePostponementTransition(tenant, next, {
    expectedVersion: current.version,
    fromStatuses,
  });
  return next;
}

/**
 * A chair acknowledges an admin-final ruling for their club. Idempotent: a club that already
 * acknowledged gets the current row back unchanged. Conditioned on `status = admin-final` + version.
 */
export async function acknowledgePostponement(
  tenant: string,
  opposingClubId: string,
  id: string,
  opts: { clubId: string; at: string; by: string; expectedVersion?: number },
): Promise<PostponementRequest> {
  const current = await loadPostponementForWrite(tenant, opposingClubId, id, opts.expectedVersion);
  if (current.status !== 'admin-final')
    throw new PostponementClosedError('only an admin ruling can be acknowledged');
  if (current.acknowledgements?.[opts.clubId]) return current;
  const next: PostponementRequest = {
    ...current,
    acknowledgements: {
      ...(current.acknowledgements ?? {}),
      [opts.clubId]: { at: opts.at, byUser: opts.by },
    },
    version: current.version + 1,
  };
  await writePostponementTransition(tenant, next, {
    expectedVersion: current.version,
    fromStatuses: ['admin-final'],
  });
  return next;
}

// ── Player clearances (inter-club transfers) ──

/**
 * Drop the canonical-only {@link RejectSnapshot} from a clearance before it leaves the repo.
 * The snapshot holds the destination's self-asserted contact/ID data (the deleted registration
 * a Reopen restores); the source rep reads its own partition via `GET /clubs/:id/clearances`
 * and must never see it, and no HTTP response should carry it. Applied at the read layer —
 * getClearance / listClearancesForSource / listAllClearances — and again by every route via the
 * public wrapper. `getClearanceRaw` is the ONE reader that keeps it, for reject/reopen/rollback/erase.
 */
export function publicClearance(c: PlayerClearance): PlayerClearance {
  if (!c.rejectSnapshot) return c;
  const { rejectSnapshot, ...rest } = c;
  return rest as PlayerClearance;
}

/** Strip the gsi1 keys AND the canonical-only rejectSnapshot (see {@link publicClearance}). */
export async function getClearance(
  tenant: string,
  fromClubId: string,
  id: string,
): Promise<PlayerClearance | null> {
  const c = stripKeys<PlayerClearance>(
    (
      await ddb.send(
        new GetCommand({ TableName: TABLE, Key: clearanceKey(tenant, fromClubId, id) }),
      )
    ).Item,
  );
  return c && publicClearance(c);
}

/**
 * Read a clearance WITH its rejectSnapshot intact. ONLY reject/reopen/rollback/erase may use
 * this — every caller that returns a clearance to a rep or over HTTP must use {@link getClearance}.
 */
export async function getClearanceRaw(
  tenant: string,
  fromClubId: string,
  id: string,
): Promise<PlayerClearance | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: clearanceKey(tenant, fromClubId, id) }),
  );
  return stripKeys<PlayerClearance>(res.Item);
}

/** Clearances a club must action (it is the source/current club). Snapshot stripped. */
export async function listClearancesForSource(
  tenant: string,
  clubId: string,
): Promise<PlayerClearance[]> {
  const { pk, skPrefix } = clearancesListKey(tenant, clubId);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => publicClearance(stripKeys<PlayerClearance>(i)!));
}

/** Clearances incoming to a club (it is the destination) — read from its own mirror items. */
export async function listInboundForDest(
  tenant: string,
  clubId: string,
): Promise<PlayerClearance[]> {
  const { pk, skPrefix } = inboundClearancesListKey(tenant, clubId);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<PlayerClearance>(i)!);
}

/**
 * Every clearance in the tenant (admin console) — one row per request via the gsi1.
 * queryAll so a season's worth of requests can't silently truncate at the 1MB page.
 */
export async function listAllClearances(tenant: string): Promise<PlayerClearance[]> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': clearancesListGsi1pk(tenant) },
  });
  return items.map((i) => publicClearance(stripKeys<PlayerClearance>(i)!));
}

/** A club's INBOUND mirror of one clearance (it is the destination), or null. */
export async function getInboundClearance(
  tenant: string,
  toClubId: string,
  id: string,
): Promise<PlayerClearance | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: inboundClearanceKey(tenant, toClubId, id) }),
  );
  return stripKeys<PlayerClearance>(res.Item);
}

// ── Clearance certificates ──

/** Thrown when a certificate pointer/registry write loses a race to a concurrent issuer. */
export class CertificateRaceError extends Error {
  constructor() {
    super('certificate already issued for this clearance');
    this.name = 'CertificateRaceError';
  }
}

/**
 * Write a registry item only if none exists for its serial. Returns false when one already did
 * (a concurrent self-heal, or a re-run) — the existing item is never overwritten, so a revoked
 * certificate can't be resurrected as valid.
 */
export async function putCertificateRecord(record: CertificateRecord): Promise<boolean> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...certKey(record.serial), ...record },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

export async function getCertificateBySerial(serial: string): Promise<CertificateRecord | null> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: certKey(serial) }));
  return stripKeys<CertificateRecord>(res.Item);
}

export async function deleteCertificateRecord(serial: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: certKey(serial) }));
}

/**
 * Point a clearance at its certificate. The CANONICAL write is conditional on no pointer yet —
 * that condition is the issuance race gate (a loser gets {@link CertificateRaceError} and must
 * clean up its own PDF + registry item). The mirror follows unconditionally on existence; a
 * vanished mirror is tolerated (the canonical is the source of truth for issuance).
 */
export async function setClearanceCertificate(
  tenant: string,
  c: Pick<PlayerClearance, 'id' | 'fromClubId' | 'toClubId'>,
  meta: CertificateMeta,
): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: clearanceKey(tenant, c.fromClubId, c.id),
        UpdateExpression: 'SET certificateMeta = :m',
        ConditionExpression:
          'attribute_exists(sk) AND attribute_not_exists(certificateMeta) AND #s IN (:a, :o)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':m': meta, ':a': 'approved', ':o': 'admin-override' },
      }),
    );
  } catch (err) {
    if (isCcf(err)) throw new CertificateRaceError();
    throw err;
  }
  await swallowCcf(() =>
    ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: inboundClearanceKey(tenant, c.toClubId, c.id),
        UpdateExpression: 'SET certificateMeta = :m',
        ConditionExpression: 'attribute_exists(sk)',
        ExpressionAttributeValues: { ':m': meta },
      }),
    ),
  );
}

/** Remove the certificate pointer from both clearance rows (player erasure). Idempotent. */
export async function clearClearanceCertificate(
  tenant: string,
  c: Pick<PlayerClearance, 'id' | 'fromClubId' | 'toClubId'>,
): Promise<void> {
  for (const Key of [
    clearanceKey(tenant, c.fromClubId, c.id),
    inboundClearanceKey(tenant, c.toClubId, c.id),
  ]) {
    await swallowCcf(() =>
      ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key,
          UpdateExpression: 'REMOVE certificateMeta',
          ConditionExpression: 'attribute_exists(sk)',
        }),
      ),
    );
  }
}

/**
 * Revoke a certificate: the registry item flips to 'revoked' (conditional on it still being
 * valid — a second revoke returns null) and both clearance rows' pointers get `revokedAt`.
 * Returns the updated record, or null when it was unknown or already revoked.
 */
export async function revokeCertificate(
  serial: string,
  opts: { by: string; reason: string; at: string },
): Promise<CertificateRecord | null> {
  let record: CertificateRecord | null;
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: certKey(serial),
        UpdateExpression: 'SET #s = :r, revokedAt = :at, revokedBy = :by, revokeReason = :why',
        ConditionExpression: 'attribute_exists(pk) AND #s = :v',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':r': 'revoked',
          ':v': 'valid',
          ':at': opts.at,
          ':by': opts.by,
          ':why': opts.reason,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    record = stripKeys<CertificateRecord>(res.Attributes);
  } catch (err) {
    if (isCcf(err)) return null;
    throw err;
  }
  if (!record) return null;
  for (const Key of [
    clearanceKey(record.tenant, record.fromClubId, record.clearanceId),
    inboundClearanceKey(record.tenant, record.toClubId, record.clearanceId),
  ]) {
    await swallowCcf(() =>
      ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key,
          UpdateExpression: 'SET certificateMeta.revokedAt = :at',
          ConditionExpression: 'certificateMeta.serial = :s',
          ExpressionAttributeValues: { ':at': opts.at, ':s': serial },
        }),
      ),
    );
  }
  return record;
}

/**
 * Purge a clearance's certificate: every object under its S3 prefix, the CERT# item, and the
 * pointers on both rows. Used when the player is deleted (the disposal flow's second step).
 */
export async function purgeClearanceCertificate(tenant: string, c: PlayerClearance): Promise<void> {
  const objectKeys = c.certificateMeta?.objectKey ? [c.certificateMeta.objectKey] : [];
  await deleteUploadObjects(objectKeys);
  await deleteUploadPrefixes([clearanceObjectPrefix(tenant, c.fromClubId, c.id)]);
  if (c.certificateMeta?.serial) await deleteCertificateRecord(c.certificateMeta.serial);
  await clearClearanceCertificate(tenant, c);
}

/**
 * The canonical (source) + mirror (destination) put items for a clearance.
 *
 * The MIRROR is stripped of {@link RejectSnapshot}: it lives in the destination partition, which
 * the source rep never reads, and the snapshot holds the destination's own self-asserted
 * contact/ID data (the deleted registration a Reopen restores). Every canonical/mirror write
 * goes through here so that strip can't be bypassed — the canonical keeps the snapshot.
 */
function clearanceItems(tenant: string, c: PlayerClearance) {
  const { rejectSnapshot, ...mirrorBody } = c;
  return {
    canonical: {
      ...clearanceKey(tenant, c.fromClubId, c.id),
      ...clearanceGsi1(tenant, c.requestedAt),
      ...c,
    },
    mirror: {
      ...inboundClearanceKey(tenant, c.toClubId, c.id),
      ...mirrorBody,
    },
  };
}

/**
 * Create a pending clearance: write the canonical (source) + mirror (destination)
 * items and flip the player's status to 'clearance-pending', atomically.
 *
 * The player-status update is the RACE-SAFE dedup guard: `#s <> :pending` makes the
 * write fail if the player already has a pending clearance, so two concurrent creates
 * for the same player can't both succeed (the handler's prior `listClearancesForSource`
 * check is only a friendly fast-path, not the invariant). A failed guard surfaces as
 * {@link DuplicatePendingClearanceError} (→ 409). The canonical put's attribute_not_exists
 * additionally stops a replayed id from double-writing.
 *
 * The dynalite (offline/test) path has no TransactWriteItems → sequential fallback. There
 * the GUARD MUST RUN FIRST so a duplicate aborts before any clearance item is written
 * (otherwise a rejected create would orphan the canonical/mirror pair). Production uses
 * the all-or-nothing transaction, where ordering is irrelevant.
 */
async function createClearanceUnsynced(tenant: string, c: PlayerClearance): Promise<void> {
  const { canonical, mirror } = clearanceItems(tenant, c);
  const playerStatusUpdate = {
    TableName: TABLE,
    Key: playerKey(tenant, c.fromClubId, c.playerNaturalKey),
    UpdateExpression: 'SET #s = :pending ADD version :one',
    ConditionExpression: 'attribute_exists(sk) AND #s <> :pending',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':pending': 'clearance-pending', ':one': 1 },
  };
  try {
    if (localEndpoint) {
      // No ConditionCheck outside a transaction, so a plain existence read substitutes
      // for the destination-club guard (TOCTOU-wide, but this path is offline/test
      // only). It must run FIRST so a rejected create mutates nothing — not even the
      // player's status flip.
      if (!(await getClub(tenant, c.toClubId))) throw new DestinationClubGoneError();
      // Guard FIRST (see doc): a duplicate fails here before any clearance item lands.
      await ddb.send(new UpdateCommand(playerStatusUpdate));
      await ddb.send(
        new PutCommand({
          TableName: TABLE,
          Item: canonical,
          ConditionExpression: 'attribute_not_exists(sk)',
        }),
      );
      await ddb.send(new PutCommand({ TableName: TABLE, Item: mirror }));
      return;
    }
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            // A clearance must never be created INTO a club mid-delete: the orphaned
            // mirror would permanently strand the source player as 'clearance-pending'
            // (this very dedup guard would block any retry). Checking the destination
            // club key here aborts the whole create instead.
            ConditionCheck: {
              TableName: TABLE,
              Key: clubKey(tenant, c.toClubId),
              ConditionExpression: 'attribute_exists(pk)',
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: canonical,
              ConditionExpression: 'attribute_not_exists(sk)',
            },
          },
          { Put: { TableName: TABLE, Item: mirror } },
          { Update: playerStatusUpdate },
        ],
      }),
    );
  } catch (err: unknown) {
    const name = (err as { name?: string }).name;
    if (name === 'TransactionCanceledException') {
      // CancellationReasons line up with TransactItems: index 0 is the destination
      // club's existence check — its failure means the club is mid-delete, not a
      // duplicate request. Any other conditional failure keeps the duplicate mapping.
      const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> })
        .CancellationReasons;
      if (reasons?.[0]?.Code === 'ConditionalCheckFailed') throw new DestinationClubGoneError();
      throw new DuplicatePendingClearanceError();
    }
    if (name === 'ConditionalCheckFailedException') {
      throw new DuplicatePendingClearanceError();
    }
    throw err;
  }
}

/**
 * Public-registration variant of createClearance: the player registered directly with
 * the DESTINATION club while naming a previous club, so the destination row is created
 * up-front (status 'clearance-pending', self-asserted data) in the same atomic write
 * that opens the clearance and flips the SOURCE player to 'clearance-pending'.
 * Approval activates that row in place (resolveClearance's registration-origin branch)
 * instead of copying the source record; rejection deletes it.
 *
 * Guards mirror createClearance: the destination-club existence check (a create INTO a
 * mid-delete club must abort whole), attribute_not_exists on the dest player row (the
 * same (club, naturalKey) dedup plain registration has), and the source status flip as
 * the race-safe duplicate-clearance guard. The dest `playerCount` is bumped once, HERE
 * (same swallowed post-write style as createPlayer) — resolveClearance deliberately
 * skips its increment for registration-origin clearances.
 */
async function createPlayerWithClearanceUnsynced(
  tenant: string,
  player: PlayerRegistration,
  c: PlayerClearance,
): Promise<void> {
  const { canonical, mirror } = clearanceItems(tenant, c);
  const destPlayerPut = {
    TableName: TABLE,
    Item: { ...playerKey(tenant, c.toClubId, player.naturalKey), ...withSyncRefV2Key(player) },
    ConditionExpression: 'attribute_not_exists(sk)',
  };
  const canonicalPut = {
    TableName: TABLE,
    Item: canonical,
    ConditionExpression: 'attribute_not_exists(sk)',
  };
  const sourceStatusUpdate = {
    TableName: TABLE,
    Key: playerKey(tenant, c.fromClubId, c.playerNaturalKey),
    UpdateExpression: 'SET #s = :pending ADD version :one',
    ConditionExpression: 'attribute_exists(sk) AND #s <> :pending',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':pending': 'clearance-pending', ':one': 1 },
  };
  try {
    if (localEndpoint) {
      // Sequential fallback (no TransactWriteItems offline). Mutate nothing on a
      // rejected create: existence pre-reads first (TOCTOU-wide, offline/test only),
      // then the duplicate-clearance guard; a dest-put failure rolls the flip back.
      if (!(await getClub(tenant, c.toClubId))) throw new DestinationClubGoneError();
      if (await getPlayer(tenant, c.toClubId, player.naturalKey)) {
        throw new PlayerExistsAtDestinationError();
      }
      await ddb.send(new UpdateCommand(sourceStatusUpdate));
      try {
        await ddb.send(new PutCommand(destPlayerPut));
      } catch (err: unknown) {
        // Roll the source flip back so a lost dedup race leaves the player untouched.
        await ddb.send(
          new UpdateCommand({
            TableName: TABLE,
            Key: playerKey(tenant, c.fromClubId, c.playerNaturalKey),
            UpdateExpression: 'SET #s = :active',
            ConditionExpression: '#s = :pending',
            ExpressionAttributeNames: { '#s': 'status' },
            ExpressionAttributeValues: { ':active': 'active', ':pending': 'clearance-pending' },
          }),
        );
        if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
          throw new PlayerExistsAtDestinationError();
        }
        throw err;
      }
      await ddb.send(new PutCommand(canonicalPut));
      await ddb.send(new PutCommand({ TableName: TABLE, Item: mirror }));
    } else {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              // Same rationale as createClearance: never create INTO a club mid-delete.
              ConditionCheck: {
                TableName: TABLE,
                Key: clubKey(tenant, c.toClubId),
                ConditionExpression: 'attribute_exists(pk)',
              },
            },
            { Put: destPlayerPut },
            { Put: canonicalPut },
            { Put: { TableName: TABLE, Item: mirror } },
            { Update: sourceStatusUpdate },
          ],
        }),
      );
    }
  } catch (err: unknown) {
    if (err instanceof DestinationClubGoneError || err instanceof PlayerExistsAtDestinationError) {
      throw err;
    }
    const name = (err as { name?: string }).name;
    if (name === 'TransactionCanceledException') {
      // CancellationReasons line up with TransactItems: [0] dest club gone,
      // [1] player already at destination, anything else → duplicate clearance.
      const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> })
        .CancellationReasons;
      if (reasons?.[0]?.Code === 'ConditionalCheckFailed') throw new DestinationClubGoneError();
      if (reasons?.[1]?.Code === 'ConditionalCheckFailed') {
        throw new PlayerExistsAtDestinationError();
      }
      throw new DuplicatePendingClearanceError();
    }
    if (name === 'ConditionalCheckFailedException') {
      throw new DuplicatePendingClearanceError();
    }
    throw err;
  }
  // Mirror of createPlayer's post-insert bump: display-only, recomputable, swallowed
  // when the club vanished mid-flight (a bare ADD would resurrect a phantom club).
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: clubKey(tenant, c.toClubId),
        UpdateExpression: 'ADD playerCount :one',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':one': 1 },
      }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
  }
}

/**
 * Sourceless variant of createPlayerWithClearance: the named previous club has NO player
 * row for this person, so there are NO source-partition operations — no status flip, no
 * playerCount, nothing to condition on. Two shapes reach here:
 *   - an operator-entered DIRECTORY entry (TenantConfig.knownClubs), which has no club
 *     META item either (fromClubDirectory: true);
 *   - a real ON-SYSTEM club whose roster simply never included this player — routine while
 *     a club is still digitising, and the reason a declared transfer must still open a
 *     clearance instead of registering as a fresh player.
 * The canonical clearance lands under clearanceKey(tenant, fromClubId, …) either way, so an
 * on-system source sees it in its portal immediately, and a directory source sees it if the
 * club later signs up under the SAME slug (listClearancesForSource is a plain pk query).
 * Admin listing works via the gsi1 it carries, and tenant erasure sweeps it via the
 * TENANT#<t> prefix.
 *
 * resolveClearance/rejectClearance both branch on the source row's ACTUAL absence rather
 * than on fromClubDirectory, so a clearance opened here resolves correctly whether or not a
 * row for this player appears at the source before it is actioned.
 *
 * Without a source item the race-safe duplicate guard createPlayerWithClearance gets from
 * its source status flip does not exist here: two concurrent registrations of the same
 * person at two different clubs can both succeed (each guarded only by the caller's
 * findPlayerAcrossClubs fast-path). The duplicate ROWS are parity with plain createPlayer's
 * existing concurrent window, but this path leaves MORE than that behind — two independently
 * resolvable pending clearances, since each canonical put is guarded on attribute_not_exists
 * over a fresh randomUUID and so never collides. Resolving both would activate both
 * destinations. The caller's mid-transfer check (createSelfRegistration refuses when the
 * person is clearance-pending anywhere) is what keeps that window to a true race rather than
 * a reachable sequence — do not assume the invariant holds here.
 */
async function createPlayerWithSourcelessClearanceUnsynced(
  tenant: string,
  player: PlayerRegistration,
  c: PlayerClearance,
): Promise<void> {
  const { canonical, mirror } = clearanceItems(tenant, c);
  const destPlayerPut = {
    TableName: TABLE,
    Item: { ...playerKey(tenant, c.toClubId, player.naturalKey), ...withSyncRefV2Key(player) },
    ConditionExpression: 'attribute_not_exists(sk)',
  };
  const canonicalPut = {
    TableName: TABLE,
    Item: canonical,
    ConditionExpression: 'attribute_not_exists(sk)',
  };
  try {
    if (localEndpoint) {
      // Sequential fallback (no TransactWriteItems offline): existence pre-reads first
      // so a rejected create mutates nothing (TOCTOU-wide, offline/test only).
      if (!(await getClub(tenant, c.toClubId))) throw new DestinationClubGoneError();
      if (await getPlayer(tenant, c.toClubId, player.naturalKey)) {
        throw new PlayerExistsAtDestinationError();
      }
      await ddb.send(new PutCommand(destPlayerPut));
      await ddb.send(new PutCommand(canonicalPut));
      await ddb.send(new PutCommand({ TableName: TABLE, Item: mirror }));
    } else {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              // Same rationale as createClearance: never create INTO a club mid-delete.
              ConditionCheck: {
                TableName: TABLE,
                Key: clubKey(tenant, c.toClubId),
                ConditionExpression: 'attribute_exists(pk)',
              },
            },
            { Put: destPlayerPut },
            { Put: canonicalPut },
            { Put: { TableName: TABLE, Item: mirror } },
          ],
        }),
      );
    }
  } catch (err: unknown) {
    if (err instanceof DestinationClubGoneError || err instanceof PlayerExistsAtDestinationError) {
      throw err;
    }
    const name = (err as { name?: string }).name;
    if (name === 'TransactionCanceledException') {
      // CancellationReasons line up with TransactItems: [0] dest club gone,
      // [1] player already at destination, [2] replayed clearance id.
      const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> })
        .CancellationReasons;
      if (reasons?.[0]?.Code === 'ConditionalCheckFailed') throw new DestinationClubGoneError();
      if (reasons?.[1]?.Code === 'ConditionalCheckFailed') {
        throw new PlayerExistsAtDestinationError();
      }
      throw new DuplicatePendingClearanceError();
    }
    if (name === 'ConditionalCheckFailedException') {
      throw new PlayerExistsAtDestinationError();
    }
    throw err;
  }
  // Mirror of createPlayer's post-insert bump: display-only, recomputable, swallowed
  // when the club vanished mid-flight. Deliberately NO source-club count — there is
  // no club item to count against (a bare ADD would mint a phantom one).
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: clubKey(tenant, c.toClubId),
        UpdateExpression: 'ADD playerCount :one',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':one': 1 },
      }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
  }
}

/**
 * Record a registration that arrived OUTSIDE every transfer window: the clearance is created
 * already rejected (`rejectedBy: 'system:transfer-window'`, outcome 'not-registered'), with the
 * would-be destination row kept ONLY on the canonical's snapshot (`{case:'window-closed',
 * pendingPlayer}`) for a later Reopen.
 *
 * Writes ONLY the canonical + mirror clearance items — no player rows, no status flips, no
 * playerCount changes. That is the whole point: create-then-reject would run rejectClearance,
 * whose case D (off-system source) leaves the player ACTIVE at the destination, admitting every
 * player who names a directory club. Because no player row exists, the duplicate-pending guards
 * (which key on player rows) never see this record, so re-registering once a window opens is
 * unblocked by construction.
 *
 * Historical rows only: no production writer since registration while closed became a plain
 * 409 (ADR 0017, revised 2026-10-23). Kept so tests and the erasure suite can seed such rows.
 *
 * Guards: the destination-club existence check (never write a mirror into a club mid-delete)
 * and attribute_not_exists on the canonical (a replayed id never double-writes). The dynalite
 * path has no TransactWriteItems → existence pre-read, canonical first, then the mirror.
 */
export async function createAutoRejectedClearance(
  tenant: string,
  player: PlayerRegistration,
  c: PlayerClearance,
): Promise<PlayerClearance> {
  const rejected: PlayerClearance = {
    ...c,
    rejectSnapshot: { case: 'window-closed', pendingPlayer: player },
  };
  const { canonical, mirror } = clearanceItems(tenant, rejected);
  const canonicalPut = {
    TableName: TABLE,
    Item: canonical,
    ConditionExpression: 'attribute_not_exists(sk)',
  };
  try {
    if (localEndpoint) {
      if (!(await getClub(tenant, c.toClubId))) throw new DestinationClubGoneError();
      await ddb.send(new PutCommand(canonicalPut));
      await ddb.send(new PutCommand({ TableName: TABLE, Item: mirror }));
    } else {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              // Same rationale as createClearance: never create INTO a club mid-delete.
              ConditionCheck: {
                TableName: TABLE,
                Key: clubKey(tenant, c.toClubId),
                ConditionExpression: 'attribute_exists(pk)',
              },
            },
            { Put: canonicalPut },
            { Put: { TableName: TABLE, Item: mirror } },
          ],
        }),
      );
    }
  } catch (err: unknown) {
    if (err instanceof DestinationClubGoneError) throw err;
    const name = (err as { name?: string }).name;
    if (name === 'TransactionCanceledException') {
      const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> })
        .CancellationReasons;
      if (reasons?.[0]?.Code === 'ConditionalCheckFailed') throw new DestinationClubGoneError();
      throw new DuplicatePendingClearanceError();
    }
    if (name === 'ConditionalCheckFailedException') throw new DuplicatePendingClearanceError();
    throw err;
  }
  return publicClearance(rejected);
}

/**
 * Toggle the source club's fees/misconduct confirmations on a still-pending clearance.
 * Version-guarded (OCC); touches only the canonical item — the mirror tracks `status`,
 * which doesn't change until approval. A lost race throws VersionConflictError (→ 409).
 */
export async function updateClearanceFlags(
  tenant: string,
  fromClubId: string,
  id: string,
  patch: { feesCleared?: boolean; misconductCleared?: boolean; expectedVersion?: number },
): Promise<PlayerClearance> {
  const current = await getClearance(tenant, fromClubId, id);
  if (!current) throw new Error('clearance not found');
  const expectedVersion = patch.expectedVersion ?? current.version ?? 0;
  const next: PlayerClearance = {
    ...current,
    feesCleared: patch.feesCleared ?? current.feesCleared,
    misconductCleared: patch.misconductCleared ?? current.misconductCleared,
    version: expectedVersion + 1,
  };
  // Build the canonical through clearanceItems (single write path — see clearanceItems);
  // a pending clearance carries no snapshot, so this is identical to the old inline item.
  const { canonical } = clearanceItems(tenant, next);
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: canonical,
        ConditionExpression: 'version = :v',
        ExpressionAttributeValues: { ':v': expectedVersion },
      }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new VersionConflictError();
    }
    throw err;
  }
  return next;
}

/**
 * Correct the denormalised `playerName` on a clearance. Exists for the fix-player-name ops CLI:
 * a name correction on the player row must also reach this copy. A close clone of
 * {@link updateClearanceFlags} — version-guarded (OCC), canonical item only, written through
 * clearanceItems. Reads RAW so a rejected clearance's rejectSnapshot survives the full rewrite.
 * A lost race throws VersionConflictError.
 */
export async function updateClearancePlayerName(
  tenant: string,
  fromClubId: string,
  id: string,
  playerName: string,
): Promise<PlayerClearance> {
  const current = await getClearanceRaw(tenant, fromClubId, id);
  if (!current) throw new Error('clearance not found');
  const expectedVersion = current.version ?? 0;
  const next: PlayerClearance = { ...current, playerName, version: expectedVersion + 1 };
  const { canonical } = clearanceItems(tenant, next);
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: canonical,
        ConditionExpression: 'version = :v',
        ExpressionAttributeValues: { ':v': expectedVersion },
      }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new VersionConflictError();
    }
    throw err;
  }
  return publicClearance(next);
}

/** Raised when a clearance move can't run because the player already exists at the destination. */
export class PlayerExistsAtDestinationError extends Error {
  constructor() {
    super('player already registered at destination club');
    this.name = 'PlayerExistsAtDestinationError';
  }
}

/** Raised when a clearance create races another for the same player (already pending). */
export class DuplicatePendingClearanceError extends Error {
  constructor() {
    super('a clearance request for this player is already pending');
    this.name = 'DuplicatePendingClearanceError';
  }
}

/**
 * Raised when a clearance write's DESTINATION club no longer exists (deleted
 * mid-flight). Failing the WHOLE write is the correct behavior: a mirror or moved
 * player landing in a deleted partition would be orphaned residue, and a pending
 * mirror in particular would permanently strand the source player as
 * 'clearance-pending' (createClearance's dedup guard blocks any retry). Handlers
 * map this to HTTP 409.
 */
export class DestinationClubGoneError extends Error {
  constructor(message = 'destination club no longer exists') {
    super(message);
    this.name = 'DestinationClubGoneError';
  }
}

/**
 * Raised when a reject/reopen count write fails because the SOURCE club no longer exists (deleted
 * mid-flight). The reject/reopen source-count guard (`attribute_exists(pk)`) fails the whole
 * atomic write rather than move a player into or out of a partition that is gone. Distinct from
 * {@link DestinationClubGoneError} so the message names the right club; handlers map both to 409.
 */
export class SourceClubGoneError extends Error {
  constructor(message = 'source club no longer exists') {
    super(message);
    this.name = 'SourceClubGoneError';
  }
}

/**
 * Raised when a clearance reassign can't write its placeholder because the player
 * already has a row at the target source club. Handlers map this to HTTP 409 — the
 * admin should use the normal club flow (or override) instead.
 */
export class PlayerExistsAtSourceError extends Error {
  constructor() {
    super('player already has a record at that club');
    this.name = 'PlayerExistsAtSourceError';
  }
}

/**
 * Raised when a Reopen can't run because the rows are no longer in their post-reject state
 * (the player was moved/removed/re-registered since the reject) or the clearance was rejected
 * before Reopen was supported (no snapshot — a legacy reject). Carries a human message.
 * Handlers map this to HTTP 409.
 */
export class ClearanceReopenBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClearanceReopenBlockedError';
  }
}

/**
 * Re-home a player row under a different club with a new status, bumping its version and
 * scrubbing any stale LEGACY clearance-rejected flag (a pre-existing row may still carry it and
 * must not drag it onto the new club). Shared by the clearance MOVE (resolveClearance) and by
 * reject/reopen when a registration row is relocated between clubs. `clearLastClub` drops the
 * previous-club name — used for a case-C reject, where the row now LIVES at the club it named as
 * its previous one (reopen restores lastClub explicitly).
 */
function rekeyPlayer(
  row: PlayerRegistration,
  clubId: string,
  status: PlayerStatus,
  opts: { clearLastClub?: boolean } = {},
): PlayerRegistration {
  return {
    ...row,
    clubId,
    status,
    clearanceRejectedAt: undefined,
    clearanceRejectedReason: undefined,
    ...(opts.clearLastClub ? { lastClub: undefined } : {}),
    version: (row.version ?? 0) + 1,
  };
}

/**
 * Re-put a canonical clearance exactly as it was (gsi1 + any snapshot included). The local
 * (dynalite) unwind used when a later sequential write in a multi-step clearance mutation fails
 * and the already-written canonical must be rolled back to its prior value.
 */
function restoreCanonical(tenant: string, c: PlayerClearance): Promise<unknown> {
  return ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...clearanceKey(tenant, c.fromClubId, c.id),
        ...clearanceGsi1(tenant, c.requestedAt),
        ...c,
      },
    }),
  );
}

/** The reject case as the console labels it, derived server-side from the same detection the reject uses. */
export type PredictedRejectCase = 'A' | 'B' | 'B-placeholder' | 'B-active' | 'C' | 'D';

/** The player-row fields case detection needs — a projection every source row can satisfy. */
export type RejectSourceProbe = Pick<
  PlayerRegistration,
  'status' | 'placeholder' | 'idDocMeta' | 'cell' | 'email' | 'registeredVia'
>;

/**
 * A stub source row carries no real registration behind it: the explicit `placeholder` marker
 * (backfill / reassign from now on) OR the legacy heuristic — no ID document, no contact
 * details, no capture path. Status is checked by the caller, not here.
 */
export function isPlaceholder(row: RejectSourceProbe): boolean {
  return (
    row.placeholder === true || (!row.idDocMeta && !row.cell && !row.email && !row.registeredVia)
  );
}

/** The outcome of {@link detectRejectCase}: the console label + the internal case for the reject. */
export interface RejectDetection {
  /** The case the console shows; `null` ⇒ the reject would VersionConflict (dest no longer pending). */
  predicted: PredictedRejectCase | null;
  case?: RejectCase;
  sourceReactivated?: boolean;
}

/**
 * Decide, from the LIVE row state, what a reject would do — the ONE detection both the reject
 * itself and the console's `predictedRejectCase` run through. Branches on ACTUAL rows, never on
 * `fromClubDirectory`, because a club may have signed up under a directory slug and rostered the
 * player since the clearance opened.
 *
 *   origin !== 'registration'                              → A (source row → active)
 *   dest no longer pending                                 → predicted null (reject VersionConflicts)
 *   source pending AND placeholder                         → B″ (real registration replaces the stub)
 *   source pending                                         → B  (dest deleted, source reactivated)
 *   source present, any other status                       → B′ (dest deleted, source left as-is)
 *   source absent, source club exists                      → C  (registration moved to the source club)
 *   source absent, no source club                          → D  (player stays at the destination)
 */
export function detectRejectCase(args: {
  origin: PlayerClearance['origin'];
  destPending: boolean;
  sourceRow: RejectSourceProbe | null;
  sourceClubExists: boolean;
}): RejectDetection {
  if (args.origin !== 'registration') return { predicted: 'A', case: 'request' };
  if (!args.destPending) return { predicted: null };
  const src = args.sourceRow;
  if (src?.status === 'clearance-pending' && isPlaceholder(src)) {
    return { predicted: 'B-placeholder', case: 'moved-over-placeholder' };
  }
  if (src?.status === 'clearance-pending') {
    return { predicted: 'B', case: 'dest-deleted', sourceReactivated: true };
  }
  if (src) return { predicted: 'B-active', case: 'dest-deleted', sourceReactivated: false };
  if (args.sourceClubExists) return { predicted: 'C', case: 'moved-to-source' };
  return { predicted: 'D', case: 'dest-activated' };
}

/** Map a reject case to its public {@link RejectOutcome}. */
function outcomeForCase(rc: RejectCase): RejectOutcome {
  switch (rc) {
    case 'request':
    case 'dest-deleted':
      return 'source-reactivated';
    case 'moved-over-placeholder':
    case 'moved-to-source':
      return 'moved-to-source';
    case 'dest-activated':
      return 'stays-at-destination';
    case 'window-closed':
      return 'not-registered';
  }
}

/**
 * ID-doc object keys retained on a REJECTED clearance's snapshot (POPIA). Reject purges nothing
 * (the snapshot must keep the objects so Reopen can restore the destination row byte-equal), so
 * a rejected-and-never-reopened clearance holds the destination registration's ID document(s) on
 * its canonical indefinitely. The objects live under the DESTINATION club's S3 prefix but are
 * reachable only via the canonical (the mirror is snapshot-stripped), so erasure paths must
 * read the canonical (getClearanceRaw) and collect these — an erase that walks only mirrors
 * would leak them.
 */
export function clearanceDocObjectKeys(c: PlayerClearance): string[] {
  const d = c.rejectSnapshot?.destRow;
  // A window-closed auto-reject never wrote a player row: its snapshot's pendingPlayer is the
  // ONLY pointer to the registrant's uploaded ID document.
  const p = c.rejectSnapshot?.pendingPlayer;
  return [
    d?.idDocMeta?.objectKey,
    d?.previousIdDocMeta?.objectKey,
    p?.idDocMeta?.objectKey,
    p?.previousIdDocMeta?.objectKey,
    c.certificateMeta?.objectKey,
  ].filter((k): k is string => !!k);
}

/**
 * Whether a clearance's CANONICAL can hold erasable artifacts: a rejected one's snapshot
 * (destination ID docs), a resolved one's certificate PDF (full PII). Erasure paths read the
 * raw canonical for these and collect {@link clearanceDocObjectKeys}.
 */
export const clearanceHoldsArtifacts = (c: Pick<PlayerClearance, 'status'>): boolean =>
  c.status === 'rejected' || c.status === 'approved' || c.status === 'admin-override';

/**
 * Erasure bookkeeping for one clearance row (canonical or mirror): its CERT# registry item
 * (global, so it must be deleted by serial — verify must 404 afterwards) and, for a resolved
 * clearance, its whole S3 prefix (catches a PDF orphaned before its pointer landed).
 */
function collectCertificateArtifacts(
  tenant: string,
  c: PlayerClearance,
  keys: Array<{ pk: string; sk: string }>,
  prefixes: string[],
): void {
  if (c.certificateMeta?.serial) keys.push(certKey(c.certificateMeta.serial));
  if (c.status === 'approved' || c.status === 'admin-override') {
    prefixes.push(clearanceObjectPrefix(tenant, c.fromClubId, c.id));
  }
}

/** Dedupe a key list (a canonical and its mirror both name the same CERT# item). */
const uniqueKeys = (keys: Array<{ pk: string; sk: string }>) => [
  ...new Map(keys.map((k) => [`${k.pk}\u0000${k.sk}`, k])).values(),
];

/**
 * Resolve a clearance (club approval or admin override) and MOVE the player from the
 * source club to the destination, atomically:
 *   put player at destination (guarded attribute_not_exists) · delete player at source ·
 *   playerCount -1 source / +1 destination · canonical clearance status · mirror status.
 *
 * The destination put guard rejects the whole move when the player already has a
 * registration there (a returning player), surfaced as PlayerExistsAtDestinationError
 * (→ 409) — the clearance stays pending rather than half-applying. The canonical
 * clearance is version-guarded so a double approve/override can't run twice.
 *
 * REGISTRATION-ORIGIN clearances (origin: 'registration') invert the data flow: the
 * destination row already exists (created pending by the public registration, with the
 * player's own fresh data as source of truth), so instead of copying the source record
 * this branch ACTIVATES the destination row in place and skips the dest playerCount
 * increment (counted at registration). The source club's vetted ID doc is carried onto
 * the activated row as `previousIdDocMeta` — deliberately NOT purged from S3, since the
 * destination data is self-asserted and the source doc is the only surviving evidence
 * of the original identity if the transfer is later disputed.
 *
 * dynalite (offline/test) has no TransactWriteItems → sequential fallback in the same
 * order, with the same destination guard. Production uses the transaction.
 */
async function resolveClearanceUnsynced(
  tenant: string,
  fromClubId: string,
  id: string,
  opts: {
    mode: 'club' | 'admin';
    at: string;
    by?: string;
    reason?: string;
    /** Admin override only: the admin opted out of a transfer certificate (disposal). */
    certificateDeclined?: boolean;
    expectedVersion?: number;
  },
): Promise<PlayerClearance> {
  const current = await getClearance(tenant, fromClubId, id);
  if (!current) throw new Error('clearance not found');
  const player = await getPlayer(tenant, fromClubId, current.playerNaturalKey);
  // A registration-origin clearance may legitimately have NO source row: directory
  // (off-system) sources never had one. Branch on the row's ACTUAL absence — never on
  // fromClubDirectory — because a club can later sign up under the directory entry's
  // slug and roster the player; skipping the source delete then would leave the player
  // active at two clubs. Row absent ⇒ its count was never incremented either, so
  // skipping sourceCount stays balanced. For request-origin clearances a missing source
  // row is still corruption.
  const sourceRowMissing = player === null;
  if (sourceRowMissing && current.origin !== 'registration') {
    throw new Error('player not found for clearance');
  }

  const expectedVersion = opts.expectedVersion ?? current.version ?? 0;
  const status: PlayerClearance['status'] = opts.mode === 'admin' ? 'admin-override' : 'approved';
  const next: PlayerClearance = {
    ...current,
    status,
    feesCleared: opts.mode === 'admin' ? current.feesCleared : true,
    misconductCleared: opts.mode === 'admin' ? current.misconductCleared : true,
    clubApprovedAt: opts.mode === 'club' ? opts.at : (current.clubApprovedAt ?? null),
    // ECTA: who approved, alongside when. Club mode only — an override's actor is overriddenBy.
    clubApprovedBy: opts.mode === 'club' ? opts.by : current.clubApprovedBy,
    adminOverrideAt: opts.mode === 'admin' ? opts.at : (current.adminOverrideAt ?? null),
    // Why, and who. Set on an ADMIN override only — a club approval's record is its tick-boxes,
    // so passing mode 'club' also scrubs any value that somehow reached here. Both ride the
    // canonical AND the mirror (clearanceItems spreads the whole object), so both clubs see
    // them: deliberate, and the same audience rejectReason/rejectedBy already have. It matters
    // most when override is being used to DISPOSE of a clearance that should never have existed
    // — the resolved record would otherwise read as a genuine approved transfer, and in a
    // dispute who signed off is as load-bearing as why.
    overrideReason: opts.mode === 'admin' ? opts.reason : undefined,
    overriddenBy: opts.mode === 'admin' ? opts.by : undefined,
    certificateDeclined: opts.mode === 'admin' && opts.certificateDeclined ? true : undefined,
    version: expectedVersion + 1,
  };

  const isRegistrationOrigin = current.origin === 'registration';

  // Only the request-origin path copies the source record to the destination, and that
  // path has already thrown on a missing row — the assertion never fires there. rekeyPlayer
  // re-homes the row (active at the destination), bumps its version and scrubs any stale
  // legacy clearance-rejected flag (removeUndefinedValues drops the cleared fields).
  const movedPlayer: PlayerRegistration | null =
    player && rekeyPlayer(player, current.toClubId, 'active');
  const { canonical, mirror } = clearanceItems(tenant, next);

  // Registration-origin: activate the pre-created destination row in place. The
  // status condition doubles as the race guard — a row that is no longer pending
  // (resolved/rejected concurrently) cancels the whole resolve.
  const carriedDoc = player?.idDocMeta;
  const destActivate = {
    TableName: TABLE,
    Key: playerKey(tenant, current.toClubId, current.playerNaturalKey),
    // REMOVE also scrubs any clearance-rejected flag (a no-op on a normal pending row) so a
    // player who was rejected and later cleared doesn't keep a stale warning.
    UpdateExpression: carriedDoc
      ? 'SET #s = :active, previousIdDocMeta = :doc ADD version :one REMOVE clearanceRejectedAt, clearanceRejectedReason'
      : 'SET #s = :active ADD version :one REMOVE clearanceRejectedAt, clearanceRejectedReason',
    ConditionExpression: 'attribute_exists(sk) AND #s = :pending',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: {
      ':active': 'active',
      ':pending': 'clearance-pending',
      ':one': 1,
      ...(carriedDoc ? { ':doc': carriedDoc } : {}),
    },
  };

  const destPut = {
    TableName: TABLE,
    Item: {
      ...playerKey(tenant, current.toClubId, current.playerNaturalKey),
      ...(movedPlayer ? withSyncRefV2Key(movedPlayer) : movedPlayer),
    },
    ConditionExpression: 'attribute_not_exists(sk)',
  };
  const sourceDelete = {
    TableName: TABLE,
    Key: playerKey(tenant, fromClubId, current.playerNaturalKey),
  };
  const sourceCount = {
    TableName: TABLE,
    Key: clubKey(tenant, fromClubId),
    UpdateExpression: 'ADD playerCount :neg',
    ExpressionAttributeValues: { ':neg': -1 },
  };
  const destCount = {
    TableName: TABLE,
    Key: clubKey(tenant, current.toClubId),
    UpdateExpression: 'ADD playerCount :one',
    // A bare ADD UPSERTS, so a transfer racing an admin club delete would resurrect a
    // phantom destination club item. Inside the transaction this condition doubles as
    // the destination-existence guard: a club deleted mid-move cancels the WHOLE move
    // (correct — the player must not land in a deleted partition). A separate
    // ConditionCheck can't carry this (one operation per item per transaction).
    ConditionExpression: 'attribute_exists(pk)',
    ExpressionAttributeValues: { ':one': 1 },
  };
  const canonicalPut = {
    TableName: TABLE,
    Item: canonical,
    ConditionExpression: 'version = :v',
    ExpressionAttributeValues: { ':v': expectedVersion },
  };
  const mirrorPut = { TableName: TABLE, Item: mirror };

  // Shared post-commit exit for ALL branches below (the review's "hook in code shared by all
  // three exit branches"): the player always ends active at the destination on a resolve, so
  // reconcile its veterans affiliation there. Registration-origin resolve read only the SOURCE
  // row above, so re-read the DEST row here to learn its veteransClubId. Best-effort inside the
  // helper — the transfer has already committed.
  const finish = async (): Promise<PlayerClearance> => {
    // Whole tail is best-effort: the transfer has already committed, so a transient read failure
    // here must not 500 the operation (a client retry would then hit VersionConflictError). The
    // inner sync/delete helpers swallow their own write failures; this guards the getPlayer reads.
    try {
      const activatedRow = await getPlayer(tenant, current.toClubId, current.playerNaturalKey);
      // Old-pointer cleanup (mirrors setPlayerVeteransClub): a registration-origin resolve deletes
      // the pre-read SOURCE row, so if that row carried a veteransClubId the activated destination
      // row does not (a different declaration, or none), its (oldVetId, naturalKey) record would be
      // orphaned forever. Drop it whenever it differs from the destination's pointer — a safe no-op
      // when unchanged (sk is the naturalKey, the club id is the partition), so this covers every
      // resolve branch, not just registration-origin.
      const oldVetId = player?.veteransClubId;
      if (oldVetId && oldVetId !== activatedRow?.veteransClubId) {
        await swallowRecordSync(
          () => deleteVeteransAffiliation(tenant, oldVetId, current.playerNaturalKey),
          current.playerNaturalKey,
        );
      }
      await syncVeteransAffiliation(tenant, activatedRow, {
        primaryClubName: current.toClubName,
        source: isRegistrationOrigin ? 'registration' : 'admin',
        at: opts.at,
      });
    } catch (err) {
      console.warn(`veterans-affiliation sync failed for ${current.playerNaturalKey}`, err);
    }
    return next;
  };

  if (localEndpoint && isRegistrationOrigin) {
    // Offline registration-origin: the canonical's version guard is the race
    // protection, so it runs FIRST — a lost race throws with nothing mutated.
    try {
      await ddb.send(new PutCommand(canonicalPut));
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new VersionConflictError();
      }
      throw err;
    }
    try {
      await ddb.send(new UpdateCommand(destActivate));
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
        // Dest row vanished / no longer pending: restore the canonical so the
        // clearance doesn't read as approved without the player ever activating.
        await restoreCanonical(tenant, current);
        throw new VersionConflictError();
      }
      throw err;
    }
    if (!sourceRowMissing) {
      await ddb.send(new DeleteCommand(sourceDelete));
      await ddb.send(new UpdateCommand(sourceCount));
    }
    await ddb.send(new PutCommand(mirrorPut));
    return finish();
  }

  if (localEndpoint) {
    // Offline: enforce the destination collision guard FIRST so a returning player
    // aborts before anything is mutated, then apply the rest sequentially.
    try {
      await ddb.send(new PutCommand(destPut));
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new PlayerExistsAtDestinationError();
      }
      throw err;
    }
    try {
      await ddb.send(new PutCommand(canonicalPut));
    } catch (err: unknown) {
      // Roll back the dest put so a lost OCC race doesn't leave the player in both clubs.
      await ddb.send(
        new DeleteCommand({
          TableName: TABLE,
          Key: playerKey(tenant, current.toClubId, current.playerNaturalKey),
        }),
      );
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new VersionConflictError();
      }
      throw err;
    }
    await ddb.send(new DeleteCommand(sourceDelete));
    await ddb.send(new UpdateCommand(sourceCount));
    // Offline the conditioned bump runs AFTER the move already landed, so a deleted
    // destination can only be swallowed here (the count is display-only); production's
    // transaction aborts the whole move instead.
    try {
      await ddb.send(new UpdateCommand(destCount));
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    }
    await ddb.send(new PutCommand(mirrorPut));
    return finish();
  }

  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: isRegistrationOrigin
          ? [
              // Activate the pre-created dest row in place; the dest count was bumped
              // at registration, so no destCount here (double-increment otherwise).
              // No source row (directory-sourced clearance) ⇒ no source delete and no
              // sourceCount — that bare ADD would upsert a phantom club item for the
              // off-system source.
              { Update: destActivate },
              ...(sourceRowMissing ? [] : [{ Delete: sourceDelete }, { Update: sourceCount }]),
              { Put: canonicalPut },
              { Put: mirrorPut },
            ]
          : [
              { Put: destPut },
              { Delete: sourceDelete },
              { Update: sourceCount },
              { Update: destCount },
              { Put: canonicalPut },
              { Put: mirrorPut },
            ],
      }),
    );
  } catch (err: unknown) {
    const name = (err as { name?: string }).name;
    if (name === 'ConditionalCheckFailedException' || name === 'TransactionCanceledException') {
      if (isRegistrationOrigin) {
        // Only two conditions exist in this branch: the canonical version guard and
        // the dest row's still-pending guard. Both mean "someone resolved/rejected
        // this first" — a refetch tells the caller the outcome. (A dest player being
        // present is the EXPECTED state here, so the collision re-read below would
        // misdiagnose; skip it.)
        throw new VersionConflictError();
      }
      // Either the destination guard (player already there) or the version guard (raced)
      // failed. Best-effort disambiguation by re-reading the destination: a present player
      // is reported as a collision. Note this can't perfectly distinguish a genuine version
      // race that a CONCURRENT successful resolve just won (which also lands the player at
      // the destination) — that edge is mislabelled as a collision. Both map to HTTP 409, so
      // only the message differs; the caller is told to refetch either way.
      const atDest = await getPlayer(tenant, current.toClubId, current.playerNaturalKey);
      if (atDest) throw new PlayerExistsAtDestinationError();
      // Third possibility since destCount gained its existence condition: the
      // destination club was deleted mid-move and the transaction (correctly)
      // refused to land the player in its partition.
      if (!(await getClub(tenant, current.toClubId))) throw new DestinationClubGoneError();
      throw new VersionConflictError();
    }
    throw err;
  }
  return finish();
}

/**
 * Reject a pending clearance (union admin, on the clubs' behalf): the move to the new club is
 * CANCELLED and the player ends up active at the SOURCE club — regardless of how the clearance
 * was created. Reversible: the reject stores a {@link RejectSnapshot} on the CANONICAL that
 * {@link reopenClearance} restores from, and it PURGES NOTHING (the snapshot needs the objects).
 * No new code writes the legacy 'clearance-rejected' player status.
 *
 * Which of six shapes applies is decided by {@link detectRejectCase} from the LIVE rows (never
 * from fromClubDirectory — a club may have claimed a directory slug and rostered the player
 * since). The reject then writes the canonical + mirror ('rejected', outcome + snapshot on the
 * canonical only) plus the case's player/count writes atomically:
 *
 *   A  request               — rep-initiated (no dest row): source row clearance-pending → active.
 *   B  dest-deleted           — source holds the player's real pending row: dest row DELETED,
 *                               source reactivated, dest count −1.
 *   B′ dest-deleted           — source already holds an ACTIVE row: dest DELETED, source
 *                               untouched, dest count −1.
 *   B″ moved-over-placeholder — source holds only a placeholder: the real registration REPLACES
 *                               it at the source (active), dest deleted, dest count −1 (the
 *                               placeholder was already counted, so no source count change).
 *   C  moved-to-source        — source club exists but holds no row: the registration is MOVED
 *                               to the source club (active, ID doc included, lastClub cleared),
 *                               dest deleted, source count +1 / dest count −1.
 *   D  dest-activated         — source is an off-system directory entry: the player STAYS at the
 *                               destination, active in place. A ConditionCheck that the source
 *                               key is ABSENT stops D applying after a club claimed the slug and
 *                               rostered the player (refetch then takes B′).
 *
 * The canonical's version guard is the OCC race protection (double reject / reject racing an
 * approve → VersionConflictError → 409 refetch). A dest row no longer clearance-pending →
 * VersionConflictError. A count's attribute_exists(pk) failing → DestinationClubGoneError.
 *
 * dynalite (offline/test) sequential fallback runs the SAME named ops in a local-safe order:
 * canonical FIRST (its version guard is the race gate; a lost race mutates nothing), then the
 * player writes (a conditional failure UNWINDS the prior writes — restoreCanonical, plus
 * re-putting a deleted row or deleting a written one CONDITIONED ON THE VERSION JUST WRITTEN so a
 * racing writer is never clobbered — then throws), then the display-only counts (conditional
 * failures swallowed), then the mirror LAST (so a bailed row write leaves the dest partition
 * reading pending). The transactional branch is untested by the harness (dynalite has no
 * TransactWriteItems); its item arrays are single-sourced with the local ops so they can't drift.
 */
async function rejectClearanceUnsynced(
  tenant: string,
  fromClubId: string,
  id: string,
  opts: { at: string; by: string; reason?: string; expectedVersion?: number },
): Promise<PlayerClearance> {
  const current = await getClearanceRaw(tenant, fromClubId, id);
  if (!current) throw new Error('clearance not found');
  const isRegistrationOrigin = current.origin === 'registration';

  // Pre-reads (always, not local-only) — detection branches on ACTUAL row state, not on flags.
  // All three are needed ONLY for a registration-origin clearance: detectRejectCase short-circuits
  // a request-origin one to case A (source row → active) without consulting sourceRow/sourceClub,
  // so reading them there would be two wasted round-trips.
  const sourceRow = isRegistrationOrigin
    ? await getPlayer(tenant, fromClubId, current.playerNaturalKey)
    : null;
  const destRow = isRegistrationOrigin
    ? await getPlayer(tenant, current.toClubId, current.playerNaturalKey)
    : null;
  const sourceClub = isRegistrationOrigin ? await getClub(tenant, fromClubId) : null;

  const detection = detectRejectCase({
    origin: current.origin,
    destPending: !!destRow && destRow.status === 'clearance-pending',
    sourceRow,
    sourceClubExists: !!sourceClub,
  });
  const rc = detection.case;
  // Registration-origin dest row no longer pending (resolved/rejected/vanished) → refetch.
  if (!rc) throw new VersionConflictError();

  const expectedVersion = opts.expectedVersion ?? current.version ?? 0;
  let rejectSnapshot: RejectSnapshot;
  switch (rc) {
    case 'dest-deleted':
      // B / B′ — keep the deleted destination registration so reopen restores it byte-equal.
      rejectSnapshot = {
        case: rc,
        destRow: destRow!,
        sourceReactivated: detection.sourceReactivated,
      };
      break;
    case 'moved-over-placeholder':
      // B″ — keep the placeholder the real registration replaced; reopen puts it back.
      rejectSnapshot = { case: rc, placeholderRow: sourceRow! };
      break;
    case 'request':
    case 'moved-to-source':
    case 'dest-activated':
      // Reopen moves the LIVE row, no row snapshot.
      rejectSnapshot = { case: rc };
      break;
    case 'window-closed':
      // Creation-time only (createAutoRejectedClearance) — detectRejectCase never yields it.
      throw new Error('window-closed is not a reject case for a pending clearance');
    default: {
      const _exhaustive: never = rc;
      throw new Error(`unhandled reject case ${String(_exhaustive)}`);
    }
  }
  const next: PlayerClearance = {
    ...current,
    status: 'rejected',
    rejectedAt: opts.at,
    rejectedBy: opts.by,
    ...(opts.reason ? { rejectReason: opts.reason } : {}),
    rejectOutcome: outcomeForCase(rc),
    rejectSnapshot,
    reopenedAt: undefined,
    reopenedBy: undefined,
    version: expectedVersion + 1,
  };

  const { canonical, mirror } = clearanceItems(tenant, next);
  const canonicalPut = {
    TableName: TABLE,
    Item: canonical,
    ConditionExpression: 'version = :v',
    ExpressionAttributeValues: { ':v': expectedVersion },
  };
  const mirrorPut = { TableName: TABLE, Item: mirror };
  const sourceKey = playerKey(tenant, fromClubId, current.playerNaturalKey);
  const destKey = playerKey(tenant, current.toClubId, current.playerNaturalKey);

  type TxnItems = NonNullable<
    ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']
  >;
  // Put the canonical (its version guard is the race gate); CCF ⇒ someone resolved first.
  const putCanonical = async () => {
    try {
      await ddb.send(new PutCommand(canonicalPut));
    } catch (err) {
      if (isCcf(err)) throw new VersionConflictError();
      throw err;
    }
  };
  // Prod: one atomic write; a cancellation on a count index (attribute_exists(pk)) is a
  // deleted club, anything else is a lost race. The item arrays below carry the index map.
  const sendReject = async (items: TxnItems, countIdx: { dest?: number; source?: number }) => {
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (err: unknown) {
      const name = (err as { name?: string }).name;
      if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') {
        const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> })
          .CancellationReasons;
        if (countIdx.dest != null && reasons?.[countIdx.dest]?.Code === 'ConditionalCheckFailed') {
          throw new DestinationClubGoneError('destination club no longer exists');
        }
        if (
          countIdx.source != null &&
          reasons?.[countIdx.source]?.Code === 'ConditionalCheckFailed'
        ) {
          throw new SourceClubGoneError(`source club "${current.fromClubName}" no longer exists`);
        }
        // A TransactionCanceledException with NO ConditionalCheckFailed reason is not an OCC race
        // (throttling, validation, TransactionConflict, …) — surface it (500/Sentry) rather than
        // masking it as a version conflict. A bare ConditionalCheckFailedException IS a CCF.
        if (
          name === 'TransactionCanceledException' &&
          !reasons?.some((r) => r?.Code === 'ConditionalCheckFailed')
        ) {
          throw err;
        }
        throw new VersionConflictError();
      }
      throw err;
    }
  };

  // Source → active (A, and B's real pending row). Status-guarded so a lost race can't clobber.
  const sourceReactivate = {
    TableName: TABLE,
    Key: sourceKey,
    UpdateExpression: 'SET #s = :active ADD version :one',
    ConditionExpression: 'attribute_exists(sk) AND #s = :pending',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':active': 'active', ':pending': 'clearance-pending', ':one': 1 },
  };
  // Delete the pre-created destination registration (B/B′/B″/C).
  const destDelete = {
    TableName: TABLE,
    Key: destKey,
    ConditionExpression: 'attribute_exists(sk) AND #s = :pending',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':pending': 'clearance-pending' },
  };
  // Destination club count −1 (the destination row was counted at registration).
  const destClubDec = {
    TableName: TABLE,
    Key: clubKey(tenant, current.toClubId),
    UpdateExpression: 'ADD playerCount :neg1',
    ConditionExpression: 'attribute_exists(pk)',
    ExpressionAttributeValues: { ':neg1': -1 },
  };

  switch (rc) {
    case 'request': {
      // A: source row clearance-pending → active; no destination row exists.
      if (localEndpoint) {
        await putCanonical();
        try {
          await ddb.send(new UpdateCommand(sourceReactivate));
        } catch (err) {
          if (isCcf(err)) {
            await restoreCanonical(tenant, current);
            throw new VersionConflictError();
          }
          throw err;
        }
        await ddb.send(new PutCommand(mirrorPut));
      } else {
        // [0] canonical [1] mirror [2] source reactivate
        await sendReject(
          [{ Put: canonicalPut }, { Put: mirrorPut }, { Update: sourceReactivate }],
          {},
        );
      }
      break;
    }

    case 'dest-deleted': {
      // B (sourceReactivated) / B′ (source left as-is): delete the dest row, dest count −1.
      const reactivate = detection.sourceReactivated === true;
      if (localEndpoint) {
        await putCanonical();
        try {
          await ddb.send(new DeleteCommand(destDelete));
        } catch (err) {
          if (isCcf(err)) {
            await restoreCanonical(tenant, current);
            throw new VersionConflictError();
          }
          throw err;
        }
        if (reactivate) {
          try {
            await ddb.send(new UpdateCommand(sourceReactivate));
          } catch (err) {
            if (isCcf(err)) {
              // Unwind: re-create the deleted dest row from the snapshot, then restore canonical.
              await swallowCcf(() =>
                ddb.send(
                  new PutCommand({
                    TableName: TABLE,
                    Item: { ...destKey, ...destRow! },
                    ConditionExpression: 'attribute_not_exists(sk)',
                  }),
                ),
              );
              await restoreCanonical(tenant, current);
              throw new VersionConflictError();
            }
            throw err;
          }
        }
        await swallowCcf(() => ddb.send(new UpdateCommand(destClubDec)));
        await ddb.send(new PutCommand(mirrorPut));
      } else {
        const items: TxnItems = [{ Put: canonicalPut }, { Put: mirrorPut }, { Delete: destDelete }];
        let destCountIndex: number;
        if (reactivate) {
          // [0] canonical [1] mirror [2] dest delete [3] source reactivate [4] dest count −1
          items.push({ Update: sourceReactivate }, { Update: destClubDec });
          destCountIndex = 4;
        } else {
          // [0] canonical [1] mirror [2] dest delete [3] dest count −1
          items.push({ Update: destClubDec });
          destCountIndex = 3;
        }
        await sendReject(items, { dest: destCountIndex });
      }
      break;
    }

    case 'moved-over-placeholder': {
      // B″: the real registration REPLACES the placeholder at the source (active); dest count −1
      // only (the placeholder was already counted).
      const movedVersion = (destRow!.version ?? 0) + 1;
      const sourceReplacePut = {
        TableName: TABLE,
        // clearLastClub like case C: the row now LIVES at the club it named as its previous one,
        // so it must not carry that club as its own lastClub (reopen restores it explicitly).
        Item: {
          ...sourceKey,
          ...rekeyPlayer(destRow!, fromClubId, 'active', { clearLastClub: true }),
        },
        // A Put REPLACES the placeholder; the condition checks the EXISTING (placeholder) item.
        ConditionExpression: 'attribute_exists(sk) AND #s = :pending',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':pending': 'clearance-pending' },
      };
      if (localEndpoint) {
        await putCanonical();
        try {
          await ddb.send(new PutCommand(sourceReplacePut));
        } catch (err) {
          if (isCcf(err)) {
            await restoreCanonical(tenant, current);
            throw new VersionConflictError();
          }
          throw err;
        }
        try {
          await ddb.send(new DeleteCommand(destDelete));
        } catch (err) {
          if (isCcf(err)) {
            // Unwind: restore the placeholder (cond version = the row we just wrote), then canonical.
            await swallowCcf(() =>
              ddb.send(
                new PutCommand({
                  TableName: TABLE,
                  Item: { ...sourceKey, ...sourceRow! },
                  ConditionExpression: 'version = :wv',
                  ExpressionAttributeValues: { ':wv': movedVersion },
                }),
              ),
            );
            await restoreCanonical(tenant, current);
            throw new VersionConflictError();
          }
          throw err;
        }
        await swallowCcf(() => ddb.send(new UpdateCommand(destClubDec)));
        await ddb.send(new PutCommand(mirrorPut));
      } else {
        // [0] canonical [1] mirror [2] source replace [3] dest delete [4] dest count −1
        await sendReject(
          [
            { Put: canonicalPut },
            { Put: mirrorPut },
            { Put: sourceReplacePut },
            { Delete: destDelete },
            { Update: destClubDec },
          ],
          { dest: 4 },
        );
      }
      break;
    }

    case 'moved-to-source': {
      // C: MOVE the registration to the source club (active, lastClub cleared — the row must not
      // name its own club as its previous one); source count +1, dest count −1.
      const createdVersion = (destRow!.version ?? 0) + 1;
      const sourceCreatePut = {
        TableName: TABLE,
        Item: {
          ...sourceKey,
          ...rekeyPlayer(destRow!, fromClubId, 'active', { clearLastClub: true }),
        },
        ConditionExpression: 'attribute_not_exists(sk)',
      };
      const sourceClubInc = {
        TableName: TABLE,
        Key: clubKey(tenant, fromClubId),
        UpdateExpression: 'ADD playerCount :one',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':one': 1 },
      };
      if (localEndpoint) {
        await putCanonical();
        try {
          await ddb.send(new PutCommand(sourceCreatePut));
        } catch (err) {
          if (isCcf(err)) {
            await restoreCanonical(tenant, current);
            throw new VersionConflictError();
          }
          throw err;
        }
        try {
          await ddb.send(new DeleteCommand(destDelete));
        } catch (err) {
          if (isCcf(err)) {
            // Unwind: delete the row we just created at the source (cond version = what we wrote).
            await swallowCcf(() =>
              ddb.send(
                new DeleteCommand({
                  TableName: TABLE,
                  Key: sourceKey,
                  ConditionExpression: 'version = :wv',
                  ExpressionAttributeValues: { ':wv': createdVersion },
                }),
              ),
            );
            await restoreCanonical(tenant, current);
            throw new VersionConflictError();
          }
          throw err;
        }
        await swallowCcf(() => ddb.send(new UpdateCommand(sourceClubInc)));
        await swallowCcf(() => ddb.send(new UpdateCommand(destClubDec)));
        await ddb.send(new PutCommand(mirrorPut));
      } else {
        // [0] canonical [1] mirror [2] source create [3] dest delete [4] source count +1 [5] dest count −1
        await sendReject(
          [
            { Put: canonicalPut },
            { Put: mirrorPut },
            { Put: sourceCreatePut },
            { Delete: destDelete },
            { Update: sourceClubInc },
            { Update: destClubDec },
          ],
          { source: 4, dest: 5 },
        );
      }
      break;
    }

    case 'dest-activated': {
      // D: the player STAYS at the destination, active in place. The source key must be ABSENT —
      // a row appearing (a club claimed the slug and rostered the player) makes this B′; refetch.
      const destActivate = {
        TableName: TABLE,
        Key: destKey,
        UpdateExpression:
          'SET #s = :active ADD version :one REMOVE clearanceRejectedAt, clearanceRejectedReason',
        ConditionExpression: 'attribute_exists(sk) AND #s = :pending',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':active': 'active',
          ':pending': 'clearance-pending',
          ':one': 1,
        },
      };
      const sourceAbsentCheck = {
        TableName: TABLE,
        Key: sourceKey,
        ConditionExpression: 'attribute_not_exists(sk)',
      };
      if (localEndpoint) {
        // The ConditionCheck's local equivalent: a FRESH re-read of the source (the top-of-function
        // read that fed detection was null for D, but a club could have claimed the slug and
        // rostered the player since) so nothing mutates on a stale D. A row now present means the
        // case has drifted to B′ — VersionConflict, and the caller refetches.
        if (await getPlayer(tenant, fromClubId, current.playerNaturalKey)) {
          throw new VersionConflictError();
        }
        await putCanonical();
        try {
          await ddb.send(new UpdateCommand(destActivate));
        } catch (err) {
          if (isCcf(err)) {
            await restoreCanonical(tenant, current);
            throw new VersionConflictError();
          }
          throw err;
        }
        await ddb.send(new PutCommand(mirrorPut));
      } else {
        // [0] canonical [1] mirror [2] dest activate [3] source-absent ConditionCheck
        await sendReject(
          [
            { Put: canonicalPut },
            { Put: mirrorPut },
            { Update: destActivate },
            { ConditionCheck: sourceAbsentCheck },
          ],
          {},
        );
      }
      break;
    }

    default: {
      const _exhaustive: never = rc;
      throw new Error(`unhandled reject case ${String(_exhaustive)}`);
    }
  }
  // Post-commit, shared by every reject case above (each successful outcome `break`s here):
  // the reject has committed and the player row(s) are in their final state. Reconcile the
  // veterans affiliation on BOTH the source (fromClubId) and destination (toClubId) rows so the
  // write-on-activation invariant holds for every case — A/B/B′ (source restored active), B″
  // (moved active over the placeholder at source), C (moved active to source) and D (stayed
  // active at dest). syncVeteransAffiliation self-handles a missing row, a non-active row and an
  // own-club declaration (drop record + scrub fields). This fixes the earlier B″ gap (an active
  // source row that wrote no record) and the A/B asymmetry (a pre-existing declaration whose
  // record was never re-written on restore). `source: 'registration'` is context-derived (accepted
  // imprecision); best-effort throughout — the lifecycle write has already committed.
  // Best-effort: the reject has already committed, so a transient read failure here must not 500 an
  // operation that succeeded (a client retry would then hit VersionConflictError). The sync helper
  // swallows its own write failures; this guards the getPlayer reads so the whole tail is genuinely
  // best-effort as its comment claims.
  try {
    const nk = current.playerNaturalKey;
    const [src, dst] = await Promise.all([
      getPlayer(tenant, fromClubId, nk),
      getPlayer(tenant, current.toClubId, nk),
    ]);
    await syncVeteransAffiliation(tenant, src, {
      primaryClubName: current.fromClubName,
      source: 'registration',
      at: opts.at,
    });
    await syncVeteransAffiliation(tenant, dst, {
      primaryClubName: current.toClubName,
      source: 'registration',
      at: opts.at,
    });
  } catch (err) {
    console.warn(`veterans-affiliation sync failed for ${current.playerNaturalKey}`, err);
  }
  return next;
}

/**
 * Reopen a previously rejected clearance (union admin): rejected → pending, restoring the exact
 * pre-reject rows from the {@link RejectSnapshot} the reject stored on the canonical. The inverse
 * of {@link rejectClearance}, case for case, and repeatable (reject → reopen → reject → reopen).
 * `feesCleared`/`misconductCleared` survive (the source rep is not asked to re-tick). The reject
 * fields (rejectedAt/By/Reason/Outcome/Snapshot) are cleared and reopenedAt/By set.
 *
 *   A  request               — source row → clearance-pending.
 *   B  dest-deleted           — re-Put the deleted destination registration (byte-equal), source
 *                               → clearance-pending, dest count +1.
 *   B′ dest-deleted           — re-Put the destination registration, but only CHECK the source is
 *                               still active (never touch it), dest count +1. Without that check a
 *                               player transferred out of the source between reject and reopen
 *                               would end up active at two clubs once the reopened clearance is
 *                               approved (registration-origin approve activates the dest when the
 *                               source row is missing).
 *   B″ moved-over-placeholder — move the LIVE row back to the destination (clearance-pending) and
 *                               restore the placeholder at the source, dest count +1.
 *   C  moved-to-source        — move the LIVE row back to the destination (so post-reject edits
 *                               survive), restoring lastClub; delete it from the source, source
 *                               count −1 / dest count +1.
 *   D  dest-activated         — destination row → clearance-pending.
 *
 * Blocked (→ ClearanceReopenBlockedError, 409) when the rows are no longer in their post-reject
 * state (moved/removed/re-registered) or the reject predates snapshots (legacy). A destination
 * collision → PlayerExistsAtDestinationError; a vanished club on a count → DestinationClubGoneError.
 * Local (dynalite) order + rollback mirror rejectClearance: canonical first, unwinds on a failed
 * row write, counts swallowed, mirror last.
 */
async function reopenClearanceUnsynced(
  tenant: string,
  fromClubId: string,
  id: string,
  opts: { at: string; by: string; expectedVersion?: number },
): Promise<PlayerClearance> {
  const current = await getClearanceRaw(tenant, fromClubId, id);
  if (!current) throw new Error('clearance not found');
  if (current.status !== 'rejected') throw new VersionConflictError();
  const snap = current.rejectSnapshot;
  if (!snap) throw new ClearanceReopenBlockedError('rejected before reopen was supported');

  const expectedVersion = opts.expectedVersion ?? current.version ?? 0;
  const next: PlayerClearance = {
    ...current,
    status: 'pending',
    rejectedAt: undefined,
    rejectedBy: undefined,
    rejectReason: undefined,
    rejectOutcome: undefined,
    rejectSnapshot: undefined,
    reopenedAt: opts.at,
    reopenedBy: opts.by,
    version: expectedVersion + 1,
  };

  const { canonical, mirror } = clearanceItems(tenant, next);
  const canonicalPut = {
    TableName: TABLE,
    Item: canonical,
    ConditionExpression: 'version = :v AND #s = :rejected',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':v': expectedVersion, ':rejected': 'rejected' },
  };
  const mirrorPut = { TableName: TABLE, Item: mirror };
  const sourceKey = playerKey(tenant, fromClubId, current.playerNaturalKey);
  const destKey = playerKey(tenant, current.toClubId, current.playerNaturalKey);

  type TxnItems = NonNullable<
    ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']
  >;
  const putCanonicalReopen = async () => {
    try {
      await ddb.send(new PutCommand(canonicalPut));
    } catch (err) {
      if (isCcf(err)) throw new VersionConflictError();
      throw err;
    }
  };
  const sendReopen = async (
    items: TxnItems,
    idx: {
      destPut?: number;
      sourceGuard?: number;
      sourceGuardMsg?: string;
      destCount?: number;
      sourceCount?: number;
    },
  ) => {
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (err: unknown) {
      const name = (err as { name?: string }).name;
      if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') {
        const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> })
          .CancellationReasons;
        if (idx.destPut != null && reasons?.[idx.destPut]?.Code === 'ConditionalCheckFailed') {
          throw new PlayerExistsAtDestinationError();
        }
        if (
          idx.sourceGuard != null &&
          reasons?.[idx.sourceGuard]?.Code === 'ConditionalCheckFailed'
        ) {
          throw new ClearanceReopenBlockedError(
            idx.sourceGuardMsg ?? 'the source club record changed; refetch and try again',
          );
        }
        if (idx.destCount != null && reasons?.[idx.destCount]?.Code === 'ConditionalCheckFailed') {
          throw new DestinationClubGoneError('destination club no longer exists');
        }
        if (
          idx.sourceCount != null &&
          reasons?.[idx.sourceCount]?.Code === 'ConditionalCheckFailed'
        ) {
          throw new SourceClubGoneError(`source club "${current.fromClubName}" no longer exists`);
        }
        // A TransactionCanceledException with NO ConditionalCheckFailed reason is not an OCC race
        // (throttling, validation, TransactionConflict, …) — surface it (500/Sentry) rather than
        // masking it as a version conflict. A bare ConditionalCheckFailedException IS a CCF.
        if (
          name === 'TransactionCanceledException' &&
          !reasons?.some((r) => r?.Code === 'ConditionalCheckFailed')
        ) {
          throw err;
        }
        throw new VersionConflictError();
      }
      throw err;
    }
  };

  // Source → clearance-pending (A, B). Guarded so a lost race can't clobber a row it no longer holds.
  const sourceToPending = {
    TableName: TABLE,
    Key: sourceKey,
    UpdateExpression: 'SET #s = :pending ADD version :one',
    ConditionExpression: 'attribute_exists(sk) AND #s <> :pending',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':pending': 'clearance-pending', ':one': 1 },
  };
  // Destination club count +1 (B/B′/B″/C restore the destination row).
  const destClubInc = {
    TableName: TABLE,
    Key: clubKey(tenant, current.toClubId),
    UpdateExpression: 'ADD playerCount :one',
    ConditionExpression: 'attribute_exists(pk)',
    ExpressionAttributeValues: { ':one': 1 },
  };
  // Delete the dest row we just restored — the local unwind when a later write fails; conditioned
  // on the version we wrote so a racing writer is never clobbered. A row restored from a snapshot
  // that predates versioning has no `version` attribute (the "absent ⇒ 0" convention), so accept
  // that too rather than stranding a half-restored row.
  const undoDestRestore = (writtenVersion: number) =>
    swallowCcf(() =>
      ddb.send(
        new DeleteCommand({
          TableName: TABLE,
          Key: destKey,
          ConditionExpression: 'attribute_not_exists(version) OR version = :wv',
          ExpressionAttributeValues: { ':wv': writtenVersion },
        }),
      ),
    );

  switch (snap.case) {
    case 'request': {
      if (localEndpoint) {
        await putCanonicalReopen();
        try {
          await ddb.send(new UpdateCommand(sourceToPending));
        } catch (err) {
          if (isCcf(err)) {
            await restoreCanonical(tenant, current);
            throw new ClearanceReopenBlockedError('player no longer available at the source club');
          }
          throw err;
        }
        await ddb.send(new PutCommand(mirrorPut));
      } else {
        // [0] canonical [1] mirror [2] source → pending
        await sendReopen([{ Put: canonicalPut }, { Put: mirrorPut }, { Update: sourceToPending }], {
          sourceGuard: 2,
          sourceGuardMsg: 'player no longer available at the source club',
        });
      }
      break;
    }

    case 'dest-deleted': {
      const restoredVersion = snap.destRow!.version ?? 0;
      const destRestorePut = {
        TableName: TABLE,
        Item: { ...destKey, ...snap.destRow! },
        ConditionExpression: 'attribute_not_exists(sk)',
      };
      const reactivated = snap.sourceReactivated === true;
      if (localEndpoint) {
        await putCanonicalReopen();
        try {
          await ddb.send(new PutCommand(destRestorePut));
        } catch (err) {
          if (isCcf(err)) {
            await restoreCanonical(tenant, current);
            throw new PlayerExistsAtDestinationError();
          }
          throw err;
        }
        if (reactivated) {
          // B: source row → clearance-pending again.
          try {
            await ddb.send(new UpdateCommand(sourceToPending));
          } catch (err) {
            if (isCcf(err)) {
              await undoDestRestore(restoredVersion);
              await restoreCanonical(tenant, current);
              throw new ClearanceReopenBlockedError(
                'player no longer available at the source club',
              );
            }
            throw err;
          }
        } else {
          // B′: never touch the source — only CHECK it is still active.
          const src = await getPlayer(tenant, fromClubId, current.playerNaturalKey);
          if (!src || src.status !== 'active') {
            await undoDestRestore(restoredVersion);
            await restoreCanonical(tenant, current);
            throw new ClearanceReopenBlockedError('player no longer active at the source club');
          }
        }
        await swallowCcf(() => ddb.send(new UpdateCommand(destClubInc)));
        await ddb.send(new PutCommand(mirrorPut));
      } else {
        const sourceOp = reactivated
          ? { Update: sourceToPending }
          : {
              ConditionCheck: {
                TableName: TABLE,
                Key: sourceKey,
                ConditionExpression: 'attribute_exists(sk) AND #s = :active',
                ExpressionAttributeNames: { '#s': 'status' },
                ExpressionAttributeValues: { ':active': 'active' },
              },
            };
        // [0] canonical [1] mirror [2] dest restore [3] source (update B / check B′) [4] dest count +1
        await sendReopen(
          [
            { Put: canonicalPut },
            { Put: mirrorPut },
            { Put: destRestorePut },
            sourceOp,
            { Update: destClubInc },
          ],
          {
            destPut: 2,
            sourceGuard: 3,
            sourceGuardMsg: reactivated
              ? 'player no longer available at the source club'
              : 'player no longer active at the source club',
            destCount: 4,
          },
        );
      }
      break;
    }

    case 'moved-over-placeholder': {
      // The real registration was moved to the source (replacing the placeholder). Move it back to
      // the destination (clearance-pending) and restore the placeholder at the source.
      const live = await getPlayer(tenant, fromClubId, current.playerNaturalKey);
      if (!live) throw new ClearanceReopenBlockedError('the record at the source club was removed');
      const liveV = live.version ?? 0;
      const destRestore = rekeyPlayer(live, current.toClubId, 'clearance-pending');
      // The reject cleared lastClub (the row lived at the source) — restore it, as case C does.
      destRestore.lastClub = current.fromClubName;
      const destRestorePut = {
        TableName: TABLE,
        Item: { ...destKey, ...destRestore },
        ConditionExpression: 'attribute_not_exists(sk)',
      };
      const placeholderRestorePut = {
        TableName: TABLE,
        // Guard the version AND that the live row is not itself clearance-pending: if the source
        // rep opened a NEW (request-origin) transfer for this player after the B″ reject, its row
        // is held clearance-pending, and overwriting it with the placeholder would silently cancel
        // that transfer. `#s <> :pending` makes the reopen Block instead (case-C-style message).
        Item: { ...sourceKey, ...snap.placeholderRow! },
        ConditionExpression: 'attribute_exists(sk) AND #s <> :pending AND version = :liveV',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':pending': 'clearance-pending', ':liveV': liveV },
      };
      if (localEndpoint) {
        await putCanonicalReopen();
        try {
          await ddb.send(new PutCommand(destRestorePut));
        } catch (err) {
          if (isCcf(err)) {
            await restoreCanonical(tenant, current);
            throw new PlayerExistsAtDestinationError();
          }
          throw err;
        }
        try {
          await ddb.send(new PutCommand(placeholderRestorePut));
        } catch (err) {
          if (isCcf(err)) {
            await undoDestRestore(destRestore.version!);
            await restoreCanonical(tenant, current);
            throw new ClearanceReopenBlockedError(
              'the source club record changed; refetch and try again',
            );
          }
          throw err;
        }
        await swallowCcf(() => ddb.send(new UpdateCommand(destClubInc)));
        await ddb.send(new PutCommand(mirrorPut));
      } else {
        // [0] canonical [1] mirror [2] dest restore [3] placeholder restore [4] dest count +1
        await sendReopen(
          [
            { Put: canonicalPut },
            { Put: mirrorPut },
            { Put: destRestorePut },
            { Put: placeholderRestorePut },
            { Update: destClubInc },
          ],
          {
            destPut: 2,
            sourceGuard: 3,
            sourceGuardMsg: 'the source club record changed; refetch and try again',
            destCount: 4,
          },
        );
      }
      break;
    }

    case 'moved-to-source': {
      // The registration was moved to the source (case C). Move the LIVE row back so post-reject
      // edits survive; restore its lastClub; delete it from the source.
      const live = await getPlayer(tenant, fromClubId, current.playerNaturalKey);
      if (!live) throw new ClearanceReopenBlockedError('the record at the source club was removed');
      const liveV = live.version ?? 0;
      const destRestore = rekeyPlayer(live, current.toClubId, 'clearance-pending');
      destRestore.lastClub = current.fromClubName;
      const destRestorePut = {
        TableName: TABLE,
        Item: { ...destKey, ...destRestore },
        ConditionExpression: 'attribute_not_exists(sk)',
      };
      const sourceDelete = {
        TableName: TABLE,
        Key: sourceKey,
        ConditionExpression: 'attribute_exists(sk) AND #s <> :pending AND version = :liveV',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':pending': 'clearance-pending', ':liveV': liveV },
      };
      const sourceClubDec = {
        TableName: TABLE,
        Key: clubKey(tenant, fromClubId),
        UpdateExpression: 'ADD playerCount :neg1',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':neg1': -1 },
      };
      if (localEndpoint) {
        await putCanonicalReopen();
        try {
          await ddb.send(new PutCommand(destRestorePut));
        } catch (err) {
          if (isCcf(err)) {
            await restoreCanonical(tenant, current);
            throw new PlayerExistsAtDestinationError();
          }
          throw err;
        }
        try {
          await ddb.send(new DeleteCommand(sourceDelete));
        } catch (err) {
          if (isCcf(err)) {
            await undoDestRestore(destRestore.version!);
            await restoreCanonical(tenant, current);
            throw new ClearanceReopenBlockedError(
              'the record at the source club changed; refetch and try again',
            );
          }
          throw err;
        }
        await swallowCcf(() => ddb.send(new UpdateCommand(sourceClubDec)));
        await swallowCcf(() => ddb.send(new UpdateCommand(destClubInc)));
        await ddb.send(new PutCommand(mirrorPut));
      } else {
        // [0] canonical [1] mirror [2] dest restore [3] source delete [4] source count −1 [5] dest count +1
        await sendReopen(
          [
            { Put: canonicalPut },
            { Put: mirrorPut },
            { Put: destRestorePut },
            { Delete: sourceDelete },
            { Update: sourceClubDec },
            { Update: destClubInc },
          ],
          {
            destPut: 2,
            sourceGuard: 3,
            sourceGuardMsg: 'the record at the source club changed; refetch and try again',
            sourceCount: 4,
            destCount: 5,
          },
        );
      }
      break;
    }

    case 'dest-activated': {
      const destToPending = {
        TableName: TABLE,
        Key: destKey,
        UpdateExpression: 'SET #s = :pending ADD version :one',
        ConditionExpression: 'attribute_exists(sk) AND #s <> :pending',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':pending': 'clearance-pending', ':one': 1 },
      };
      if (localEndpoint) {
        await putCanonicalReopen();
        try {
          await ddb.send(new UpdateCommand(destToPending));
        } catch (err) {
          if (isCcf(err)) {
            await restoreCanonical(tenant, current);
            throw new ClearanceReopenBlockedError(
              'player no longer available at the destination club',
            );
          }
          throw err;
        }
        await ddb.send(new PutCommand(mirrorPut));
      } else {
        // [0] canonical [1] mirror [2] dest → pending
        await sendReopen([{ Put: canonicalPut }, { Put: mirrorPut }, { Update: destToPending }], {
          sourceGuard: 2,
          sourceGuardMsg: 'player no longer available at the destination club',
        });
      }
      break;
    }

    case 'window-closed': {
      // The auto-reject wrote no player rows; reopen materialises the registration it recorded
      // as a normal registration-origin pending clearance. Check, never skip (cf. case B′): the
      // player may have re-registered or transferred since, and registration-origin approve
      // activates the destination even with no source row, so any row for this identity other
      // than an ACTIVE one at the source would end up double-active. That one source row is the
      // expected shape (createPlayerWithClearance's) and is flipped to clearance-pending here.
      const pending = snap.pendingPlayer;
      if (!pending)
        throw new ClearanceReopenBlockedError('the auto-rejected registration was not kept');
      const nk = current.playerNaturalKey;
      const hits = await findPlayerAcrossClubs(tenant, nk, '');
      const sourceActive = hits.some((h) => h.clubId === fromClubId && h.status === 'active');
      if (hits.some((h) => !(h.clubId === fromClubId && h.status === 'active'))) {
        throw new ClearanceReopenBlockedError(
          'the player has registered or transferred since this was auto-rejected',
        );
      }
      const destRow: PlayerRegistration = {
        ...pending,
        clubId: current.toClubId,
        status: 'clearance-pending',
      };
      const destPut = {
        TableName: TABLE,
        Item: { ...destKey, ...destRow },
        ConditionExpression: 'attribute_not_exists(sk)',
      };
      const sourceActiveToPending = {
        TableName: TABLE,
        Key: sourceKey,
        UpdateExpression: 'SET #s = :pending ADD version :one',
        ConditionExpression: 'attribute_exists(sk) AND #s = :active',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':pending': 'clearance-pending',
          ':active': 'active',
          ':one': 1,
        },
      };
      if (localEndpoint) {
        await putCanonicalReopen();
        try {
          await ddb.send(new PutCommand(destPut));
        } catch (err) {
          if (isCcf(err)) {
            await restoreCanonical(tenant, current);
            throw new PlayerExistsAtDestinationError();
          }
          throw err;
        }
        if (sourceActive) {
          try {
            await ddb.send(new UpdateCommand(sourceActiveToPending));
          } catch (err) {
            if (isCcf(err)) {
              await undoDestRestore(destRow.version ?? 0);
              await restoreCanonical(tenant, current);
              throw new ClearanceReopenBlockedError('player no longer active at the source club');
            }
            throw err;
          }
        }
        await swallowCcf(() => ddb.send(new UpdateCommand(destClubInc)));
        await ddb.send(new PutCommand(mirrorPut));
      } else {
        // No source row at read time ⇒ require it still absent, so a row landing in between
        // can't be left beside an activating destination.
        const sourceOp = sourceActive
          ? { Update: sourceActiveToPending }
          : {
              ConditionCheck: {
                TableName: TABLE,
                Key: sourceKey,
                ConditionExpression: 'attribute_not_exists(sk)',
              },
            };
        // [0] canonical [1] mirror [2] dest put [3] source (flip / absent check) [4] dest count +1
        await sendReopen(
          [
            { Put: canonicalPut },
            { Put: mirrorPut },
            { Put: destPut },
            sourceOp,
            { Update: destClubInc },
          ],
          {
            destPut: 2,
            sourceGuard: 3,
            sourceGuardMsg: 'the source club record changed; refetch and try again',
            destCount: 4,
          },
        );
      }
      break;
    }

    default: {
      const _exhaustive: never = snap.case;
      throw new Error(`unhandled reopen case ${String(_exhaustive)}`);
    }
  }
  // Post-commit, shared by every case above (each `break`s here): the clearance is pending
  // again, so any VETAFFIL record a prior reject-time activation (case C/D) wrote now violates
  // write-on-activation — the row it described is no longer active. Drop it for whichever
  // restored row still carries a veteransClubId. Best-effort (the record is a denormalised index).
  // Best-effort: the reopen has already committed, so a transient read failure here must not 500 an
  // operation that succeeded (a client retry would then hit VersionConflictError). The delete helper
  // swallows its own write failures; this guards the getPlayer reads so the whole tail is genuinely
  // best-effort as its comment claims.
  try {
    const nk = current.playerNaturalKey;
    const [src, dst] = await Promise.all([
      getPlayer(tenant, fromClubId, nk),
      getPlayer(tenant, current.toClubId, nk),
    ]);
    for (const row of [src, dst]) {
      if (row?.veteransClubId && !isActiveRow(row)) {
        await swallowRecordSync(
          () => deleteVeteransAffiliation(tenant, row.veteransClubId!, nk),
          nk,
        );
      }
    }
  } catch (err) {
    console.warn(`veterans-affiliation sync failed for ${current.playerNaturalKey}`, err);
  }
  return next;
}

/**
 * Reallocate a DIRECTORY-sourced pending clearance to a real club (union admin): the
 * operator-entered previous club has since registered on the system — possibly under a
 * name that slugs differently — so the clearance must move into that club's partition
 * for its rep to see and action it. Converts the clearance into exactly what
 * backfill-registration-clearance.ts produces, atomically:
 *
 *   1. delete the old canonical (version + still-pending guarded — the OCC race
 *      protection for the whole move);
 *   2. put the canonical under the NEW source club (gsi1 carried; replay-guarded);
 *   3. overwrite the destination mirror (the dest rep sees the new fromClubName);
 *   4. put a MINIMAL placeholder player row at the new source club (`placeholder: true`) —
 *      same shape and rationale as the backfill script: name/ID/team only, no contact details
 *      (the fixtures broadcast fans out to every roster row) and no ID document (there is none
 *      to carry). It shows on the club's roster/demographics until resolution, and its
 *      placeholder marker makes a later reject REPLACE it with the real registration (case B″)
 *      rather than reactivating the stub;
 *   5. update the destination row's lastClub to the new source name (still-pending
 *      guarded);
 *   6. new source club playerCount +1 (existence-conditioned — doubles as the
 *      target-still-exists guard; resolve/reject later balance it with their −1).
 *
 * After this, every downstream path (rep clearance list, PATCH issue, admin
 * override/reject) treats it as a normal registration-origin clearance:
 * fromClubDirectory is dropped and a source row exists.
 *
 * The ROUTE guards intent (pending + registration-origin + the source club holds NO row for
 * this player + not a directory slug a real club has claimed + target exists); this function
 * re-guards what must hold transactionally. Note the source-row check is the route's alone —
 * it is the sole enforcement of this function's load-bearing precondition that the OLD source
 * partition needs no cleanup, since nothing here touches it. A clearance moved out from under
 * a real source row would strand that row 'clearance-pending' forever.
 */
async function reassignClearanceSourceUnsynced(
  tenant: string,
  oldFromClubId: string,
  id: string,
  newFromClub: Club,
  opts: { expectedVersion?: number } = {},
): Promise<PlayerClearance> {
  const current = await getClearance(tenant, oldFromClubId, id);
  if (!current) throw new Error('clearance not found');
  const destRow = await getPlayer(tenant, current.toClubId, current.playerNaturalKey);
  // No pending destination row means the clearance already resolved (or its dest club
  // was erased) — either way the caller is working from a stale read.
  if (!destRow || destRow.status !== 'clearance-pending') throw new VersionConflictError();
  const expectedVersion = opts.expectedVersion ?? current.version ?? 0;

  const next: PlayerClearance = {
    ...current,
    fromClubId: newFromClub.id,
    fromClubName: newFromClub.name,
    // removeUndefinedValues drops it from the stored items — the clearance is a
    // normal registration-origin one from here on.
    fromClubDirectory: undefined,
    // The note explained the OLD source ("X has no roster record…", "X is not yet on the
    // system…") and is rendered verbatim to both the new rep and the admin. Carrying it over
    // would name the wrong club on every card. Dropped rather than rewritten: the reallocation
    // itself is the explanation, and inventing new prose here would outlive its accuracy too.
    note: undefined,
    version: expectedVersion + 1,
  };
  const { canonical, mirror } = clearanceItems(tenant, next);
  // Minimal on purpose — see doc comment (mirror of the backfill script's placeholder).
  const placeholder: PlayerRegistration = {
    naturalKey: destRow.naturalKey,
    clubId: newFromClub.id,
    firstName: destRow.firstName,
    lastName: destRow.lastName,
    dob: destRow.dob,
    isMinor: destRow.isMinor,
    consentAt: destRow.consentAt,
    createdAt: destRow.createdAt,
    idNumber: destRow.idNumber,
    team: destRow.team,
    status: 'clearance-pending',
    // A stub with no real registration behind it — a later reject REPLACES it with the
    // destination's full row (case B″) instead of reactivating it.
    placeholder: true,
    version: 0,
  };

  const oldCanonicalDelete = {
    TableName: TABLE,
    Key: clearanceKey(tenant, oldFromClubId, id),
    ConditionExpression: 'version = :v AND #s = :pending',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':v': expectedVersion, ':pending': 'pending' },
  };
  const canonicalPut = {
    TableName: TABLE,
    Item: canonical,
    ConditionExpression: 'attribute_not_exists(sk)',
  };
  const mirrorPut = { TableName: TABLE, Item: mirror };
  const placeholderPut = {
    TableName: TABLE,
    Item: {
      ...playerKey(tenant, newFromClub.id, destRow.naturalKey),
      ...withSyncRefV2Key(placeholder),
    },
    ConditionExpression: 'attribute_not_exists(sk)',
  };
  const destUpdate = {
    TableName: TABLE,
    Key: playerKey(tenant, current.toClubId, current.playerNaturalKey),
    UpdateExpression: 'SET lastClub = :newName ADD version :one',
    ConditionExpression: 'attribute_exists(sk) AND #s = :pending',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: {
      ':newName': newFromClub.name,
      ':pending': 'clearance-pending',
      ':one': 1,
    },
  };
  const sourceCount = {
    TableName: TABLE,
    Key: clubKey(tenant, newFromClub.id),
    UpdateExpression: 'ADD playerCount :one',
    // A bare ADD upserts — the condition doubles as the target-club-still-exists
    // guard, cancelling the whole move if the club was deleted mid-flight.
    ConditionExpression: 'attribute_exists(pk)',
    ExpressionAttributeValues: { ':one': 1 },
  };

  if (localEndpoint) {
    // Sequential fallback (no TransactWriteItems offline). Reachable business
    // failures FIRST so they fire before anything mutates (TOCTOU-wide, offline/test
    // only), then the version-guarded delete as the race gate, then the writes with
    // a re-put-of-the-old-canonical rollback while the move can still be unwound.
    if (await getPlayer(tenant, newFromClub.id, destRow.naturalKey)) {
      throw new PlayerExistsAtSourceError();
    }
    if (!(await getClub(tenant, newFromClub.id))) {
      throw new DestinationClubGoneError('target club no longer exists');
    }
    try {
      await ddb.send(new DeleteCommand(oldCanonicalDelete));
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new VersionConflictError();
      }
      throw err;
    }
    // The old canonical lives under oldFromClubId === current.fromClubId, so restoreCanonical
    // (which keys off current) re-puts it exactly where it was.
    try {
      await ddb.send(new PutCommand(canonicalPut));
    } catch (err: unknown) {
      await restoreCanonical(tenant, current);
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new VersionConflictError();
      }
      throw err;
    }
    try {
      await ddb.send(new PutCommand(placeholderPut));
    } catch (err: unknown) {
      // Unwind the canonical move so a lost placeholder race leaves the clearance
      // exactly where it was.
      await ddb.send(
        new DeleteCommand({ TableName: TABLE, Key: clearanceKey(tenant, newFromClub.id, id) }),
      );
      await restoreCanonical(tenant, current);
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
        throw new PlayerExistsAtSourceError();
      }
      throw err;
    }
    await ddb.send(new PutCommand(mirrorPut));
    // Same conditional-failure tolerance as the other offline fallbacks: the move has
    // landed; these are display/state updates a concurrent resolve may have beaten.
    try {
      await ddb.send(new UpdateCommand(destUpdate));
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    }
    try {
      await ddb.send(new UpdateCommand(sourceCount));
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    }
    return next;
  }

  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          { Delete: oldCanonicalDelete },
          { Put: canonicalPut },
          { Put: mirrorPut },
          { Put: placeholderPut },
          { Update: destUpdate },
          { Update: sourceCount },
        ],
      }),
    );
  } catch (err: unknown) {
    const name = (err as { name?: string }).name;
    if (name === 'TransactionCanceledException') {
      // CancellationReasons line up with TransactItems:
      //   [0] old canonical version/pending guard → raced (resolved/reassigned first)
      //   [1] canonical replay at the target (uuid collision — treat as raced)
      //   [3] placeholder collision → player already rostered at the target club
      //   [4] dest row no longer pending → raced
      //   [5] target club deleted mid-flight
      const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> })
        .CancellationReasons;
      if (reasons?.[3]?.Code === 'ConditionalCheckFailed') throw new PlayerExistsAtSourceError();
      if (reasons?.[5]?.Code === 'ConditionalCheckFailed') {
        throw new DestinationClubGoneError('target club no longer exists');
      }
      throw new VersionConflictError();
    }
    if (name === 'ConditionalCheckFailedException') throw new VersionConflictError();
    throw err;
  }
  return next;
}

// ── Registration reviews (off-system alerts) ──

/** The single canonical put item for a review (destination-club partition + gsi1). */
function reviewItem(tenant: string, r: RegistrationReview) {
  return {
    ...registrationReviewKey(tenant, r.destClubId, r.id),
    ...registrationReviewGsi1(tenant, r.createdAt),
    ...r,
  };
}

/** Create a registration review (dedup on the id via attribute_not_exists). */
export async function createRegistrationReview(
  tenant: string,
  r: RegistrationReview,
): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: reviewItem(tenant, r),
      ConditionExpression: 'attribute_not_exists(sk)',
    }),
  );
}

export async function getRegistrationReview(
  tenant: string,
  destClubId: string,
  id: string,
): Promise<RegistrationReview | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: registrationReviewKey(tenant, destClubId, id) }),
  );
  return stripKeys<RegistrationReview>(res.Item);
}

/** A club's own registration reviews (it is the destination). */
export async function listReviewsForClub(
  tenant: string,
  destClubId: string,
): Promise<RegistrationReview[]> {
  const { pk, skPrefix } = registrationReviewsListKey(tenant, destClubId);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<RegistrationReview>(i)!);
}

/**
 * Every registration review in the tenant (admin console) — one row each via the gsi1.
 * queryAll so a season's worth can't silently truncate at the 1MB page.
 */
export async function listAllReviews(tenant: string): Promise<RegistrationReview[]> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': registrationReviewsListGsi1pk(tenant) },
  });
  return items.map((i) => stripKeys<RegistrationReview>(i)!);
}

/**
 * Flip an open review to 'resolved' with the given resolution, version-guarded. Also
 * REMOVEs any parked `pendingPlayer`/`pendingLastClubId` (a no-op for off-system alerts,
 * which never carry them) so a resolved review keeps no self-asserted PII. The
 * `version = :v AND status = 'open'` guard is the mutual-exclusion: a double-action loses →
 * VersionConflictError → 409 refetch.
 */
export async function resolveReview(
  tenant: string,
  destClubId: string,
  id: string,
  opts: {
    resolution: RegistrationReviewResolution;
    at: string;
    by: string;
    expectedVersion?: number;
  },
): Promise<RegistrationReview> {
  const current = await getRegistrationReview(tenant, destClubId, id);
  if (!current) throw new Error('registration review not found');
  const expectedVersion = opts.expectedVersion ?? current.version ?? 0;
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: registrationReviewKey(tenant, destClubId, id),
        UpdateExpression:
          'SET #st = :resolved, resolution = :res, resolvedAt = :at, resolvedBy = :by, version = :nv REMOVE pendingPlayer, pendingLastClubId',
        ConditionExpression: 'attribute_exists(sk) AND version = :v AND #st = :open',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':resolved': 'resolved',
          ':res': opts.resolution,
          ':at': opts.at,
          ':by': opts.by,
          ':nv': expectedVersion + 1,
          ':v': expectedVersion,
          ':open': 'open',
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return stripKeys<RegistrationReview>(res.Attributes)!;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new VersionConflictError();
    }
    throw err;
  }
}

// ── Registration tokens (global, self-describing) ──

/**
 * Two token shapes share the TOKEN# keyspace: player reg-links carry a `clubId`
 * (no `kind`), club signup links carry `kind: 'club-signup'` (no clubId). Each
 * consumer checks the field it requires, so neither token works on the other's
 * endpoints.
 */
export async function getToken(token: string): Promise<{
  tenant: string;
  clubId?: string;
  kind?: 'club-signup' | 'official-signup';
  /** Official-signup tokens only: the register the link files into. */
  role?: 'umpire' | 'scorer';
  createdAt: string;
  /**
   * Club / official signup tokens minted since the security plan's Task 1.2, and player
   * registration tokens minted since Task 4.3 (reg-links.ts): epoch seconds.
   * It is also the table's TTL attribute, so DynamoDB deletes the expired item some time later;
   * the routes enforce the time themselves (see signup-links.ts).
   */
  expiresAt?: number;
} | null> {
  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: tokenKey(token) }));
  return stripKeys(res.Item);
}

/**
 * Store a player registration token. `expiresAt` is epoch seconds (also the table TTL; see
 * reg-links.ts); omitted only by tests and scripts that need a legacy (never-expiring) item.
 */
export async function putToken(
  token: string,
  tenant: string,
  clubId: string,
  createdAt: string,
  expiresAt?: number,
): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...tokenKey(token),
        tenant,
        clubId,
        createdAt,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      },
    }),
  );
}

/**
 * Store a tenant-wide club self-signup token (kind-tagged, no clubId). `expiresAt` is epoch
 * seconds (also the table TTL); omitted only by tests that need a pre-expiry (legacy) item.
 */
export async function putSignupToken(
  token: string,
  tenant: string,
  createdAt: string,
  expiresAt?: number,
): Promise<void> {
  await assertTenantsNotFenced([tenant]);
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...tokenKey(token),
        tenant,
        kind: 'club-signup',
        createdAt,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      },
    }),
  );
}

/** Store an official self-registration token (kind-tagged + role, no clubId). */
export async function putOfficialSignupToken(
  token: string,
  tenant: string,
  role: 'umpire' | 'scorer',
  createdAt: string,
  expiresAt?: number,
): Promise<void> {
  await assertTenantsNotFenced([tenant]);
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...tokenKey(token),
        tenant,
        kind: 'official-signup',
        role,
        createdAt,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      },
    }),
  );
}

/** Revoke a token so a regenerated reg-link invalidates the previous one. */
export async function deleteToken(token: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: tokenKey(token) }));
}

// ── Pending club signups (security plan Task 1.2) ──

/** A pending signup already holds this club id (another submit won the race). */
export class PendingSignupExistsError extends Error {
  constructor() {
    super('a signup for this club is already pending');
    this.name = 'PendingSignupExistsError';
  }
}

/** The signup row could not be written and did not land; its pointer was taken back. */
export class PendingSignupWriteFailedError extends Error {
  constructor(cause: unknown) {
    super('the signup could not be saved', { cause });
    this.name = 'PendingSignupWriteFailedError';
  }
}

/** How long a decided signup's tombstone is kept (it answers repeated Approve / Reject). */
const SIGNUP_TOMBSTONE_SECONDS = 30 * 24 * 60 * 60;

/**
 * How long a signup may wait for its rep to prove the email. After this an unproven signup is
 * expired: out of the queue, no longer provable, and removed by the next signup or queue read
 * (index.ts sweepExpiredSignups), which also deletes the login it created.
 */
export const SIGNUP_UNPROVEN_MS = 72 * 60 * 60 * 1000;

/**
 * The DynamoDB TTL on an unproven signup row and its pointer: the 72 h expiry plus a week's
 * grace. The TTL is the backstop for a tenant nobody visits; it sits later than the expiry so
 * the lazy sweep, which deletes the login, normally gets to the row first. TTL deletion knows
 * nothing about Cognito.
 */
const SIGNUP_UNPROVEN_TTL_SECONDS = SIGNUP_UNPROVEN_MS / 1000 + 7 * 24 * 60 * 60;

/** The TTL an unproven signup filed at `submittedAt` carries (epoch seconds). */
function unprovenSignupTtl(submittedAt: string): number {
  return Math.floor(Date.parse(submittedAt) / 1000) + SIGNUP_UNPROVEN_TTL_SECONDS;
}

/**
 * File a pending signup and its per-login pointer. The pointer goes first (a pointer to no row
 * is inert: nothing stamps or keeps anything through it), then the row by a conditional put
 * that may replace only a REJECTED tombstone for the same id (a club refused once may sign up
 * again). Anything else under that id is {@link PendingSignupExistsError}, and the pointer is
 * removed again unless the row there is this same login's.
 * No transaction: dynalite (the offline stack and the tests) has no TransactWriteItems.
 */
export async function createPendingSignup(rec: PendingClubSignup): Promise<void> {
  const pointer = signupSubKey(rec.sub, rec.tenant, rec.clubId);
  // Unproven: both rows carry the backstop TTL until markSignupEmailProven removes it.
  const ttl = rec.emailProvenAt ? {} : { expiresAt: unprovenSignupTtl(rec.submittedAt) };
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...pointer,
        tenant: rec.tenant,
        clubId: rec.clubId,
        createdAt: rec.submittedAt,
        ...ttl,
      },
    }),
  );
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...pendingSignupKey(rec.tenant, rec.clubId), ...rec, ...ttl },
        ConditionExpression: 'attribute_not_exists(pk) OR #s = :rejected',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':rejected': 'rejected' },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) {
      // The row write failed for another reason (throttled, a timeout). It may still have
      // landed: then this is a success. Otherwise take the pointer back (best-effort) and
      // throw: the caller removes the login, which needs the pointer gone first. A re-read
      // that fails too leaves both; the pointer's TTL is the backstop.
      let there: PendingClubSignup | null;
      try {
        there = await getPendingSignup(rec.tenant, rec.clubId);
      } catch {
        throw err;
      }
      if (there?.sub === rec.sub && there.submittedAt === rec.submittedAt) return;
      await ddb.send(new DeleteCommand({ TableName: TABLE, Key: pointer })).catch(() => {});
      throw new PendingSignupWriteFailedError(err);
    }
    const there = await getPendingSignup(rec.tenant, rec.clubId);
    if (there?.sub !== rec.sub)
      await ddb.send(new DeleteCommand({ TableName: TABLE, Key: pointer }));
    throw new PendingSignupExistsError();
  }
}

/** One pending-signup row (strongly consistent), or null. */
export async function getPendingSignup(
  tenant: string,
  clubId: string,
): Promise<PendingClubSignup | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: pendingSignupKey(tenant, clubId),
      ConsistentRead: true,
    }),
  );
  return stripKeys<PendingClubSignup>(res.Item);
}

/** Every pending-signup row in a tenant (tombstones included; callers filter on status). */
export async function listPendingSignups(tenant: string): Promise<PendingClubSignup[]> {
  const { pk, skPrefix } = pendingSignupsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
    ConsistentRead: true,
  });
  return items.map((i) => stripKeys<PendingClubSignup>(i)!);
}

/**
 * Decide a pending signup: `pending` → `approved` | `rejected`, by a conditional update, so
 * exactly one of two racing requests wins. The update is bound to the submission the admin
 * checked (`expected`: its login and submit time): a rejected id can be filed again, and a
 * decision read against one submission must never land on the one that replaced it. True for
 * the winner; false when the row is missing, already decided, or another submission (the
 * caller re-reads it to answer).
 */
export async function claimPendingSignup(
  tenant: string,
  clubId: string,
  decision: 'approved' | 'rejected',
  by: string,
  at: string,
  expected: Pick<PendingClubSignup, 'sub' | 'submittedAt'>,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingSignupKey(tenant, clubId),
        UpdateExpression: 'SET #s = :d, decidedAt = :at, decidedBy = :by',
        ConditionExpression:
          'attribute_exists(pk) AND #s = :pending AND #sub = :sub AND submittedAt = :submittedAt',
        ExpressionAttributeNames: { '#s': 'status', '#sub': 'sub' },
        ExpressionAttributeValues: {
          ':d': decision,
          ':at': at,
          ':by': by,
          ':pending': 'pending',
          ':sub': expected.sub,
          ':submittedAt': expected.submittedAt,
        },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** Put an approved-but-not-yet-materialised signup back in the queue (an approve refused). */
export async function reopenPendingSignup(tenant: string, clubId: string): Promise<void> {
  await swallowCcf(() =>
    ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingSignupKey(tenant, clubId),
        UpdateExpression: 'SET #s = :pending REMOVE decidedAt, decidedBy',
        ConditionExpression: 'attribute_exists(pk) AND #s = :approved AND attribute_exists(sub)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':pending': 'pending', ':approved': 'approved' },
      }),
    ),
  );
}

/** Remove one signup's per-login pointer. Idempotent. */
export async function deleteSignupPointer(
  tenant: string,
  clubId: string,
  sub: string,
): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: signupSubKey(sub, tenant, clubId) }));
}

/**
 * Close a decided signup: the per-login pointer goes, then the row becomes a tombstone (status,
 * club id and name, decision and the submit time kept; the rep's name, email, cell, district
 * and login removed) that expires after 30 days. Idempotent. The pointer goes FIRST: until the
 * row is closed it still names the login, so a decision cut short here is finished by the next
 * request (the routes resume a decided row that still has its `sub`).
 */
export async function closePendingSignup(
  tenant: string,
  clubId: string,
  sub: string,
  nowMs = Date.now(),
): Promise<void> {
  await deleteSignupPointer(tenant, clubId, sub);
  await swallowCcf(() =>
    ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingSignupKey(tenant, clubId),
        UpdateExpression:
          'SET expiresAt = :exp REMOVE repName, repEmail, repCell, district, emailProvenAt, createdBySignup, #sub',
        ConditionExpression: 'attribute_exists(pk) AND #s <> :pending',
        ExpressionAttributeNames: { '#s': 'status', '#sub': 'sub' },
        ExpressionAttributeValues: {
          ':exp': Math.floor(nowMs / 1000) + SIGNUP_TOMBSTONE_SECONDS,
          ':pending': 'pending',
        },
      }),
    ),
  );
}

/**
 * Delete an EXPIRED signup: still pending, never proven, filed at or before `cutoffIso`, and
 * still this login's. Conditional, so a rep who proves the email in the same moment keeps the
 * signup. True when this call removed the row (its pointer then goes too).
 */
export async function deleteExpiredPendingSignup(
  tenant: string,
  clubId: string,
  sub: string,
  cutoffIso: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: pendingSignupKey(tenant, clubId),
        ConditionExpression:
          'attribute_exists(pk) AND #s = :pending AND #sub = :sub AND attribute_not_exists(emailProvenAt) AND submittedAt <= :cutoff',
        ExpressionAttributeNames: { '#s': 'status', '#sub': 'sub' },
        ExpressionAttributeValues: { ':pending': 'pending', ':sub': sub, ':cutoff': cutoffIso },
      }),
    );
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: signupSubKey(sub, tenant, clubId) }));
  return true;
}

/** Delete a pending signup outright (a signup undone because its link died mid-request). */
export async function deletePendingSignup(
  tenant: string,
  clubId: string,
  sub: string,
): Promise<void> {
  await batchDelete([pendingSignupKey(tenant, clubId), signupSubKey(sub, tenant, clubId)]);
}

/** The undecided signups a login has filed, across tenants (pointer rows only). */
export async function listSignupPointers(
  sub: string,
): Promise<Array<{ tenant: string; clubId: string }>> {
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p',
    ExpressionAttributeValues: { ':p': signupSubPk(sub) },
    ConsistentRead: true,
  });
  return items.map((i) => ({ tenant: i.tenant as string, clubId: i.clubId as string }));
}

/**
 * Record that a login proved its email: stamp `emailProvenAt` on each of its undecided signups
 * that has none, and drop the unproven TTL from the row and its pointer. A signup past the
 * 72 h expiry ({@link SIGNUP_UNPROVEN_MS}) is not stamped: it is expired, and the rep files
 * again. Called by the PreTokenGen trigger on every token mint, so it is one Query (empty for
 * nearly everyone) plus one conditional update per undecided signup. Returns how many rows it
 * stamped.
 */
export async function markSignupEmailProven(sub: string, at: string): Promise<number> {
  const cutoff = new Date(Date.parse(at) - SIGNUP_UNPROVEN_MS).toISOString();
  let stamped = 0;
  for (const p of await listSignupPointers(sub)) {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: pendingSignupKey(p.tenant, p.clubId),
          UpdateExpression: 'SET emailProvenAt = :at REMOVE expiresAt',
          ConditionExpression:
            'attribute_exists(pk) AND #s = :pending AND #sub = :sub AND attribute_not_exists(emailProvenAt) AND submittedAt > :cutoff',
          ExpressionAttributeNames: { '#s': 'status', '#sub': 'sub' },
          ExpressionAttributeValues: {
            ':at': at,
            ':pending': 'pending',
            ':sub': sub,
            ':cutoff': cutoff,
          },
        }),
      );
      stamped++;
    } catch (err) {
      if (!isCcf(err)) throw err;
      continue;
    }
    // The pointer must now outlive the TTL too: it is what keeps a proven login from being
    // treated as unused.
    await swallowCcf(() =>
      ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: signupSubKey(sub, p.tenant, p.clubId),
          UpdateExpression: 'REMOVE expiresAt',
          ConditionExpression: 'attribute_exists(pk)',
        }),
      ),
    );
  }
  return stamped;
}

/** Erasure: every pending-signup row of a tenant, and the pointer row of each undecided one. */
async function listPendingSignupKeys(tenant: string): Promise<Array<{ pk: string; sk: string }>> {
  const keys: Array<{ pk: string; sk: string }> = [];
  for (const r of await listPendingSignups(tenant)) {
    keys.push(pendingSignupKey(tenant, r.clubId));
    if (r.sub) keys.push(signupSubKey(r.sub, tenant, r.clubId));
  }
  return keys;
}

const SIGNUP_WINDOW_MS = 60 * 60 * 1000;

/**
 * Hourly signup rate cap, kept on the TOKEN# item itself (no extra row to revoke).
 * Returns whether this signup is allowed. Two conditional updates, no read:
 *   1. start a fresh window (count = 1) when none exists or the current one aged out;
 *   2. otherwise increment under `signupCount < limit`.
 * Both writes are condition-guarded so concurrent requests can't blow past the cap
 * mid-window. At a window boundary two racers can both "win" the reset (the second
 * overwrites count back to 1) — that under-counts by the race width, which only ever
 * ADMITS a request the cap might have refused; it never blocks a legitimate one.
 * `attribute_exists(pk)` in step 1 (and the attribute reads in step 2) make a revoked
 * token fail both conditions → false. The caller surfaces false as a 429, so a token
 * revoked between route validation and this bump reads as "try later" rather than
 * "link dead" — a one-request-wide race, denied either way; the next attempt 404s
 * at validation.
 */
export async function bumpSignupTokenCounter(
  token: string,
  nowIso: string,
  limit: number,
): Promise<boolean> {
  return bumpTokenWindowCounter(token, nowIso, limit, SIGNUP_WINDOW_MS, {
    start: 'signupWindowStart',
    count: 'signupCount',
  });
}

/**
 * Daily cap on club signups through one link, on the TOKEN# item beside the hourly one. Unproven
 * signups no longer count toward the queue cap, so this is what bounds how many junk signups
 * (and unproven logins) one leaked link can file. Same two-step discipline as
 * {@link bumpSignupTokenCounter}.
 */
export async function bumpSignupTokenDailyCounter(
  token: string,
  nowIso: string,
  limit: number,
): Promise<boolean> {
  return bumpTokenWindowCounter(token, nowIso, limit, 24 * SIGNUP_WINDOW_MS, {
    start: 'signupDayStart',
    count: 'signupDayCount',
  });
}

/** The window/increment steps shared by the signup-token caps (see bumpSignupTokenCounter). */
async function bumpTokenWindowCounter(
  token: string,
  nowIso: string,
  limit: number,
  windowMs: number,
  attrs: { start: string; count: string },
): Promise<boolean> {
  const cutoff = new Date(new Date(nowIso).getTime() - windowMs).toISOString();
  const names = { '#start': attrs.start, '#count': attrs.count };
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: tokenKey(token),
        UpdateExpression: 'SET #start = :now, #count = :one',
        ConditionExpression:
          'attribute_exists(pk) AND (attribute_not_exists(#start) OR #start < :cutoff)',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ':now': nowIso, ':one': 1, ':cutoff': cutoff },
      }),
    );
    return true;
  } catch (err: unknown) {
    if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: tokenKey(token),
        UpdateExpression: 'SET #count = #count + :one',
        ConditionExpression: '#start >= :cutoff AND #count < :limit',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ':one': 1, ':cutoff': cutoff, ':limit': limit },
      }),
    );
    return true;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Per-destination-club hourly cap on inbound cross-club self-registrations. Where the
 * token counter throttles a single link, this throttles a single VICTIM club regardless
 * of which (or how many) links an attacker holds — so a leaked link can't be used to
 * spam another club's roster past this cap. The counter rides on the club META item
 * (definitely-exists, validated by the route just before, and swept with the club on
 * erasure) under `inboundReg*` attributes, using the same two-step window/increment race
 * discipline as bumpSignupTokenCounter: a window-boundary race only ever ADMITS a request
 * the cap might have refused, never blocks a legitimate one.
 */
export async function bumpClubInboundCounter(
  tenant: string,
  clubId: string,
  nowIso: string,
  limit: number,
): Promise<boolean> {
  return bumpClubWindowCounter(tenant, clubId, nowIso, limit, {
    start: 'inboundRegWindowStart',
    count: 'inboundRegCount',
  });
}

/**
 * Per-SOURCE-club hourly cap on self-registrations naming a club as the previous one. The
 * inbound counter above throttles the club a player registers INTO; this throttles the club a
 * registration points AT, which since the declared-previous-club rule is a separate write
 * primitive: naming a club opens a pending clearance in its queue whether or not it has ever
 * heard of the player. Without this, one leaked link is worth ~REGISTRATIONS_PER_HOUR junk
 * clearances aimed at a single victim club, and the union's only disposal is a manual two-step
 * per item. The inbound cap does not cover it — that one is keyed on the destination and is
 * skipped entirely when the player registers into the link club's own roster.
 */
export async function bumpClubSourceCounter(
  tenant: string,
  clubId: string,
  nowIso: string,
  limit: number,
): Promise<boolean> {
  return bumpClubWindowCounter(tenant, clubId, nowIso, limit, {
    start: 'sourceRegWindowStart',
    count: 'sourceRegCount',
  });
}

/**
 * Read-only companion to bumpClubSourceCounter: is this club's source window already at its
 * limit? Split from the bump because the two happen at different moments — the CHECK guards the
 * request before any work, the BUMP happens only once a clearance was actually opened.
 *
 * Charging on attempt instead would hand an attacker a cheaper weapon than the one the cap
 * exists to remove: replaying one fabricated identity produces a duplicate-clearance 409 every
 * time after the first, and if each of those spent a slot, ~30 requests would exhaust a club's
 * hourly quota and start refusing GENUINE players naming that club. The cap must bound
 * clearances landing in a club's queue, not attempts aimed at it.
 *
 * The gap between check and bump can admit a few over the limit under concurrency — the same
 * tolerance bumpClubWindowCounter already documents, and in the safe direction.
 */
export async function isClubSourceCapped(
  tenant: string,
  clubId: string,
  nowIso: string,
  limit: number,
): Promise<boolean> {
  const club = await getClub(tenant, clubId);
  if (!club) return false;
  const row = club as unknown as { sourceRegWindowStart?: string; sourceRegCount?: number };
  const cutoff = new Date(new Date(nowIso).getTime() - SIGNUP_WINDOW_MS).toISOString();
  // A window that has aged out is no window at all — the next bump opens a fresh one.
  if (!row.sourceRegWindowStart || row.sourceRegWindowStart < cutoff) return false;
  return (row.sourceRegCount ?? 0) >= limit;
}

/**
 * Shared window/increment discipline for the per-club caps. Two steps, deliberately: open a
 * fresh window if none is live, otherwise increment within it. A window-boundary race only ever
 * ADMITS a request the cap might have refused, never blocks a legitimate one. Parameterised
 * rather than copied so the subtle part exists once.
 */
async function bumpClubWindowCounter(
  tenant: string,
  clubId: string,
  nowIso: string,
  limit: number,
  attrs: { start: string; count: string },
): Promise<boolean> {
  const cutoff = new Date(new Date(nowIso).getTime() - SIGNUP_WINDOW_MS).toISOString();
  const names = { '#start': attrs.start, '#count': attrs.count };
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: clubKey(tenant, clubId),
        UpdateExpression: 'SET #start = :now, #count = :one',
        ConditionExpression:
          'attribute_exists(pk) AND (attribute_not_exists(#start) OR #start < :cutoff)',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ':now': nowIso, ':one': 1, ':cutoff': cutoff },
      }),
    );
    return true;
  } catch (err: unknown) {
    if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: clubKey(tenant, clubId),
        UpdateExpression: 'SET #count = #count + :one',
        ConditionExpression: '#start >= :cutoff AND #count < :limit',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ':one': 1, ':cutoff': cutoff, ':limit': limit },
      }),
    );
    return true;
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * SET or REMOVE the tenant's club-signup-link pointer via a targeted UpdateExpression
 * (modeled on updateSupportCopy) — never a whole-config read-modify-write, so a
 * concurrent Settings save can't clobber it (TenantConfig has no version guard).
 * Throws ConditionalCheckFailedException when the CONFIG row doesn't exist.
 */
export async function updateClubSignupLink(
  tenant: string,
  link: SignupLinkPointer | null,
): Promise<void> {
  // fence: turning a link off always works; storing one is a grant.
  if (link) await assertTenantsNotFenced([tenant]);
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: tenantConfigKey(tenant),
      ...(link
        ? {
            UpdateExpression: 'SET clubSignupLink = :v',
            ExpressionAttributeValues: { ':v': link },
          }
        : { UpdateExpression: 'REMOVE clubSignupLink' }),
      ConditionExpression: 'attribute_exists(pk)',
    }),
  );
}

/**
 * SET or REMOVE one role's official-signup-link pointer with targeted updates (like
 * updateClubSignupLink), so a concurrent Settings save can't clobber or resurrect it.
 * The map is created on first use; removing from a config without the map is a no-op.
 */
export async function updateOfficialSignupLink(
  tenant: string,
  role: 'umpire' | 'scorer',
  link: SignupLinkPointer | null,
): Promise<void> {
  // fence: turning a link off always works; storing one is a grant.
  if (link) await assertTenantsNotFenced([tenant]);
  const Key = tenantConfigKey(tenant);
  if (link) {
    await ddb
      .send(
        new UpdateCommand({
          TableName: TABLE,
          Key,
          UpdateExpression: 'SET officialSignupLinks = :empty',
          ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(officialSignupLinks)',
          ExpressionAttributeValues: { ':empty': {} },
        }),
      )
      .catch((err) => {
        if (!isCcf(err)) throw err;
      });
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key,
        UpdateExpression: 'SET officialSignupLinks.#r = :v',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#r': role },
        ExpressionAttributeValues: { ':v': link },
      }),
    );
    return;
  }
  await ddb
    .send(
      new UpdateCommand({
        TableName: TABLE,
        Key,
        UpdateExpression: 'REMOVE officialSignupLinks.#r',
        ConditionExpression: 'attribute_exists(pk) AND attribute_exists(officialSignupLinks)',
        ExpressionAttributeNames: { '#r': role },
      }),
    )
    .catch((err) => {
      if (!isCcf(err)) throw err;
    });
}

// ── Users ──

export async function getUser(
  sub: string,
  opts: { consistent?: boolean } = {},
): Promise<UserProfile | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: userKey(sub),
      ...(opts.consistent ? { ConsistentRead: true } : {}),
    }),
  );
  return stripKeys<UserProfile>(res.Item);
}

/**
 * The sign-in email of these users' profiles, by sub: BatchGet of the USER# META rows, 100
 * keys a call, unprocessed keys retried a few times. A sub with no profile (an erased or
 * offboarded user) is absent from the map. Never a scan. Only the email: a profile's
 * `displayName` is self-reported, so it never labels who did something (ADR 0023).
 */
export async function getUserDisplays(subs: string[]): Promise<Map<string, { email: string }>> {
  const out = new Map<string, { email: string }>();
  const unique = [...new Set(subs.filter(Boolean))];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += 100) chunks.push(unique.slice(i, i + 100));
  await Promise.all(
    chunks.map(async (chunk) => {
      let keys: Array<Record<string, unknown>> = chunk.map((sub) => userKey(sub));
      for (let attempt = 0; attempt < 4 && keys.length; attempt++) {
        const res = await ddb.send(
          new BatchGetCommand({
            RequestItems: {
              [TABLE]: {
                Keys: keys,
                ProjectionExpression: '#sub, email',
                ExpressionAttributeNames: { '#sub': 'sub' },
              },
            },
          }),
        );
        for (const item of res.Responses?.[TABLE] ?? [])
          if (typeof item.sub === 'string')
            out.set(item.sub, { email: typeof item.email === 'string' ? item.email : '' });
        keys = (res.UnprocessedKeys?.[TABLE]?.Keys ?? []) as typeof keys;
        if (keys.length) await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
      }
      if (keys.length) throw new Error(`getUserDisplays: ${keys.length} keys left unprocessed`);
    }),
  );
  return out;
}

/**
 * Reconcile the per-membership TENANT# marker items against a user's current
 * memberships: upsert a marker for every membership (refreshing a changed
 * role/email), delete markers for revoked memberships. Best-effort and idempotent —
 * re-converges on the next call, so a partial failure self-heals. Shared by
 * `putUser` and the transactional admin-delta write so both keep markers in sync.
 */
async function reconcileUserMarkers(user: UserProfile): Promise<void> {
  // fence: markers mirror a profile its callers (putUser, writeUserWithAdminDelta,
  // putUserIfMembershipsUnchanged, pruneAdminMembership) already passed through the guard.
  const existing = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': userKey(user.sub).pk, ':s': 'TENANT#' },
    }),
  );
  const wanted = new Set(user.memberships.map((m) => m.tenantId));
  const have = new Set((existing.Items ?? []).map((i) => String(i.sk).slice('TENANT#'.length)));

  const writes: Promise<unknown>[] = [];
  // Upsert a marker for every current membership — unconditionally, so a changed
  // role/email on an existing membership refreshes the marker (not just new ones).
  // The PLATFORM membership (tenantId '*') is skipped SYMMETRICALLY (no upsert
  // here, no revoked-delete below): '*' is not a tenant, so an operator must
  // never surface in any tenant roster listing — and a legacy '*' marker is
  // likewise left alone rather than "reconciled".
  for (const m of user.memberships) {
    if (m.tenantId === PLATFORM_TENANT) continue;
    writes.push(
      ddb.send(
        new PutCommand({
          TableName: TABLE,
          Item: {
            ...userTenantMarkerKey(user.sub, m.tenantId),
            ...userGsi1(m.tenantId, user.email),
            sub: user.sub,
            email: user.email,
            role: m.role,
          },
        }),
      ),
    );
  }
  // Remove markers for revoked memberships ('*' markers are ignored — see above).
  for (const tenantId of have) {
    if (tenantId === PLATFORM_TENANT) continue;
    if (!wanted.has(tenantId)) {
      writes.push(
        ddb.send(
          new DeleteCommand({ TableName: TABLE, Key: userTenantMarkerKey(user.sub, tenantId) }),
        ),
      );
    }
  }

  // The operator marker rides its OWN namespace (PLATFORM#OPERATORS), so operators stay
  // invisible to every tenant roster query while still being enumerable — which tenant
  // creation needs in order to auto-grant admin without scanning the whole table.
  const isOperator = user.memberships.some(
    (m) => m.tenantId === PLATFORM_TENANT && m.role === 'operator',
  );
  writes.push(
    isOperator
      ? ddb.send(
          new PutCommand({
            TableName: TABLE,
            Item: {
              ...operatorMarkerKey(user.sub),
              ...operatorGsi1(user.email),
              sub: user.sub,
              email: user.email,
            },
          }),
        )
      : // Unconditional delete: an operator demoted to nothing must stop being enumerated,
        // and deleting a key that was never there is a no-op.
        ddb.send(new DeleteCommand({ TableName: TABLE, Key: operatorMarkerKey(user.sub) })),
  );

  await Promise.all(writes);
}

/**
 * Every platform operator, via the PLATFORM#OPERATORS marker index.
 *
 * Used by tenant creation to auto-grant tenant-admin. Deliberately NOT reachable through
 * `listTenantUsers` — operators are not members of any tenant, and conflating the two
 * would leak them into tenant user lists.
 */
export async function listOperators(): Promise<Array<{ sub: string; email: string }>> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': OPERATORS_GSI1PK },
  });
  return items.map((i) => ({ sub: String(i.sub), email: String(i.email) }));
}

/**
 * Upsert a user: the META item (memberships = source of truth) plus one
 * tenant-marker item per membership so the user is listable under EVERY tenant
 * they belong to. Reconciles markers: removes markers for tenants no longer in
 * `memberships`, adds markers for new ones.
 */
export async function putUser(user: UserProfile): Promise<void> {
  await guardMembershipWrite(user);
  const next = withFreshMembershipsRev(user);
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      // META item carries memberships; no gsi1 (markers do the indexing).
      Item: { ...userKey(user.sub), ...next },
    }),
  );
  await reconcileUserMarkers(next);
}

/**
 * The profile with a NEW membershipsRev. Every whole-item META write goes through this, so
 * putUserIfMembershipsUnchanged notices any write since its read (types.UserProfile).
 */
function withFreshMembershipsRev(user: UserProfile): UserProfile {
  return { ...user, membershipsRev: randomUUID() };
}

/**
 * Set the user's display name (already normalised) on the USER# META item, and nothing else:
 * a targeted update, so it never races a membership change the way a whole-profile put would.
 * An existing profile is updated (`attribute_exists(pk)`). Returns whether it was written.
 *
 * With `createAs`, a MISSING profile is created to hold the name — conditionally
 * (`attribute_not_exists(pk)`), so it can never replace a profile written meanwhile, and with NO
 * memberships: access is granted by invites and the token, never by this write (a profile
 * deleted by an offboard while the token was still valid must not come back with its access).
 * A profile can be missing for a caller the token alone admits — the offline stack's dev-auth
 * identities, which no invite ever wrote — so only the offline stack passes `createAs` (the
 * route's `rememberDisplayName`). If the create loses a race, the update is retried once.
 */
export async function setUserDisplayName(
  sub: string,
  displayName: string,
  createAs?: { email: string },
): Promise<boolean> {
  // fence: the name only; a profile it creates holds no membership.
  const update = async () => {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: userKey(sub),
          UpdateExpression: 'SET displayName = :n',
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeValues: { ':n': displayName },
        }),
      );
      return true;
    } catch (err) {
      if (isCcf(err)) return false;
      throw err;
    }
  };
  if (await update()) return true;
  if (!createAs) return false;
  const profile: UserProfile = {
    sub,
    email: createAs.email,
    memberships: [],
    onboardingSeen: {},
    displayName,
  };
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...userKey(sub), ...profile },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if (!isCcf(err)) throw err;
    return update();
  }
}

/**
 * Stamp the user's first-ever sign-in. Writes `lastLoginAt` on the USER# META item
 * exactly ONCE per lifetime via `attribute_not_exists(lastLoginAt)` — subsequent
 * token refreshes hit the condition and no-op. Best-effort: swallows the conditional
 * failure AND every other error, because the caller (PreTokenGen) must never let a
 * failed write block token issuance / sign-in. Returns nothing.
 */
export async function stampFirstLogin(sub: string): Promise<void> {
  // fence: one non-membership field of an existing profile.
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: userKey(sub),
        UpdateExpression: 'SET lastLoginAt = :now',
        // Once-per-lifetime: only the first sign-in (no lastLoginAt yet) writes.
        // attribute_exists(pk) keeps us from materializing a bare USER# row for a
        // user with no DynamoDB profile (e.g. a token minted before provisioning).
        ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(lastLoginAt)',
        ExpressionAttributeValues: { ':now': new Date().toISOString() },
      }),
    );
  } catch {
    // Expected on every refresh after the first sign-in (condition fails), and we
    // additionally swallow ALL errors: a sign-in must never break on this best-effort
    // status stamp. Not logged — the condition failure is the common, benign case.
  }
}

/**
 * Set (or, with null, remove) a user's own `cell` on the USER# META item, touching no other
 * attribute, so a concurrent membership write is never overwritten. Returns false when the
 * user has no stored profile (nothing is written; the caller creates one).
 */
/**
 * Set (or with null, remove) a user's own display name (`PUT /me/name`). Touches only `name`,
 * so a concurrent membership edit is never overwritten. False when the profile doesn't exist.
 */
export async function setUserName(sub: string, name: string | null): Promise<boolean> {
  // fence: one non-membership field of an existing profile.
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: userKey(sub),
        ...(name
          ? {
              UpdateExpression: 'SET #n = :n',
              ExpressionAttributeNames: { '#n': 'name' },
              ExpressionAttributeValues: { ':n': name },
            }
          : { UpdateExpression: 'REMOVE #n', ExpressionAttributeNames: { '#n': 'name' } }),
        ConditionExpression: 'attribute_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if ((err as Error)?.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Merge walkthrough "seen" flags into a user's own `onboardingSeen` (`PATCH /me`). Writes only
 * that map, conditioned on the profile existing, so it never recreates a deleted (removed or
 * erased) profile, never re-adds tenant markers and never overwrites a concurrent membership
 * edit. Returns the profile as stored after the write, or null when there is no profile.
 */
export async function mergeUserOnboardingSeen(
  sub: string,
  seen: Record<string, boolean>,
): Promise<UserProfile | null> {
  // fence: one non-membership field of an existing profile.
  const existing = await getUser(sub);
  if (!existing) return null;
  const merged = { ...(existing.onboardingSeen ?? {}), ...seen };
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: userKey(sub),
        UpdateExpression: 'SET onboardingSeen = :s',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':s': merged },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return stripKeys<UserProfile>(res.Attributes);
  } catch (err) {
    if ((err as Error)?.name === 'ConditionalCheckFailedException') return null;
    throw err;
  }
}

export async function setUserCell(sub: string, cell: string | null): Promise<boolean> {
  // fence: one non-membership field of an existing profile.
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: userKey(sub),
        ...(cell
          ? { UpdateExpression: 'SET cell = :c', ExpressionAttributeValues: { ':c': cell } }
          : { UpdateExpression: 'REMOVE cell' }),
        ConditionExpression: 'attribute_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if ((err as Error)?.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Count a tenant's admins from the AUTHORITATIVE source (each user's `memberships`,
 * never the possibly-stale marker `role`) and write it to CONFIG.adminCount. Used to
 * lazily backfill the counter on legacy tenants before the lockout guard runs, and as
 * a repair. Returns the freshly-counted value.
 */
export async function recountAdmins(tenant: string): Promise<number> {
  const roster = await listTenantUsers(tenant);
  const profiles = await Promise.all(roster.map((u) => getUser(u.sub)));
  const count = profiles.filter((p) =>
    p?.memberships.some((m) => m.tenantId === tenant && m.role === 'admin'),
  ).length;
  // fence: a count of existing admins grants nothing; attribute_exists so it never re-creates
  // a CONFIG row an erasure removed.
  await swallowCcf(() =>
    ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: tenantConfigKey(tenant),
        UpdateExpression: 'SET adminCount = :n',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':n': count },
      }),
    ),
  );
  return count;
}

/**
 * Conditionally decrement CONFIG.adminCount by one, refusing to drop below one admin
 * (the same `adminCount > 1` guard the transactional path uses). Used for a FULL
 * offboard DELETE, where the user's META item is deleted (not written) so there's no
 * user write to bundle into a transaction — the count is the only thing to adjust here.
 * Throws {@link LastAdminError} when it would remove the last admin.
 */
export async function decrementAdminCount(tenant: string): Promise<void> {
  // fence: a removal. With the CONFIG row gone (an erasure) there is nothing to count.
  try {
    await guardedConfigUpdate(tenant, {
      UpdateExpression: 'ADD adminCount :neg',
      ConditionExpression: 'attribute_exists(pk) AND adminCount > :one',
      ExpressionAttributeValues: { ':neg': -1, ':one': 1 },
    });
  } catch (err) {
    if (err instanceof TenantConfigMissingError) return;
    throw err;
  }
}

/**
 * An adminCount update found no CONFIG row (every such update is `attribute_exists(pk)`, so it
 * never re-creates one an erasure removed). Removals carry on without the count; grants fail.
 */
export class TenantConfigMissingError extends Error {
  constructor(public tenant: string) {
    super(`tenant "${tenant}" has no config`);
    this.name = 'TenantConfigMissingError';
  }
}

async function configExists(tenant: string): Promise<boolean> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: tenantConfigKey(tenant),
      ConsistentRead: true,
      ProjectionExpression: 'pk',
    }),
  );
  return !!res.Item;
}

/** A grant that met no CONFIG row: an unfinished erasure (fenced), or a tenant that is gone. */
async function grantWithoutConfig(tenant: string): Promise<never> {
  if (await tenantFenced(tenant)) throw new TenantErasureUnfinishedError(tenant);
  throw new TenantConfigMissingError(tenant);
}

/**
 * Write a user's META item only if nobody has written its memberships since the caller read
 * `prev` (null = there was no USER# record), then reconcile the markers. The guard is
 * `membershipsRev`, which every whole-item META write replaces with a fresh token
 * (withFreshMembershipsRev). False when another write got there first, or the profile was
 * deleted: the caller re-reads (strongly) and tries again. Used by the signup approval, so a
 * revoke or another approval landing in between is never overwritten.
 */
export async function putUserIfMembershipsUnchanged(
  user: UserProfile,
  prev: UserProfile | null,
): Promise<boolean> {
  await assertTenantsNotFenced(grantedTenants(prev, user));
  const rev = prev?.membershipsRev;
  const next = withFreshMembershipsRev(user);
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...userKey(user.sub), ...next },
        ...(prev === null
          ? { ConditionExpression: 'attribute_not_exists(pk)' }
          : rev === undefined
            ? {
                ConditionExpression:
                  'attribute_exists(pk) AND attribute_not_exists(membershipsRev)',
              }
            : {
                ConditionExpression: 'membershipsRev = :rev',
                ExpressionAttributeValues: { ':rev': rev },
              }),
      }),
    );
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
  await reconcileUserMarkers(next);
  return true;
}

/**
 * Write a user's META item and adjust the tenant's CONFIG.adminCount ATOMICALLY in a
 * single TransactWriteItems, then reconcile the user's TENANT# markers.
 *
 * `adminDelta` is +1 (invite-as-admin / promote rep→admin), -1 (demote admin→rep /
 * remove an admin), or 0 (no role-tier change). For a -1 the CONFIG update carries
 * `ConditionExpression: adminCount > :one`, so the transaction is REJECTED — and the
 * user write rolled back — when it would drop the tenant to zero admins, surfacing as
 * {@link LastAdminError}. This makes the last-admin lockout race-free (no TOCTOU on a
 * point-in-time count). For +1/-1 the CONFIG must already carry adminCount; callers
 * backfill via recountAdmins first when it's absent (a legacy tenant).
 *
 * Markers are reconciled AFTER the transaction (they're a derived index, not part of
 * the atomic invariant) — same best-effort, self-healing reconciliation putUser uses.
 */
export async function writeUserWithAdminDelta(
  user: UserProfile,
  tenant: string,
  adminDelta: -1 | 0 | 1,
): Promise<void> {
  if (adminDelta === 0) {
    await putUser(user);
    return;
  }
  // The membership guard (a grant in a fenced tenant is refused); +1 also checks the fence
  // inside the transaction below, so the refusal is atomic with the write.
  await guardMembershipWrite(user);
  const configUpdate: AdminCountUpdate =
    adminDelta === 1
      ? {
          UpdateExpression: 'ADD adminCount :one',
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeValues: { ':one': 1 },
        }
      : {
          // Decrement guarded: refuse to go below one admin (last-admin lockout).
          UpdateExpression: 'ADD adminCount :neg',
          ConditionExpression: 'attribute_exists(pk) AND adminCount > :one',
          ExpressionAttributeValues: { ':neg': -1, ':one': 1 },
        };

  if (localEndpoint) {
    // Local DynamoDB (dynalite) has no TransactWriteItems support. Fall back to the
    // CONFIG update FIRST (its ConditionExpression still enforces the last-admin guard
    // on a decrement), then the user write. Not atomic — a crash between the two can
    // drift adminCount — but recountAdmins repairs it and this path is OFFLINE/TEST
    // only (production always has the real endpoint → the transaction below).
    try {
      await guardedConfigUpdate(tenant, configUpdate);
    } catch (err) {
      if (!(err instanceof TenantConfigMissingError)) throw err;
      // No CONFIG row: a demotion still lands (removal), a promotion does not.
      if (adminDelta === 1) await grantWithoutConfig(tenant);
    }
    await putUser(user);
    return;
  }

  const next = withFreshMembershipsRev(user);
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLE,
              Item: { ...userKey(user.sub), ...next },
            },
          },
          {
            Update: {
              TableName: TABLE,
              Key: tenantConfigKey(tenant),
              ...configUpdate,
            },
          },
          ...(adminDelta === 1 ? [fenceConditionCheck(tenant)] : []),
        ],
      }),
    );
  } catch (err: unknown) {
    const name = (err as { name?: string }).name;
    const reasons = cancellationCodes(err);
    if (reasons?.[2] === 'ConditionalCheckFailed') throw new TenantErasureUnfinishedError(tenant);
    // A guarded decrement that hit the floor cancels the whole transaction (so the
    // user write is rolled back too) — surface it as the typed last-admin error. A missing
    // CONFIG row fails the same condition: a demotion then lands without the count, a
    // promotion is refused.
    if (name === 'ConditionalCheckFailedException' || name === 'TransactionCanceledException') {
      if (!(await configExists(tenant))) {
        if (adminDelta === 1) await grantWithoutConfig(tenant);
        await putUser(user);
        return;
      }
      throw new LastAdminError();
    }
    throw err;
  }
  await reconcileUserMarkers(next);
}

/**
 * Apply a (possibly conditional) adminCount UpdateCommand to CONFIG, mapping a failed
 * `adminCount > 1` decrement guard to {@link LastAdminError}. Shared by the
 * dynalite fallback in writeUserWithAdminDelta and by decrementAdminCount.
 */
interface AdminCountUpdate {
  UpdateExpression: string;
  ConditionExpression?: string;
  ExpressionAttributeValues: Record<string, number>;
}

async function guardedConfigUpdate(tenant: string, update: AdminCountUpdate): Promise<void> {
  // fence: every caller is a removal or runs the grant guard itself; the update is always
  // attribute_exists(pk), so a missing row surfaces as TenantConfigMissingError, not a create.
  try {
    await ddb.send(
      new UpdateCommand({ TableName: TABLE, Key: tenantConfigKey(tenant), ...update }),
    );
  } catch (err: unknown) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
      if (!(await configExists(tenant))) throw new TenantConfigMissingError(tenant);
      throw new LastAdminError();
    }
    throw err;
  }
}

/**
 * Prune one orphaned admin membership (a membership whose Cognito user is gone). The
 * caller passes `user` with this tenant's membership ALREADY removed; this writes that
 * META + `ADD adminCount -1` ATOMICALLY, then reconciles markers.
 *
 * UNLIKE the guarded decrement this is UNCONDITIONAL — removing a phantom admin must
 * always succeed (a tenant whose only "admin" was a phantom is already locked out, and
 * we still want the counter to reflect zero real admins). Using an `ADD` delta (never a
 * recompute-SET) keeps it race-free with concurrent invite/promote/remove; a double-prune
 * from two concurrent reconciles only drifts the counter LOW — the safe direction — and is
 * repaired by the next backfill. It NEVER deletes the user, so a multi-tenant user keeps
 * their other memberships; an emptied META item is harmless (no markers ⇒ unlistable) and
 * the reconcile CLI fully removes it.
 */
export async function pruneAdminMembership(user: UserProfile, tenant: string): Promise<void> {
  // A removal, so the fence never refuses it; guardMembershipWrite still refuses a `user`
  // that grants something elsewhere.
  await guardMembershipWrite(user);
  const decrement: AdminCountUpdate = {
    UpdateExpression: 'ADD adminCount :neg',
    // Never re-create a CONFIG row an erasure removed: no row, no count to adjust.
    ConditionExpression: 'attribute_exists(pk)',
    ExpressionAttributeValues: { ':neg': -1 },
  };
  if (localEndpoint) {
    // dynalite has no TransactWriteItems — same non-atomic offline fallback shape as
    // writeUserWithAdminDelta (test/offline only; production uses the transaction below).
    try {
      await guardedConfigUpdate(tenant, decrement);
    } catch (err) {
      if (!(err instanceof TenantConfigMissingError)) throw err;
    }
    await putUser(user);
    return;
  }
  const next = withFreshMembershipsRev(user);
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: TABLE, Item: { ...userKey(user.sub), ...next } } },
          { Update: { TableName: TABLE, Key: tenantConfigKey(tenant), ...decrement } },
        ],
      }),
    );
  } catch (err) {
    if (cancellationCodes(err)?.[1] !== 'ConditionalCheckFailed') throw err;
    // No CONFIG row: the removal still lands, without a count.
    await putUser(user);
    return;
  }
  await reconcileUserMarkers(next);
}

/**
 * Delete a user fully: every row in their `USER#<sub>` partition — the META record, every
 * TENANT# roster marker and the PLATFORM#OPERATOR marker — so an offboarded user leaves no
 * listable trace in any tenant roster or in the operators index. Their Cognito account is
 * removed separately. (eraseTenantData deletes a single tenant's marker without touching
 * META — different intent; this is the whole-user delete.)
 *
 * The whole partition goes because every row in it exists only to describe this user (see
 * keys.ts: userKey, userTenantMarkerKey, operatorMarkerKey), and every caller is a full
 * offboard with no membership left to keep.
 */
export async function deleteUser(sub: string): Promise<void> {
  const rows = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p',
    ExpressionAttributeValues: { ':p': userKey(sub).pk },
    ProjectionExpression: 'pk, sk',
    // Strongly consistent: a profile written just before (signup rollback) must be seen and
    // deleted, not missed by an eventually consistent read.
    ConsistentRead: true,
  });
  await Promise.all(
    rows.map((i) =>
      ddb.send(
        new DeleteCommand({ TableName: TABLE, Key: { pk: i.pk as string, sk: i.sk as string } }),
      ),
    ),
  );
}

/** List a tenant's users for offboarding/erasure (via the marker items). */
export async function listTenantUsers(
  tenant: string,
): Promise<Array<{ sub: string; email: string; role: string }>> {
  const items = await queryAll({
    TableName: TABLE,
    IndexName: 'gsi1',
    KeyConditionExpression: 'gsi1pk = :p',
    ExpressionAttributeValues: { ':p': usersListGsi1pk(tenant) },
  });
  return items.map((i) => ({
    sub: String(i.sub),
    email: String(i.email),
    role: String(i.role),
  }));
}

// ── Tenant erasure (POPIA offboarding) ──

/** Retries per chunk for UnprocessedItems before batchDelete gives up and throws. */
const BATCH_DELETE_RETRIES = 5;

/**
 * Batch-delete keys in chunks of 25 (the BatchWrite limit). BatchWrite reports
 * throttled writes via UnprocessedItems instead of throwing, so each chunk retries
 * its leftovers with bounded backoff — silently dropping them would leave residue
 * an erase promised to remove (POPIA) and break the re-deletable invariant the
 * club/tenant cascades rely on. Keys still unprocessed after the retries are an
 * error, not a shrug: the caller must know the erase did NOT complete.
 */
export async function batchDelete(keys: Array<{ pk: string; sk: string }>): Promise<void> {
  for (let i = 0; i < keys.length; i += 25) {
    let requests = keys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } }));
    for (let attempt = 0; requests.length > 0; attempt++) {
      const res = await ddb.send(new BatchWriteCommand({ RequestItems: { [TABLE]: requests } }));
      const unprocessed = res.UnprocessedItems?.[TABLE] ?? [];
      if (unprocessed.length === 0) break;
      if (attempt >= BATCH_DELETE_RETRIES) {
        throw new Error(
          `batchDelete: ${unprocessed.length} keys still unprocessed after ${BATCH_DELETE_RETRIES} retries`,
        );
      }
      // Linear backoff is enough: erases are rare, admin-triggered, and not latency-bound.
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      requests = unprocessed as typeof requests;
    }
  }
}

/**
 * The group the erase-tenant member step empties before eraseTenantData runs (deleteUser /
 * putUser drop this tenant's marker), so the plan reports it apart from the table-items total.
 */
const MEMBER_STEP_GROUP = 'user markers';

/** A tenant's club / official signup tokens (global TOKEN# items), named by its config. */
function signupTokensOf(config: TenantConfig | null): string[] {
  const tokens: string[] = [];
  if (config?.clubSignupLink?.token) tokens.push(config.clubSignupLink.token);
  for (const link of Object.values(config?.officialSignupLinks ?? {}))
    if (link?.token) tokens.push(link.token);
  return tokens;
}

/** One table key of a tenant erasure, with the group the plan (`--dry-run`) counts it under. */
interface ErasureKey {
  group: string;
  key: { pk: string; sk: string };
}

/**
 * Everything a tenant erasure removes, read but not touched: the one list both
 * {@link planTenantErasure} (counts it) and {@link eraseTenantData} (deletes it) use, so a
 * rehearsal cannot drift from the real thing. No table Scan: each known partition/index is
 * queried.
 */
/**
 * Club ids an erasure run has seen, carried from pass to pass (runTenantErasure). Rows keyed
 * under a club (players, clearances, reviews…) are found by walking each club, and the club
 * listing comes from gsi1: once a club row is deleted, a row written into its partition later
 * (a request in flight when the fence went up) would never be listed again. So every club id
 * seen in any pass is walked in every later pass, listed or not.
 */
export type ErasureClubIds = Set<string>;

async function collectTenantErasure(
  tenant: string,
  seenClubIds: ErasureClubIds = new Set(),
): Promise<{
  address: TenantPublicAddress | null;
  config: TenantConfig | null;
  /** Club / official signup tokens (global TOKEN# items) revoked before the config goes. */
  tokens: string[];
  /** Unique keys; a key collected twice keeps its first group. */
  keys: ErasureKey[];
  objectKeys: string[];
  prefixes: string[];
}> {
  const address = await getTenantPublicAddress(tenant);
  const config = await getTenantConfig(tenant);
  const tokens = signupTokensOf(config);

  const keys: ErasureKey[] = [];
  const add = (group: string, ...ks: Array<{ pk: string; sk: string }>) => {
    for (const key of ks) keys.push({ group, key });
  };
  // Counted only when stored, so a mistyped or already-erased slug plans nothing.
  if (config) add('tenant config', tenantConfigKey(tenant));
  if (address) add('tenant config', tenantPublicAddressKey(tenant));
  const objectKeys: string[] = [];
  const prefixes: string[] = [];
  /** CERT# registry items, collected by collectCertificateArtifacts. */
  const certs: Array<{ pk: string; sk: string }> = [];

  const listed = await listClubs(tenant);
  for (const club of listed) seenClubIds.add(club.id);
  const listedIds = new Set(listed.map((c) => c.id));
  const clubs: Club[] = [...listed];
  for (const id of seenClubIds) {
    if (listedIds.has(id)) continue;
    // No longer listed (deleted, or the index lags): walk its partitions all the same.
    clubs.push((await getClub(tenant, id)) ?? ({ id } as Club));
  }
  for (const club of clubs) {
    add('clubs', clubKey(tenant, club.id));
    objectKeys.push(...clubDocObjectKeys(club));
    const players = await listPlayers(tenant, club.id);
    for (const p of players) {
      add('players', playerKey(tenant, club.id, p.naturalKey));
      if (p.idDocMeta?.objectKey) objectKeys.push(p.idDocMeta.objectKey);
    }
    // Clearance items (canonical CLEARANCE# + mirror INBOUND_CLEARANCE#) live under club
    // pks but carry no gsi1/META listing, so enumerate them per club explicitly. A rejected
    // clearance retains the destination's ID doc(s) on its canonical snapshot, and a resolved
    // one its certificate PDF (POPIA) — read the raw canonical (the list is snapshot-stripped)
    // and collect them, plus the global CERT# registry item.
    for (const x of await listClearancesForSource(tenant, club.id)) {
      add('clearances', clearanceKey(tenant, club.id, x.id));
      if (clearanceHoldsArtifacts(x)) {
        const raw = await getClearanceRaw(tenant, club.id, x.id);
        if (raw) objectKeys.push(...clearanceDocObjectKeys(raw));
      }
      collectCertificateArtifacts(tenant, x, certs, prefixes);
    }
    // Mirrors carry certificateMeta too — the only handle on a certificate whose canonical sits
    // under an off-system (directory) source partition this loop never visits.
    for (const x of await listInboundForDest(tenant, club.id)) {
      add('clearances', inboundClearanceKey(tenant, club.id, x.id));
      if (x.certificateMeta?.objectKey) objectKeys.push(x.certificateMeta.objectKey);
      collectCertificateArtifacts(tenant, x, certs, prefixes);
    }
    // Registration reviews (REGREVIEW#) also live under club pks without a gsi1/META
    // listing — enumerate per club, and purge any held (cross-club) ID doc.
    for (const r of await listReviewsForClub(tenant, club.id)) {
      add('registration reviews', registrationReviewKey(tenant, club.id, r.id));
      if (r.pendingPlayer?.idDocMeta?.objectKey)
        objectKeys.push(r.pendingPlayer.idDocMeta.objectKey);
    }
    // Invite markers aren't in the gsi1 listing — enumerate + delete them explicitly.
    add('invite markers', ...(await listClubInviteKeys(tenant, club.id)));
    // Veterans affiliations (VETAFFIL#) live under the veterans club's pk with no gsi1/META
    // listing (like clearances/reviews) — enumerate per club so an erased tenant strands none.
    for (const a of await listVeteransAffiliations(tenant, club.id)) {
      add('veterans', veteransAffiliationKey(tenant, club.id, a.naturalKey));
    }
    // Veterans requests (ADR 0013): canonical VETREQ# under the primary club + mirror
    // OUTBOUND_VETREQ# under the veterans club, neither in the gsi1/META listing. Every club is
    // visited here, so enumerating both prefixes per club deletes both rows of every request.
    for (const r of await listVeteransRequestsForPrimary(tenant, club.id)) {
      add('veterans', veteransRequestKey(tenant, club.id, r.id));
    }
    for (const r of await listOutboundVeteransRequests(tenant, club.id)) {
      add('veterans', outboundVeteransRequestKey(tenant, club.id, r.id));
    }
    // Postponement requests (ADR 0015): canonical POSTPONE# under the opposing club + mirror
    // OUTBOUND_POSTPONE# under the requesting club, neither in the gsi1/META listing.
    const postponements = await listPostponementsForClub(tenant, club.id);
    for (const r of postponements.inbound)
      add('postponements', postponementKey(tenant, club.id, r.id));
    for (const r of postponements.outbound)
      add('postponements', outboundPostponementKey(tenant, club.id, r.id));
  }
  add('clearance certificates', ...certs);
  for (const s of await listSeries(tenant)) add('series', seriesKey(tenant, s.id));
  // Season runs are cohort data like series; leaving them behind would strand a
  // tenant's competition history in the table after erasure.
  for (const r of await listSeasonRuns(tenant)) add('season runs', seasonRunKey(tenant, r.id));
  for (const u of await listTenantUsers(tenant))
    add(MEMBER_STEP_GROUP, userTenantMarkerKey(u.sub, tenant));
  // Export-audit items sit at pk `TENANT#<t>` (above the `TENANT#<t>#…` prefix sweep),
  // so enumerate them explicitly like invite markers. Player-erasure audit rows, and venues,
  // share that partition and the same exposure — miss them and they survive the tenant.
  add('export / erasure logs', ...(await listExportLogKeys(tenant)));
  add('export / erasure logs', ...(await listPlayerEraseLogKeys(tenant)));
  add('export / erasure logs', ...(await listOfficialEraseLogKeys(tenant)));
  add('venues', ...(await listVenueKeys(tenant)));
  // Medicoach Connection Console (ADR 0020): awaiting-carry rows, reconciliation and lease.
  add('medicoach sync', ...(await listMcConsoleKeys(tenant)));
  // Pending club signups (security plan Task 1.2) hold a rep's name and contact details, in
  // their own partition with no gsi1/META listing; their per-login pointers are global rows.
  add('pending club signups', ...(await listPendingSignupKeys(tenant)));
  // Medicoach sync (ADR 0016): results (may hold a captain's player ref — PII) and the
  // SYNC partition (cursor + audit rows) have no gsi1/META listing; enumerate them.
  add('fixture results', ...(await listFixtureResultKeys(tenant)));
  // Scorecards (FIXSCORECARD#) carry player names and hang off the same results.
  add('scorecards', ...(await listFixtureScorecardKeys(tenant)));
  add('medicoach sync', ...(await listSyncPartitionKeys(tenant)));
  // Results-posts download watches and shared edits (RESULTPOSTS#, RESULTPOSTEDITS#) hold
  // downloader user ids, emails and names.
  add('results posts', ...(await listResultPostsKeys(tenant)));
  // Umpires carry contact details; officials are per-fixture rows. Neither is in a club
  // partition or the series listing, so enumerate both explicitly.
  add('umpires / officials', ...(await listUmpireAndOfficialsKeys(tenant)));
  // Captain's reports carry names and ratings; the partition also holds the counters and the
  // NOTIFY# ledger. No gsi1/META listing — enumerate the partition.
  add("captain's reports", ...(await listCaptainsReportPartitionKeys(tenant)));
  // Player document requests (DOCREQ# rows name a player by natural key; pointers + ledger
  // share the partition). No gsi1/META listing — enumerate the partition.
  add('document requests', ...(await listDocRequestPartitionKeys(tenant)));
  // Audit trail (TENANT#<t>#AUDIT#<yyyy-mm>): one partition per month, no gsi1/META listing —
  // enumerate every month from the feature's launch.
  add('audit trail', ...(await listAuditKeys(tenant)));
  // Broadcast deliveries (`<t>#BCAST#<runId>`) hold a recipient's name and number; the runs are
  // found through the tenant's BCASTRUNS pointers (rows older than the pointers self-expire).
  add('broadcast deliveries', ...(await listBroadcastErasureKeys(tenant)));
  // Operator Scouting (ADR 0025): the uploaded-file manifest (+ SCOUTSHA# claims), the shared
  // lists (+ COUNT# rows) and the settings partitions, and the raw CSVs under `<t>/scouting/`
  // and any uncommitted upload under `scouting-pending/<t>/` (in dev:local the same prefixes
  // resolve inside the sink dir, where the `local/…` keys are stored).
  const scout = await listScoutPartitionKeys(tenant);
  add('scouting files (SCOUTFILE)', ...scout.files);
  add('scouting lists (SCOUTLIST)', ...scout.lists);
  add('scouting settings (SCOUTCFG)', ...scout.settings);
  prefixes.push(scoutObjectPrefix(tenant), scoutPendingPrefix(tenant));
  // The WHOLE tenant prefix, not only keys a row names: an upload through a URL signed before
  // the fence (or a file orphaned between its PUT and its row write) has no row. Every Uploads
  // key of a tenant sits under `<tenant>/`, except the top-level folders below (amendment
  // backups, and `staging/` for public link uploads not yet submitted) and the dev-only
  // `local/` twin (LOCAL_UPLOADS_DIR); the trailing slash keeps tenant "ab" off "abc".
  // A slug that could name a top-level folder (reserved, or not slug-shaped) is refused before
  // its whole prefix is purged: `scouting-pending/` belongs to every tenant.
  if (!TENANT_SLUG_RE.test(tenant) || (RESERVED_TENANT_SLUGS as readonly string[]).includes(tenant))
    throw new Error(
      `refusing to erase "${tenant}": not a tenant slug, so its upload prefix is unsafe`,
    );
  prefixes.push(tenantUploadPrefix(tenant), fixtureAmendmentsBackupPrefix(tenant));
  // Public link uploads not yet submitted (`staging/<t>/…`, register-player.ts): a staged ID
  // document is referenced by no row, so only this prefix reaches it before the lifecycle does.
  prefixes.push(`staging/${tenant}/`);

  const seen = new Set<string>();
  const unique = keys.filter(({ key }) => {
    const id = `${key.pk}\u0000${key.sk}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { address, config, tokens, keys: unique, objectKeys, prefixes };
}

/** What {@link eraseTenantData} would do for a tenant, from {@link planTenantErasure}. */
export interface TenantErasurePlan {
  tenant: string;
  /** False when no tenant config is stored (wrong slug, or already erased). */
  configFound: boolean;
  /** Public address labels to retire as tombstones (ADR 0024). */
  retiresPublicLabels: boolean;
  /** Club / official signup tokens to revoke. */
  signupTokens: number;
  /**
   * Table items to delete: what eraseTenantData returns once the CLI's member step has run.
   * User markers are not in it (see `userMarkers`).
   */
  items: number;
  /** Those items per group, in erasure order (empty groups left out). */
  groups: Array<{ group: string; items: number }>;
  /**
   * This tenant's user markers: the member step removes them (one per member) before
   * eraseTenantData runs, so the real run reports them as "user link(s)", not items.
   */
  userMarkers: number;
  /** Upload objects named by a row (documents, ID docs, certificates). */
  namedObjects: number;
  /** Upload objects under each purged prefix, counted now. */
  prefixes: Array<{ prefix: string; objects: number }>;
}

/**
 * A tenant erasure rehearsed: the same reads as {@link eraseTenantData} (one shared
 * collector), counted, with nothing written or deleted. Run by `erase-tenant --dry-run`.
 */
export async function planTenantErasure(tenant: string): Promise<TenantErasurePlan> {
  const e = await collectTenantErasure(tenant);
  const groups = new Map<string, number>();
  let userMarkers = 0;
  for (const { group } of e.keys) {
    if (group === MEMBER_STEP_GROUP) userMarkers++;
    else groups.set(group, (groups.get(group) ?? 0) + 1);
  }
  const prefixes: TenantErasurePlan['prefixes'] = [];
  for (const prefix of new Set(e.prefixes))
    prefixes.push({ prefix, objects: await countUploadPrefix(prefix) });
  return {
    tenant,
    configFound: !!e.config,
    retiresPublicLabels: !!e.address,
    signupTokens: e.tokens.length,
    items: e.keys.length - userMarkers,
    groups: [...groups].map(([group, items]) => ({ group, items })),
    userMarkers,
    namedObjects: new Set(e.objectKeys.filter(Boolean)).size,
    prefixes,
  };
}

/**
 * Revoke a tenant's club and official signup links: delete the TOKEN# items its config
 * names, so the public signup routes 404 from now on. The config pointers stay (the config
 * row goes with the rest of the tenant). Idempotent: deleting a missing token is harmless,
 * and a retry after a partial erase re-reads the config, so it still finds them while the
 * config row stands. The erase-tenant CLI calls this before it reads the members, and
 * {@link eraseTenantData} calls it again before it lists anything.
 */
export async function revokeSignupLinks(tenant: string): Promise<void> {
  for (const token of signupTokensOf(await getTenantConfig(tenant))) await deleteToken(token);
}

/**
 * Delete a tenant's data (collectTenantErasure lists it). Returns the count of table items
 * it listed and removed. Player reg-link TOKEN# items are global and not tenant-enumerable —
 * they harmlessly resolve to a now-deleted club (404) after erasure. The club and official
 * SIGNUP tokens, unlike those, ARE tenant-enumerable via the CONFIG pointers, and left alive
 * they would still pass the public signup routes' token lookup — so they're revoked FIRST,
 * before anything is listed: a signup that landed after the club listing would otherwise
 * leave its club, rep and markers behind.
 *
 * The tenant config and the scouting settings row are deleted by key whatever the listing
 * found (deleting a missing item is harmless): the SCOUTCFG partition is read by a Query, and
 * a row written moments earlier could be missing from it. Only what was listed is counted.
 *
 * Note: this deletes only the tenant's marker for a user, not the user's META
 * record or Cognito account — a multi-union user keeps their other memberships.
 * The erase-tenant CLI removes single-tenant users' accounts separately.
 * {@link planTenantErasure} counts the same list without deleting anything.
 */
export async function eraseTenantData(
  tenant: string,
  seenClubIds: ErasureClubIds = new Set(),
): Promise<number> {
  invalidatePlayerSyncFlag(tenant);
  // Revoke the signup links before listing anything (see above). The erase-tenant CLI has
  // already done this before its member step; repeating it is harmless.
  await revokeSignupLinks(tenant);
  const e = await collectTenantErasure(tenant, seenClubIds);
  // Retire the tenant's public labels FIRST (ADR 0024): they stay as tombstones so the
  // addresses are never reissued. The address record is deleted in the last tier, so a retry
  // after a partial erase still finds it and re-retires (idempotently).
  if (e.address) await retireTenantLabels(tenant, e.address);
  // Tokens named by a config written since the read above (normally none: already revoked).
  for (const token of e.tokens) await deleteToken(token);
  // RESUMABLE ORDER. Something found only through another row goes before that row, so a run
  // that dies at any point leaves every remaining row and object findable by a re-run:
  //   1. upload objects and prefixes (named by clubs, players, clearances, reviews), then every
  //      old version and delete marker under them, strictly: a failure stops here, before any
  //      row that names an object is gone;
  //   2. rows found only through other rows: CERT# items (via clearances) and per-login
  //      signup pointers (via the pending signup rows);
  //   3. every other child row (club partitions, tenant partitions);
  //   4. club rows (they lead to their partitions' rows);
  //   5. CONFIG (leads to the signup tokens), the public address record, scouting settings.
  // The fence is NOT lifted here: tenant-erasure.ts lifts it once a re-listing finds nothing.
  await deleteUploadObjects(e.objectKeys, { strict: true });
  await deleteUploadPrefixes(e.prefixes, { strict: true });
  // The bucket is versioned (ADR 0029), so those deletes only add delete markers. Erasure also
  // removes every noncurrent version and delete marker under every tenant prefix now, rather
  // than after the 30-day noncurrent rule (owner decision 5, extended from person erasure to the
  // whole union). Strict, like the deletes: a failure stops here, before any row goes.
  await purgeUploadVersions(e.objectKeys, e.prefixes, { strict: true });
  const tiers = erasureTiers(tenant, e.keys);
  for (const tier of tiers) await batchDelete(tier);
  clearPublicAddressCache();
  return e.keys.length;
}

/** The delete tiers of {@link eraseTenantData}, in order (see its RESUMABLE ORDER note). */
function erasureTiers(
  tenant: string,
  keys: ErasureKey[],
): Array<Array<{ pk: string; sk: string }>> {
  const root = [tenantConfigKey(tenant), tenantPublicAddressKey(tenant), scoutSettingsKey(tenant)];
  const id = (k: { pk: string; sk: string }) => `${k.pk}\u0000${k.sk}`;
  const rootIds = new Set(root.map(id));
  const leaf: Array<{ pk: string; sk: string }> = [];
  const child: Array<{ pk: string; sk: string }> = [];
  const parent: Array<{ pk: string; sk: string }> = [];
  for (const { group, key } of keys) {
    if (rootIds.has(id(key))) continue;
    // Member markers are the member step's (tenant-erasure.ts): it fixes the USER# record and
    // its markers together. Deleting a marker here would hide a membership granted in the race
    // from the re-listing while the record still holds it.
    if (group === MEMBER_STEP_GROUP) continue;
    if (group === 'clubs') parent.push(key);
    // Rows found only through a row in a later tier go first: certificates (found through their
    // clearance), signup pointers (through the pending signup) and broadcast delivery rows
    // (through the run pointer). batchDelete throws before the next tier starts, so the row that
    // finds them goes only once they are all gone, and a rerun still lists what is left.
    else if (
      group === 'clearance certificates' ||
      key.pk.startsWith('SIGNUPSUB#') ||
      isBroadcastDeliveryKey(tenant, key)
    )
      leaf.push(key);
    else child.push(key);
  }
  return [uniqueKeys(leaf), uniqueKeys(child), uniqueKeys(parent), root];
}

/** The given keys that are stored now (strongly consistent BatchGet, 100 per call). */
async function storedKeys(keys: Array<{ pk: string; sk: string }>): Promise<Set<string>> {
  const found = new Set<string>();
  const all = uniqueKeys(keys);
  for (let i = 0; i < all.length; i += 100) {
    let pending: Array<Record<string, unknown>> = all.slice(i, i + 100);
    for (let attempt = 0; pending.length > 0; attempt++) {
      const res = await ddb.send(
        new BatchGetCommand({
          RequestItems: {
            [TABLE]: { Keys: pending, ConsistentRead: true, ProjectionExpression: 'pk, sk' },
          },
        }),
      );
      for (const item of res.Responses?.[TABLE] ?? []) found.add(`${item.pk}\u0000${item.sk}`);
      pending = (res.UnprocessedKeys?.[TABLE]?.Keys ?? []) as Array<Record<string, unknown>>;
      if (pending.length && attempt >= BATCH_DELETE_RETRIES)
        throw new Error(`storedKeys: ${pending.length} keys still unprocessed`);
      if (pending.length) await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
    }
  }
  return found;
}

/** Whether this tenant's marker row for `sub` is stored (strongly consistent). */
export async function userTenantMarkerStored(sub: string, tenant: string): Promise<boolean> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: userTenantMarkerKey(sub, tenant),
      ConsistentRead: true,
      ProjectionExpression: 'pk',
    }),
  );
  return !!res.Item;
}

/** What a re-listing still finds for an erased tenant: the erasure is done only at all zeros. */
export interface TenantErasureLeftovers {
  /** Table items still listed, member markers excluded. */
  items: number;
  /** This tenant's user markers still listed (the member step removes them). */
  userMarkers: number;
  /** Upload objects still under the erased prefixes. */
  objects: number;
  /** Noncurrent versions and delete markers still under the erased prefixes (versioned bucket). */
  versions: number;
  /** CONFIG or the public address record still stored. */
  root: boolean;
}

/**
 * Re-list a tenant after {@link eraseTenantData}: the same collector (no table Scan), plus a
 * strongly consistent read of the root rows and a count of every erased prefix. The listings
 * that come from gsi1 (clubs, series, users, umpires…) cannot be read strongly; the caller
 * re-checks a few times before it gives up or lifts the fence.
 */
export async function tenantErasureLeftovers(
  tenant: string,
  seenClubIds: ErasureClubIds = new Set(),
): Promise<TenantErasureLeftovers> {
  const e = await collectTenantErasure(tenant, seenClubIds);
  // A gsi1 listing can still show a row deleted a moment ago: count only keys a strongly
  // consistent read finds stored.
  const stored = await storedKeys(e.keys.map((k) => k.key));
  const live = e.keys.filter((k) => stored.has(`${k.key.pk}\u0000${k.key.sk}`));
  const items = live.filter((k) => k.group !== MEMBER_STEP_GROUP).length;
  const userMarkers = live.length - items;
  let objects = 0;
  let versions = 0;
  for (const prefix of new Set(e.prefixes)) {
    objects += await countUploadPrefix(prefix, { strict: true });
    versions += await countUploadPrefixVersions(prefix);
  }
  const rootRead = await Promise.all(
    [tenantConfigKey(tenant), tenantPublicAddressKey(tenant)].map((Key) =>
      ddb.send(new GetCommand({ TableName: TABLE, Key, ConsistentRead: true })),
    ),
  );
  return { items, userMarkers, objects, versions, root: rootRead.some((r) => !!r.Item) };
}

/**
 * Blank a tenant's COHORT (clubs + their player registrations + series) while
 * KEEPING the tenant config and all users/markers. Used to wipe demo data from a
 * real tenant. Builds the delete set independently of eraseTenantData (which also
 * removes config + users) and asserts no config/user key slips in. Idempotent.
 */
export async function clearCohort(tenant: string): Promise<number> {
  const keys: Array<{ pk: string; sk: string }> = [];
  const objectKeys: string[] = [];
  const prefixes: string[] = [];
  for (const club of await listClubs(tenant)) {
    keys.push(clubKey(tenant, club.id));
    objectKeys.push(...clubDocObjectKeys(club));
    for (const p of await listPlayers(tenant, club.id)) {
      keys.push(playerKey(tenant, club.id, p.naturalKey));
      if (p.idDocMeta?.objectKey) objectKeys.push(p.idDocMeta.objectKey);
    }
    for (const x of await listClearancesForSource(tenant, club.id)) {
      keys.push(clearanceKey(tenant, club.id, x.id));
      // Rejected clearances retain the destination's ID doc(s) on their snapshot, resolved ones
      // their certificate PDF (POPIA).
      if (clearanceHoldsArtifacts(x)) {
        const raw = await getClearanceRaw(tenant, club.id, x.id);
        if (raw) objectKeys.push(...clearanceDocObjectKeys(raw));
      }
      collectCertificateArtifacts(tenant, x, keys, prefixes);
    }
    for (const x of await listInboundForDest(tenant, club.id)) {
      keys.push(inboundClearanceKey(tenant, club.id, x.id));
      if (x.certificateMeta?.objectKey) objectKeys.push(x.certificateMeta.objectKey);
      collectCertificateArtifacts(tenant, x, keys, prefixes);
    }
    for (const r of await listReviewsForClub(tenant, club.id)) {
      keys.push(registrationReviewKey(tenant, club.id, r.id));
      if (r.pendingPlayer?.idDocMeta?.objectKey)
        objectKeys.push(r.pendingPlayer.idDocMeta.objectKey);
    }
    for (const k of await listClubInviteKeys(tenant, club.id)) keys.push(k);
    // Veterans affiliations (VETAFFIL#) — enumerate per club (no gsi1/META listing).
    for (const a of await listVeteransAffiliations(tenant, club.id)) {
      keys.push(veteransAffiliationKey(tenant, club.id, a.naturalKey));
    }
    // Veterans requests (ADR 0013): canonical + mirror, neither in the gsi1/META listing —
    // enumerate both prefixes per club (every club is visited, so both rows are covered).
    for (const r of await listVeteransRequestsForPrimary(tenant, club.id)) {
      keys.push(veteransRequestKey(tenant, club.id, r.id));
    }
    for (const r of await listOutboundVeteransRequests(tenant, club.id)) {
      keys.push(outboundVeteransRequestKey(tenant, club.id, r.id));
    }
    // Postponement requests (ADR 0015): canonical + mirror — enumerate both prefixes per club.
    const postponements = await listPostponementsForClub(tenant, club.id);
    for (const r of postponements.inbound) keys.push(postponementKey(tenant, club.id, r.id));
    for (const r of postponements.outbound)
      keys.push(outboundPostponementKey(tenant, club.id, r.id));
  }
  for (const s of await listSeries(tenant)) keys.push(seriesKey(tenant, s.id));
  for (const r of await listSeasonRuns(tenant)) keys.push(seasonRunKey(tenant, r.id));
  // Results belong to the series being cleared (and may hold a player ref — PII). The SYNC
  // partition goes too: a surviving cursor would stop the next pull re-fetching the results.
  for (const k of await listFixtureResultKeys(tenant)) keys.push(k);
  // Scorecards (FIXSCORECARD#) carry player names and hang off the same results.
  for (const k of await listFixtureScorecardKeys(tenant)) keys.push(k);
  for (const k of await listSyncPartitionKeys(tenant)) keys.push(k);
  // Results-posts download watches fingerprint the fixtures being cleared.
  for (const k of await listResultPostsKeys(tenant)) keys.push(k);
  // Officials hang off the series being cleared; the umpire registry itself is union data,
  // not cohort data, so it stays.
  for (const o of await listFixtureOfficials(tenant))
    keys.push(fixtureOfficialsKey(tenant, o.seriesId, o.fixtureId));
  // …and so does their appointment-notice ledger (every series is being cleared).
  for (const k of await listOfficialsNotifyKeys(tenant)) keys.push(k);

  // Captain's reports hang off the fixtures being cleared (reports, counters, ledger).
  for (const k of await listCaptainsReportPartitionKeys(tenant)) keys.push(k);
  // Player document requests name the players being cleared (requests, pointers, ledger).
  for (const k of await listDocRequestPartitionKeys(tenant)) keys.push(k);
  // Audit entries about cohort records only (clubs, players, series…) go with them; config,
  // user and link entries stay (audit.isCohortAuditEntry), with any cohort record they still
  // name scrubbed (audit.scrubAuditCohort).
  for (const k of await clearCohortAudit(tenant)) keys.push(k);

  // Safety: never delete the tenant config or any user record.
  for (const k of keys) {
    if (k.sk === 'CONFIG' || k.pk.startsWith('USER#')) {
      throw new Error(`refusing to clear cohort: unexpected key ${k.pk} / ${k.sk}`);
    }
  }
  const unique = uniqueKeys(keys);
  await batchDelete(unique);
  await deleteUploadObjects(objectKeys);
  await deleteUploadPrefixes(prefixes);
  return unique.length;
}

/**
 * A club delete stopped before anything irreversible because its audit erasure could not finish
 * (a player-existence read stayed unprocessed, or the scrub ran past its time budget). The club,
 * its roster and its META still exist, so the delete can simply be retried; the work already done
 * is idempotent and is not redone (dropped pointers are not found again). The message is
 * PII-free (counts only).
 */
export class AuditErasureIncompleteError extends Error {
  constructor(message: string) {
    super(`${message}; nothing irreversible was deleted, retry the delete`);
    this.name = 'AuditErasureIncompleteError';
  }
}

/**
 * Time a club delete may spend on its player audit scrub before it stops and asks for a retry
 * (the Lambda allows 30 s and the irreversible deletes still have to run after it).
 */
const CLUB_AUDIT_SCRUB_BUDGET_MS = 15_000;

/**
 * Of `naturalKeys` (players on `clubId`'s roster), those with NO player row at any other club of
 * the tenant. One BatchGet per 100 (club, player) keys with a key-only projection, a few in
 * flight — point reads by primary key, never a scan. A key whose read stays unprocessed after
 * the retries throws {@link AuditErasureIncompleteError}: guessing "exists elsewhere" would let
 * the delete finish with that player's name and natural key left in earlier-club entries, and
 * once the roster is gone nothing could find them again.
 */
async function playersOnlyAt(
  tenant: string,
  clubId: string,
  naturalKeys: string[],
): Promise<string[]> {
  const nks = [...new Set(naturalKeys.filter(Boolean))];
  if (!nks.length) return [];
  const others = (await listClubs(tenant)).filter((c) => c.id !== clubId).map((c) => c.id);
  const elsewhere = new Set<string>();
  const probe = others.flatMap((cid) => nks.map((nk) => playerKey(tenant, cid, nk)));
  const chunks: Array<typeof probe> = [];
  for (let i = 0; i < probe.length; i += 100) chunks.push(probe.slice(i, i + 100));
  const nkOf = (sk: unknown) => String(sk).slice('PLAYER#'.length);
  let unprocessed = 0;
  await runBounded(
    chunks.map((chunk) => async () => {
      let batch = chunk;
      for (let attempt = 0; batch.length && attempt <= BATCH_DELETE_RETRIES; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 100 * attempt));
        const res = await ddb.send(
          new BatchGetCommand({
            RequestItems: { [TABLE]: { Keys: batch, ProjectionExpression: 'pk, sk' } },
          }),
        );
        for (const item of res.Responses?.[TABLE] ?? []) elsewhere.add(nkOf(item.sk));
        batch = (res.UnprocessedKeys?.[TABLE]?.Keys ?? []) as typeof batch;
      }
      unprocessed += batch.length;
    }),
    AUDIT_POINTER_CONCURRENCY,
  );
  // PII-free: a count only. The route's onError reports it (Sentry + one log line) as a 500.
  if (unprocessed)
    throw new AuditErasureIncompleteError(
      `club delete: ${unprocessed} player existence keys stayed unprocessed after retries`,
    );
  return nks.filter((nk) => !elsewhere.has(nk));
}

/**
 * Erase ONE club's data (admin club deletion — junk/abandoned signups, POPIA
 * "right to erasure" for the club's players). The caller passes the already-read
 * club so this never re-reads or guesses; user memberships are the ROUTE's job
 * (it must sweep them BEFORE calling this).
 *
 * Clearances span two partitions, so each direction also derives its counterpart
 * key: a source clearance's mirror lives under the DESTINATION club, an inbound
 * mirror's canonical under the SOURCE club — leaving either behind would point a
 * surviving club at a dead one forever. A pending inbound mirror additionally
 * holds the source club's player at 'clearance-pending' (createClearance's dedup
 * guard would block them permanently), so those players get a best-effort
 * conditional reset to 'active' — a RESET, not a restore: the prior status isn't
 * stored, matching resolveClearance's own convention.
 *
 * Ordering is the re-deletable invariant: every step is idempotent and the club
 * META is deleted via a separate DeleteCommand only AFTER batchDelete fully
 * succeeds (BatchWrite is unordered within a chunk, so "META last in the array"
 * would not actually be last). A crash at any point leaves a club that still
 * 200s on re-delete; only a complete cascade makes the club 404.
 */
export async function eraseClubData(
  tenant: string,
  club: Club,
  /** Tests: the clock the audit scrubs read months by, and the scrub's time budget. */
  opts: { now?: Date; auditScrubBudgetMs?: number } = {},
): Promise<{ players: number; clearances: number; series: number; seriesFailed: number }> {
  // Revoke the reg-link token FIRST so the public registration route dies before the
  // cascade runs (same order eraseTenantData uses for the club-signup token).
  if (club.playerRegLink?.token) await deleteToken(club.playerRegLink.token);

  const keys: Array<{ pk: string; sk: string }> = [];
  const objectKeys: string[] = [...clubDocObjectKeys(club)];
  const prefixes: string[] = [];

  const players = await listPlayers(tenant, club.id);
  for (const p of players) {
    keys.push(playerKey(tenant, club.id, p.naturalKey));
    if (p.idDocMeta?.objectKey) objectKeys.push(p.idDocMeta.objectKey);
    if (p.previousIdDocMeta?.objectKey) objectKeys.push(p.previousIdDocMeta.objectKey);
    // This club is the player's PRIMARY club, so its VETAFFIL record (if any) lives under the
    // OTHER (veterans) club — delete it too, or erasing this club would strand a dangling index.
    if (p.veteransClubId) {
      keys.push(veteransAffiliationKey(tenant, p.veteransClubId, p.naturalKey));
    }
  }

  // This club as SOURCE: canonical here, mirror under the destination club.
  const outgoing = await listClearancesForSource(tenant, club.id);
  for (const x of outgoing) {
    keys.push(clearanceKey(tenant, club.id, x.id));
    keys.push(inboundClearanceKey(tenant, x.toClubId, x.id));
    // A rejected clearance retains the destination's ID doc(s) on its canonical snapshot, a
    // resolved one its certificate PDF (POPIA) — read the raw canonical (this list is
    // snapshot-stripped) and collect them, plus the global CERT# item.
    if (clearanceHoldsArtifacts(x)) {
      const raw = await getClearanceRaw(tenant, club.id, x.id);
      if (raw) objectKeys.push(...clearanceDocObjectKeys(raw));
    }
    collectCertificateArtifacts(tenant, x, keys, prefixes);
    // A pending registration-origin clearance pre-created the player at the
    // DESTINATION as 'clearance-pending'. With this (source) club gone there is
    // nobody left to issue it and the clearance items are being erased, so activate
    // that row in place — it becomes the player's only surviving record once the
    // cascade deletes the source row. Best-effort, same shape as the inbound
    // unstick below.
    if (x.status === 'pending' && x.origin === 'registration') {
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: TABLE,
            Key: playerKey(tenant, x.toClubId, x.playerNaturalKey),
            UpdateExpression: 'SET #s = :active ADD version :one',
            ConditionExpression: 'attribute_exists(sk) AND #s = :pending',
            ExpressionAttributeNames: { '#s': 'status' },
            ExpressionAttributeValues: {
              ':active': 'active',
              ':pending': 'clearance-pending',
              ':one': 1,
            },
          }),
        );
      } catch (err: unknown) {
        if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      }
    }
  }

  // This club as DESTINATION: mirror here, canonical under the source club. Deleting
  // that canonical erases the surviving source club's transfer audit trail — accepted
  // and erasure-friendly (documented). Unstick still-pending source players (see doc).
  const inbound = await listInboundForDest(tenant, club.id);
  for (const x of inbound) {
    keys.push(inboundClearanceKey(tenant, club.id, x.id));
    keys.push(clearanceKey(tenant, x.fromClubId, x.id));
    // Destination-club erase path: a rejected clearance's snapshot (with the destination's ID
    // doc keys) lives on the CANONICAL under the SOURCE club, not on this mirror. Read it there
    // and collect the keys before the canonical is deleted — otherwise the objects leak. Same
    // for a resolved clearance's certificate PDF (its pointer rides the mirror too).
    if (clearanceHoldsArtifacts(x)) {
      const raw = await getClearanceRaw(tenant, x.fromClubId, x.id);
      if (raw) objectKeys.push(...clearanceDocObjectKeys(raw));
    }
    if (x.certificateMeta?.objectKey) objectKeys.push(x.certificateMeta.objectKey);
    collectCertificateArtifacts(tenant, x, keys, prefixes);
    if (x.status === 'pending') {
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: TABLE,
            Key: playerKey(tenant, x.fromClubId, x.playerNaturalKey),
            UpdateExpression: 'SET #s = :active ADD version :one',
            // Only flip a player this clearance actually holds pending — a player who
            // moved/changed since must not be clobbered. Best-effort: the failed
            // condition means there is nothing to unstick.
            ConditionExpression: 'attribute_exists(sk) AND #s = :pending',
            ExpressionAttributeNames: { '#s': 'status' },
            ExpressionAttributeValues: {
              ':active': 'active',
              ':pending': 'clearance-pending',
              ':one': 1,
            },
          }),
        );
      } catch (err: unknown) {
        if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      }
    }
  }

  // Registration reviews addressed to this club (it is the destination). Enumerate +
  // delete, and purge any held cross-club ID doc (self-asserted PII, POPIA).
  for (const r of await listReviewsForClub(tenant, club.id)) {
    keys.push(registrationReviewKey(tenant, club.id, r.id));
    if (r.pendingPlayer?.idDocMeta?.objectKey) objectKeys.push(r.pendingPlayer.idDocMeta.objectKey);
  }

  // Invite markers aren't in the gsi1 listing — enumerate + delete them explicitly
  // (they carry recipient contact in their stored results).
  for (const k of await listClubInviteKeys(tenant, club.id)) keys.push(k);

  // Captain's reports filed for/by this club (they name its captain and rate umpires) and
  // their NOTIFY# ledger rows (per report + recipient).
  for (const r of await listCaptainsReports(tenant)) {
    if (r.clubId !== club.id) continue;
    keys.push(reportKeyOf(tenant, r));
    keys.push(...(await listCaptainsReportNotifyKeys(tenant, r.id)));
  }

  // Veterans affiliations WHERE THIS CLUB IS THE VETERANS CLUB (its affiliates). The pointing
  // player rows live in OTHER (primary) clubs; scrub their veteransClub/veteransClubId BEFORE
  // deleting the VETAFFIL rows, because these records are the ONLY index back to those rows —
  // a crash mid-erase must stay re-runnable. Conditional (only scrub a row STILL pointing here,
  // so a since-moved player isn't clobbered) and best-effort; a moved/removed row just no-ops.
  const vetAffiliates: string[] = [];
  for (const a of await listVeteransAffiliations(tenant, club.id)) {
    vetAffiliates.push(a.naturalKey);
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: playerKey(tenant, a.primaryClubId, a.naturalKey),
          UpdateExpression: 'REMOVE veteransClub, veteransClubId ADD version :one',
          ConditionExpression: 'attribute_exists(sk) AND veteransClubId = :vc',
          ExpressionAttributeValues: { ':one': 1, ':vc': club.id },
        }),
      );
    } catch (err: unknown) {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    }
    keys.push(veteransAffiliationKey(tenant, club.id, a.naturalKey));
  }

  // Veterans requests (ADR 0013) span two partitions, so each direction also derives its
  // counterpart key — leaving either behind would point a surviving club at a dead one forever.
  // This club as PRIMARY: canonical here, mirror under the veterans club.
  for (const r of await listVeteransRequestsForPrimary(tenant, club.id)) {
    keys.push(veteransRequestKey(tenant, club.id, r.id));
    keys.push(outboundVeteransRequestKey(tenant, r.veteransClubId, r.id));
  }
  // This club as VETERANS club: mirror here, canonical under the primary club.
  for (const r of await listOutboundVeteransRequests(tenant, club.id)) {
    keys.push(outboundVeteransRequestKey(tenant, club.id, r.id));
    keys.push(veteransRequestKey(tenant, r.primaryClubId, r.id));
  }
  // Postponement requests (ADR 0015) likewise span two partitions — delete each counterpart row.
  const postponements = await listPostponementsForClub(tenant, club.id);
  for (const r of postponements.inbound) {
    keys.push(postponementKey(tenant, club.id, r.id));
    keys.push(outboundPostponementKey(tenant, r.requestingClubId, r.id));
  }
  for (const r of postponements.outbound) {
    keys.push(outboundPostponementKey(tenant, club.id, r.id));
    keys.push(postponementKey(tenant, r.opposingClubId, r.id));
  }
  // Player document requests addressed to this club's players (+ their pointers and ledger).
  // One partition Query, filtered to this club.
  const clubDocRequests = (await listDocRequests(tenant)).filter((r) => r.clubId === club.id);
  keys.push(...(await docRequestErasureKeys(tenant, clubDocRequests)));

  // Audit trail: a player on this roster with no row at any other club is about to exist
  // nowhere, yet entries written while they were at an earlier club still name them (those sit
  // under that club's C# pointers, which the club scrub below never reads). Through their own
  // E# pointers, strip their names and values AND their natural key (derived from the ID
  // number): ids blanked, pointers dropped — as erasePlayerData does, since no record of them
  // remains to hold it. A player still registered elsewhere keeps their pointers, id and the
  // entries of other clubs (entries recorded AT this club lose their names in the club scrub
  // below). Before the batchDelete, so a re-delete (which re-lists this roster) re-runs it: an
  // unprocessed existence read or a scrub past its time budget throws
  // AuditErasureIncompleteError here, before anything irreversible, and the retry converges
  // (players already done have no pointers left to find).
  const deadline = Date.now() + (opts.auditScrubBudgetMs ?? CLUB_AUDIT_SCRUB_BUDGET_MS);
  const gone = await playersOnlyAt(
    tenant,
    club.id,
    players.map((p) => p.naturalKey),
  );
  if (gone.length)
    await scrubAuditForEntity(tenant, 'player', gone, {
      placeholder: ERASED_NAME,
      dropPointers: true,
      deadline,
      ...(opts.now ? { now: opts.now } : {}),
    });

  await batchDelete(uniqueKeys(keys));
  // S3 purge BEFORE the META delete: the objectKeys are only derivable while the
  // club/player records exist, so a crash after META landed would strand the doc
  // PII unreachably. deleteUploadObjects never throws and S3 deletes are
  // idempotent, so running it first changes nothing else.
  await deleteUploadObjects(objectKeys);
  await deleteUploadPrefixes(prefixes);

  // Medicoach player sync (ADR 0019): every person this cascade touched gets a PLAIN change —
  // never an erase tombstone: club cleanup is not consent-based erasure, and the person may
  // still be active at another club (veterans). The flush rebuilds an upsert with fewer teams,
  // or a `remove` when no row is left.
  await recordPlayerSyncChange(tenant, [
    ...players.map((p) => p.naturalKey),
    ...outgoing.map((x) => x.playerNaturalKey),
    ...inbound.map((x) => x.playerNaturalKey),
    ...vetAffiliates,
  ]);

  // Sweep DRAFT (unreleased) series so a deleted club doesn't linger in teams[]/fixtures.
  // Released series are left intact (they keep showing "Removed club" — preserves published
  // history). Best-effort and non-fatal: a single bad/contended series must not block the club
  // erasure. Runs BEFORE the META delete so a re-delete (club still 200s) retries any series left
  // behind — stripClubFromDraftSeries is a no-op once a series is already clean.
  let series = 0;
  let seriesFailed = 0;
  for (const s of await listSeries(tenant)) {
    if (s.released === true) continue;
    // Skip series the club isn't in — matched via its resolved team set (a multi-team
    // club is present under `tm_…` ids, not its clubId).
    const mine = teamIdsForClub(s, club.id);
    if (!mine.some((tid) => s.teams.includes(tid))) continue;
    try {
      if (await stripClubFromDraftSeries(tenant, s.id, club.id)) series++;
    } catch (err: unknown) {
      // One retry for an optimistic-lock race (a concurrent series edit); recomputed from a fresh
      // read inside the helper. A persistent failure leaves THIS series with the dead club —
      // logged and counted, not thrown, so the club deletion still completes.
      if (err instanceof VersionConflictError) {
        try {
          if (await stripClubFromDraftSeries(tenant, s.id, club.id)) series++;
          continue;
        } catch {
          /* fall through to the failure path */
        }
      }
      seriesFailed++;
      console.error(`eraseClubData: failed to strip club ${club.id} from series ${s.id}`, err);
    }
  }

  // Audit trail: redact this club's side of every entry concerning it (its C# pointers); a
  // surviving club's side stays. Before META, so a re-delete re-runs it.
  await scrubAuditForClub(tenant, club.id, {
    placeholder: ERASED_NAME,
    ...(opts.now ? { now: opts.now } : {}),
  });

  // META last, and only after everything else succeeded (see doc): the META item is
  // the re-deletability anchor — while it exists, the delete can always be retried.
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: clubKey(tenant, club.id) }));
  return {
    players: players.length,
    clearances: outgoing.length + inbound.length,
    series,
    seriesFailed,
  };
}

// ── Tenant-wide player erasure (admin, POPIA) ──

/** Thrown when a player can't be erased yet because a clearance naming them is still open. */
export class PlayerErasureBlockedError extends Error {
  constructor(message = 'resolve or reject the open clearance first') {
    super(message);
    this.name = 'PlayerErasureBlockedError';
  }
}

/** What a scrubbed name (captain's report, scorecard, correction feedback) reads after erasure. */
export const ERASED_NAME = '[removed]';

/**
 * Player erasure could not scrub a cached scorecard (FIXSCORECARD#) or a captain's report's
 * scorecard correction `feedback` because the row kept changing underneath it (3 contested
 * conditional writes in a row). Thrown BEFORE anything destructive has run, so the erasure is
 * aborted with every row and artifact intact and can simply be retried.
 */
export class ScorecardScrubContentionError extends Error {
  readonly code = 'SCORECARD_SCRUB_CONTENTION';
  constructor(readonly target: 'scorecard' | 'feedback') {
    super(
      target === 'scorecard'
        ? 'a match scorecard changed during erasure — try again'
        : "a captain's report changed during erasure — try again",
    );
    this.name = 'ScorecardScrubContentionError';
  }
}

/**
 * A nested SET whose parent map is gone (e.g. `scorecard.feedback` after a concurrent draft save
 * REMOVEd `scorecard`): DynamoDB refuses it with a ValidationException rather than a CCF.
 */
const isMissingDocumentPath = (err: unknown): boolean => {
  const e = err as { name?: string; message?: string };
  return (
    e.name === 'ValidationException' &&
    /document path provided in the update expression is invalid/i.test(e.message ?? '')
  );
};

const normName = (s: string | undefined | null) =>
  (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const normEmail = (s: string | undefined | null) => (s ?? '').trim().toLowerCase();
/** Last 9 digits: `082…`, `+2782…` and `2782…` spellings of one SA cell all compare equal. */
const normCell = (s: string | undefined | null) => {
  const d = (s ?? '').replace(/\D/g, '');
  return d.length >= 9 ? d.slice(-9) : '';
};

/**
 * A copy of `card` with every batter / bowler / fall-of-wicket name matching `hit` replaced by
 * {@link ERASED_NAME}, or null when no name matched (nothing to write). Scorecard v2 `balls`
 * name nobody: batter / bowler are `order` numbers into the innings' batters[] / bowlers[], so
 * a scrubbed player's order resolves to ERASED_NAME and the numbers are left as they are. A
 * string in those slots (rows stored before the order shape, dev only) is scrubbed like a name.
 */
function scrubScorecardNames(
  card: StoredFixtureScorecard,
  hit: (name: string | undefined) => boolean,
): StoredFixtureScorecard | null {
  if (!card.innings?.length) return null;
  let changed = false;
  const swap = (name: string) => {
    if (!hit(name)) return name;
    changed = true;
    return ERASED_NAME;
  };
  const swapLegacy = (v: unknown) => (typeof v === 'string' ? swap(v) : v);
  const innings = card.innings.map((inn) => ({
    ...inn,
    batters: inn.batters.map((b) => ({ ...b, name: swap(b.name) })),
    bowlers: inn.bowlers.map((b) => ({ ...b, name: swap(b.name) })),
    fallOfWickets: inn.fallOfWickets.map((f) => ({ ...f, batterName: swap(f.batterName) })),
    ...(inn.balls
      ? {
          balls: inn.balls.map(
            (b) =>
              [
                b[0],
                b[1],
                swapLegacy(b[2]),
                swapLegacy(b[3]),
                ...b.slice(4),
              ] as unknown as typeof b,
          ),
        }
      : {}),
  }));
  return changed ? { ...card, innings } : null;
}

/** Shared Scouting lists whose keys lead with a player's name (shortlist keys name clubs). */
const SCOUT_PERSON_LISTS: ReadonlySet<string> = new Set<ScoutListName>(['watchlist', 'tracking']);

/**
 * Whether a watchlist / tracking key names the person. Keys are `<name>|<qualifier>` (Player
 * scouting's watchKey `<name>|<hub>`, the pro page's `<name>|<club>`); every `|` segment is
 * compared whole (trimmed, case- and space-insensitive), so either segment order matches and a
 * name never matches inside a longer one.
 */
const scoutKeyNamesPerson = (key: string, nameHit: (s: string) => boolean) =>
  key.split('|').some((seg) => nameHit(seg));

/** A `scouting-list` audit id (`<list>:<key>`) whose key names the person. */
function scoutListAuditIdNamesPerson(id: string, nameHit: (s: string) => boolean): boolean {
  const i = id.indexOf(':');
  if (i < 0 || !SCOUT_PERSON_LISTS.has(id.slice(0, i))) return false;
  return scoutKeyNamesPerson(id.slice(i + 1), nameHit);
}

/**
 * Player erasure, Scouting lists: delete every watchlist / tracking entry whose key names the
 * person, then scrub the `scouting-list` audit entries whose target id (`<list>:<key>`) does —
 * including entries for keys already removed from the list. Their pointers are found by type
 * (`E#scouting-list#…`); an id kept verbatim in the sort key is decoded and matched there, a
 * hashed (long) one by reading the entry. Matched targets lose label and id; matched pointers
 * are dropped (their sort key carries the name). Idempotent: a re-run finds nothing left.
 */
async function eraseScoutListsNaming(
  tenant: string,
  nameHit: (s: string) => boolean,
): Promise<{ entries: number; auditEntries: number; auditEntryKeys: string[] }> {
  const hits = (await listScoutListEntries(tenant)).filter(
    (e) => SCOUT_PERSON_LISTS.has(e.list) && scoutKeyNamesPerson(e.key, nameHit),
  );
  // One by one, each with its list's count (a batch delete would leave the counts high and the
  // list refusing adds below its cap). Hits are the few entries naming one person.
  let removed = 0;
  for (const e of hits) if (await removeScoutListEntry(tenant, e.list, e.key)) removed++;

  const typePrefix = `E#${auditKeyId('scouting-list')}#`;
  const pointers = await auditPointersWithPrefixes(tenant, [typePrefix], new Date());
  // The sort key's id: verbatim, or (over 200 bytes) its first 150 bytes + `%h<hash>` — the
  // name leads the key, so a head still names the person; the rest needs the entry itself.
  const skHit: Record<string, unknown>[] = [];
  const hashed: Record<string, unknown>[] = [];
  for (const p of pointers) {
    const enc = String(p.sk).slice(typePrefix.length).split('#')[0];
    const h = enc.indexOf('%h');
    const id = (h < 0 ? enc : enc.slice(0, h)).replace(/%(23|25)/g, (m) =>
      m === '%23' ? '#' : '%',
    );
    if (scoutListAuditIdNamesPerson(id, nameHit)) skHit.push(p);
    else if (h >= 0) hashed.push(p);
  }
  const candidates = [...skHit, ...hashed];
  if (!candidates.length) return { entries: removed, auditEntries: 0, auditEntryKeys: [] };
  const matched = new Set<string>();
  const { changed, changedKeys } = await rewriteAuditEntries(
    tenant,
    candidates,
    (entry, detail) => {
      const ids = new Set<string>();
      for (const t of [...entry.targets, ...(detail?.targets ?? [])])
        if (t.type === 'scouting-list' && t.id && scoutListAuditIdNamesPerson(t.id, nameHit))
          ids.add(t.id);
      if (!ids.size) return { entry, detail, changed: false };
      for (const id of ids) matched.add(id);
      return scrubAuditEntity(entry, detail, 'scouting-list', ids, {
        placeholder: ERASED_NAME,
        blankIds: true,
      });
    },
  );
  const matchedPrefixes = [...matched].map((id) => auditEntityPointerPrefix('scouting-list', id));
  const drop = [
    ...skHit,
    ...hashed.filter((p) => matchedPrefixes.some((pre) => String(p.sk).startsWith(pre))),
  ];
  if (drop.length) await batchDelete(drop.map((p) => ({ pk: p.pk as string, sk: p.sk as string })));
  return { entries: removed, auditEntries: changed, auditEntryKeys: changedKeys };
}

/**
 * Erase ONE person (by natural key) from every club in the tenant — the admin's POPIA "right to
 * erasure". The same person in another tenant is untouched (every key is TENANT#-scoped).
 *
 * Inventory (all tenant-wide):
 *  - PLAYER# rows at every club (`findPlayerAcrossClubs`), each removed via {@link deletePlayer}
 *    (its ID doc(s) in S3, its VETAFFIL# record, the club's playerCount);
 *  - every clearance naming the person (`listAllClearances`), DELETED OUTRIGHT — canonical +
 *    mirror — with its artifacts: snapshot ID docs (incl. a window-closed auto-reject's
 *    pendingPlayer doc, the only pointer to it), certificate PDF + CERT# registry item + the
 *    clearance's S3 prefix. Deleting rather than scrubbing closes the re-issue gap (a retained
 *    approved clearance could otherwise mint a fresh certificate full of PII);
 *  - registration reviews (REGREVIEW#) + any held pendingPlayer ID doc;
 *  - veterans requests (canonical VETREQ# + OUTBOUND_VETREQ# mirror);
 *  - captain's reports that NAME the person (full name / email / cell match) are SCRUBBED in
 *    place, not deleted (the report is the club's and the umpires' record too);
 *  - pending REPORTOPEN# markers whose captain ref is this person's player ref have that ref
 *    REMOVED (the marker stays — it is the retry queue for both clubs' reports; with no captain
 *    ref the scoring side's report goes to the club chair);
 *  - cached medicoach scorecards (FIXSCORECARD#): batter / bowler / fall-of-wicket names that
 *    match the person are SCRUBBED in place, and a scrubbed card is marked `terminal` so the
 *    sweep never re-fetches the name from medicoach;
 *  - a captain's report's scorecard correction `feedback`: the person's name is replaced
 *    (case-insensitive, whole words), conditional on the text being unchanged
 *    (`reportScorecardFeedbackScrubbed`);
 *  - audit-trail entries naming the person: names, values and the natural key are scrubbed and
 *    the person's `E#` pointers dropped ({@link scrubAuditForEntity}), just before the PLAYER# rows.
 *
 * Gate: a pending clearance naming the person, or any `clearance-pending` row, throws
 * {@link PlayerErasureBlockedError} BEFORE anything is touched. With no rows in any category but
 * audit-trail pointers still naming the person (removed from a roster, or their club deleted),
 * only the audit scrub runs and the counts read zero but `auditEntries`. Returns null when
 * nothing at all exists (a clean 404 — and the re-run of a completed erasure).
 *
 * Ordering is the re-runnable invariant: the scorecard + correction-feedback scrubs run FIRST,
 * while every row naming the person (and so every spelling of their name) is still intact; then
 * S3 (object keys are only derivable while the rows naming them exist), then the clearance/
 * review/request rows, then the captain's-report name/contact scrub, and the PLAYER# rows LAST —
 * while any of them survives, a re-run finds the person again and finishes the job. A scorecard
 * or report feedback that keeps changing underneath its scrub (3 contested writes) throws
 * {@link ScorecardScrubContentionError} — never a silent skip that the audit counts would hide —
 * and because nothing destructive has run yet, the erasure aborts intact and a retry has full
 * name fidelity (including a person with no PLAYER# rows). The PII-free audit row (actor +
 * counts) is written once everything landed.
 */
export async function erasePlayerData(
  tenant: string,
  naturalKey: string,
  opts: { by: string; at?: string },
): Promise<PlayerErasureCounts | null> {
  const at = opts.at ?? new Date().toISOString();
  // ── Collect ──
  const hits = await findPlayerAcrossClubs(tenant, naturalKey, '');
  const rows = (await Promise.all(hits.map((h) => getPlayer(tenant, h.clubId, naturalKey)))).filter(
    (p): p is PlayerRegistration => p !== null,
  );
  const clearances = (await listAllClearances(tenant)).filter(
    (x) => x.playerNaturalKey === naturalKey,
  );
  const reviews = (await listAllReviews(tenant)).filter((r) => r.playerNaturalKey === naturalKey);
  const vetreqs = (await listAllVeteransRequests(tenant)).filter(
    (r) => r.playerNaturalKey === naturalKey,
  );
  // Document requests (DOCREQ#) — a targeted begins_with Query on the person's natural key.
  const docRequests = await listDocRequestsForPlayer(tenant, naturalKey);
  if (
    !rows.length &&
    !clearances.length &&
    !reviews.length &&
    !vetreqs.length &&
    !docRequests.length
  ) {
    // No rows left (a roster removal or a club delete took them), but the audit trail can still
    // carry the natural key: scrub it. Only when pointers existed is this an erasure (counts +
    // the PLAYERERASE# row); with nothing at all it stays null (404).
    const audit = await scrubAuditForEntityCounted(tenant, 'player', [naturalKey], {
      placeholder: ERASED_NAME,
      dropPointers: true,
    });
    if (!audit.pointers) return null;
    const counts: PlayerErasureCounts = {
      playerRows: 0,
      clearances: 0,
      registrationReviews: 0,
      veteransRequests: 0,
      documents: 0,
      certificates: 0,
      captainsReportsScrubbed: 0,
      scorecardsScrubbed: 0,
      reportScorecardFeedbackScrubbed: 0,
      reportOpenMarkers: 0,
      auditEntries: audit.entries,
    };
    await putPlayerEraseLog(tenant, {
      id: randomUUID(),
      kind: 'player-erasure',
      by: opts.by,
      at,
      counts,
    });
    return counts;
  }

  if (
    rows.some((p) => p.status === 'clearance-pending') ||
    clearances.some((x) => x.status === 'pending')
  ) {
    throw new PlayerErasureBlockedError();
  }

  const keys: Array<{ pk: string; sk: string }> = [];
  const objectKeys: string[] = [];
  const prefixes: string[] = [];
  // Who to look for in captain's reports: every spelling of the person the inventory holds.
  const people: Array<
    Partial<Pick<PlayerRegistration, 'firstName' | 'lastName' | 'email' | 'cell'>>
  > = [...rows];
  const names = new Set<string>();

  let certificates = 0;
  for (const x of clearances) {
    keys.push(clearanceKey(tenant, x.fromClubId, x.id));
    keys.push(inboundClearanceKey(tenant, x.toClubId, x.id));
    // The list is snapshot-stripped; the canonical's rejectSnapshot is where a rejected
    // clearance's ID docs (and a window-closed one's pendingPlayer doc) are named.
    const raw = (await getClearanceRaw(tenant, x.fromClubId, x.id)) ?? x;
    objectKeys.push(...clearanceDocObjectKeys(raw));
    const before = keys.length;
    collectCertificateArtifacts(tenant, raw, keys, prefixes);
    certificates += keys.length - before;
    names.add(normName(x.playerName));
    for (const p of [raw.rejectSnapshot?.destRow, raw.rejectSnapshot?.pendingPlayer]) {
      if (p) people.push(p);
    }
  }
  for (const r of reviews) {
    keys.push(registrationReviewKey(tenant, r.destClubId, r.id));
    for (const k of [
      r.pendingPlayer?.idDocMeta?.objectKey,
      r.pendingPlayer?.previousIdDocMeta?.objectKey,
    ])
      if (k) objectKeys.push(k);
    names.add(normName(r.playerName));
    if (r.pendingPlayer) people.push(r.pendingPlayer);
  }
  for (const r of vetreqs) {
    keys.push(veteransRequestKey(tenant, r.primaryClubId, r.id));
    keys.push(outboundVeteransRequestKey(tenant, r.veteransClubId, r.id));
    names.add(normName(r.playerName));
  }
  keys.push(...(await docRequestErasureKeys(tenant, docRequests)));
  const emails = new Set<string>();
  const cells = new Set<string>();
  for (const p of people) {
    names.add(normName(`${p.firstName ?? ''} ${p.lastName ?? ''}`));
    emails.add(normEmail(p.email));
    cells.add(normCell(p.cell));
  }
  names.delete('');
  emails.delete('');
  cells.delete('');

  // ── Scorecard scrubs FIRST, before anything destructive ──
  // Every row naming the person is still intact here, so the name set is complete; a contention
  // throw below aborts the erasure with nothing deleted (safe to retry).
  const nameHit = (s: string | undefined) => !!s && names.has(normName(s));

  // ── Cached medicoach scorecards: scrub batter / bowler / fall-of-wicket names ──
  // A modified card is also marked `terminal` so the sweep never re-fetches it (and with it the
  // name) from medicoach. Conditional on the card not having been replaced meanwhile; a
  // replaced card is re-read and scrubbed afresh.
  let scorecardsScrubbed = 0;
  for (const listed of await listFixtureScorecards(tenant)) {
    let card: StoredFixtureScorecard | null = listed;
    let settled = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const scrubbed = card && scrubScorecardNames(card, nameHit);
      if (!card || !scrubbed) {
        settled = true; // deleted meanwhile, or nothing (left) to scrub
        break;
      }
      try {
        await ddb.send(
          new PutCommand({
            TableName: TABLE,
            Item: {
              ...scrubbed,
              terminal: true,
              ...fixtureScorecardKey(tenant, card.seriesId, card.fixtureId),
            },
            ConditionExpression: 'fetchedAt = :f',
            ExpressionAttributeValues: { ':f': card.fetchedAt },
          }),
        );
        scorecardsScrubbed++;
        settled = true;
        break;
      } catch (err: unknown) {
        if (!isCcf(err)) throw err;
        card = await getFixtureScorecard(tenant, card.seriesId, card.fixtureId);
      }
    }
    // Out of retries: only a card that STILL names the person is a failure.
    if (!settled && card && scrubScorecardNames(card, nameHit)) {
      throw new ScorecardScrubContentionError('scorecard');
    }
  }

  // Whole-word name matcher for free text (a captain's scorecard correction feedback).
  const namePatterns = [...names].map(
    (n) =>
      new RegExp(
        `(?<![\\p{L}\\p{N}])${n
          .split(' ')
          .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('\\s+')}(?![\\p{L}\\p{N}])`,
        'giu',
      ),
  );
  const scrubText = (s: string) => namePatterns.reduce((t, re) => t.replace(re, ERASED_NAME), s);
  const feedbackNamesPerson = (r: CaptainsReport | null) => {
    const fb = r?.scorecard?.feedback;
    return !!fb && scrubText(fb) !== fb;
  };

  // ── Captain's report scorecard correction feedback: the captain's free text may name them ──
  // Still before anything destructive (it can throw). Conditional on the feedback being
  // unchanged: a concurrent draft save that REPLACES it fails the condition, one that REMOVES
  // `scorecard` makes the nested SET a missing-path ValidationException — either way the report
  // is re-read and judged afresh (feedback gone, or now clean, is settled).
  const feedbackScrubbedReports = new Set<string>();
  for (const listed of await listCaptainsReports(tenant)) {
    let r: CaptainsReport | null = listed;
    let settled = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!r || !feedbackNamesPerson(r)) {
        settled = true; // deleted meanwhile, or nothing (left) to scrub
        break;
      }
      const old = r.scorecard!.feedback!;
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: TABLE,
            Key: reportKeyOf(tenant, r),
            UpdateExpression: 'SET scorecard.feedback = :fb, updatedAt = :now',
            ConditionExpression:
              'attribute_exists(scorecard.feedback) AND scorecard.feedback = :old',
            ExpressionAttributeValues: { ':fb': scrubText(old), ':old': old, ':now': at },
          }),
        );
        feedbackScrubbedReports.add(r.id);
        settled = true;
        break;
      } catch (err: unknown) {
        if (!isCcf(err) && !isMissingDocumentPath(err)) throw err;
        r = await getCaptainsReport(tenant, r.seriesId, r.fixtureId, r.clubId);
      }
    }
    // Out of retries: only a report whose feedback STILL names the person is a failure.
    if (!settled && feedbackNamesPerson(r)) {
      throw new ScorecardScrubContentionError('feedback');
    }
  }

  // Row docs are purged by deletePlayer itself; counted here so the total is truthful.
  const rowDocs = rows.flatMap((p) =>
    [p.idDocMeta?.objectKey, p.previousIdDocMeta?.objectKey].filter((k): k is string => !!k),
  );
  const uniqueObjects = [...new Set(objectKeys)];

  // ── S3 (artifacts named only by the rows about to go) ──
  await deleteUploadObjects(uniqueObjects);
  await deleteUploadPrefixes(prefixes);
  // The bucket is versioned, so the deletes above (and deletePlayer's for the row docs) only add
  // delete markers. Owner decision (Dec 2026): erasure also removes EVERY old version and delete
  // marker of the person's documents now, rather than after the 30-day noncurrent rule
  // (upload-versions.ts). The row docs are included here, before their rows go, so a re-run
  // still finds them; deletePlayer's later DeleteObject then leaves only an empty marker, which
  // the remove-expired-delete-markers rule tidies. Never throws (counted when it fails).
  await purgeUploadVersions([...new Set([...uniqueObjects, ...rowDocs])], prefixes);

  // ── Clearance / review / request rows ──
  const unique = uniqueKeys(keys);
  if (unique.length) await batchDelete(unique);

  // ── Captain's reports: scrub name / contact mentions in place (feedback was scrubbed above) ──
  const nameScrubbedReports = new Set<string>();
  for (const r of await listCaptainsReports(tenant)) {
    const contact = r.recipientContact;
    const contactHit =
      !!contact &&
      ((!!contact.email && emails.has(normEmail(contact.email))) ||
        (!!contact.cell && cells.has(normCell(contact.cell))));
    const sets: string[] = [];
    const removes: string[] = [];
    const values: Record<string, unknown> = {};
    if (nameHit(r.captainName)) {
      sets.push('captainName = :erased');
    }
    if (nameHit(r.recipient?.name)) sets.push('recipient.#rn = :erased');
    if (nameHit(r.recipient?.forwardedBy?.name)) sets.push('recipient.forwardedBy.#rn = :erased');
    if (nameHit(r.submittedBy) || (!!r.submittedBy && emails.has(normEmail(r.submittedBy)))) {
      sets.push('submittedBy = :erased');
    }
    // The stored contact is the recipient's — drop it when it is this person's, or when the
    // recipient IS this person by name.
    if (contact && (contactHit || nameHit(r.recipient?.name))) removes.push('recipientContact');
    if (!sets.length && !removes.length) continue;
    if (sets.some((x) => x.includes(':erased'))) values[':erased'] = ERASED_NAME;
    values[':now'] = at;
    sets.push('updatedAt = :now');
    const usesRn = sets.some((s) => s.includes('#rn'));
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: reportKeyOf(tenant, r),
          UpdateExpression: `SET ${sets.join(', ')}${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`,
          ConditionExpression: 'attribute_exists(pk)',
          ...(usesRn ? { ExpressionAttributeNames: { '#rn': 'name' } } : {}),
          ExpressionAttributeValues: values,
        }),
      );
      nameScrubbedReports.add(r.id);
    } catch (err: unknown) {
      if (!isCcf(err)) throw err; // deleted concurrently — nothing left to scrub
    }
  }
  // A report scrubbed by both passes counts once.
  const captainsReportsScrubbed = new Set([...feedbackScrubbedReports, ...nameScrubbedReports])
    .size;
  const reportScorecardFeedbackScrubbed = feedbackScrubbedReports.size;

  // ── Pending report-open markers addressed to this person's player ref ──
  // Scrub the ref, never delete the marker: it is the retry queue that opens BOTH clubs' reports
  // for the fixture. Without a captain ref the scoring side's report falls back to the chair.
  const ref = medicoachRefs.player(tenant, naturalKey);
  let reportOpenMarkers = 0;
  for (const m of await listReportOpenMarkers(tenant)) {
    if (m.captainRef !== ref) continue;
    if (await scrubReportOpenMarkerCaptainRef(tenant, m.ref)) reportOpenMarkers++;
  }

  // ── Squad links: TEAMCAPTAIN#/TEAMLASTCAPT# rows and squad-request mentions ──
  const squads = await eraseFromSquadRows(
    tenant,
    naturalKey,
    {
      name: nameHit,
      contact: (c) =>
        !!c &&
        ((!!c.email && emails.has(normEmail(c.email))) ||
          (!!c.cell && cells.has(normCell(c.cell)))),
    },
    at,
  );

  // ── Shared Scouting lists: watchlist / tracking entries keyed by the person's name, and the
  // audit entries that recorded them (ids carry the key). Before the PLAYER# rows (re-run anchor).
  const scoutLists = await eraseScoutListsNaming(tenant, nameHit);

  // ── Audit trail: names, values and the natural key itself (derived from the ID number) out
  // of every entry naming the person; their pointers go too. Before the PLAYER# rows, so a
  // re-run still finds the person.
  const audit = await scrubAuditForEntityCounted(tenant, 'player', [naturalKey], {
    placeholder: ERASED_NAME,
    dropPointers: true,
  });
  // Distinct entries: one that names the person both as a player and in a scouting-list target
  // is scrubbed by both passes but counted once.
  const auditEntries = new Set([...audit.entryKeys, ...scoutLists.auditEntryKeys]).size;

  // ── PLAYER# rows last (the re-run anchor) ──
  // Contract §11: the person's v2 key, read before the rows that carry it go.
  const syncRefV2Key = personSyncRefV2Key(rows);
  for (const p of rows) await deletePlayer(tenant, p);
  // Medicoach player sync (ADR 0019): an `erase` tombstone (after the row deletes, whose own
  // change hooks it replaces) and the person's PLAYERREVIEW#/PLAYERDISTINCT# rows.
  await recordPlayerSyncErase(tenant, naturalKey, new Date().toISOString(), { syncRefV2Key });

  const counts: PlayerErasureCounts = {
    playerRows: rows.length,
    clearances: clearances.length,
    registrationReviews: reviews.length,
    veteransRequests: vetreqs.length,
    // Distinct objects across both sets: a snapshot destRow can name the same key as a live row.
    documents: new Set([...uniqueObjects, ...rowDocs]).size,
    certificates,
    captainsReportsScrubbed,
    scorecardsScrubbed,
    reportScorecardFeedbackScrubbed,
    reportOpenMarkers,
    // Only when non-zero, so older audit rows and callers keep their shape.
    ...(squads.teamCaptainRows ? { teamCaptainRows: squads.teamCaptainRows } : {}),
    ...(squads.squadRequestsScrubbed
      ? { squadRequestsScrubbed: squads.squadRequestsScrubbed }
      : {}),
    ...(squads.squadsRepushed ? { squadsRepushed: squads.squadsRepushed } : {}),
    ...(docRequests.length ? { docRequests: docRequests.length } : {}),
    ...(scoutLists.entries ? { scoutListEntries: scoutLists.entries } : {}),
    ...(auditEntries ? { auditEntries } : {}),
  };
  await putPlayerEraseLog(tenant, {
    id: randomUUID(),
    kind: 'player-erasure',
    by: opts.by,
    at,
    counts,
  });
  return counts;
}

// ── Player-row writes + the medicoach player-sync hook (ADR 0019) ──
// Every repo write that changes a PLAYER# row is wrapped here so the change reaches the
// medicoach player outbox from routes AND import CLIs alike (`recordPlayerSyncChange` is a
// no-op unless the tenant has the player sync on, and never fails the write). The wrapped
// implementations (`…Unsynced`) carry the full contracts in their own docs above.

/**
 * A canary player (canary.ts, seeding CLI only): {@link createPlayerUnsynced} WITHOUT the
 * player-sync hook, so a canary is never queued for the Medicoach push.
 */
export async function createCanaryPlayer(
  tenant: string,
  player: PlayerRegistration,
): Promise<void> {
  await createPlayerUnsynced(tenant, player);
}

/**
 * Retire a canary (scripts/seed-canaries.ts `--retire`): delete its row WITHOUT the player-sync
 * hook, as {@link createCanaryPlayer} wrote it without one.
 */
export async function deleteCanaryPlayer(
  tenant: string,
  player: PlayerRegistration,
): Promise<void> {
  await deletePlayerUnsynced(tenant, player);
}

/** {@link createPlayerUnsynced} + the player-sync hook. */
export async function createPlayer(tenant: string, player: PlayerRegistration): Promise<void> {
  await createPlayerUnsynced(tenant, player);
  await recordPlayerSyncChange(tenant, player.naturalKey);
}

/** {@link setPlayerTeamIfAbsentUnsynced} + the player-sync hook (only when it wrote). */
export async function setPlayerTeamIfAbsent(
  tenant: string,
  clubId: string,
  naturalKey: string,
  team: string,
): Promise<boolean> {
  const wrote = await setPlayerTeamIfAbsentUnsynced(tenant, clubId, naturalKey, team);
  if (wrote) await recordPlayerSyncChange(tenant, naturalKey);
  return wrote;
}

/** {@link deletePlayerUnsynced} + the player-sync hook. */
export async function deletePlayer(
  tenant: string,
  player: PlayerRegistration,
  opts: { keepDocs?: boolean } = {},
): Promise<void> {
  await deletePlayerUnsynced(tenant, player, opts);
  await recordPlayerSyncChange(tenant, player.naturalKey);
}

/** {@link updatePlayerUnsynced} + the player-sync hook. */
export async function updatePlayer(
  tenant: string,
  clubId: string,
  naturalKey: string,
  patch: Partial<PlayerRegistration>,
  outPreImage?: { value?: PlayerRegistration },
): Promise<PlayerRegistration> {
  const next = await updatePlayerUnsynced(tenant, clubId, naturalKey, patch, outPreImage);
  await recordPlayerSyncChange(tenant, naturalKey);
  return next;
}

/** {@link createClearanceUnsynced} + the player-sync hook. */
export async function createClearance(tenant: string, c: PlayerClearance): Promise<void> {
  await createClearanceUnsynced(tenant, c);
  await recordPlayerSyncChange(tenant, c.playerNaturalKey);
}

/** {@link createPlayerWithClearanceUnsynced} + the player-sync hook. */
export async function createPlayerWithClearance(
  tenant: string,
  player: PlayerRegistration,
  c: PlayerClearance,
): Promise<void> {
  await createPlayerWithClearanceUnsynced(tenant, player, c);
  await recordPlayerSyncChange(tenant, player.naturalKey);
}

/** {@link createPlayerWithSourcelessClearanceUnsynced} + the player-sync hook. */
export async function createPlayerWithSourcelessClearance(
  tenant: string,
  player: PlayerRegistration,
  c: PlayerClearance,
): Promise<void> {
  await createPlayerWithSourcelessClearanceUnsynced(tenant, player, c);
  await recordPlayerSyncChange(tenant, player.naturalKey);
}

/**
 * {@link resolveClearanceUnsynced} + the player-sync hook. Source and destination rows share
 * the person's natural key, so the one change moves them between teams.
 */
export async function resolveClearance(
  ...args: Parameters<typeof resolveClearanceUnsynced>
): Promise<PlayerClearance> {
  const c = await resolveClearanceUnsynced(...args);
  await recordPlayerSyncChange(args[0], c.playerNaturalKey);
  return c;
}

/** {@link rejectClearanceUnsynced} (incl. the transfer-window auto-reject) + the hook. */
export async function rejectClearance(
  ...args: Parameters<typeof rejectClearanceUnsynced>
): Promise<PlayerClearance> {
  const c = await rejectClearanceUnsynced(...args);
  await recordPlayerSyncChange(args[0], c.playerNaturalKey);
  return c;
}

/** {@link reopenClearanceUnsynced} + the player-sync hook. */
export async function reopenClearance(
  ...args: Parameters<typeof reopenClearanceUnsynced>
): Promise<PlayerClearance> {
  const c = await reopenClearanceUnsynced(...args);
  await recordPlayerSyncChange(args[0], c.playerNaturalKey);
  return c;
}

/** {@link reassignClearanceSourceUnsynced} + the player-sync hook. */
export async function reassignClearanceSource(
  ...args: Parameters<typeof reassignClearanceSourceUnsynced>
): Promise<PlayerClearance> {
  const c = await reassignClearanceSourceUnsynced(...args);
  await recordPlayerSyncChange(args[0], c.playerNaturalKey);
  return c;
}

// ── Pre-match squad requests (captain squad links, 2026-10-27) ──
// SQUADREQ#, NOTIFY#squadreq#, TEAMCAPTAIN#, TEAMLASTCAPT# live in the captain's-report
// partition (tenant erasure / cohort clear cover them); SQUADOPEN# and PENDINGSQUADSYNC# in the
// SYNC partition. Natural keys on these rows are server-only: never served, never logged.

const squadKeyOf = (tenant: string, r: Pick<SquadRequest, 'seriesId' | 'fixtureId' | 'teamId'>) =>
  squadRequestKey(tenant, r.seriesId, r.fixtureId, r.teamId);

/** A squad write refused: the row changed since the caller read it (CAS) or is not open. */
export class SquadRequestConflict extends Error {
  constructor(message = 'the squad changed meanwhile') {
    super(message);
    this.name = 'SquadRequestConflict';
  }
}

export async function getSquadRequest(
  tenant: string,
  seriesId: string,
  fixtureId: string,
  teamId: string,
): Promise<SquadRequest | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: squadRequestKey(tenant, seriesId, fixtureId, teamId) }),
  );
  return stripKeys<SquadRequest>(res.Item);
}

export async function listSquadRequests(tenant: string): Promise<SquadRequest[]> {
  const { pk, skPrefix } = squadRequestsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<SquadRequest>(i)!);
}

/** Both sides' squad requests for one fixture (trailing `#` keeps f1 from matching f10). */
export async function listSquadRequestsForFixture(
  tenant: string,
  seriesId: string,
  fixtureId: string,
): Promise<SquadRequest[]> {
  const { pk, skPrefix } = squadRequestsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': `${skPrefix}${seriesId}#${fixtureId}#` },
  });
  return items.map((i) => stripKeys<SquadRequest>(i)!);
}

/** Store a NEW request, or re-open a VOID one. False when a live (pending/submitted) one exists. */
export async function openSquadRequestIfAbsent(
  tenant: string,
  req: SquadRequest,
): Promise<boolean> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...req, ...squadKeyOf(tenant, req) },
        // An admin void is final: never overwritten by a reopen.
        ConditionExpression:
          'attribute_not_exists(pk) OR (#s = :void AND (attribute_not_exists(voidReason) OR voidReason <> :admin))',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':void': 'void', ':admin': 'voided by admin' },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Save a draft selection or submit it, under an `expectedModified` CAS (several live writers:
 * the chair's kept link, a forwarded captain's link, stale tabs). A submit stamps
 * `submittedAt` and sets `submitted` (re-submission allowed until expiry). Throws
 * {@link SquadRequestConflict} when the row moved on or is void.
 */
export async function saveSquadSelection(
  tenant: string,
  key: Pick<SquadRequest, 'seriesId' | 'fixtureId' | 'teamId'>,
  input: {
    selection: SquadSelection;
    submit: boolean;
    expectedModified: string;
    modified: string;
    at: string;
  },
): Promise<SquadRequest> {
  const sets = ['selection = :sel', 'modified = :m', 'updatedAt = :at'];
  const values: Record<string, unknown> = {
    ':sel': input.selection,
    ':m': input.modified,
    ':at': input.at,
    ':em': input.expectedModified,
    ':void': 'void',
  };
  if (input.submit) {
    sets.push('#s = :submitted', 'submittedAt = :at', 'submittedVia = :via');
    values[':submitted'] = 'submitted';
    values[':via'] = 'link';
  }
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: squadKeyOf(tenant, key),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: 'attribute_exists(pk) AND #s <> :void AND modified = :em',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    );
    return stripKeys<SquadRequest>(res.Attributes)!;
  } catch (err) {
    if (isCcf(err)) throw new SquadRequestConflict();
    throw err;
  }
}

/** Void a live request (fixture cancelled / moved). 'voided' or 'none' (absent / already void). */
export async function voidSquadRequest(
  tenant: string,
  key: Pick<SquadRequest, 'seriesId' | 'fixtureId' | 'teamId'>,
  reason: string,
  at = new Date().toISOString(),
): Promise<'voided' | 'none'> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: squadKeyOf(tenant, key),
        UpdateExpression:
          'SET #s = :void, voidedAt = :at, voidReason = :r, modified = :m, updatedAt = :at',
        ConditionExpression: 'attribute_exists(pk) AND #s <> :void',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':void': 'void', ':at': at, ':r': reason, ':m': randomUUID() },
      }),
    );
    return 'voided';
  } catch (err) {
    if (isCcf(err)) return 'none';
    throw err;
  }
}

/**
 * Self-heal: re-open a request voided with `reason` (the fixture-change void) back to `status`,
 * in place — recipient, memberId, chair link, selection and deliveries untouched, so links
 * already sent work again. Conditional on it still being void for THAT reason on the SAME match
 * date (an admin void / expiry / reopen-for-a-new-date never matches). The new row, or null.
 */
export async function reopenSquadRequest(
  tenant: string,
  key: Pick<SquadRequest, 'seriesId' | 'fixtureId' | 'teamId' | 'matchDate'>,
  input: { reason: string; status: 'pending' | 'submitted'; at: string },
): Promise<SquadRequest | null> {
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: squadKeyOf(tenant, key),
        UpdateExpression:
          'SET #s = :st, modified = :m, updatedAt = :at REMOVE voidedAt, voidReason, fixtureMissingAt',
        ConditionExpression:
          'attribute_exists(pk) AND #s = :void AND voidReason = :r AND matchDate = :md',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':st': input.status,
          ':m': randomUUID(),
          ':at': input.at,
          ':void': 'void',
          ':r': input.reason,
          ':md': key.matchDate,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return stripKeys<SquadRequest>(res.Attributes)!;
  } catch (err) {
    if (isCcf(err)) return null;
    throw err;
  }
}

/**
 * Stamp (`at` epoch ms, first stamp wins) or clear (`null`) a squad request's
 * `fixtureMissingAt`. Server-only bookkeeping for the sweep: `modified` is NOT bumped, so a
 * captain's open tab never 409s on it. A gone row is a no-op.
 */
export async function setSquadFixtureMissingAt(
  tenant: string,
  key: Pick<SquadRequest, 'seriesId' | 'fixtureId' | 'teamId'>,
  at: number | null,
): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: squadKeyOf(tenant, key),
        UpdateExpression:
          at === null
            ? 'REMOVE fixtureMissingAt'
            : 'SET fixtureMissingAt = if_not_exists(fixtureMissingAt, :at)',
        ConditionExpression: 'attribute_exists(pk)',
        ...(at === null ? {} : { ExpressionAttributeValues: { ':at': at } }),
      }),
    );
  } catch (err) {
    if (isCcf(err)) return;
    throw err;
  }
}

/** Append notice outcomes; `notifiedAt` set the first time a channel went out. */
export async function recordSquadRequestDeliveries(
  tenant: string,
  key: Pick<SquadRequest, 'seriesId' | 'fixtureId' | 'teamId'>,
  deliveries: CaptainsReportDelivery[],
  opts: { notifiedAt?: string } = {},
): Promise<void> {
  const sets = [
    'deliveries = list_append(if_not_exists(deliveries, :empty), :d)',
    'updatedAt = :at',
  ];
  const values: Record<string, unknown> = {
    ':d': deliveries,
    ':empty': [],
    ':at': new Date().toISOString(),
  };
  if (opts.notifiedAt) {
    sets.push('notifiedAt = if_not_exists(notifiedAt, :n)');
    values[':n'] = opts.notifiedAt;
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: squadKeyOf(tenant, key),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: values,
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

/**
 * Set Meta's delivery status on one WhatsApp delivery of a squad request (by list position,
 * only while that position still holds the message id). False when it no longer does.
 */
export async function setSquadRequestProviderStatus(
  tenant: string,
  key: Pick<SquadRequest, 'seriesId' | 'fixtureId' | 'teamId'>,
  index: number,
  messageId: string,
  update: Pick<CaptainsReportDelivery, 'providerStatus' | 'providerAt' | 'providerError'>,
): Promise<boolean> {
  if (!Number.isInteger(index) || index < 0) return false;
  const p = `deliveries[${index}]`;
  const sets = [`${p}.providerStatus = :s`, `${p}.providerAt = :pa`];
  const values: Record<string, unknown> = {
    ':s': update.providerStatus,
    ':pa': update.providerAt,
    ':id': messageId,
  };
  if (update.providerError) {
    sets.push(`${p}.providerError = :pe`);
    values[':pe'] = update.providerError;
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: squadKeyOf(tenant, key),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: `attribute_exists(pk) AND ${p}.messageId = :id`,
        ExpressionAttributeValues: values,
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Admin resend: re-address a PENDING request to a fresh `memberId` (every older link to the
 * current recipient dies), with the freshly resolved recipient + contact. Conditional on still
 * pending and still addressed to `expectedMemberId`; throws {@link SquadRequestConflict}.
 * A recipient with no contact clears `recipientContact` (the chair's comes from the club row).
 */
export async function rotateSquadRequestRecipient(
  tenant: string,
  key: Pick<SquadRequest, 'seriesId' | 'fixtureId' | 'teamId'>,
  next: {
    recipient: SquadRequest['recipient'];
    recipientContact?: SquadRequest['recipientContact'];
  },
  guard: { expectedMemberId: string },
): Promise<SquadRequest> {
  const at = new Date().toISOString();
  const sets = ['recipient = :r', 'modified = :mod', 'updatedAt = :at'];
  const values: Record<string, unknown> = {
    ':r': next.recipient,
    ':mod': randomUUID(),
    ':at': at,
    ':pending': 'pending',
    ':m': guard.expectedMemberId,
  };
  if (next.recipientContact) {
    sets.push('recipientContact = :rc');
    values[':rc'] = next.recipientContact;
  }
  const remove = next.recipientContact ? '' : ' REMOVE recipientContact';
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: squadKeyOf(tenant, key),
        UpdateExpression: `SET ${sets.join(', ')}${remove}`,
        ConditionExpression: 'attribute_exists(pk) AND #s = :pending AND recipient.memberId = :m',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    );
    return stripKeys<SquadRequest>(res.Attributes)!;
  } catch (err) {
    if (isCcf(err)) throw new SquadRequestConflict('the squad request changed meanwhile');
    throw err;
  }
}

/** Record medicoach's answer to the latest §8 push (counts + reason only, no refs). */
export async function recordSquadPushOutcome(
  tenant: string,
  key: Pick<SquadRequest, 'seriesId' | 'fixtureId' | 'teamId'>,
  outcome: NonNullable<SquadRequest['pushOutcome']>,
): Promise<void> {
  const sets = ['pushOutcome = :o', 'updatedAt = :at'];
  const values: Record<string, unknown> = { ':o': outcome, ':at': outcome.at };
  if (outcome.applied) {
    sets.push('pushedAt = :at');
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: squadKeyOf(tenant, key),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: values,
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

/**
 * Re-address a live request to the captain the chair picked (clone of the report forward):
 * conditional on still addressed to `expectedMemberId`, not void, under `maxForwards`.
 */
export async function forwardSquadRequest(
  tenant: string,
  key: Pick<SquadRequest, 'seriesId' | 'fixtureId' | 'teamId'>,
  next: {
    recipient: SquadRequest['recipient'];
    chairMemberId?: string;
    recipientContact: NonNullable<SquadRequest['recipientContact']>;
  },
  guard: { expectedMemberId: string; maxForwards: number },
): Promise<SquadRequest> {
  const at = new Date().toISOString();
  const sets = [
    'recipient = :r',
    'recipientContact = :rc',
    'forwardCount = if_not_exists(forwardCount, :zero) + :one',
    'modified = :mod',
    'updatedAt = :at',
  ];
  const values: Record<string, unknown> = {
    ':r': next.recipient,
    ':rc': next.recipientContact,
    ':zero': 0,
    ':one': 1,
    ':mod': randomUUID(),
    ':at': at,
    ':void': 'void',
    ':m': guard.expectedMemberId,
    ':max': guard.maxForwards,
  };
  if (next.chairMemberId) {
    sets.push('chairMemberId = :cm');
    values[':cm'] = next.chairMemberId;
  }
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: squadKeyOf(tenant, key),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression:
          'attribute_exists(pk) AND #s <> :void AND recipient.memberId = :m AND ' +
          '(attribute_not_exists(forwardCount) OR forwardCount < :max)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    );
    return stripKeys<SquadRequest>(res.Attributes)!;
  } catch (err) {
    if (isCcf(err)) throw new SquadRequestConflict('the squad request changed meanwhile');
    throw err;
  }
}

// Squad notice ledger — the NOTIFY#capreport# family, cloned.

export async function claimSquadRequestNotify(
  tenant: string,
  requestId: string,
  audience: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...squadRequestNotifyKey(tenant, requestId, audience),
          status: 'in_progress',
          startedAt: new Date().toISOString(),
          expiresAt: Math.floor(Date.now() / 1000) + NOTIFY_LEDGER_TTL_SECONDS,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

export async function completeSquadRequestNotify(
  tenant: string,
  requestId: string,
  audience: string,
  results: Array<{ channel: string; status: string; reason?: string }>,
): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: squadRequestNotifyKey(tenant, requestId, audience),
      UpdateExpression: 'SET #s = :done, #res = :r, completedAt = :at',
      ExpressionAttributeNames: { '#s': 'status', '#res': 'results' },
      ExpressionAttributeValues: {
        ':done': 'completed',
        ':r': results,
        ':at': new Date().toISOString(),
      },
    }),
  );
}

export async function releaseSquadRequestNotify(
  tenant: string,
  requestId: string,
  audience: string,
): Promise<void> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: squadRequestNotifyKey(tenant, requestId, audience),
        ConditionExpression: '#s = :p',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':p': 'in_progress' },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

// Team captain designation + last known captain (per TEAM and COMPETITION scope — never
// shared across a club's teams, nor across the competitions one teamId plays in).

/** Stored rows carry their raw sk so erasure can delete legacy unscoped rows too. */
type WithSk<T> = T & { sk: string };

export async function getTeamCaptain(
  tenant: string,
  clubId: string,
  teamId: string,
  scope: string,
): Promise<TeamCaptainDesignation | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: teamCaptainKey(tenant, clubId, teamId, scope) }),
  );
  return stripKeys<TeamCaptainDesignation>(res.Item);
}

/** Ops-callable: `putTeamCaptain(tenant, { clubId, teamId, scope, playerKey, setBy, setAt })`. */
export async function putTeamCaptain(tenant: string, d: TeamCaptainDesignation): Promise<void> {
  if (!d.scope) throw new Error('putTeamCaptain: scope is required');
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...d, ...teamCaptainKey(tenant, d.clubId, d.teamId, d.scope) },
    }),
  );
}

export async function deleteTeamCaptain(
  tenant: string,
  clubId: string,
  teamId: string,
  scope: string,
): Promise<void> {
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: teamCaptainKey(tenant, clubId, teamId, scope) }),
  );
}

/** Every TEAMCAPTAIN# row, legacy unscoped ones included (each with its raw sk). */
export async function listTeamCaptains(
  tenant: string,
): Promise<WithSk<Partial<TeamCaptainDesignation>>[]> {
  const { pk, skPrefix } = teamCaptainsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => ({ ...stripKeys<TeamCaptainDesignation>(i)!, sk: String(i.sk) }));
}

export async function getTeamLastCaptain(
  tenant: string,
  clubId: string,
  teamId: string,
  scope: string,
): Promise<TeamLastCaptain | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: teamLastCaptainKey(tenant, clubId, teamId, scope) }),
  );
  return stripKeys<TeamLastCaptain>(res.Item);
}

/** Latest wins (by `seenAt`): an older sighting never overwrites a newer one. */
export async function putTeamLastCaptain(tenant: string, row: TeamLastCaptain): Promise<void> {
  if (!row.scope) throw new Error('putTeamLastCaptain: scope is required');
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...row, ...teamLastCaptainKey(tenant, row.clubId, row.teamId, row.scope) },
        ConditionExpression: 'attribute_not_exists(pk) OR seenAt <= :s',
        ExpressionAttributeValues: { ':s': row.seenAt },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

/** Every TEAMLASTCAPT# row, legacy unscoped ones included (each with its raw sk). */
export async function listTeamLastCaptains(
  tenant: string,
): Promise<WithSk<Partial<TeamLastCaptain>>[]> {
  const { pk, skPrefix } = teamLastCaptainsListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => ({ ...stripKeys<TeamLastCaptain>(i)!, sk: String(i.sk) }));
}

// SQUADOPEN# retry markers.

/**
 * Create-if-absent: an existing marker (and its attempt count) is never reset — once a marker
 * exists the retry pass owns that request. Returns false when one was already there.
 */
export async function putSquadOpenMarker(tenant: string, m: SquadOpenMarker): Promise<boolean> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...m, ...squadOpenKey(tenant, m.requestId) },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * A short, PII-free failure note for SQUADOPEN#/PENDINGSQUADSYNC# rows: callers pass an error
 * name / code or a message they built themselves; anything email- or number-shaped is masked
 * and the text is capped, so raw provider text can never persist here.
 */
function squadFailureNote(error: string): string {
  return error
    .replace(/[^\s@]+@[^\s@]+/g, '[redacted]')
    .replace(/\+?\d[\d\s-]{6,}\d/g, '[redacted]')
    .slice(0, 120);
}

export async function listSquadOpenMarkers(tenant: string): Promise<SquadOpenMarker[]> {
  const { pk, skPrefix } = squadOpenListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<SquadOpenMarker>(i)!);
}

/**
 * Park a marker that hit the attempt cap: it stays (gaveUpAt) as a tombstone so the opener's
 * create-if-absent cannot re-arm the request, and is deleted by the retry pass once too-old.
 */
export async function markSquadOpenGaveUp(
  tenant: string,
  requestId: string,
  at: string,
): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: squadOpenKey(tenant, requestId),
        UpdateExpression: 'SET gaveUpAt = :at',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':at': at },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

export async function deleteSquadOpenMarker(tenant: string, requestId: string): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: squadOpenKey(tenant, requestId) }));
}

/** One failed attempt; returns the new attempt count (0 = the marker is already gone). */
export async function markSquadOpenFailed(
  tenant: string,
  requestId: string,
  error: string,
  at: string,
): Promise<number> {
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: squadOpenKey(tenant, requestId),
        UpdateExpression:
          'SET attempts = if_not_exists(attempts, :zero) + :one, lastError = :e, lastAttemptAt = :at',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: {
          ':zero': 0,
          ':one': 1,
          ':e': squadFailureNote(error),
          ':at': at,
        },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    return Number(res.Attributes?.attempts ?? 0);
  } catch (err) {
    if (isCcf(err)) return 0;
    throw err;
  }
}

// PENDINGSQUADSYNC# §8 outbox.

/** Queue a push; the newest `submittedAt` wins (an older one never replaces a newer row). */
export async function putPendingSquadSync(tenant: string, row: PendingSquadSync): Promise<void> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...row, ...pendingSquadSyncKey(tenant, row.requestId) },
        ConditionExpression: 'attribute_not_exists(pk) OR submittedAt <= :s',
        ExpressionAttributeValues: { ':s': row.submittedAt },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

export async function listPendingSquadSync(tenant: string): Promise<PendingSquadSync[]> {
  const { pk, skPrefix } = pendingSquadSyncListKey(tenant);
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': pk, ':s': skPrefix },
  });
  return items.map((i) => stripKeys<PendingSquadSync>(i)!);
}

/** Delete the row only while it still holds the push that was sent (a re-submit keeps it). */
export async function deletePendingSquadSyncIfUnchanged(
  tenant: string,
  requestId: string,
  submittedAt: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: pendingSquadSyncKey(tenant, requestId),
        ConditionExpression: 'submittedAt = :s',
        ExpressionAttributeValues: { ':s': submittedAt },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * One failed push. `kind: 'unmapped'` (a `fixture-unmapped` answer) also advances
 * `unmappedAttempts` — the counter SQUAD_PUSH_MAX_ATTEMPTS bounds; a transport failure
 * advances only `attempts`. Both counts 0 = the row is already gone.
 */
export async function markPendingSquadSyncFailed(
  tenant: string,
  requestId: string,
  error: string,
  at: string,
  kind: 'transport' | 'unmapped' = 'transport',
): Promise<{ attempts: number; unmappedAttempts: number }> {
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: pendingSquadSyncKey(tenant, requestId),
        UpdateExpression:
          'SET attempts = if_not_exists(attempts, :zero) + :one, ' +
          (kind === 'unmapped'
            ? 'unmappedAttempts = if_not_exists(unmappedAttempts, :zero) + :one, '
            : '') +
          'lastError = :e, lastAttemptAt = :at',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: {
          ':zero': 0,
          ':one': 1,
          ':e': squadFailureNote(error),
          ':at': at,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return {
      attempts: Number(res.Attributes?.attempts ?? 0),
      unmappedAttempts: Number(res.Attributes?.unmappedAttempts ?? 0),
    };
  } catch (err) {
    if (isCcf(err)) return { attempts: 0, unmappedAttempts: 0 };
    throw err;
  }
}

/**
 * Player erasure (erasePlayerData): drop the TEAMCAPTAIN#/TEAMLASTCAPT# rows naming the
 * person, and strip them from squad requests (selection entry, captain key, recipient name +
 * contact). Returns the counts.
 */
async function eraseFromSquadRows(
  tenant: string,
  naturalKey: string,
  hit: {
    name: (n: string | undefined) => boolean;
    contact: (c: SquadRequest['recipientContact']) => boolean;
  },
  at: string,
): Promise<{ teamCaptainRows: number; squadRequestsScrubbed: number; squadsRepushed: number }> {
  let teamCaptainRows = 0;
  // Deleted by the row's RAW sk, so legacy unscoped rows (no `scope`) are scrubbed too.
  const pk = captainsReportPartitionPk(tenant);
  for (const d of await listTeamCaptains(tenant))
    if (d.playerKey === naturalKey) {
      await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { pk, sk: d.sk } }));
      teamCaptainRows++;
    }
  for (const l of await listTeamLastCaptains(tenant))
    if (l.naturalKey === naturalKey) {
      await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { pk, sk: l.sk } }));
      teamCaptainRows++;
    }
  let squadRequestsScrubbed = 0;
  let squadsRepushed = 0;
  for (const listed of await listSquadRequests(tenant)) {
    let r: SquadRequest | null = listed;
    for (let attempt = 0; attempt < 3 && r; attempt++) {
      const sel = r.selection;
      const selHit =
        !!sel && (sel.players.some((p) => p.key === naturalKey) || sel.captainKey === naturalKey);
      const nameHit = hit.name(r.recipient?.name) || hit.name(r.recipient?.forwardedBy?.name);
      const contactHit = hit.contact(r.recipientContact) || hit.name(r.recipient?.name);
      if (!selHit && !nameHit && !(r.recipientContact && contactHit)) break;
      const next: SquadRequest = {
        ...r,
        ...(sel
          ? {
              selection: {
                players: sel.players.filter((p) => p.key !== naturalKey),
                guests: sel.guests,
                ...(sel.captainKey && sel.captainKey !== naturalKey
                  ? { captainKey: sel.captainKey }
                  : {}),
              },
            }
          : {}),
        recipient: {
          ...r.recipient,
          ...(hit.name(r.recipient?.name) ? { name: ERASED_NAME } : {}),
          ...(r.recipient.forwardedBy && hit.name(r.recipient.forwardedBy.name)
            ? { forwardedBy: { ...r.recipient.forwardedBy, name: ERASED_NAME } }
            : {}),
        },
        modified: randomUUID(),
        updatedAt: at,
      };
      if (r.recipientContact && contactHit) delete next.recipientContact;
      try {
        await ddb.send(
          new PutCommand({
            TableName: TABLE,
            Item: { ...next, ...squadKeyOf(tenant, r) },
            ConditionExpression: 'modified = :m',
            ExpressionAttributeValues: { ':m': r.modified },
          }),
        );
        squadRequestsScrubbed++;
        // Contract §8: a squad medicoach already holds for a match still ahead gets a rebuilt
        // upsert (fresh submittedAt, so it strictly supersedes) without the erased player.
        // Past-expiry squads are left alone — the medicoach player-record erase covers them.
        if (selHit && r.status === 'submitted' && Date.parse(r.linkExpiresAt) > Date.parse(at)) {
          await putPendingSquadSync(tenant, {
            requestId: r.id,
            op: 'upsert',
            submittedAt: at,
            enqueuedAt: at,
            attempts: 0,
          });
          squadsRepushed++;
        }
        break;
      } catch (err) {
        if (!isCcf(err)) throw err;
        r = await getSquadRequest(tenant, r.seriesId, r.fixtureId, r.teamId);
      }
    }
  }
  return { teamCaptainRows, squadRequestsScrubbed, squadsRepushed };
}

// ── Player document requests (DOCREQ# / DOCREQLINK# / NOTIFY#docreq#) ──
// One tenant partition (`TENANT#<t>#DOCREQ`): the admin list is one Query, a player's rows are
// one begins_with Query, a link resolves by GetItem. Pending rows (and every pointer row) carry
// a TTL `expiresAt` (epoch seconds) at link expiry + 30 days; a COMPLETED request drops its TTL
// and persists as the audit trail until erasure sweeps it (eraseTenantData / clearCohort /
// eraseClubData / erasePlayerData all enumerate this partition).

/** Pending DOCREQ#/DOCREQLINK# rows self-expire this long after their link expires. */
const DOCREQ_TTL_GRACE_SECONDS = 30 * 24 * 3600;
/** NOTIFY#docreq# ledger rows (ids only) outlive any link comfortably, then self-expire. */
const DOCREQ_NOTIFY_TTL_SECONDS = 120 * 24 * 3600;

const docRequestTtl = (linkExpiresAt: string): number =>
  Math.floor(Date.parse(linkExpiresAt) / 1000) + DOCREQ_TTL_GRACE_SECONDS;

const stripDocRequest = (item: Record<string, unknown>): DocRequest => {
  const { expiresAt: _ttl, ...rest } = stripKeys<DocRequest & { expiresAt?: number }>(item)!;
  return rest;
};

/** One player's request for one document, or null. A single GetItem. */
export async function getDocRequest(
  tenant: string,
  naturalKey: string,
  docKey: string,
): Promise<DocRequest | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: docRequestKey(tenant, naturalKey, docKey) }),
  );
  return res.Item ? stripDocRequest(res.Item) : null;
}

/** The token pointer for a request id, or null. A single GetItem. */
export async function getDocRequestLink(
  tenant: string,
  requestId: string,
): Promise<DocRequestLink | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: docRequestLinkKey(tenant, requestId) }),
  );
  if (!res.Item) return null;
  const { expiresAt: _ttl, ...rest } = stripKeys<DocRequestLink & { expiresAt?: number }>(
    res.Item,
  )!;
  return rest;
}

/**
 * Write (create, or extend on a resend) a request and its token pointer. The pointer is written
 * FIRST so a request row never exists without a resolvable link. A pending request carries the
 * TTL; the pointer keeps its upload counter across a resend (only the TTL is refreshed).
 */
export async function putDocRequest(tenant: string, req: DocRequest): Promise<void> {
  const ttl = docRequestTtl(req.linkExpiresAt);
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: docRequestLinkKey(tenant, req.requestId),
      UpdateExpression:
        'SET requestId = :r, naturalKey = :nk, clubId = :c, docKey = :d, expiresAt = :ttl',
      ExpressionAttributeValues: {
        ':r': req.requestId,
        ':nk': req.naturalKey,
        ':c': req.clubId,
        ':d': req.docKey,
        ':ttl': ttl,
      },
    }),
  );
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...docRequestKey(tenant, req.naturalKey, req.docKey),
        ...req,
        ...(req.status === 'pending' ? { expiresAt: ttl } : {}),
      },
    }),
  );
}

/** Record the last send's per-channel results on a request (addresses are never stored). */
export async function setDocRequestSendResults(
  tenant: string,
  naturalKey: string,
  docKey: string,
  requestId: string,
  results: SendResult[],
  at: string,
): Promise<void> {
  await swallowCcf(() =>
    ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: docRequestKey(tenant, naturalKey, docKey),
        UpdateExpression: 'SET lastSendResults = :res, lastSentAt = :at',
        ConditionExpression: 'requestId = :r',
        ExpressionAttributeValues: {
          ':res': results.map(({ to: _to, ...r }) => r),
          ':at': at,
          ':r': requestId,
        },
      }),
    ),
  );
}

/**
 * Mark a PENDING request completed (drops its TTL: the completed row is the audit trail).
 * `requestId` pins the exact request (the link path); omitted, any pending request for the
 * player + doc completes (the console-upload path). False when nothing pending matched.
 */
export async function completeDocRequest(
  tenant: string,
  naturalKey: string,
  docKey: string,
  opts: { at: string; via: 'link' | 'console'; requestId?: string },
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: docRequestKey(tenant, naturalKey, docKey),
        UpdateExpression: 'SET #s = :done, completedAt = :at, completedVia = :via REMOVE expiresAt',
        ConditionExpression: `attribute_exists(pk) AND #s = :pending${opts.requestId ? ' AND requestId = :r' : ''}`,
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':done': 'completed',
          ':pending': 'pending',
          ':at': opts.at,
          ':via': opts.via,
          ...(opts.requestId ? { ':r': opts.requestId } : {}),
        },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/**
 * Claim a pending request for one link upload (race-safe first-wins). Conditional write: the
 * request is still pending with this requestId, and no OTHER upload holds a live claim (an
 * absent claim, the same object key — a client retry — or a claim taken before `staleBefore`,
 * a Lambda that died mid-complete). True when this upload holds the claim.
 */
export async function claimDocRequestUpload(
  tenant: string,
  naturalKey: string,
  docKey: string,
  claim: { requestId: string; objectKey: string; at: string; staleBefore: string },
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: docRequestKey(tenant, naturalKey, docKey),
        UpdateExpression: 'SET uploadClaimKey = :k, uploadClaimAt = :at',
        ConditionExpression:
          'attribute_exists(pk) AND #s = :pending AND requestId = :r AND ' +
          '(attribute_not_exists(uploadClaimKey) OR uploadClaimKey = :k OR uploadClaimAt < :stale)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':k': claim.objectKey,
          ':at': claim.at,
          ':pending': 'pending',
          ':r': claim.requestId,
          ':stale': claim.staleBefore,
        },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** Drop this upload's claim (its complete failed), so the next upload need not wait it out. */
export async function releaseDocRequestUploadClaim(
  tenant: string,
  naturalKey: string,
  docKey: string,
  objectKey: string,
): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: docRequestKey(tenant, naturalKey, docKey),
        UpdateExpression: 'REMOVE uploadClaimKey, uploadClaimAt',
        ConditionExpression: 'uploadClaimKey = :k',
        ExpressionAttributeValues: { ':k': objectKey },
      }),
    );
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
}

/** Every request in the tenant (one partition Query; pointer + ledger rows excluded). */
export async function listDocRequests(tenant: string): Promise<DocRequest[]> {
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: { ':p': docRequestPartitionPk(tenant), ':s': 'DOCREQ#' },
  });
  return items.map(stripDocRequest);
}

/** One person's requests (every docKey) — a begins_with Query on their natural key. */
export async function listDocRequestsForPlayer(
  tenant: string,
  naturalKey: string,
): Promise<DocRequest[]> {
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
    ExpressionAttributeValues: {
      ':p': docRequestPartitionPk(tenant),
      ':s': `DOCREQ#${naturalKey}#`,
    },
  });
  return items.map(stripDocRequest);
}

/** Every key in the tenant's DOCREQ partition (requests, pointers, ledger) — for erasure. */
async function listDocRequestPartitionKeys(
  tenant: string,
): Promise<Array<{ pk: string; sk: string }>> {
  const items = await queryAll({
    TableName: TABLE,
    KeyConditionExpression: 'pk = :p',
    ExpressionAttributeValues: { ':p': docRequestPartitionPk(tenant) },
    ProjectionExpression: 'pk, sk',
  });
  return items.map((i) => ({ pk: i.pk as string, sk: i.sk as string }));
}

/**
 * Every key belonging to the given requests — the DOCREQ# row, its DOCREQLINK# pointer and its
 * NOTIFY#docreq# ledger rows (one begins_with Query each). For club and player erasure.
 */
async function docRequestErasureKeys(
  tenant: string,
  requests: DocRequest[],
): Promise<Array<{ pk: string; sk: string }>> {
  const keys: Array<{ pk: string; sk: string }> = [];
  for (const r of requests) {
    keys.push(docRequestKey(tenant, r.naturalKey, r.docKey));
    keys.push(docRequestLinkKey(tenant, r.requestId));
    const ledger = await queryAll({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: {
        ':p': docRequestPartitionPk(tenant),
        ':s': `NOTIFY#docreq#${r.requestId}#`,
      },
      ProjectionExpression: 'pk, sk',
    });
    for (const i of ledger) keys.push({ pk: i.pk as string, sk: i.sk as string });
  }
  return keys;
}

/**
 * Claim the right to send one doc-request notice (`requestId` + the admin's `idempotencyKey`).
 * True ⇒ the caller sends; false ⇒ a replay (double-click, retried POST) and nothing must go
 * out again. Release with {@link releaseDocRequestNotify} when every channel failed, so the
 * admin can retry.
 */
export async function claimDocRequestNotify(
  tenant: string,
  requestId: string,
  idempotencyKey: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...docRequestNotifyKey(tenant, requestId, idempotencyKey),
          status: 'in_progress',
          startedAt: new Date().toISOString(),
          expiresAt: Math.floor(Date.now() / 1000) + DOCREQ_NOTIFY_TTL_SECONDS,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

/** Mark a claimed doc-request notice sent (kept as the replay guard until its TTL). */
export async function completeDocRequestNotify(
  tenant: string,
  requestId: string,
  idempotencyKey: string,
): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: docRequestNotifyKey(tenant, requestId, idempotencyKey),
      UpdateExpression: 'SET #s = :sent',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':sent': 'sent' },
    }),
  );
}

/** Drop a doc-request notice claim (nothing was delivered — the admin may retry). */
export async function releaseDocRequestNotify(
  tenant: string,
  requestId: string,
  idempotencyKey: string,
): Promise<void> {
  await ddb.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: docRequestNotifyKey(tenant, requestId, idempotencyKey),
    }),
  );
}

/** The doc-request link's presign counter window (1 hour). */
const DOCREQ_UPLOAD_WINDOW_MS = 60 * 60 * 1000;

/**
 * Hourly presign counter on the DOCREQLINK# pointer (same windowed shape as
 * {@link bumpSignupTokenCounter}, its own row and its own cap). False ⇒ over the limit this
 * hour (or the pointer is gone).
 */
export async function bumpDocRequestUploadCounter(
  tenant: string,
  requestId: string,
  nowIso: string,
  limit: number,
): Promise<boolean> {
  const cutoff = new Date(new Date(nowIso).getTime() - DOCREQ_UPLOAD_WINDOW_MS).toISOString();
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: docRequestLinkKey(tenant, requestId),
        UpdateExpression: 'SET uploadWindowStart = :now, uploadCount = :one',
        ConditionExpression:
          'attribute_exists(pk) AND (attribute_not_exists(uploadWindowStart) OR uploadWindowStart < :cutoff)',
        ExpressionAttributeValues: { ':now': nowIso, ':one': 1, ':cutoff': cutoff },
      }),
    );
    return true;
  } catch (err) {
    if (!isCcf(err)) throw err;
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: docRequestLinkKey(tenant, requestId),
        UpdateExpression: 'SET uploadCount = uploadCount + :one',
        ConditionExpression:
          'attribute_exists(pk) AND uploadWindowStart >= :cutoff AND uploadCount < :limit',
        ExpressionAttributeValues: { ':one': 1, ':cutoff': cutoff, ':limit': limit },
      }),
    );
    return true;
  } catch (err) {
    if (isCcf(err)) return false;
    throw err;
  }
}

// ── Platform audit trail (keys: keys.ts audit*; capture: audit.ts) ──
// One month partition per tenant holds every row of every entry recorded that month (headline,
// detail, E#/C#/U# pointers). Readers step month partitions newest first from now back to the
// launch month (no scan, no index); every row carries `expiresAt` (TTL) and readers drop
// expired rows themselves, since TTL deletion lags.

/** Thrown for a cursor this API did not issue (handlers map it to 400). */
export class InvalidAuditCursorError extends Error {
  constructor() {
    super('invalid cursor');
    this.name = 'InvalidAuditCursorError';
  }
}

export interface AuditPage {
  items: AuditEntry[];
  /** Opaque; absent when there is nothing older. */
  cursor?: string;
}

export type AuditKindFilter = 'read' | 'change';

/** Whether an entry passes a kind filter. */
export const auditKindMatches = (e: AuditEntry, kind?: AuditKindFilter) =>
  !kind || (kind === 'read') === (e.kind === 'read');

export interface AuditListOptions {
  cursor?: string;
  /**
   * Entries per page (default 50, max 200). A filtered feed page can come back shorter when its
   * read budget runs out (listAuditFeed).
   */
  limit?: number;
  /**
   * `read` keeps only read entries (`kind: 'read'`), `change` only the rest. Omitted: both. On a
   * record's history the filter runs after the page is read, so a page can come back short (or
   * empty) while a cursor remains.
   */
  kind?: AuditKindFilter;
  /** Clock override (tests). */
  now?: Date;
}

const AUDIT_DEFAULT_LIMIT = 50;
const AUDIT_MAX_LIMIT = 200;

const nextMonth = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
};
const prevMonth = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
};

/**
 * Every month partition that can hold a live entry, oldest first: the launch month (or two
 * years back, whichever is later) through next month (a clock running slightly ahead).
 */
function auditMonths(now: Date, from?: string): string[] {
  const retention = auditMonthOf(
    new Date(now.getTime() - AUDIT_RETENTION_DAYS * 86_400_000).toISOString(),
  );
  let m = [AUDIT_LAUNCH_MONTH, retention, ...(from ? [from] : [])].sort().at(-1)!;
  const last = nextMonth(auditMonthOf(now.toISOString()));
  const out: string[] = [];
  for (; m <= last; m = nextMonth(m)) out.push(m);
  return out;
}

const encodeAuditCursor = (c: { m: string; k?: string }) =>
  Buffer.from(JSON.stringify(c)).toString('base64url');

function decodeAuditCursor(s: string): { m: string; k?: string } {
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as {
      m?: unknown;
      k?: unknown;
    };
    const { m, k } = c;
    if (typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m)) {
      if (typeof k === 'string') return { m, k };
      if (k === undefined) return { m };
    }
  } catch {
    /* fall through */
  }
  throw new InvalidAuditCursorError();
}

const auditLimit = (n: number | undefined) =>
  Math.max(1, Math.min(AUDIT_MAX_LIMIT, Math.floor(n ?? AUDIT_DEFAULT_LIMIT)));

const toAuditEntry = (item: Record<string, unknown>): AuditEntry => {
  const { pk, sk, rowType, entryId, ...entry } = item;
  return entry as unknown as AuditEntry;
};

const isLive = (item: Record<string, unknown>, nowSec: number) =>
  typeof item.expiresAt !== 'number' || item.expiresAt > nowSec;

/**
 * Read one sk range across month partitions, newest first, until `limit` rows were read or the
 * oldest month is done. The cursor resumes inside a month (its last sort key) or at the top of
 * an older one.
 */
async function walkAuditMonths(
  tenant: string,
  range: { prefix: string } | { lo: string; hi: string },
  opts: AuditListOptions & { fromMonth?: string; toMonth?: string },
): Promise<{ rows: Record<string, unknown>[]; cursor?: string }> {
  const now = opts.now ?? new Date();
  const months = auditMonths(now, opts.fromMonth).filter((m) => !opts.toMonth || m <= opts.toMonth);
  if (!months.length) return { rows: [] };
  const oldest = months[0];
  const limit = auditLimit(opts.limit);
  const start = opts.cursor ? decodeAuditCursor(opts.cursor) : { m: months[months.length - 1] };
  // A cursor names a month this query reads and a sort key inside its range; anything else was
  // not issued for it (a forged far-future month would otherwise walk thousands of partitions,
  // and a foreign key would reach DynamoDB as a ValidationException).
  if (!months.includes(start.m)) throw new InvalidAuditCursorError();
  if (
    start.k !== undefined &&
    ('prefix' in range
      ? !start.k.startsWith(range.prefix)
      : start.k < range.lo || start.k > range.hi)
  )
    throw new InvalidAuditCursorError();
  let m = start.m;
  let k = start.k;
  const rows: Record<string, unknown>[] = [];
  while (m >= oldest) {
    const pk = auditPartitionPk(tenant, m);
    const res = await ddb.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression:
          'prefix' in range
            ? 'pk = :p AND begins_with(sk, :s)'
            : 'pk = :p AND sk BETWEEN :lo AND :hi',
        ExpressionAttributeValues:
          'prefix' in range
            ? { ':p': pk, ':s': range.prefix }
            : { ':p': pk, ':lo': range.lo, ':hi': range.hi },
        ScanIndexForward: false,
        Limit: limit - rows.length,
        ...(k ? { ExclusiveStartKey: { pk, sk: k } } : {}),
      }),
    );
    rows.push(...(res.Items ?? []));
    if (res.LastEvaluatedKey) {
      k = res.LastEvaluatedKey.sk as string;
      if (rows.length >= limit) return { rows, cursor: encodeAuditCursor({ m, k }) };
      continue;
    }
    m = prevMonth(m);
    k = undefined;
    if (rows.length >= limit)
      return { rows, ...(m >= oldest ? { cursor: encodeAuditCursor({ m }) } : {}) };
  }
  return { rows };
}

/** The headlines a page of pointer rows points at, in pointer order (expired/missing dropped). */
async function auditHeadlinesFor(
  tenant: string,
  pointers: Record<string, unknown>[],
  nowSec: number,
): Promise<AuditEntry[]> {
  const keys = [
    ...new Map(
      pointers
        .filter((p) => isLive(p, nowSec))
        .map((p) => {
          const key = auditHeadlineKey(tenant, p.at as string, p.entryId as string);
          return [key.sk, key] as const;
        }),
    ).values(),
  ];
  const found = await batchGetAuditRows(keys);
  return keys.flatMap((k) => {
    const item = found.get(auditRowRef(k));
    return item && isLive(item, nowSec) ? [toAuditEntry(item)] : [];
  });
}

const auditRowRef = (k: { pk: string; sk: string }) => `${k.pk}\u0000${k.sk}`;

/**
 * BatchGet audit rows (100 keys per call, unprocessed keys retried with backoff; leftovers
 * throw). Keyed by {@link auditRowRef}; missing rows are absent.
 */
async function batchGetAuditRows(
  keys: Array<{ pk: string; sk: string }>,
): Promise<Map<string, Record<string, unknown>>> {
  const found = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < keys.length; i += 100) {
    let batch: Array<{ pk: string; sk: string }> = keys.slice(i, i + 100);
    for (let attempt = 0; batch.length > 0 && attempt <= BATCH_DELETE_RETRIES; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      const res = await ddb.send(
        new BatchGetCommand({ RequestItems: { [TABLE]: { Keys: batch } } }),
      );
      for (const item of res.Responses?.[TABLE] ?? [])
        found.set(auditRowRef(item as { pk: string; sk: string }), item);
      batch = (res.UnprocessedKeys?.[TABLE]?.Keys ?? []) as typeof batch;
    }
    if (batch.length) throw new Error(`audit: ${batch.length} rows unprocessed after retries`);
  }
  return found;
}

/** Concurrent conditional rewrites per scrub (bounded: one Lambda, one table). */
const AUDIT_REWRITE_CONCURRENCY = 16;
/** Concurrent existence BatchGets when a club delete checks its roster against other clubs. */
const AUDIT_POINTER_CONCURRENCY = 8;
/**
 * Concurrent pointer Queries per scrub, shared across every (record, month) pair it reads, so
 * the cost of a many-player scrub over two years of month partitions stays bounded.
 */
const AUDIT_QUERY_CONCURRENCY = 32;
/** Records whose pointers one scrub step reads, rewrites and drops before the next step. */
const AUDIT_SCRUB_STEP = 25;

/** Run `jobs` with at most `n` in flight; the first failure rejects (the rest still settle). */
async function runBounded(jobs: Array<() => Promise<void>>, n: number): Promise<void> {
  let next = 0;
  const errors: unknown[] = [];
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      try {
        await job();
      } catch (err) {
        errors.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, worker));
  if (errors.length) throw errors[0];
}

/**
 * Write one entry (the rows audit.buildEntry produced) in ONE TransactWriteItems, so a detail
 * row holding values is never stored without its pointer rows. Re-writing the same entry id and
 * instant (the final entry after a "started" headline) overwrites it row by row. The dynalite
 * (offline/test) path has no TransactWriteItems → sequential fallback in the rows' own order
 * (pointers, then detail, then headline), which keeps the invariant if it stops part-way.
 */
export async function putAuditEntry(set: {
  rows: Array<{ pk: string; sk: string }>;
}): Promise<void> {
  const { rows } = set;
  if (!rows.length) return;
  if (rows.length > AUDIT_CAPS.rows)
    throw new Error(`audit entry has ${rows.length} rows (max ${AUDIT_CAPS.rows})`);
  if (localEndpoint) {
    for (const Item of rows) await ddb.send(new PutCommand({ TableName: TABLE, Item }));
    return;
  }
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: rows.map((Item) => ({ Put: { TableName: TABLE, Item } })),
    }),
  );
}

/** Delete an entry's rows (a refused bulk request's "started" rows). */
export async function deleteAuditRows(rows: Array<{ pk: string; sk: string }>): Promise<void> {
  await batchDelete(uniqueKeys(rows.map(({ pk, sk }) => ({ pk, sk }))));
}

/**
 * A tenant's activity feed (`PLATFORM_TENANT` for platform actions), newest first. `from`/`to`
 * bound the instant (ISO or date prefix). `actor` reads that person's `U#` pointers instead of
 * the headlines. `actorEmail` (used only without `actor`) reads the headlines and keeps those
 * whose actor email snapshot matches, case-insensitively — a person no longer on the team.
 * `type` (a target type), `actorEmail` and `visibility` filter what is read: a filtered request
 * keeps reading until `limit` entries match or {@link AUDIT_FILTER_READ_BUDGET} rows were read,
 * and its cursor resumes right after the last row it looked at \u2014 so a page can still be short
 * (budget spent) while a cursor remains ("load more"). Unfiltered reads are one walk of `limit`.
 */
export async function listAuditFeed(
  tenant: string,
  opts: AuditListOptions & {
    from?: string;
    to?: string;
    actor?: string;
    actorEmail?: string;
    type?: string;
    visibility?: AuditVisibility | AuditVisibility[];
  } = {},
): Promise<AuditPage> {
  const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const fromMonth = opts.from ? auditMonthOf(opts.from) : undefined;
  const toMonth = opts.to ? auditMonthOf(opts.to) : undefined;
  const limit = auditLimit(opts.limit);
  const email = opts.actor ? undefined : opts.actorEmail?.trim().toLowerCase() || undefined;
  const vis = opts.visibility && new Set([opts.visibility].flat());
  // The actor path reads pointers across whole months, so from/to filter after the read too.
  const actorBounds = !!opts.actor && !!(opts.from || opts.to);
  const filtered = !!(email || vis || opts.type || actorBounds || opts.kind);
  const matches = (e: AuditEntry) =>
    auditKindMatches(e, opts.kind) &&
    (!actorBounds ||
      ((!opts.from || e.at >= opts.from) && (!opts.to || e.at <= `${opts.to}\uffff`))) &&
    (!email || e.actor.email?.toLowerCase() === email) &&
    (!vis || vis.has(e.visibility)) &&
    (!opts.type || e.targets.some((t) => t.type === opts.type));
  const range = opts.actor
    ? { prefix: auditActorPointerPrefix(opts.actor) }
    : { lo: `A#${opts.from ?? ''}`, hi: `A#${opts.to ?? ''}\uffff` };

  const items: AuditEntry[] = [];
  let cursor = opts.cursor;
  let read = 0;
  for (;;) {
    const page = await walkAuditMonths(tenant, range, {
      ...opts,
      cursor,
      limit: filtered ? Math.min(AUDIT_MAX_LIMIT, AUDIT_FILTER_READ_BUDGET - read) : limit,
      fromMonth,
      toMonth,
    });
    read += page.rows.length;
    // Each row's entry (undefined when expired / missing), in walk order.
    let entryOf: (row: Record<string, unknown>) => AuditEntry | undefined;
    if (opts.actor) {
      const heads = await auditHeadlinesFor(tenant, page.rows, nowSec);
      const byId = new Map(heads.map((h) => [h.id, h]));
      entryOf = (row) => byId.get(row.entryId as string);
    } else entryOf = (row) => (isLive(row, nowSec) ? toAuditEntry(row) : undefined);
    for (const [i, row] of page.rows.entries()) {
      const e = entryOf(row);
      if (!e || !matches(e)) continue;
      items.push(e);
      if (filtered && items.length >= limit) {
        // Cut right after this row: the next page resumes from it.
        const last = i === page.rows.length - 1;
        const at = auditMonthOf(row.at as string);
        const next = last ? page.cursor : encodeAuditCursor({ m: at, k: row.sk as string });
        return { items, ...(next ? { cursor: next } : {}) };
      }
    }
    cursor = page.cursor;
    if (!filtered || !cursor || read >= AUDIT_FILTER_READ_BUDGET) break;
  }
  return { items, ...(cursor ? { cursor } : {}) };
}

/** Rows one filtered feed request may read before it returns a short page with a cursor. */
const AUDIT_FILTER_READ_BUDGET = 2000;

/** One record's history (its `E#` pointers across months), newest first. */
export async function listAuditForEntity(
  tenant: string,
  type: string,
  id: string,
  opts: AuditListOptions = {},
): Promise<AuditPage> {
  const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const page = await walkAuditMonths(tenant, { prefix: auditEntityPointerPrefix(type, id) }, opts);
  const items = (await auditHeadlinesFor(tenant, page.rows, nowSec)).filter((e) =>
    auditKindMatches(e, opts.kind),
  );
  return { items, ...(page.cursor ? { cursor: page.cursor } : {}) };
}

/** Every entry concerning one club (its `C#` pointers), newest first. */
export async function listAuditForClub(
  tenant: string,
  clubId: string,
  opts: AuditListOptions = {},
): Promise<AuditPage> {
  const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const page = await walkAuditMonths(tenant, { prefix: auditClubPointerPrefix(clubId) }, opts);
  const items = (await auditHeadlinesFor(tenant, page.rows, nowSec)).filter((e) =>
    auditKindMatches(e, opts.kind),
  );
  return { items, ...(page.cursor ? { cursor: page.cursor } : {}) };
}

/** Everything one actor did (their `U#` pointers, keyed on the actor key), newest first. */
export async function listAuditForActor(
  tenant: string,
  actorKey: string,
  opts: AuditListOptions = {},
): Promise<AuditPage> {
  const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const page = await walkAuditMonths(tenant, { prefix: auditActorPointerPrefix(actorKey) }, opts);
  const items = (await auditHeadlinesFor(tenant, page.rows, nowSec)).filter((e) =>
    auditKindMatches(e, opts.kind),
  );
  return { items, ...(page.cursor ? { cursor: page.cursor } : {}) };
}

/**
 * One entry's headline + detail (detail null when the entry recorded no values). Addressed by
 * the entry's instant (`at`, which fixes its month partition and sort key) and id. Null when
 * missing or expired.
 */
export async function getAuditEntry(
  tenant: string,
  at: string,
  id: string,
  opts: { now?: Date } = {},
): Promise<{ entry: AuditEntry; detail: AuditDetail | null } | null> {
  const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const [head, det] = await Promise.all([
    ddb.send(new GetCommand({ TableName: TABLE, Key: auditHeadlineKey(tenant, at, id) })),
    ddb.send(new GetCommand({ TableName: TABLE, Key: auditDetailKey(tenant, at, id) })),
  ]);
  if (!head.Item || !isLive(head.Item, nowSec)) return null;
  return { entry: toAuditEntry(head.Item), detail: det.Item ? toAuditDetail(det.Item) : null };
}

const toAuditDetail = (item: Record<string, unknown>): AuditDetail => ({
  targets: (item.targets as AuditDetail['targets']) ?? [],
  mentions: (item.mentions as AuditDetail['mentions']) ?? [],
});

/** Every audit row key of a tenant (all month partitions) — for tenant erasure. */
export async function listAuditKeys(
  tenant: string,
  opts: { now?: Date } = {},
): Promise<Array<{ pk: string; sk: string }>> {
  const keys: Array<{ pk: string; sk: string }> = [];
  for (const m of auditMonths(opts.now ?? new Date())) {
    const items = await queryAll({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p',
      ExpressionAttributeValues: { ':p': auditPartitionPk(tenant, m) },
      ProjectionExpression: 'pk, sk',
    });
    for (const i of items) keys.push({ pk: i.pk as string, sk: i.sk as string });
  }
  return keys;
}

/**
 * Every pointer row under any of `prefixes`, across all live month partitions: one Query per
 * (prefix, month), {@link AUDIT_QUERY_CONCURRENCY} in flight.
 */
async function auditPointersWithPrefixes(
  tenant: string,
  prefixes: readonly string[],
  now: Date,
): Promise<Record<string, unknown>[]> {
  const months = auditMonths(now);
  const out: Record<string, unknown>[] = [];
  await runBounded(
    prefixes.flatMap((prefix) =>
      months.map((m) => async () => {
        out.push(
          ...(await queryAll({
            TableName: TABLE,
            KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
            ExpressionAttributeValues: { ':p': auditPartitionPk(tenant, m), ':s': prefix },
            ProjectionExpression: 'pk, sk, entryId, #at',
            ExpressionAttributeNames: { '#at': 'at' },
          })),
        );
      }),
    ),
    AUDIT_QUERY_CONCURRENCY,
  );
  return out;
}

/**
 * Rewrite the headline + detail of each entry a set of pointers names. Rows are read with
 * BatchGet (100 keys a call) and the rewrites run {@link AUDIT_REWRITE_CONCURRENCY} at a time,
 * so a club with thousands of entries fits inside its 30 s delete. Per entry: detail first,
 * headline second, each conditional on still existing (a concurrent tenant erase or TTL delete
 * must not be resurrected). A detail without a headline (a non-atomic local write that stopped
 * part-way) is still scrubbed. Idempotent. Returns the distinct entries found and how many
 * changed.
 */
async function rewriteAuditEntries(
  tenant: string,
  pointers: Record<string, unknown>[],
  fn: (entry: AuditEntry, detail: AuditDetail | null) => ScrubResult,
): Promise<{ entries: number; changed: number; changedKeys: string[]; foundKeys: string[] }> {
  const entries = new Map<string, { at: string; id: string }>();
  for (const p of pointers) {
    const at = p.at as string;
    const id = p.entryId as string;
    if (at && id) entries.set(`${at}\u0000${id}`, { at, id });
  }
  const list = [...entries.values()];
  const rows = await batchGetAuditRows(
    list.flatMap(({ at, id }) => [
      auditHeadlineKey(tenant, at, id),
      auditDetailKey(tenant, at, id),
    ]),
  );
  const jobs: Array<() => Promise<void>> = [];
  // `<at>\u0000<id>` of each entry found / rewritten, so callers that scrub one erasure in
  // several passes can count an entry once.
  const foundKeys: string[] = [];
  const changedKeys: string[] = [];
  for (const { at, id } of list) {
    const head = rows.get(auditRowRef(auditHeadlineKey(tenant, at, id)));
    const det = rows.get(auditRowRef(auditDetailKey(tenant, at, id)));
    if (head || det) foundKeys.push(`${at}\u0000${id}`);
    const job = auditRewriteJob(tenant, at, id, head, det, fn);
    if (job) {
      jobs.push(job);
      changedKeys.push(`${at}\u0000${id}`);
    }
  }
  await runBounded(jobs, AUDIT_REWRITE_CONCURRENCY);
  return { entries: foundKeys.length, changed: jobs.length, changedKeys, foundKeys };
}

/** The conditional puts that rewrite one entry, or null when `fn` changes nothing. */
function auditRewriteJob(
  tenant: string,
  at: string,
  id: string,
  head: Record<string, unknown> | undefined,
  det: Record<string, unknown> | undefined,
  fn: (entry: AuditEntry, detail: AuditDetail | null) => ScrubResult,
): (() => Promise<void>) | null {
  if (!head && !det) return null;
  // A missing headline is stood in by an empty one so the detail is still rewritten.
  const entry = head ? toAuditEntry(head) : ({ targets: [] } as unknown as AuditEntry);
  const detail = det ? toAuditDetail(det) : null;
  const out = fn(entry, detail);
  if (!out.changed) return null;
  const hKey = auditHeadlineKey(tenant, at, id);
  const dKey = auditDetailKey(tenant, at, id);
  return async () => {
    if (det && out.detail)
      await swallowCcf(() =>
        ddb.send(
          new PutCommand({
            TableName: TABLE,
            Item: { ...det, ...out.detail, ...dKey },
            ConditionExpression: 'attribute_exists(pk)',
          }),
        ),
      );
    if (head)
      await swallowCcf(() =>
        ddb.send(
          new PutCommand({
            TableName: TABLE,
            Item: { ...out.entry, ...hKey, rowType: 'audit', entryId: id },
            ConditionExpression: 'attribute_exists(pk)',
          }),
        ),
      );
  };
}

/**
 * Erasure: strip the given records' names and values from every audit entry that names them
 * (found through their `E#` pointers — no scan). Matching targets lose label and values, changes
 * naming them lose their values, matching mentions read `placeholder`. Safe to run again (an
 * erase re-run repairs an entry flushed while it ran).
 *
 * `dropPointers` (player erasure: the natural key is derived from the ID number) also blanks the
 * id inside the entries and deletes the pointer rows, whose sort keys carry it. Pointers go only
 * after the entries were rewritten, so a crash in between leaves them for the re-run.
 * Officials keep their (name-slug) id and pointers, like the register stub (assumption 4).
 */
export async function scrubAuditForEntity(
  tenant: string,
  type: string,
  ids: Iterable<string>,
  opts: { placeholder: string; dropPointers?: boolean; now?: Date; deadline?: number },
): Promise<number> {
  return (await scrubAuditForEntityCounted(tenant, type, ids, opts)).changed;
}

/**
 * {@link scrubAuditForEntity} with its counts: `entries` the distinct entries the pointers
 * named (and that still exist; their keys in `entryKeys`), `changed` the entries rewritten,
 * `pointers` the pointer rows found (dropped with `dropPointers`).
 *
 * Records are done {@link AUDIT_SCRUB_STEP} at a time — pointers read, entries rewritten,
 * pointers dropped — so work finished before a failure is not repeated by a re-run. With a
 * `deadline` (epoch ms) a step that would start after it throws
 * {@link AuditErasureIncompleteError} instead; the first step always runs, so every re-run
 * makes progress.
 */
async function scrubAuditForEntityCounted(
  tenant: string,
  type: string,
  ids: Iterable<string>,
  opts: { placeholder: string; dropPointers?: boolean; now?: Date; deadline?: number },
): Promise<{ entries: number; changed: number; pointers: number; entryKeys: Set<string> }> {
  const all = [...new Set([...ids].filter(Boolean))];
  const total = { entries: 0, changed: 0, pointers: 0, entryKeys: new Set<string>() };
  const now = opts.now ?? new Date();
  for (let i = 0; i < all.length; i += AUDIT_SCRUB_STEP) {
    if (i > 0 && opts.deadline !== undefined && Date.now() > opts.deadline)
      throw new AuditErasureIncompleteError(
        `audit scrub: ${all.length - i} of ${all.length} records left after the time budget`,
      );
    const idSet = new Set(all.slice(i, i + AUDIT_SCRUB_STEP));
    const pointers = await auditPointersWithPrefixes(
      tenant,
      [...idSet].map((id) => auditEntityPointerPrefix(type, id)),
      now,
    );
    const { changed, foundKeys } = await rewriteAuditEntries(tenant, pointers, (entry, detail) =>
      scrubAuditEntity(entry, detail, type, idSet, {
        placeholder: opts.placeholder,
        blankIds: opts.dropPointers === true,
      }),
    );
    if (opts.dropPointers && pointers.length)
      await batchDelete(pointers.map((p) => ({ pk: p.pk as string, sk: p.sk as string })));
    for (const k of foundKeys) total.entryKeys.add(k);
    total.changed += changed;
    total.pointers += pointers.length;
  }
  // Unique entries: one naming ids from two steps is found by both.
  total.entries = total.entryKeys.size;
  return total;
}

/**
 * Club erasure (assumption 5): through the club's `C#` pointers, redact that club's side of
 * every entry — its own targets and mentions lose names and values — while targets of any
 * surviving club stay intact. Pointers are kept (the club id is a name slug, not personal data),
 * so a re-run finds the same entries.
 */
export async function scrubAuditForClub(
  tenant: string,
  clubId: string,
  opts: { placeholder: string; now?: Date },
): Promise<number> {
  const pointers = await auditPointersWithPrefixes(
    tenant,
    [auditClubPointerPrefix(clubId)],
    opts.now ?? new Date(),
  );
  const { changed } = await rewriteAuditEntries(tenant, pointers, (entry, detail) =>
    redactAuditClub(entry, detail, clubId, { placeholder: opts.placeholder }),
  );
  return changed;
}

/**
 * Cohort clear (assumption 6), audit side: returns the keys of every row of every entry that is
 * about cohort records only (audit.isCohortAuditEntry) — the caller deletes them — and scrubs
 * the entries that stay but still name a cohort record (audit.scrubAuditCohort: labels and
 * values out, as an erasure would). Config, user and link entries stay. One partition Query per
 * month; rows are grouped by their `entryId`.
 */
async function clearCohortAudit(
  tenant: string,
  opts: { now?: Date } = {},
): Promise<Array<{ pk: string; sk: string }>> {
  const keys: Array<{ pk: string; sk: string }> = [];
  const jobs: Array<() => Promise<void>> = [];
  for (const m of auditMonths(opts.now ?? new Date())) {
    const items = await queryAll({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p',
      ExpressionAttributeValues: { ':p': auditPartitionPk(tenant, m) },
    });
    const byEntry = new Map<
      string,
      { head?: Record<string, unknown>; det?: Record<string, unknown> }
    >();
    for (const i of items) {
      const sk = i.sk as string;
      if (!sk.startsWith('A#') && !sk.startsWith('D#')) continue;
      const e = byEntry.get(i.entryId as string) ?? {};
      if (sk.startsWith('A#')) e.head = i;
      else e.det = i;
      byEntry.set(i.entryId as string, e);
    }
    const doomed = new Set<string>();
    for (const [entryId, { head, det }] of byEntry) {
      if (
        head &&
        isCohortAuditEntry({
          action: (head.action as string) ?? '',
          targets: (head.targets as AuditEntry['targets']) ?? [],
        })
      ) {
        doomed.add(entryId);
        continue;
      }
      const at = (head?.at ?? det?.at) as string | undefined;
      if (!at) continue;
      const job = auditRewriteJob(tenant, at, entryId, head, det, (entry, detail) =>
        auditEntryNamesCohort(entry, detail)
          ? scrubAuditCohort(entry, detail, { placeholder: ERASED_NAME })
          : { entry, detail, changed: false },
      );
      if (job) jobs.push(job);
    }
    for (const i of items)
      if (doomed.has(i.entryId as string)) keys.push({ pk: i.pk as string, sk: i.sk as string });
  }
  await runBounded(jobs, AUDIT_REWRITE_CONCURRENCY);
  return keys;
}
