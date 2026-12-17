/**
 * TEST-ONLY `/__e2e/*` routes of the offline stack (local/server.ts) for the results-posts
 * end-to-end suite (e2e/result-posts/README.md). They live OUTSIDE the Hono app: the deployed
 * Lambda serves `app.fetch` only, so none of these paths exist there. Every override they set
 * goes through local-harness.ts, which refuses outside the local stack as well.
 *
 *   GET  /__e2e/harness                    what is switched on (capture file, sync configured)
 *   POST /__e2e/clock                      { now: ISO | null } — the results-posts clock
 *   POST /__e2e/template-status            { name, status | null } — a WhatsApp template's status
 *   POST /__e2e/result-posts/reset         re-seed the demo weekend, drop every download watch
 *                                          (?premier=pending: without the CSA-imported Premier rows)
 *   GET  /__e2e/result-posts/watch?from=   one weekend's download watch (its notice log)
 *   POST /__e2e/medicoach-cron             one run of the real 15-minute cron (cron.ts)
 *   POST /__e2e/result-posts/confirm-wait  { ms: number | null } — how long a confirmation waits
 *                                          for its inline change check (0: hand it to the cron)
 */
import { truncateSync } from 'node:fs';
import {
  notifyCaptureFile,
  setResultPostsClock,
  setResultPostsConfirmWaitMs,
  setTemplateStatusOverride,
} from '../local-harness.js';
import type { NoticeWindowScope } from '../notice-window.js';

const json = (body: unknown, status = 200) => Response.json(body, { status });

/** Series the reset clears besides the demo weekend's: the ones the e2e specs create. */
export const E2E_SERIES_PREFIX = 'e2e-rp-';

