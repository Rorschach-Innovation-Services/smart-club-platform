/**
 * POPIA erasure deletes every old version of the person's documents (owner decision, Dec 2026;
 * src/upload-versions.ts): ListObjectVersions on each exact key and prefix, then a DeleteObjects
 * by VersionId of every version AND delete marker. A fake S3 client stands in for the bucket.
 */
import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { DeleteObjectsCommand, ListObjectVersionsCommand } from '@aws-sdk/client-s3';

const { purgeObjectVersions } = await import('../src/upload-versions.js');
const metrics = await import('../src/metrics.js');

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  metrics.setMetricSinkForTests((l) => lines.push(l));
});
after(() => metrics.setMetricSinkForTests(null));
const counted = (name: string) => lines.filter((l) => l.includes(`"${name}"`)).length;

type Version = { Key: string; VersionId: string };
/** A bucket of versions and markers; pages of `pageSize` entries per list call. */
function fakeS3(
  versions: Version[],
  markers: Version[],
  opts: { pageSize?: number; failDelete?: boolean; failList?: boolean } = {},
) {
  const deleted: Version[] = [];
  const lists: Array<Record<string, unknown>> = [];
  const send = async (cmd: unknown): Promise<unknown> => {
    if (cmd instanceof ListObjectVersionsCommand) {
      const input = cmd.input;
      lists.push({ ...input });
      if (opts.failList) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
      const all = [
        ...versions.map((v) => ({ ...v, kind: 'v' as const })),
        ...markers.map((m) => ({ ...m, kind: 'm' as const })),
      ]
        .filter((v) => v.Key.startsWith(input.Prefix ?? ''))
        .sort((a, b) => `${a.Key}|${a.VersionId}`.localeCompare(`${b.Key}|${b.VersionId}`));
      const start = input.KeyMarker
        ? all.findIndex((v) => v.Key === input.KeyMarker && v.VersionId === input.VersionIdMarker) +
          1
        : 0;
      const size = opts.pageSize ?? 1000;
      const page = all.slice(start, start + size);
      const truncated = start + size < all.length;
      const last = page[page.length - 1];
      return {
        Versions: page
          .filter((v) => v.kind === 'v')
          .map(({ Key, VersionId }) => ({ Key, VersionId })),
        DeleteMarkers: page
          .filter((v) => v.kind === 'm')
          .map(({ Key, VersionId }) => ({ Key, VersionId })),
        IsTruncated: truncated,
        NextKeyMarker: truncated ? last.Key : undefined,
        NextVersionIdMarker: truncated ? last.VersionId : undefined,
      };
    }
    if (cmd instanceof DeleteObjectsCommand) {
      const objects = (cmd.input.Delete?.Objects ?? []) as Version[];
      if (opts.failDelete)
        return { Errors: objects.map((o) => ({ Key: o.Key, Code: 'AccessDenied' })) };
      deleted.push(...objects);
      return {};
    }
    throw new Error(`unexpected command ${(cmd as object).constructor.name}`);
  };
  return { client: { send } as never, deleted, lists };
}

describe('purgeObjectVersions', () => {
  test('deletes every version and delete marker of an exact key, and nothing beside it', async () => {
    const s3 = fakeS3(
      [
        { Key: 't/c/id.pdf', VersionId: 'v1' },
        { Key: 't/c/id.pdf', VersionId: 'v2' },
        { Key: 't/c/id.pdf.bak', VersionId: 'x1' },
        { Key: 't/c/other.pdf', VersionId: 'o1' },
      ],
      [{ Key: 't/c/id.pdf', VersionId: 'm1' }],
    );
    const r = await purgeObjectVersions(s3.client, 'bucket', ['t/c/id.pdf']);
    assert.deepEqual(r, { versions: 2, deleteMarkers: 1, failures: 0 });
    assert.deepEqual(s3.deleted.map((d) => `${d.Key}@${d.VersionId}`).sort(), [
      't/c/id.pdf@m1',
      't/c/id.pdf@v1',
      't/c/id.pdf@v2',
    ]);
    assert.equal(s3.lists[0].Prefix, 't/c/id.pdf');
    assert.equal(s3.lists[0].Bucket, 'bucket');
  });

  test('a prefix takes everything under it, across pages', async () => {
    const versions = Array.from({ length: 7 }, (_, i) => ({
      Key: `t/a/clearances/c1/cert-${i}.pdf`,
      VersionId: `v${i}`,
    }));
    const s3 = fakeS3(versions, [{ Key: 't/a/clearances/c1/cert-0.pdf', VersionId: 'm0' }], {
      pageSize: 3,
    });
    const r = await purgeObjectVersions(s3.client, 'bucket', [], ['t/a/clearances/c1/']);
    assert.deepEqual(r, { versions: 7, deleteMarkers: 1, failures: 0 });
    assert.equal(s3.deleted.length, 8);
    assert.ok(s3.lists.length >= 3, 'followed NextKeyMarker / NextVersionIdMarker');
  });

  test('local keys, malformed prefixes and a missing bucket are skipped', async () => {
    const s3 = fakeS3([{ Key: 'x', VersionId: 'v' }], []);
    assert.deepEqual(await purgeObjectVersions(s3.client, undefined, ['x']), {
      versions: 0,
      deleteMarkers: 0,
      failures: 0,
    });
    await purgeObjectVersions(
      s3.client,
      'bucket',
      ['local/t/c/id.png', '', '../x'],
      ['no-slash', '../t/', ''],
    );
    assert.equal(s3.lists.length, 0);
  });

  test('a failure is counted and logged, never thrown, and the other targets still run', async () => {
    const failing = fakeS3([{ Key: 'a', VersionId: 'v' }], [], { failDelete: true });
    const r = await purgeObjectVersions(failing.client, 'bucket', ['a', 'b']);
    assert.equal(r.failures, 1);
    assert.equal(counted('UploadVersionPurgeFailed'), 1);
    assert.equal(failing.lists.length, 2, 'the second key was still listed');
    const denied = fakeS3([], [], { failList: true });
    assert.equal((await purgeObjectVersions(denied.client, 'bucket', ['a'])).failures, 1);
  });
});
