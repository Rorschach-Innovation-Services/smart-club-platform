/**
 * Tenant erasure deletes uploads STRICTLY: a failure throws (UploadDeleteError) before any row
 * that names the object is deleted, so a re-run finds and retries it. S3's DeleteObjects
 * answers 200 even when some objects failed (they come back in `Errors`), so that counts as a
 * failure too. Other callers keep the old best-effort behaviour (log, carry on).
 *
 * Stubs the S3 client's `send` (the AWS boundary); runs in its own process.
 */
import { test, describe, before, afterEach, mock } from 'node:test';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  S3Client,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
} from '@aws-sdk/client-s3';

delete process.env.DYNAMO_ENDPOINT;
delete process.env.LOCAL_UPLOADS_DIR;
process.env.STAGE = 'test';
process.env.TABLE_NAME = 'ErasureUploadsTest';
process.env.AWS_REGION = 'af-south-1';
process.env.UPLOADS_BUCKET = 'erasure-uploads-test';

let repo: typeof import('../src/repo.js');

before(async () => {
  repo = await import('../src/repo.js');
});

afterEach(() => mock.restoreAll());

/** Answer S3 calls: list `listed` under any prefix; DeleteObjects reports `errors`. */
function stubS3(opts: { listed?: string[]; errors?: string[]; failDeleteObject?: boolean }) {
  const sent: unknown[] = [];
  mock.method(S3Client.prototype, 'send', async (cmd: unknown) => {
    sent.push(cmd);
    if (cmd instanceof ListObjectsV2Command)
      return { Contents: (opts.listed ?? []).map((Key) => ({ Key })), IsTruncated: false };
    if (cmd instanceof DeleteObjectsCommand)
      return { Errors: (opts.errors ?? []).map((Key) => ({ Key, Code: 'AccessDenied' })) };
    if (cmd instanceof DeleteObjectCommand) {
      if (opts.failDeleteObject) throw new Error('AccessDenied');
      return {};
    }
    throw new Error(`unexpected ${(cmd as object).constructor.name}`);
  });
  return sent;
}

/** Run `fn` with no uploads bucket configured at all (no env var, no SST resource). */
async function withoutBucket(fn: () => Promise<void>) {
  const saved = process.env.UPLOADS_BUCKET;
  delete process.env.UPLOADS_BUCKET;
  try {
    await fn();
  } finally {
    process.env.UPLOADS_BUCKET = saved;
  }
}

describe('strict upload deletes', () => {
  test('a DeleteObjects 200 that lists Errors fails a strict prefix purge', async () => {
    stubS3({ listed: ['t/a.pdf', 't/b.pdf'], errors: ['t/b.pdf'] });
    await assert.rejects(
      repo.deleteUploadPrefixes(['t/scouting/'], { strict: true }),
      repo.UploadDeleteError,
    );
  });

  test('a clean DeleteObjects passes', async () => {
    stubS3({ listed: ['t/a.pdf'] });
    await repo.deleteUploadPrefixes(['t/scouting/'], { strict: true });
  });

  test('a failed DeleteObject fails a strict object delete', async () => {
    stubS3({ failDeleteObject: true });
    await assert.rejects(
      repo.deleteUploadObjects(['t/club/doc.pdf'], { strict: true }),
      repo.UploadDeleteError,
    );
  });

  test('without strict, failures are logged and the call carries on (other callers)', async () => {
    stubS3({ listed: ['t/a.pdf'], errors: ['t/a.pdf'], failDeleteObject: true });
    await repo.deleteUploadObjects(['t/club/doc.pdf']);
    await repo.deleteUploadPrefixes(['t/scouting/']);
  });
});

describe('a strict erasure never reads "no bucket" or a refused key as nothing to delete', () => {
  test('with no bucket configured, strict deletes and the strict count throw', async () => {
    const sent = stubS3({});
    await withoutBucket(async () => {
      await assert.rejects(
        repo.deleteUploadObjects(['t/club/doc.pdf'], { strict: true }),
        repo.UploadDeleteError,
      );
      await assert.rejects(
        repo.deleteUploadPrefixes(['t/scouting/'], { strict: true }),
        repo.UploadDeleteError,
      );
      await assert.rejects(
        repo.countUploadPrefix('t/scouting/', { strict: true }),
        /no uploads bucket is configured/,
      );
      // Other callers keep their old behaviour: skip quietly.
      await repo.deleteUploadObjects(['t/club/doc.pdf']);
      await repo.deleteUploadPrefixes(['t/scouting/']);
      assert.equal(await repo.countUploadPrefix('t/scouting/'), 0);
    });
    assert.equal(sent.length, 0, 'nothing was sent to S3 without a bucket');
  });

  test('under sst shell the bucket comes from the SST resource, as in env.ts', async () => {
    const sent = stubS3({ listed: ['t/a.pdf'] });
    await withoutBucket(async () => {
      process.env.SST_RESOURCE_Uploads = JSON.stringify({ name: 'from-sst-resource' });
      try {
        await repo.deleteUploadPrefixes(['t/scouting/'], { strict: true });
        assert.equal(await repo.countUploadPrefix('t/scouting/', { strict: true }), 1);
      } finally {
        delete process.env.SST_RESOURCE_Uploads;
      }
    });
    assert.ok(sent.length > 0);
    for (const cmd of sent)
      assert.equal((cmd as { input: { Bucket: string } }).input.Bucket, 'from-sst-resource');
  });

  test('a prefix or local key refused by validation is a failure, and counts as data left', async () => {
    stubS3({});
    await assert.rejects(
      repo.deleteUploadPrefixes(['../escape/'], { strict: true }),
      repo.UploadDeleteError,
    );
    assert.equal(await repo.countUploadPrefix('../escape/', { strict: true }), 1);
    assert.equal(await repo.countUploadPrefix('../escape/'), 0, 'non-strict unchanged');
    const savedStage = process.env.STAGE;
    process.env.STAGE = 'local';
    process.env.LOCAL_UPLOADS_DIR = mkdtempSync(path.join(os.tmpdir(), 'sc-erasure-uploads-'));
    try {
      await assert.rejects(
        repo.deleteUploadObjects(['local/t/../../etc/passwd'], { strict: true }),
        repo.UploadDeleteError,
      );
      // A `local/` key with no LOCAL_UPLOADS_DIR is the no-S3 sentinel: nothing is stored.
      delete process.env.LOCAL_UPLOADS_DIR;
      await repo.deleteUploadObjects(['local/t/club/doc.pdf'], { strict: true });
    } finally {
      process.env.STAGE = savedStage;
      delete process.env.LOCAL_UPLOADS_DIR;
    }
  });

  test('the plain deletes name no version: a delete marker is what they leave', async () => {
    // Current-object deletes on the versioned bucket (the #44 stack) only add delete markers;
    // removing the old versions is purgeUploadVersions' job (below).
    const sent = stubS3({ listed: ['t/a.pdf'] });
    await repo.deleteUploadObjects(['t/club/doc.pdf'], { strict: true });
    await repo.deleteUploadPrefixes(['t/scouting/'], { strict: true });
    for (const cmd of sent) {
      const input = (cmd as { input: Record<string, unknown> }).input;
      assert.equal(input.VersionId, undefined);
      const objects = (input.Delete as { Objects?: Array<Record<string, unknown>> } | undefined)
        ?.Objects;
      for (const o of objects ?? []) assert.equal(o.VersionId, undefined);
    }
  });
});

