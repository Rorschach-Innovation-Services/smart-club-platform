/**
 * Resolve resource names in three contexts:
 * - Lambda: explicit env vars set in sst.config.ts (TABLE_NAME, USER_POOL_ID), and every LINKED
 *   resource from SST's encrypted link file (`SST_KEY_FILE`, decrypted with `SST_KEY`). Secrets
 *   that may grow (the sync and link key sets, the pepper) are read only from there: copying
 *   them into the plain environment would break the 4 KB Lambda limit and expose them to
 *   `lambda:GetFunctionConfiguration`.
 * - CLI under `sst shell`: SST injects `SST_RESOURCE_<Name>` as JSON.
 * - Tests and the local stack: the plain env var named next to each reader overrides both.
 */
import { readFileSync } from 'node:fs';
import { createDecipheriv } from 'node:crypto';
import { assertNoLocalAuthOutsideLocal } from './runtime-guard.js';

// LOCAL_AUTH swaps the link and handle secrets below for fixed, public dev values, so every
// process that loads this module (API, crons, scripts under `sst shell`) refuses to start with
// it on prod or on a Lambda. See runtime-guard.ts.
assertNoLocalAuthOutsideLocal();

export function fromSstResource(
  name: string,
  prop: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = env[`SST_RESOURCE_${name}`];
  if (raw) {
    try {
      return JSON.parse(raw)[prop];
    } catch {
      return undefined;
    }
  }
  const linked = linkedResources(env)?.[name];
  const v =
    linked && typeof linked === 'object' ? (linked as Record<string, unknown>)[prop] : undefined;
  return typeof v === 'string' ? v : undefined;
}

/** SST's link file could not be read or decrypted: every linked secret is unknown. */
export class LinkedResourceError extends Error {
  constructor(reason: string) {
    super(`SST link file unreadable (${reason}): linked secrets cannot be resolved`);
    this.name = 'LinkedResourceError';
  }
}

let linkedCache: { key: string; file: string; data: Record<string, unknown> } | undefined;

/**
 * The linked resources SST encrypted into the function bundle (the same format the `sst` SDK's
 * `Resource` reads: AES-256-GCM, zero nonce, 16-byte tag at the end). null outside a deployed
 * function (no `SST_KEY` / `SST_KEY_FILE`). A file that is present but cannot be decrypted
 * THROWS: that is a broken deploy, never "no secrets".
 */
export function linkedResources(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> | null {
  const key = env.SST_KEY;
  const file = env.SST_KEY_FILE;
  if (!key || !file) return null;
  if (linkedCache && linkedCache.key === key && linkedCache.file === file) return linkedCache.data;
  let data: Record<string, unknown>;
  try {
    const bytes = readFileSync(file);
    const decipher = createDecipheriv(
      'aes-256-gcm',
      Buffer.from(key, 'base64'),
      Buffer.alloc(12, 0),
    );
    decipher.setAuthTag(bytes.subarray(-16));
    const plain = Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]);
    data = JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
  } catch (err) {
    const reason =
      err instanceof Error ? ((err as NodeJS.ErrnoException).code ?? err.name) : 'error';
    console.error(JSON.stringify({ msg: 'sst-link-file-unreadable', reason }));
    throw new LinkedResourceError(reason);
  }
  linkedCache = { key, file, data };
  return data;
}

const reportedUnlinked = new Set<string>();

/**
 * A secret that lives ONLY behind the SST link in a deployed function (never in its plain env).
 * Order: the env var `envName` (tests, the local stack), then `SST_RESOURCE_<secret>` (`sst
 * shell`), then the link file. '' when unset. In a deployed function a secret that is not linked
 * at all is a wiring bug: logged once per cold start (`sst-secret-not-linked`), then ''.
 */
export function linkedSecret(
  envName: string,
  secret: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const direct = env[envName];
  if (direct !== undefined) return direct;
  const v = fromSstResource(secret, 'value', env);
  if (v !== undefined) return v;
  const linked = linkedResources(env);
  if (linked && !(secret in linked) && !reportedUnlinked.has(secret)) {
    reportedUnlinked.add(secret);
    console.error(JSON.stringify({ msg: 'sst-secret-not-linked', secret }));
  }
  return '';
}

/** Tests only: forget the decrypted link file and the once-per-cold-start reports. */
export function resetLinkedResourcesForTests(): void {
  linkedCache = undefined;
  reportedUnlinked.clear();
}

