/**
 * The Medicoach sync ref switches (`features.syncRefV2Only`, `features.syncRefV1Off`) change only
 * through scripts/set-sync-ref-flags.ts, behind its gates (G9). Every CONFIG write carries the
 * stored values, a partial save never wipes them, the operator and tenant routes refuse a change,
 * and the gated setter refuses v1-off without v2-only. Real Hono app and repo on dynalite.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { TenantConfig } from '../src/types.js';
import {
  dynaliteEnv,
  freePort,
  minimalTenantConfig,
  startDynalite,
  stopDynalite,
} from './dynalite-harness.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubSyncRefFlagsGuardTest';
dynaliteEnv(DDB_PORT, TABLE);

const devAuth = (sub: string, email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub, email, memberships })).toString('base64');
const OPERATOR = devAuth('sub-op', 'op@platform', [
  { tenantId: '*', role: 'operator', clubIds: [] },
]);
const ADMIN = devAuth('sub-admin', 'admin@test', [
  { tenantId: 'flags-a', role: 'admin', clubIds: [] },
]);

let server: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let script: typeof import('../scripts/set-sync-ref-flags.js');

before(async () => {
  server = await startDynalite(DDB_PORT, TABLE);
  app = (await import('../src/index.js')).app;
  repo = await import('../src/repo.js');
  script = await import('../scripts/set-sync-ref-flags.js');
});
after(() => stopDynalite(server));

const call = (method: string, path: string, auth: string, body?: unknown, tenant = 'flags-a') =>
  app.request(path, {
    method,
    headers: { 'x-tenant': tenant, 'x-dev-auth': auth, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const cfg = (tenant: string, features: Record<string, boolean> = {}) =>
  ({ ...minimalTenantConfig(tenant), features }) as TenantConfig;
const features = async (t: string) =>
  ((await repo.getTenantConfig(t, { consistent: true }))?.features ?? {}) as Record<
    string,
    boolean
  >;

describe('the repo guard', () => {
  test('a save that leaves the switches out keeps them; other flags save as sent', async () => {
    await repo.putTenantConfig(cfg('flags-a', { medicoachSync: true }));
    assert.equal(await repo.setSyncRefFeature('flags-a', 'syncRefV2Only', true, undefined), true);
    // A stale whole-row save (read before the switch) must not wipe it.
    await repo.putTenantConfig(cfg('flags-a', { resultPosts: true }));
    assert.deepEqual(await features('flags-a'), { resultPosts: true, syncRefV2Only: true });
  });

  test('a save that changes a switch is refused; the same value is accepted', async () => {
    await assert.rejects(
      repo.putTenantConfig(cfg('flags-a', { syncRefV2Only: false })),
      repo.SyncRefFeatureGuardedError,
    );
    await assert.rejects(
      repo.putTenantConfig(cfg('flags-a', { syncRefV2Only: true, syncRefV1Off: true })),
      repo.SyncRefFeatureGuardedError,
    );
    await repo.putTenantConfig(cfg('flags-a', { syncRefV2Only: true, medicoachSync: true }));
    assert.deepEqual(await features('flags-a'), { medicoachSync: true, syncRefV2Only: true });
  });

  test('a new tenant cannot start with either switch', async () => {
    for (const k of ['syncRefV2Only', 'syncRefV1Off'])
      await assert.rejects(
        repo.createTenantConfig(cfg('flags-new', { [k]: false })),
        repo.SyncRefFeatureGuardedError,
      );
  });

  test('the setter: v1-off needs v2-only, v2-only cannot go off under v1-off, stale reads lose', async () => {
    await repo.putTenantConfig(cfg('flags-b'));
    // v1-off without v2-only: refused by the write's own condition.
    assert.equal(await repo.setSyncRefFeature('flags-b', 'syncRefV1Off', true, undefined), false);
    assert.equal(await repo.setSyncRefFeature('flags-b', 'syncRefV2Only', true, undefined), true);
    // A stale expectation (the script read a different value) writes nothing.
    assert.equal(await repo.setSyncRefFeature('flags-b', 'syncRefV2Only', false, undefined), false);
    assert.equal(await repo.setSyncRefFeature('flags-b', 'syncRefV1Off', true, undefined), true);
    assert.equal(await repo.setSyncRefFeature('flags-b', 'syncRefV2Only', false, true), false);
    assert.deepEqual(await features('flags-b'), { syncRefV2Only: true, syncRefV1Off: true });
    // Rollback order: v1-off first, then v2-only.
    assert.equal(await repo.setSyncRefFeature('flags-b', 'syncRefV1Off', false, true), true);
    assert.equal(await repo.setSyncRefFeature('flags-b', 'syncRefV2Only', false, true), true);
    assert.equal(
      await repo.setSyncRefFeature('flags-missing', 'syncRefV2Only', true, undefined),
      false,
    );
  });
});

describe('the routes', () => {
  test('operator PUT: a switch change is refused, unchanged or absent is accepted and kept', async () => {
    await repo.putTenantConfig(cfg('flags-a', { medicoachSync: true }));
    await repo.setSyncRefFeature('flags-a', 'syncRefV2Only', true, undefined);
    const refused = await call('PUT', '/platform/tenants/flags-a', OPERATOR, {
      features: { medicoachSync: true, syncRefV2Only: true, syncRefV1Off: true },
    });
    assert.equal(refused.status, 400);
    assert.match(JSON.stringify(await refused.json()), /set-sync-ref-flags/);
    const typo = await call('PUT', '/platform/tenants/flags-a', OPERATOR, {
      features: { medicoachSync: true, syncRefV2Only: 'yes' },
    });
    assert.equal(typo.status, 400);

    const nearMiss = await call('PUT', '/platform/tenants/flags-a', OPERATOR, {
      features: { medicoachSync: true, syncRefV2Only: true, syncrefv1off: true },
    });
    assert.equal(nearMiss.status, 400);
    assert.match(JSON.stringify(await nearMiss.json()), /did you mean syncRefV1Off/);

    const same = await call('PUT', '/platform/tenants/flags-a', OPERATOR, {
      features: { medicoachSync: true, syncRefV2Only: true, scouting: true },
    });
    assert.equal(same.status, 200);
    // A partial save (only one other flag) does not wipe the switch.
    const partial = await call('PUT', '/platform/tenants/flags-a', OPERATOR, {
      features: { scouting: false },
    });
    assert.equal(partial.status, 200);
    assert.deepEqual(await features('flags-a'), { scouting: false, syncRefV2Only: true });
  });

  test('operator POST: a new client cannot be created with a switch', async () => {
    const res = await call('POST', '/platform/tenants', OPERATOR, {
      slug: 'flags-post',
      branding: { name: 'Flags' },
      submissionDeadline: '2027-01-01',
      features: { syncRefV1Off: true },
    });
    assert.equal(res.status, 400);
    assert.equal(await repo.getTenantConfig('flags-post'), null);
  });

  test('isolation: a union admin and an unauthenticated caller cannot reach the operator PUT', async () => {
    const body = { features: { syncRefV1Off: true } };
    assert.equal((await call('PUT', '/platform/tenants/flags-a', ADMIN, body)).status, 403);
    const anon = await app.request('/platform/tenants/flags-a', {
      method: 'PUT',
      headers: { 'x-tenant': 'flags-a', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.ok([401, 403].includes(anon.status), String(anon.status));
    // The tenant's own config route never takes features at all.
    await call('PUT', '/tenant/config', ADMIN, body);
    assert.equal((await features('flags-a')).syncRefV1Off, undefined);
  });
});

describe('scripts/set-sync-ref-flags.ts', () => {
  const run = async (
    argv: string[],
    opts: { env?: Record<string, string>; verify?: (phaseB: boolean) => number } = {},
  ) => {
    const lines: string[] = [];
    const verifies: boolean[] = [];
    const code = await script.runSyncRefFlags(script.parseSyncRefFlagArgs(argv), {
      repo,
      env: { TABLE_NAME: TABLE, ...(opts.env ?? {}) },
      stage: 'test',
      verify: async (phaseB) => {
        verifies.push(phaseB);
        return opts.verify ? opts.verify(phaseB) : 0;
      },
      log: (l) => lines.push(l),
    });
    return { code, out: lines.join('\n'), verifies };
  };
  const APPLY = { APPLY: '1', CONFIRM_TABLE: TABLE };
  const base = ['--stage', 'test', '--tenant', 'flags-s'];
  const on = (flag: string) => [...base, '--flag', flag, '--on', '--by', 'ops@example.test'];
  const off = (flag: string) => [...base, '--flag', flag, '--off', '--by', 'ops@example.test'];

  test('refuses unknown switches and flags', () => {
    assert.throws(
      () => script.parseSyncRefFlagArgs([...base, '--flag', 'syncRefV2only', '--on']),
      /unknown switch/,
    );
    assert.throws(
      () => script.parseSyncRefFlagArgs([...base, '--flag', 'syncRefV2Only']),
      /--on or --off/,
    );
    assert.throws(
      () => script.parseSyncRefFlagArgs([...base, '--status', '--force']),
      /unknown argument/,
    );
  });

  test('a failed gate writes nothing; a dry run writes nothing', async () => {
    await repo.putTenantConfig(cfg('flags-s', { medicoachSync: true }));
    const failed = await run(on('syncRefV2Only'), { env: APPLY, verify: () => 1 });
    assert.equal(failed.code, 1);
    assert.deepEqual(failed.verifies, [false]);
    const dry = await run(on('syncRefV2Only'));
    assert.equal(dry.code, 0);
    assert.match(dry.out, /would switch/);
    assert.equal((await features('flags-s')).syncRefV2Only, undefined);
  });

  test('syncRefV1Off needs syncRefV2Only on and the Phase B gate', async () => {
    const early = await run(on('syncRefV1Off'), { env: APPLY });
    assert.equal(early.code, 1);
    assert.match(early.out, /switch syncRefV2Only on/);
    assert.deepEqual(early.verifies, [], 'no gate is even run');

    assert.equal((await run(on('syncRefV2Only'), { env: APPLY })).code, 0);
    const gated = await run(on('syncRefV1Off'), { env: APPLY, verify: (b) => (b ? 1 : 0) });
    assert.equal(gated.code, 1);
    assert.deepEqual(gated.verifies, [true], 'the --phase-b verify ran');
    assert.equal((await features('flags-s')).syncRefV1Off, undefined);

    const ok = await run(on('syncRefV1Off'), { env: APPLY });
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /read back: features.syncRefV1Off is on/);
    assert.deepEqual(await features('flags-s'), {
      medicoachSync: true,
      syncRefV2Only: true,
      syncRefV1Off: true,
    });
    const feed = await repo.listAuditFeed('flags-s', { limit: 5 });
    const entry = feed.items.find((e) => e.action === script.SYNC_REF_FLAGS_ACTION);
    assert.ok(entry, 'audited in the tenant feed');
    assert.equal(entry.actor?.email, 'ops@example.test');
  });

  test('rollback: v2-only cannot go off under v1-off, and needs the unsafe acknowledgement', async () => {
    const blocked = await run(off('syncRefV2Only'), { env: APPLY });
    assert.equal(blocked.code, 1);
    assert.match(blocked.out, /Roll back Phase B first/);
    const v1 = await run(off('syncRefV1Off'), { env: APPLY });
    assert.equal(v1.code, 0, v1.out);
    assert.match(v1.out, /keep their marks/);
    const noAck = await run(off('syncRefV2Only'), { env: APPLY });
    assert.equal(noAck.code, 1);
    assert.match(noAck.out, /UNSAFE/);
    const ack = await run([...off('syncRefV2Only'), '--i-know-v2-rollback-is-unsafe'], {
      env: APPLY,
    });
    assert.equal(ack.code, 0, ack.out);
    assert.deepEqual(await features('flags-s'), {
      medicoachSync: true,
      syncRefV2Only: false,
      syncRefV1Off: false,
    });
  });

  test('the wrong stage and an unconfirmed table are refused', async () => {
    const lines: string[] = [];
    const code = await script.runSyncRefFlags(script.parseSyncRefFlagArgs(on('syncRefV2Only')), {
      repo,
      env: { TABLE_NAME: TABLE, ...APPLY },
      stage: 'prod',
      verify: async () => 0,
      log: (l) => lines.push(l),
    });
    assert.equal(code, 1);
    const unconfirmed = await run(on('syncRefV2Only'), { env: { APPLY: '1' } });
    assert.equal(unconfirmed.code, 1);
    assert.match(unconfirmed.out, /CONFIRM_TABLE/);
  });
});