/** Answer ListObjectVersions with `versions` / `markers`; DeleteObjects reports `errors`. */
function stubVersionedS3(opts: {
  versions?: Array<{ Key: string; VersionId: string; IsLatest?: boolean }>;
  markers?: Array<{ Key: string; VersionId: string }>;
  errors?: string[];
}) {
  const deleted: Array<{ Key?: string; VersionId?: string }> = [];
  mock.method(S3Client.prototype, 'send', async (cmd: unknown) => {
    if (cmd instanceof ListObjectVersionsCommand) {
      const prefix = cmd.input.Prefix ?? '';
      return {
        Versions: (opts.versions ?? []).filter((v) => v.Key.startsWith(prefix)),
        DeleteMarkers: (opts.markers ?? []).filter((m) => m.Key.startsWith(prefix)),
        IsTruncated: false,
      };
    }
    if (cmd instanceof DeleteObjectsCommand) {
      deleted.push(...(cmd.input.Delete?.Objects ?? []));
      return { Errors: (opts.errors ?? []).map((Key) => ({ Key, Code: 'AccessDenied' })) };
    }
    throw new Error(`unexpected ${(cmd as object).constructor.name}`);
  });
  return deleted;
}

describe('tenant erasure removes old versions (ADR 0029 decision 5)', () => {
  test('a strict purge deletes every version and delete marker under each tenant prefix', async () => {
    const deleted = stubVersionedS3({
      versions: [
        { Key: 't/club/doc.pdf', VersionId: 'v2', IsLatest: false },
        { Key: 't/club/doc.pdf', VersionId: 'v1', IsLatest: false },
        { Key: 'staging/t/club/reg-1-id.pdf', VersionId: 's1', IsLatest: false },
        { Key: 'other/x.pdf', VersionId: 'o1', IsLatest: false },
      ],
      markers: [{ Key: 't/club/doc.pdf', VersionId: 'm1' }],
    });
    await repo.purgeUploadVersions([], ['t/', 'staging/t/'], { strict: true });
    assert.deepEqual(deleted.map((o) => `${o.Key}@${o.VersionId}`).sort(), [
      'staging/t/club/reg-1-id.pdf@s1',
      't/club/doc.pdf@m1',
      't/club/doc.pdf@v1',
      't/club/doc.pdf@v2',
    ]);
  });

  test('a strict purge that fails throws (the rows that name the objects stay)', async () => {
    stubVersionedS3({
      versions: [{ Key: 't/club/doc.pdf', VersionId: 'v1' }],
      errors: ['t/club/doc.pdf'],
    });
    await assert.rejects(
      repo.purgeUploadVersions([], ['t/'], { strict: true }),
      repo.UploadDeleteError,
    );
    // Person erasure stays best-effort: counted and alarmed, never thrown.
    await repo.purgeUploadVersions([], ['t/']);
  });

  test('a strict purge with no bucket throws; best-effort skips', async () => {
    await withoutBucket(async () => {
      await assert.rejects(
        repo.purgeUploadVersions([], ['t/'], { strict: true }),
        repo.UploadDeleteError,
      );
      await repo.purgeUploadVersions([], ['t/']);
    });
  });

  test('the final check counts noncurrent versions and delete markers, not current ones', async () => {
    stubVersionedS3({
      versions: [
        { Key: 'staging/t/a.pdf', VersionId: 'cur', IsLatest: true },
        { Key: 'staging/t/a.pdf', VersionId: 'old', IsLatest: false },
      ],
      markers: [{ Key: 'staging/t/b.pdf', VersionId: 'm' }],
    });
    assert.equal(await repo.countUploadPrefixVersions('staging/t/'), 2);
    assert.equal(await repo.countUploadPrefixVersions('../escape/'), 1, 'refused = data left');
    await withoutBucket(async () => {
      await assert.rejects(repo.countUploadPrefixVersions('t/'), repo.UploadDeleteError);
    });
  });
});