/** Handle one `/__e2e/` request, or return null when the path is not one of these routes. */
export async function handleE2eRoute(req: Request): Promise<Response | null> {
  const url = new URL(req.url);
  const route = `${req.method} ${url.pathname}`;
  try {
    switch (route) {
      case 'GET /__e2e/harness': {
        const { medicoachSyncUrl, medicoachSyncSecret } = await import('../env.js');
        const { tenantWebOrigin } = await import('../origins.js');
        return json({
          notifyCapture: notifyCaptureFile(),
          medicoachSync: !!medicoachSyncUrl() && !!medicoachSyncSecret(),
          linkOrigin: await tenantWebOrigin(tenantOf(url)),
        });
      }
      case 'POST /__e2e/clock': {
        const { now } = (await req.json().catch(() => ({}))) as { now?: unknown };
        if (now !== null && typeof now !== 'string')
          return json({ error: 'now must be an ISO instant or null' }, 400);
        setResultPostsClock(now);
        return json({ now });
      }
      case 'POST /__e2e/template-status': {
        const { name, status } = (await req.json().catch(() => ({}))) as {
          name?: unknown;
          status?: unknown;
        };
        if (typeof name !== 'string' || !name)
          return json({ error: 'name is the template name' }, 400);
        if (status !== null && status !== 'registered' && status !== 'pending')
          return json({ error: "status must be 'registered', 'pending' or null" }, 400);
        setTemplateStatusOverride(name, status);
        return json({ name, status });
      }
      case 'POST /__e2e/result-posts/reset':
        return json(
          await resetResultPosts(tenantOf(url), url.searchParams.get('premier') === 'pending'),
        );
      case 'GET /__e2e/result-posts/watch': {
        const from = url.searchParams.get('from') ?? '';
        const repo = await import('../repo.js');
        return json(await repo.getResultPostsWatch(tenantOf(url), from));
      }
      case 'POST /__e2e/result-posts/confirm-wait': {
        const { ms } = (await req.json().catch(() => ({}))) as { ms?: unknown };
        if (ms !== null && !(typeof ms === 'number' && Number.isInteger(ms) && ms >= 0))
          return json({ error: 'ms must be a whole number of milliseconds (>= 0) or null' }, 400);
        setResultPostsConfirmWaitMs(ms ?? null);
        return json({ ms });
      }
      case 'POST /__e2e/medicoach-cron': {
        const { runAllTenants } = await import('../medicoach-sync/cron.js');
        return json(await runAllTenants());
      }
      default:
        return null;
    }
  } catch (err) {
    console.error(`[e2e] ${route} failed`, err);
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
}

const tenantOf = (url: URL) => url.searchParams.get('tenant') || 'dolphins';

/**
 * Put the results-posts demo back to its seeded state for `tenant`, so every spec starts the
 * same: the demo weekend's series, results, confirmations and scorecards re-written (anything a
 * sync or an import stored over them deleted first), the e2e specs' own series removed, every
 * download watch and every weekend's shared slide edits dropped, the features on (results posts,
 * the medicoach sync), the dev admin's profile present without a cell or a display name, the dev
 * operator's profile present with only the platform membership (as a deployed operator's is), the
 * overrides back to real (clock, template status, the confirmation's wait), the notice windows for captain's
 * reports and squad links pinned closed (a pulled result must not open real reports) and the
 * notification capture emptied. With `premierPending`, the demo weekend's CSA-imported Premier
 * results and scorecards are left out (the CSA import spec imports them itself).
 */
async function resetResultPosts(tenant: string, premierPending = false) {
  const repo = await import('../repo.js');
  const keys = await import('../keys.js');
  const { buildDemoResultPosts, seedDemoResultPosts, todayInSast } =
    await import('../seed-demo-result-posts.js');
  const { setNoticeWindowOverride } = await import('../notice-window.js');
  const { PLATFORM_TENANT } = await import('../types.js');
  const { DeleteCommand } = await import('@aws-sdk/lib-dynamodb');
  const ddb = await docClient();
  const table = process.env.TABLE_NAME!;
  const del = (Key: { pk: string; sk: string }) =>
    ddb.send(new DeleteCommand({ TableName: table, Key }));

  const demo = buildDemoResultPosts(tenant, todayInSast());
  const demoIds = new Set(demo.series.map((s) => String(s.id)));
  const all = await repo.listSeries(tenant);
  const cleared = all.filter(
    (s) => demoIds.has(String(s.id)) || String(s.id).startsWith(E2E_SERIES_PREFIX),
  );
  for (const s of cleared) {
    for (const f of (s.fixtures ?? []) as Array<{ id?: string }>) {
      if (!f?.id) continue;
      await del(keys.fixtureResultKey(tenant, String(s.id), f.id));
      await del(keys.resultConfirmationKey(tenant, String(s.id), f.id));
      await repo.deleteFixtureScorecard(tenant, String(s.id), f.id);
    }
    if (String(s.id).startsWith(E2E_SERIES_PREFIX)) await repo.deleteSeries(tenant, String(s.id));
  }
  for (const w of await repo.listResultPostsWatches(tenant))
    await del(keys.resultPostsWatchKey(tenant, w.from));
  // Every weekend's shared slide edits (hidden slides, headlines): a spec that hides a slide
  // must not hide it for the next one.
  const editsKey = keys.resultPostsEditsKey(tenant, '');
  const { QueryCommand } = await import('@aws-sdk/lib-dynamodb');
  const editItems = await ddb.send(
    new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': editsKey.pk, ':s': editsKey.sk },
      ProjectionExpression: 'pk, sk',
    }),
  );
  for (const item of editItems.Items ?? []) await del({ pk: String(item.pk), sk: String(item.sk) });

  const seeded = await seedDemoResultPosts(tenant);
  if (premierPending)
    for (const r of demo.results.filter((x) => x.resultSource === 'import')) {
      await del(keys.fixtureResultKey(tenant, r.seriesId, r.fixtureId));
      await del(keys.resultConfirmationKey(tenant, r.seriesId, r.fixtureId));
      await repo.deleteFixtureScorecard(tenant, r.seriesId, r.fixtureId);
    }
  const config = await repo.getTenantConfig(tenant);
  if (!config) throw new Error(`no config for tenant "${tenant}"`);
  await repo.putTenantConfig({
    ...config,
    features: { ...(config.features ?? {}), resultPosts: true, medicoachSync: true },
  });

  // The dev admin (src/devAuth.ts "admin") gets the notices: a profile, no cell or name yet.
  const admin = await repo.getUser('dev-admin');
  if (admin?.cell) await repo.setUserCell('dev-admin', null);
  if (admin?.name) await repo.setUserName('dev-admin', null);
  if (!admin)
    await repo.putUser({
      sub: 'dev-admin',
      email: `admin@${tenant}.local`,
      memberships: [{ tenantId: tenant, role: 'admin', clubIds: [] }],
      onboardingSeen: {},
    });
  // The dev operator (the sign-in picker's "operator") has a profile as a deployed operator
  // does (bootstrap-operator.ts): the platform membership only, no admin one.
  const operator = await repo.getUser('dev-operator');
  await repo.putUser({
    sub: 'dev-operator',
    email: 'operator@platform.local',
    memberships: [{ tenantId: PLATFORM_TENANT, role: 'operator', clubIds: [] }],
    onboardingSeen: operator?.onboardingSeen ?? {},
  });

  setResultPostsClock(null);
  setResultPostsConfirmWaitMs(null);
  setTemplateStatusOverride('result_posts_changed_v1', null);
  setNoticeWindowOverride(() => false, 'all' satisfies NoticeWindowScope);
  const file = notifyCaptureFile();
  if (file) truncateSync(file, 0);
  // The specs build on the seeded rows (e.g. a scorecard to correct): hand them back.
  return { ...demo, from: seeded.from, to: seeded.to };
}

async function docClient() {
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
  return DynamoDBDocumentClient.from(
    new DynamoDBClient({
      endpoint: process.env.DYNAMO_ENDPOINT,
      region: 'localhost',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }),
  );
}
