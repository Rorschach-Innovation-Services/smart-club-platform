/**
 * Tenant erasure deletes uploads STRICTLY: a failure throws (UploadDeleteError) before any row
 * that names the object is deleted, so a re-run finds and retries it. S3's DeleteObjects
 * answers 200 even when some objects failed (they come back in `Errors`), so that counts as a
 * failure too. Other callers keep the old best-effort behaviour (log, carry on).
 *
 * Stubs the S3 client's `send` (the AWS boundary); runs in its own process.
 */
import { test, describe, before, afterEach, mock } from 'node:test';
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
  mock.method(S3Client.prototype, 'send', async (cmd: unknown) => {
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
