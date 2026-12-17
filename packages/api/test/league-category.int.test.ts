/**
 * `League.category` ('men' | 'women' | 'mixed'; results posts) is operator-set, like `points`:
 *
 *  - the operator PUT validates it (400 for anything else), keeps the stored value when a league
 *    is sent without it, and clears it with null;
 *  - a tenant-admin leagues save (rename, reorder) keeps the stored category and can't set one.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { TenantConfig } from '../src/types.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubLeagueCategoryTest';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const T = 'dolphins';
const devAuth = (email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub: email, email, memberships })).toString('base64');
const ADMIN = devAuth('admin@test', [{ tenantId: T, role: 'admin', clubIds: [] }]);
const OPERATOR = devAuth('operator@platform', [{ tenantId: '*', role: 'operator', clubIds: [] }]);

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');

const call = (method: string, path: string, body: unknown, auth: string) =>
  app.request(path, {
    method,
    headers: { 'x-tenant': T, 'x-dev-auth': auth, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const league = (over: Record<string, unknown> = {}) => ({
  key: 'premier-women',
  label: 'Premier Women',
  district: 'D',
  ...over,
});
const stored = async () => (await repo.getTenantConfig(T))!.leagues![0];

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
  ({ app } = await import('../src/index.js'));
  await repo.putTenantConfig({
    tenant: T,
    branding: { name: 'KZN Coastal', title: 'KZN Coastal', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    districts: [{ key: 'D', label: 'District' }],
    leagues: [league()],
  } as unknown as TenantConfig);
});

after(async () => {
  await stopDynalite(ddb);
});

describe('league category', () => {
  test('the operator sets, validates, keeps and clears it', async () => {
    const opPut = (leagues: unknown) =>
      call('PUT', `/platform/tenants/${T}`, { leagues }, OPERATOR);
    for (const category of ['Women', 'boys', '', 1, true, { v: 'men' }]) {
      const r = await opPut([league({ category })]);
      const text = await r.text();
      assert.equal(r.status, 400, `${JSON.stringify(category)}: ${text}`);
      assert.match(text, /must be \\"men\\", \\"women\\" or \\"mixed\\"/);
    }
    for (const category of ['men', 'mixed', 'women']) {
      const r = await opPut([league({ category })]);
      assert.equal(r.status, 200, await r.text());
      assert.equal((await stored()).category, category);
    }
    // Absent keeps what is stored (an older portal tab).
    assert.equal((await opPut([league()])).status, 200);
    assert.equal((await stored()).category, 'women');
    // null clears it.
    assert.equal((await opPut([league({ category: null })])).status, 200);
    assert.equal((await stored()).category, undefined);
  });

  test('a tenant-admin leagues save keeps the stored category and cannot set one', async () => {
    assert.equal(
      (
        await call(
          'PUT',
          `/platform/tenants/${T}`,
          { leagues: [league({ category: 'women' })] },
          OPERATOR,
        )
      ).status,
      200,
    );
    const r = await call(
      'PUT',
      '/tenant/config',
      { leagues: [league({ label: 'Premier League Women', category: 'men' })] },
      ADMIN,
    );
    assert.equal(r.status, 200, await r.clone().text());
    const l = await stored();
    assert.equal(l.label, 'Premier League Women');
    assert.equal(l.category, 'women', 'renamed, category untouched (and not forged)');
    // A bad value is still a 400 on the tenant-admin save (same shape guard).
    const bad = await call(
      'PUT',
      '/tenant/config',
      { leagues: [league({ category: 'x' })] },
      ADMIN,
    );
    assert.equal(bad.status, 400);
  });
});
