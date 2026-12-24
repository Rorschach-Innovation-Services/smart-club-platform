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

  test('deletes name no object version: a versioned bucket keeps its old versions (ADR 0029)', async () => {
    // On a versioned bucket (the #44 stack) these deletes add delete markers and the old
    // versions stay for UPLOADS_NONCURRENT_DAYS by the owner's decision; erasure does not
    // override it. Pinned here so a change to that decision is a deliberate one.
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
