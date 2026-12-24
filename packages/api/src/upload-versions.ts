/**
 * POPIA erasure on a VERSIONED Uploads bucket (owner decision, Dec 2026; ADR 0029 decision 5).
 *
 * With versioning on (sst.config.ts, security plan Task 7.2) a DeleteObject only adds a delete
 * marker: the erased person's ID document stays in the bucket as a noncurrent version until the
 * 30-day noncurrent rule expires it. The owner decided erasure must not wait for that, so the
 * person-erasure path ({@link purgeObjectVersions}, called from repo.erasePlayerData) lists every
 * version of each of the person's object keys and prefixes (ListObjectVersions) and deletes each
 * one by VersionId, delete markers included. A delete by VersionId is permanent.
 *
 * Scope:
 *  - an object key matches ONLY that exact key (ListObjectVersions is prefix-based, so
 *    `a/b.pdf` would otherwise also catch `a/b.pdf.bak`);
 *  - a prefix (a clearance's certificate folder) matches everything under it;
 *  - `local/` keys (the dev:local sink, no versions) and malformed prefixes are skipped.
 *
 * Tenant erasure (repo.eraseTenantData) purges the same way under EVERY prefix of the tenant
 * (`<tenant>/`, `staging/<tenant>/`, `scouting-pending/<tenant>/`, the amendment backups), and
 * its final check counts what is left with {@link countObjectVersions}: the fence lifts only
 * when no version or delete marker remains. Only the locked AWS Backup recovery points outlive
 * an erasure, for their documented retention (ADR 0029).
 *
 * {@link purgeObjectVersions} never throws: person erasure is re-runnable and a failed version
 * purge must not abort it half-way. A failure is logged and counted (`UploadVersionPurgeFailed`,
 * alarmed in sst.config.ts) so it is loud, and returned in `failures`: tenant erasure turns any
 * failure into an error (repo.purgeUploadVersions `strict`) before a row that names the object
 * goes. The noncurrent lifecycle rule still removes what person erasure missed within 30 days.
 */
import { DeleteObjectsCommand, ListObjectVersionsCommand, type S3Client } from '@aws-sdk/client-s3';
import { emitMetric } from './metrics.js';

export const UPLOAD_VERSION_METRICS = {
  /** A version purge on erasure failed for one key or prefix (the lifecycle rule backs it up). */
  failed: 'UploadVersionPurgeFailed',
} as const;

const PREFIX_RE = /^[A-Za-z0-9._/-]+\/$/;
/** DeleteObjects takes at most 1000 entries per call. */
const DELETE_BATCH = 1000;

/** What one purge removed: versions holding bytes, and delete markers. */
export interface VersionPurgeResult {
  versions: number;
  deleteMarkers: number;
  failures: number;
}

type Target = { prefix: string; exact: boolean };

function targets(objectKeys: string[], prefixes: string[]): Target[] {
  const out = new Map<string, Target>();
  for (const key of objectKeys) {
    if (!key || key.startsWith('local/') || key.includes('..')) continue;
    out.set(`k:${key}`, { prefix: key, exact: true });
  }
  for (const prefix of prefixes) {
    if (!PREFIX_RE.test(prefix) || prefix.includes('..') || prefix.startsWith('local/')) continue;
    out.set(`p:${prefix}`, { prefix, exact: false });
  }
  return [...out.values()];
}

/**
 * How many NONCURRENT versions and delete markers are stored under each prefix in `bucket`
 * (current versions are what ListObjectsV2 counts, so they are left out here). Throws on a
 * listing failure or a refused prefix: tenant erasure's final check must not read a failure as
 * "nothing left".
 */
export async function countObjectVersions(
  s3: Pick<S3Client, 'send'>,
  bucket: string,
  prefix: string,
): Promise<number> {
  if (!PREFIX_RE.test(prefix) || prefix.includes('..') || prefix.startsWith('local/'))
    throw new Error('refusing to count versions under a malformed prefix');
  let count = 0;
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: prefix,
        KeyMarker: keyMarker,
        VersionIdMarker: versionIdMarker,
      }),
    );
    count += (page.Versions ?? []).filter((v) => v.Key?.startsWith(prefix) && !v.IsLatest).length;
    count += (page.DeleteMarkers ?? []).filter((m) => m.Key?.startsWith(prefix)).length;
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
  } while (keyMarker);
  return count;
}

/**
 * Delete every version and delete marker of `objectKeys` (exact keys) and of everything under
 * `prefixes`, in `bucket`. Never throws; see the module comment.
 */
export async function purgeObjectVersions(
  s3: Pick<S3Client, 'send'>,
  bucket: string | undefined,
  objectKeys: string[],
  prefixes: string[] = [],
): Promise<VersionPurgeResult> {
  const result: VersionPurgeResult = { versions: 0, deleteMarkers: 0, failures: 0 };
  if (!bucket) return result;
  for (const t of targets(objectKeys, prefixes)) {
    try {
      let keyMarker: string | undefined;
      let versionIdMarker: string | undefined;
      do {
        const page = await s3.send(
          new ListObjectVersionsCommand({
            Bucket: bucket,
            Prefix: t.prefix,
            KeyMarker: keyMarker,
            VersionIdMarker: versionIdMarker,
          }),
        );
        const keep = (k: string | undefined): k is string =>
          !!k && (t.exact ? k === t.prefix : k.startsWith(t.prefix));
        const versions = (page.Versions ?? []).filter((v) => keep(v.Key) && v.VersionId);
        const markers = (page.DeleteMarkers ?? []).filter((m) => keep(m.Key) && m.VersionId);
        const all = [...versions, ...markers].map((v) => ({
          Key: v.Key!,
          VersionId: v.VersionId!,
        }));
        for (let i = 0; i < all.length; i += DELETE_BATCH) {
          const res = await s3.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: { Objects: all.slice(i, i + DELETE_BATCH), Quiet: true },
            }),
          );
          // Quiet mode reports only the failures.
          if (res.Errors?.length) throw new Error(`${res.Errors.length} version deletes failed`);
        }
        result.versions += versions.length;
        result.deleteMarkers += markers.length;
        keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
        versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
      } while (keyMarker);
    } catch (err) {
      result.failures++;
      emitMetric(UPLOAD_VERSION_METRICS.failed);
      // The key names a person's document path; log the kind of target, never the key.
      console.error(
        JSON.stringify({
          msg: 'erase: upload version purge failed',
          target: t.exact ? 'object' : 'prefix',
          error: err instanceof Error ? err.name : 'Error',
        }),
      );
    }
  }
  return result;
}