export function tableName(): string {
  const v = process.env.TABLE_NAME ?? fromSstResource('Data', 'name');
  if (!v) throw new Error('TABLE_NAME not set (run under sst shell or set TABLE_NAME)');
  return v;
}

export function userPoolId(): string {
  const v = process.env.USER_POOL_ID ?? fromSstResource('Auth', 'id');
  if (!v) throw new Error('USER_POOL_ID not set (run under sst shell or set USER_POOL_ID)');
  return v;
}

export function uploadsBucket(): string {
  const v = process.env.UPLOADS_BUCKET ?? fromSstResource('Uploads', 'name');
  if (!v) throw new Error('UPLOADS_BUCKET not set (run under sst shell or set UPLOADS_BUCKET)');
  return v;
}

/**
 * The HMAC key for veterans-candidate handles (ADR 0013). The finder never returns a player's
 * natural key; it returns `HMAC(secret, tenant|clubId|naturalKey)`, so this secret must be a real
 * value in any real stage or the handle is guessable.
 *
 * `sst.Secret('CandidateHandleSecret', '')` defaults to '' (exactly like FromEmail), so an unset
 * secret arrives here as the EMPTY STRING, not `undefined` — an `if (!v)` check alone wouldn't
 * distinguish "unset" from a legitimately-set value, but empty is never legitimate for an HMAC
 * key, so we FAIL CLOSED on empty. The only exception is the offline/local stack (LOCAL_AUTH=1,
 * never set in AWS), which falls back to a fixed dev constant so tests and `dev:local` work
 * without a secret. Any real stage with the secret unset throws (→ 500) rather than minting
 * brute-forceable handles.
 */
export function candidateHandleSecret(): string {
  const v = process.env.CANDIDATE_HANDLE_SECRET;
  if (v) return v; // a non-empty value is always trusted
  if (process.env.LOCAL_AUTH === '1') return 'local-dev-candidate-handle-secret';
  throw new Error(
    'CANDIDATE_HANDLE_SECRET not set (run: sst secret set CandidateHandleSecret <hex> --stage <stage>)',
  );
}

/**
 * Medicoach fixture-sync endpoint + shared HMAC secret (ADR 0016). Lambda: env vars set in
 * sst.config.ts from the `MedicoachSyncUrl` / `MedicoachSyncSecret` secrets; CLI under
 * `sst shell`: the linked secret resources. Both default to '' — and an empty value is the
 * DRY-RUN switch (the puller logs what it would request and makes no HTTP call), so the
 * stack deploys and the cron runs harmlessly before the secrets are set.
 */
export function medicoachSyncUrl(): string {
  return (
    process.env.MEDICOACH_SYNC_URL ??
    fromSstResource('MedicoachSyncUrl', 'value') ??
    ''
  ).replace(/\/+$/, '');
}

/**
 * The per-request timeout of the review-decision push (ADR 0019), default 10 s. Overridable
 * via MEDICOACH_RESOLVE_TIMEOUT_MS (tests, and ops tuning without a code change).
 */
