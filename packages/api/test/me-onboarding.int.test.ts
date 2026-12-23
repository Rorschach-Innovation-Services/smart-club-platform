/**
 * `PATCH /me` (walkthrough "seen" flags) through the REAL Hono app on an in-process dynalite:
 *
 *  - it updates only `onboardingSeen` on an EXISTING profile, merging keys; memberships, cell,
 *    name and the tenant markers are left exactly as stored;
 *  - it never recreates a deleted (removed / erased) profile from the token's claims: a stale
 *    token after removal gets 404 `profile-missing`, and the user stays off every union's list;
 *  - the body is validated (an object of booleans, bounded), 400 `onboarding-invalid` otherwise;
 *  - LOCAL DEV ONLY: `ensureDevProfile` gives a dev "login as" identity its profile, the way an
 *    invite does in the cloud, so the walkthrough flags still persist offline.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { TenantConfig, UserProfile } from '../src/types.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubMeOnboardingTest';
const TENANT = 'dolphins';
dynaliteEnv(DDB_PORT, TABLE);

const identity = (sub: string, tenant = TENANT) => ({
  sub,
  email: `${sub}@example.com`,
  memberships: [{ tenantId: tenant, role: 'admin', clubIds: [] }],
});
const devAuth = (sub: string, tenant = TENANT) =>
  Buffer.from(JSON.stringify(identity(sub, tenant))).toString('base64');

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');

const call = (method: string, path: string, auth: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { 'x-tenant': TENANT, 'x-dev-auth': auth, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function json<T>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  const text = await r.text();
  assert.equal(r.status, status, text);
  return JSON.parse(text) as T;
}

const profile = (sub: string, over: Partial<UserProfile> = {}): UserProfile => ({
  sub,
  email: `${sub}@example.com`,
  memberships: [{ tenantId: TENANT, role: 'admin', clubIds: [] }],
  onboardingSeen: {},
  ...over,
});

const listed = async (sub: string) =>
  (await repo.listTenantUsers(TENANT)).some((u) => u.sub === sub);

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
  ({ app } = await import('../src/index.js'));
  await repo.putTenantConfig({
    tenant: TENANT,
    branding: { name: 'KZN Coastal', title: 'KZN Coastal', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    leagues: [],
  } as unknown as TenantConfig);
});

after(async () => {
  await stopDynalite(ddb);
});

describe('PATCH /me', () => {
  test('merges onboardingSeen into an existing profile and touches nothing else', async () => {
    const stored = profile('u-merge', {
      cell: '+27821234567',
      name: 'Alex Example',
      onboardingSeen: { home: true },
      // Stored memberships differ from the token's: the stored ones are the truth.
      memberships: [{ tenantId: TENANT, role: 'rep', clubIds: ['c1'] }],
    });
    await repo.putUser(stored);
    const res = await json<UserProfile>(
      call('PATCH', '/me', devAuth('u-merge'), { onboardingSeen: { c1: true } }),
    );
    assert.deepEqual(res.onboardingSeen, { home: true, c1: true });
    const after = await repo.getUser('u-merge');
    assert.deepEqual(after?.onboardingSeen, { home: true, c1: true });
    assert.equal(after?.cell, '+27821234567');
    assert.equal(after?.name, 'Alex Example');
    assert.deepEqual(after?.memberships, stored.memberships);
    // false is kept (the SPA can un-see a walkthrough).
    const off = await json<UserProfile>(
      call('PATCH', '/me', devAuth('u-merge'), { onboardingSeen: { home: false } }),
    );
    assert.deepEqual(off.onboardingSeen, { home: false, c1: true });
  });

  test('an empty patch changes nothing and returns the profile', async () => {
    await repo.putUser(profile('u-empty', { onboardingSeen: { a: true } }));
    const res = await json<UserProfile>(call('PATCH', '/me', devAuth('u-empty'), {}));
    assert.deepEqual(res.onboardingSeen, { a: true });
  });

  test('never recreates a deleted profile from a stale token', async () => {
    await repo.putUser(profile('u-gone'));
    assert.equal(await listed('u-gone'), true);
    await repo.deleteUser('u-gone'); // removed from the union (or erased)
    const res = await json<{ code: string }>(
      call('PATCH', '/me', devAuth('u-gone'), { onboardingSeen: { a: true } }),
      404,
    );
    assert.equal(res.code, 'profile-missing');
    assert.equal(await repo.getUser('u-gone'), null);
    assert.equal(await listed('u-gone'), false);
  });

  test('a user who never had a profile gets 404 too, and nothing is written', async () => {
    await json(call('PATCH', '/me', devAuth('u-never'), { onboardingSeen: { a: true } }), 404);
    assert.equal(await repo.getUser('u-never'), null);
    assert.equal(await listed('u-never'), false);
  });

  test('rejects a malformed body with 400 onboarding-invalid', async () => {
    await repo.putUser(profile('u-bad'));
    const auth = devAuth('u-bad');
    const bad: unknown[] = [
      { onboardingSeen: 'yes' },
      { onboardingSeen: ['a'] },
      { onboardingSeen: null },
      { onboardingSeen: { a: 'true' } },
      { onboardingSeen: { ['k'.repeat(201)]: true } },
      {
        onboardingSeen: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`k${i}`, true])),
      },
    ];
    for (const body of bad) {
      const res = await json<{ code: string }>(call('PATCH', '/me', auth, body), 400);
      assert.equal(res.code, 'onboarding-invalid', JSON.stringify(body).slice(0, 80));
    }
    const notJson = await app.request('/me', {
      method: 'PATCH',
      headers: { 'x-tenant': TENANT, 'x-dev-auth': auth, 'content-type': 'application/json' },
      body: '{',
    });
    assert.equal(notJson.status, 400);
    assert.deepEqual((await repo.getUser('u-bad'))?.onboardingSeen, {});
  });

  test('a stored profile with no onboardingSeen map still merges', async () => {
    const bare = profile('u-bare') as Partial<UserProfile>;
    delete bare.onboardingSeen;
    await repo.putUser(bare as UserProfile);
    const res = await json<UserProfile>(
      call('PATCH', '/me', devAuth('u-bare'), { onboardingSeen: { x: true } }),
    );
    assert.deepEqual(res.onboardingSeen, { x: true });
  });
});

describe('ensureDevProfile (local dev only)', () => {
  const req = (path: string, sub?: string) =>
    new Request(`http://localhost${path}`, {
      headers: sub ? { 'x-dev-auth': devAuth(sub) } : {},
    });

  test('creates the dev identity’s profile on a /me request, once', async () => {
    const { ensureDevProfile } = await import('../src/local/dev-profile.js');
    await ensureDevProfile(req('/me', 'dev-admin'));
    const created = await repo.getUser('dev-admin');
    assert.deepEqual(created?.memberships, identity('dev-admin').memberships);
    assert.equal(created?.email, 'dev-admin@example.com');
    assert.equal(await listed('dev-admin'), true);
    // Then PATCH /me works offline, as it did before the fix.
    const res = await json<UserProfile>(
      call('PATCH', '/me', devAuth('dev-admin'), { onboardingSeen: { c1: true } }),
    );
    assert.deepEqual(res.onboardingSeen, { c1: true });
    // A second call keeps what is stored (no overwrite of the flags or a set name).
    await repo.setUserName('dev-admin', 'Dev Admin');
    await ensureDevProfile(req('/me/name', 'dev-admin'));
    const again = await repo.getUser('dev-admin');
    assert.deepEqual(again?.onboardingSeen, { c1: true });
    assert.equal(again?.name, 'Dev Admin');
  });

  test('ignores other paths, a missing header and a malformed one', async () => {
    const { ensureDevProfile } = await import('../src/local/dev-profile.js');
    await ensureDevProfile(req('/venues', 'dev-other'));
    await ensureDevProfile(req('/me'));
    await ensureDevProfile(
      new Request('http://localhost/me', { headers: { 'x-dev-auth': 'not-base64-json' } }),
    );
    assert.equal(await repo.getUser('dev-other'), null);
  });
});
