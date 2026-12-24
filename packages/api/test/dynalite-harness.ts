/**
 * In-process dynalite + the single table, created exactly as the other *.int.test.ts files
 * (and src/local/server.ts) create it: pk/sk primary + gsi1. Shared by the medicoach-sync
 * tests; the older suites inline the same setup.
 *
 * Callers must set TABLE_NAME / DYNAMO_ENDPOINT etc. BEFORE importing repo/app (repo reads
 * TABLE_NAME at module load) — `dynaliteEnv` does that for a given port + table.
 */
import type { Server } from 'node:http';
import { createServer } from 'node:net';

/**
 * A TCP port nothing is listening on, chosen by the OS (`listen(0)`), for a suite's dynalite
 * or any other local server. `node --test` runs the test files in parallel processes, so two
 * suites with the same hard-coded port race for it: whichever binds second dies with
 * EADDRINUSE (its tests are cancelled), or its client talks to the other suite's dynalite.
 * Asking the OS instead makes ports unique across every file running at once.
 *
 * Call it at module top level, before the env block: `const DDB_PORT = await freePort();`.
 * The OS picks from its ephemeral range (49152+ on macOS, 32768+ on Linux), so it never hands
 * out a fixed port that an unmigrated suite still hard-codes (those are all in the 4xxx range).
 * The probe is closed before the caller binds the port. For another process to be handed the
 * same port in that short gap, the kernel would have to pick it again out of ~16k ephemeral
 * ports. If that ever happens, `startDynalite` (via `listenOn`) fails with a clear EADDRINUSE
 * error instead of crashing the file with an unhandled 'error' event.
 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', reject);
    // No host: bind the same wildcard address dynalite's `server.listen(port)` binds.
    probe.listen(0, () => {
      const address = probe.address();
      if (address === null || typeof address === 'string') {
        probe.close();
        reject(new Error(`freePort: unexpected listen address ${String(address)}`));
        return;
      }
      probe.close((err) => (err ? reject(err) : resolve(address.port)));
    });
  });
}

/**
 * Turn off the server's keep-alive idle timeout (Node's default is 5 s) on a server that runs in
 * the SAME process as its client, as every suite's dynalite does. Returns the server.
 *
 * Why: server and client share one event loop. When a busy machine or a long synchronous step
 * stalls that loop past the 5 s mark, the client's continuations run first and write new
 * requests onto pooled keep-alive sockets. Then the server's overdue idle timer fires and
 * destroys those sockets with the requests unread, which sends an RST. The SDK sees
 * `read ECONNRESET` (named TimeoutError) and, with AWS_MAX_ATTEMPTS=1, does not retry. In a
 * `before()` hook that cancels the whole file; in a test it is a spurious 500.
 * With no idle timeout the server never closes a pooled socket under the client. Sockets still
 * close when the client drops them or the suite closes the server (Node closes idle
 * connections on `server.close()`).
 */
export function noIdleTimeout<S extends Server>(server: S): S {
  server.keepAliveTimeout = 0;
  return server;
}

/** `server.listen(port)` that rejects on a bind error (e.g. EADDRINUSE) instead of crashing. */
export function listenOn(server: Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) =>
      reject(new Error(`could not listen on port ${port}: ${err.message}`, { cause: err }));
    server.once('error', onError);
    server.listen(port, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

export function dynaliteEnv(port: number, table: string): void {
  process.env.TABLE_NAME = table;
  process.env.DYNAMO_ENDPOINT = `http://localhost:${port}`;
  process.env.LOCAL_AUTH = '1';
  process.env.STAGE = 'local';
  process.env.USER_POOL_ID = 'test-pool';
  process.env.AWS_REGION ??= 'localhost';
  process.env.UPLOADS_BUCKET = 'test-uploads';
  process.env.AWS_ACCESS_KEY_ID ??= 'test';
  process.env.AWS_SECRET_ACCESS_KEY ??= 'test';
  process.env.AWS_MAX_ATTEMPTS = '1';
}

export async function startDynalite(port: number, table: string): Promise<Server> {
  const dynalite = (await import('dynalite')).default as (opts?: unknown) => Server;
  const server = noIdleTimeout(dynalite({ createTableMs: 0 }));
  await listenOn(server, port);
  const { DynamoDBClient, CreateTableCommand } = await import('@aws-sdk/client-dynamodb');
  const admin = new DynamoDBClient({
    endpoint: `http://localhost:${port}`,
    region: 'localhost',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  await admin.send(
    new CreateTableCommand({
      TableName: table,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
        { AttributeName: 'gsi1pk', AttributeType: 'S' },
        { AttributeName: 'gsi1sk', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [
            { AttributeName: 'gsi1pk', KeyType: 'HASH' },
            { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    }),
  );
  return server;
}

export const stopDynalite = (server: Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

/**
 * The smallest CONFIG row a tenant needs to be resolvable from a presented label (ADR 0024:
 * `x-tenant` / Host / Origin labels resolve only to a tenant with a CONFIG row or an active
 * label record). No leagues/districts/features, so handlers see the same legacy defaults they
 * saw when these suites ran with no CONFIG row at all.
 */
export function minimalTenantConfig(tenant: string) {
  return {
    tenant,
    branding: { name: tenant, title: tenant, logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-01-01',
  } as unknown as import('../src/types.js').TenantConfig;
}

/**
 * Run `fn` with an uploads store that answers: the dev:local on-disk twin (STAGE=local + a
 * fresh temp LOCAL_UPLOADS_DIR) for `local/` keys, and an S3 client whose calls succeed with
 * nothing listed for the rest. Then restore all of it. Tenant erasure deletes uploads strictly
 * (a failure stops it), and the harness's `test-uploads` bucket has no S3 behind it. For suites
 * that test table rows; S3 behaviour itself is tested in erasure-uploads.test.ts.
 */
export async function withLocalUploads<T>(fn: () => Promise<T>): Promise<T> {
  const { mkdtempSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { S3Client } = await import('@aws-sdk/client-s3');
  const prev = { dir: process.env.LOCAL_UPLOADS_DIR, stage: process.env.STAGE };
  process.env.LOCAL_UPLOADS_DIR = mkdtempSync(path.join(os.tmpdir(), 'sc-erase-uploads-'));
  process.env.STAGE = 'local';
  const realSend = S3Client.prototype.send;
  S3Client.prototype.send = (async () => ({})) as unknown as typeof realSend;
  try {
    return await fn();
  } finally {
    S3Client.prototype.send = realSend;
    if (prev.dir === undefined) delete process.env.LOCAL_UPLOADS_DIR;
    else process.env.LOCAL_UPLOADS_DIR = prev.dir;
    if (prev.stage === undefined) delete process.env.STAGE;
    else process.env.STAGE = prev.stage;
  }
}
