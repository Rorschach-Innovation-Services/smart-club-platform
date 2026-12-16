/**
 * Fully-local dev backend — no AWS, no Docker, no Java.
 *
 *   npm --prefix packages/api run dev:local      (or: npx tsx src/local/server.ts)
 *
 * Boots dynalite (in-process, pure-JS DynamoDB clone), creates the single table,
 * seeds the tenants, and serves the SAME Hono app over HTTP. Auth is the dev
 * bypass (LOCAL_AUTH=1, x-dev-auth header) since Cognito OTP can't run offline.
 * S3 uploads are stubbed client-side in local mode.
 *
 * Env is set HERE before importing repo/app (repo reads it at module load).
 */
import { createServer } from 'node:http';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NoticeWindowScope } from '../notice-window.js';

const TABLE = 'SmartClubLocal';

/** A port from the environment (`name`), else `fallback`. Anything but 1–65535 stops the boot. */
function portFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw new Error(`${name} must be a port number (1-65535), got "${raw}"`);
  return n;
}

/**
 * LOCAL_DDB_PORT / LOCAL_API_PORT move the stack off the defaults (4567 / 3333), so two
 * checkouts can run at once (e.g. the results-posts e2e suite next to another worktree's
 * `dev:local`). vite reads LOCAL_API_PORT too (vite.config.ts), so the SPA follows the API.
 */
const DDB_PORT = portFromEnv('LOCAL_DDB_PORT', 4567);
const API_PORT = portFromEnv('LOCAL_API_PORT', 3333);
/**
 * The checkout this stack runs from (packages/api/src/local → repo root). Served at
 * `GET /__local/stack` so the Playwright global setup can refuse to reuse a stack another
 * worktree started on the same fixed ports.
 */
export const STACK_ROOT = realpathSync.native(
  fileURLToPath(new URL('../../../..', import.meta.url)),
);

process.env.TABLE_NAME = TABLE;
process.env.DYNAMO_ENDPOINT = `http://localhost:${DDB_PORT}`;
process.env.LOCAL_AUTH = '1';
process.env.STAGE = 'local';
process.env.AWS_REGION ??= 'localhost';
process.env.LOCAL_UPLOADS_DIR ??= path.join(os.tmpdir(), 'smart-club-local-uploads');
mkdirSync(process.env.LOCAL_UPLOADS_DIR, { recursive: true });