export function medicoachResolveTimeoutMs(fallback: number): number {
  const v = Number(process.env.MEDICOACH_RESOLVE_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/**
 * `MEDICOACH_CORRECTION_TIMEOUT_MS`: overrides the result-correction calls' timeouts (prefill
 * and submit, contract §9). Unset in every deployed stage, where their built-in defaults apply;
 * the integration tests set it to exercise a timed-out submit quickly.
 */
export function medicoachCorrectionTimeoutMs(): number | undefined {
  const v = Number(process.env.MEDICOACH_CORRECTION_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

export function medicoachSyncSecret(): string {
  return process.env.MEDICOACH_SYNC_SECRET ?? fromSstResource('MedicoachSyncSecret', 'value') ?? '';
}

/**
 * The per-tenant sync keyring (contract §10), raw: JSON
 * `{"<tenant>": {"kid": "<kid>", "secret": "<hex>"}, ...}`, from the linked `MedicoachSyncKeys`
 * secret ({@link linkedSecret}; MEDICOACH_SYNC_KEYS overrides it in tests and locally). '' ⇒ every tenant signs
 * legacy v1 with MedicoachSyncSecret. Parsed (and a malformed value reported) by the contract
 * module's `defaultSyncKeyring`; never logged.
 */
export function medicoachSyncKeysRaw(): string {
  return linkedSecret('MEDICOACH_SYNC_KEYS', 'MedicoachSyncKeys');
}

/**
 * The sync ref v2 pepper (contract §11), raw: `<pepperKid>:<secret>`, from the linked
 * `SyncRefPepper` secret ({@link linkedSecret}; SYNC_REF_PEPPER overrides it in tests and locally). '' ⇒ no `refV2` is
 * sent (refs stay v1). Parsed (and a malformed value reported) by `sync-ref-v2.ts`; never logged.
 */
export function syncRefPepperRaw(): string {
  return linkedSecret('SYNC_REF_PEPPER', 'SyncRefPepper');
}

/** True while the sync URL or secret is empty: every medicoach call is a logged no-op. */
export function medicoachSyncDryRun(): boolean {
  return !medicoachSyncUrl() || !medicoachSyncSecret();
}

/**
 * The union-admin cell that receives the captain's-report ops digest after a sync run with
 * report activity. Lambda: OPS_DIGEST_CELL from the `OpsDigestCell` secret; CLI under
 * `sst shell`: the linked secret. Empty/unset ⇒ null ⇒ the digest is off (never throws).
 */
export function opsDigestCell(): string | null {
  const v = (process.env.OPS_DIGEST_CELL ?? fromSstResource('OpsDigestCell', 'value') ?? '').trim();
  return v || null;
}

/**
 * The HMAC key for captain's-report submit-once links (ADR 0016, Slice 2). A link token is
 * `payload.HMAC(secret, payload)`, so an empty key would make every link forgeable: FAIL
 * CLOSED exactly like `candidateHandleSecret` — only the offline/local stack (LOCAL_AUTH=1,
 * never set in AWS) gets a fixed dev constant. Set before deploy:
 *   sst secret set CaptainsReportLinkSecret $(openssl rand -hex 32) --stage <stage>
 */
export function captainsReportLinkSecret(): string {
  const v =
    process.env.CAPTAINS_REPORT_LINK_SECRET ?? fromSstResource('CaptainsReportLinkSecret', 'value');
  if (v) return v;
  if (process.env.LOCAL_AUTH === '1') return 'local-dev-captains-report-link-secret';
  throw new Error(
    'CAPTAINS_REPORT_LINK_SECRET not set (run: sst secret set CaptainsReportLinkSecret <hex> --stage <stage>)',
  );
}

/**
 * The HMAC key for canary (decoy player) key tags (canary.ts). The canary config row never holds a
 * natural key: it holds `HMAC(secret, naturalKey)`, because a plain hash of an RSA ID number can be
 * brute-forced (13 digits, most of them a date and a check digit). Lambda: CANARY_KEY_SECRET from
 * the `CanaryKeySecret` secret; CLI under `sst shell`: the linked secret.
 *
 * Unlike the other HMAC keys this one does NOT throw when unset: an empty secret leaves canaries
 * DARK (nothing can be seeded, nothing is matched), so a stage deploys and runs without it. A
 * config row that lists tags while the secret is missing is reported loudly by canary.ts. Only
 * the offline/local stack (LOCAL_AUTH=1, never set in AWS) gets a fixed dev constant. Set with:
 *   sst secret set CanaryKeySecret $(openssl rand -hex 32) --stage <stage>
 */
export function canaryKeySecret(): string | null {
  const v = process.env.CANARY_KEY_SECRET ?? fromSstResource('CanaryKeySecret', 'value');
  if (v) return v;
  if (process.env.LOCAL_AUTH === '1') return 'local-dev-canary-key-secret';
  return null;
}

/**
 * Where a captain's-report link points: `${base}/r/<token>`. The page is tenant-independent
 * (the token names the tenant), so prod uses the PLATFORM host — the same one the WhatsApp
 * template's URL button is registered with — and other stages their own web URL.
 */
export function captainsReportLinkBase(): string {
  return (process.env.CAPTAINS_REPORT_LINK_BASE_URL || 'http://localhost:5173').replace(/\/+$/, '');
}

// sstStage lives in stage.ts so runtime-guard.ts (imported above) can use it without a cycle.
export { sstStage } from './stage.js';

/** A link host that is dead to every recipient (the local dev fallback). Pure. */
export function isLoopbackLinkHost(url: string): boolean {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host.startsWith('127.') ||
    host === '[::1]' ||
    host === '::1' ||
    host.endsWith('.localhost')
  );
}