async function main(): Promise<void> {
  // 1. Start dynalite (in-memory DynamoDB).
  const dynalite = (await import('dynalite')).default as (
    opts?: unknown,
  ) => ReturnType<typeof createServer>;
  const ddbServer = dynalite({ createTableMs: 0 });
  // No keep-alive idle timeout: dynalite and its client (repo.ts) share this process's event
  // loop, so a loop stalled past Node's default 5 s lets the server close a pooled socket the
  // client has just written a request on (ECONNRESET, a spurious 500). Same fix as the tests'
  // dynalite (noIdleTimeout in test/dynalite-harness.ts, which src/ can't import).
  ddbServer.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => ddbServer.listen(DDB_PORT, resolve));
  console.log(`· dynalite (local DynamoDB) on :${DDB_PORT}`);

  // 2. Create the single table (pk/sk + gsi1). Imports are dynamic so the env
  //    above is set before repo.ts initializes its client.
  const { DynamoDBClient, CreateTableCommand } = await import('@aws-sdk/client-dynamodb');
  const admin = new DynamoDBClient({
    endpoint: process.env.DYNAMO_ENDPOINT,
    region: 'localhost',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  await admin.send(
    new CreateTableCommand({
      TableName: TABLE,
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
  console.log(`· created table ${TABLE}`);
  console.log(`· local uploads dir: ${process.env.LOCAL_UPLOADS_DIR}`);

  // 3. Provision tenants (blank). SEED_DEMO=1 also loads sample clubs/series.
  const demo = process.env.SEED_DEMO === '1';
  const { seedTenantConfig, seedDemoData, SEED_TENANTS } = await import('../seed-core.js');
  for (const t of SEED_TENANTS) {
    // Fresh dynalite each boot ⇒ create-if-absent always creates here.
    const { leagues } = await seedTenantConfig(t);
    if (demo) {
      const { clubs, series } = await seedDemoData(t);
      console.log(
        `· provisioned ${t} + demo: ${clubs} clubs, ${series} series (${leagues} leagues)`,
      );
      if (t === 'dolphins') {
        // Results posts: a Premier weekend just played, with the feature switched on.
        const { seedDemoResultPosts } = await import('../seed-demo-result-posts.js');
        const rp = await seedDemoResultPosts(t);
        console.log(`· ${t} results posts demo: ${rp.from}–${rp.to} (${rp.results} results)`);
      }
    } else {
      console.log(`· provisioned ${t} (blank, ${leagues} leagues)`);
    }
  }

  // 4. TEST-ONLY: NOTIFY_CAPTURE_FILE writes every email / WhatsApp send to that file (one JSON
  //    line each) instead of sending — the results-posts e2e suite reads it. Wired only here;
  //    local-harness.ts refuses outside the local stack.
  const captureFile = process.env.NOTIFY_CAPTURE_FILE;
  if (captureFile) {
    const { setNotifyCapture } = await import('../local-harness.js');
    mkdirSync(path.dirname(path.resolve(captureFile)), { recursive: true });
    writeFileSync(captureFile, '');
    setNotifyCapture(path.resolve(captureFile));
    console.log(`· notifications captured to ${path.resolve(captureFile)} (not sent)`);
  }

  // 5. Serve the Hono app.
  const { serve } = await import('@hono/node-server');
  const { app } = await import('../index.js');
  const { setNoticeWindowOverride } = await import('../notice-window.js');
  const { handleE2eRoute } = await import('./e2e-hooks.js');
  const { ensureDevProfile } = await import('./dev-profile.js');
  serve({
    fetch: async (req, ...rest) => {
      const { pathname } = new URL(req.url);
      if (pathname === '/__local/stack')
        return Response.json({ root: STACK_ROOT, pid: process.pid });
      // e2e only (results posts): clock, template status, demo reset, a cron run. See e2e-hooks.ts.
      if (pathname.startsWith('/__e2e/')) {
        const handled = await handleE2eRoute(req);
        if (handled) return handled;
      }
      // e2e only: force the notice windows (captain's reports 20:00, squad links 08:00 SAST)
      // open/closed, or back to the real clock. Optional `scope` ('all' default | 'reports' |
      // 'squads') targets one window. Lives here (outside the Hono app), so the Lambda never has it.
      if (pathname === '/__e2e/report-notice-window' && req.method === 'POST')
        return setReportNoticeWindow(req, setNoticeWindowOverride);
      // Dev identities have no invite step: create a missing profile before /me requests, so
      // PATCH /me (walkthrough flags), /me/cell and /me/name work offline. See dev-profile.ts.
      await ensureDevProfile(req);
      return app.fetch(req, ...rest);
    },
    port: API_PORT,
  });
  console.log(`\n✓ Local API ready at http://localhost:${API_PORT}`);
  console.log(`  Point the SPA at it: VITE_API_URL=http://localhost:${API_PORT} VITE_LOCAL_AUTH=1`);
  console.log('  Auth is the dev bypass (x-dev-auth) — no Cognito. Ctrl-C to stop.\n');
}

async function setReportNoticeWindow(
  req: Request,
  setOverride: (fn: ((now: Date) => boolean) | undefined, scope: NoticeWindowScope) => void,
): Promise<Response> {
  const { mode, scope = 'all' } = (await req.json().catch(() => ({}))) as {
    mode?: unknown;
    scope?: unknown;
  };
  if (scope !== 'all' && scope !== 'reports' && scope !== 'squads')
    return Response.json({ error: "scope must be 'all', 'reports' or 'squads'" }, { status: 400 });
  if (mode === 'open') setOverride(() => true, scope);
  else if (mode === 'closed') setOverride(() => false, scope);
  else if (mode === 'real') setOverride(undefined, scope);
  else return Response.json({ error: "mode must be 'open', 'closed' or 'real'" }, { status: 400 });
  return Response.json({ mode, scope });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
