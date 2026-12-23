/**
 * The profile's `displayName` (the name an admin gives in the result-correction dialog, ADR
 * 0027) survives every whole-profile write: each writer spreads the stored profile and
 * overrides only what it changes. Before, they rebuilt the item from a fixed field list and the
 * name silently disappeared on the next invite or grant.
 *
 * Covered: the operator auto-admin on tenant create (addAdminMembership), the admin invite
 * (POST /admin/users), the operator's rep invite (POST /platform/tenants/:slug/reps), the club
 * self-signup (ensureSignupMembership) and grantClubRep. bootstrap-operator's CLI runs the same
 * spread and has no route to drive.
 *
 * In-process dynalite + the real Hono app, LOCAL_AUTH (offline Cognito: an email-derived sub).
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { TenantConfig } from '../src/types.js';
import { dynaliteEnv, startDynalite, stopDynalite } from './dynalite-harness.js';
import { approvePendingSignup } from './signup-approval-helper.js';

const DDB_PORT = 4913; // unique
const TABLE = 'SmartClubDisplayNamePreservedTest';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const T = 'namesunion';
const devAuth = (sub: string, email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub, email, memberships })).toString('base64');
const OPERATOR = devAuth('dn-op-caller', 'caller@platform', [
  { tenantId: '*', role: 'operator', clubIds: [] },
]);
const ADMIN = devAuth('dn-admin-caller', 'office@names.test', [
  { tenantId: T, role: 'admin', clubIds: [] },
]);
/** cognito-users' offline sub for an email. */
const subFor = (email: string) =>
  `local-${createHash('sha1').update(email.trim().toLowerCase()).digest('hex')}`;

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');

const req = (method: string, path: string, auth: string, body?: unknown, tenant?: string) =>
  app.request(path, {
    method,
    headers: {
      'x-dev-auth': auth,
      'content-type': 'application/json',
      ...(tenant ? { 'x-tenant': tenant } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

/** A stored profile in another tenant, with a display name. */
async function profileWithName(sub: string, email: string, displayName: string) {
  await repo.putUser({
    sub,
    email,
    memberships: [{ tenantId: 'elsewhere', role: 'rep', clubIds: ['x'] }],
    onboardingSeen: { fixtures: true },
    lastLoginAt: '2026-11-01T08:00:00.000Z',
  });
  assert.equal(await repo.setUserDisplayName(sub, displayName), true);
}

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  ({ app } = await import('../src/index.js'));
  repo = await import('../src/repo.js');
  await repo.putTenantConfig({
    tenant: T,
    branding: { name: 'Names Union', title: 'Names', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-31',
    knownClubs: [],
    leagues: [],
  } as unknown as TenantConfig);
  await repo.putUser({
    sub: 'dn-admin-caller',
    email: 'office@names.test',
    memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
    onboardingSeen: {},
  });
  await repo.recountAdmins(T);
  const club = await req('POST', `/platform/tenants/${T}/clubs`, OPERATOR, {
    name: 'Alpha CC',
    district: 'KCCD',
  });
  assert.ok(club.status < 300, await club.text());
});

after(async () => {
  await stopDynalite(ddb);
});

describe('displayName survives whole-profile writes', () => {
  test('the operator auto-admin on tenant create keeps an operator’s name', async () => {
    await repo.putUser({
      sub: 'dn-op-1',
      email: 'named-op@platform',
      memberships: [{ tenantId: '*', role: 'operator', clubIds: [] }],
      onboardingSeen: {},
    });
    await repo.setUserDisplayName('dn-op-1', 'Olwethu Operator');
    const res = await req('POST', '/platform/tenants', OPERATOR, {
      slug: 'namesnew',
      branding: { name: 'Names New' },
      submissionDeadline: '2027-06-01',
    });
    assert.equal(res.status, 201, await res.text());
    const u = await repo.getUser('dn-op-1');
    assert.ok(u?.memberships.some((m) => m.tenantId === 'namesnew' && m.role === 'admin'));
    assert.equal(u?.displayName, 'Olwethu Operator');
  });

  test('the admin invite keeps the invitee’s name (and the rest of the profile)', async () => {
    const email = 'thandi@names.test';
    await profileWithName(subFor(email), email, 'Thandi Mokoena');
    const res = await req('POST', '/admin/users', ADMIN, { email, role: 'admin' }, T);
    assert.ok(res.status < 300, await res.text());
    const u = await repo.getUser(subFor(email));
    assert.ok(u?.memberships.some((m) => m.tenantId === T && m.role === 'admin'));
    assert.ok(u?.memberships.some((m) => m.tenantId === 'elsewhere'));
    assert.equal(u?.displayName, 'Thandi Mokoena');
    assert.equal(u?.lastLoginAt, '2026-11-01T08:00:00.000Z');
    assert.deepEqual(u?.onboardingSeen, { fixtures: true });
  });

  test('the operator’s rep invite keeps the invitee’s name', async () => {
    const email = 'sipho@names.test';
    await profileWithName(subFor(email), email, 'Sipho Ndlovu');
    const clubs = await repo.listClubs(T);
    const res = await req('POST', `/platform/tenants/${T}/reps`, OPERATOR, {
      email,
      clubIds: [clubs[0].id],
    });
    assert.ok(res.status < 300, await res.text());
    const u = await repo.getUser(subFor(email));
    assert.ok(u?.memberships.some((m) => m.tenantId === T && m.role === 'rep'));
    assert.equal(u?.displayName, 'Sipho Ndlovu');
  });

  test('the club self-signup keeps the chair’s name', async () => {
    const email = 'chair@names.test';
    await profileWithName(subFor(email), email, 'Chair Person');
    const link = await req('POST', '/admin/club-signup-link', ADMIN, undefined, T);
    const linkText = await link.text();
    assert.equal(link.status, 200, linkText);
    const { clubSignupLink } = JSON.parse(linkText) as { clubSignupLink: { token: string } };
    const res = await app.request(`/club-signup?t=${clubSignupLink.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clubName: 'Beta CC',
        district: 'KCCD',
        repName: 'Chair Person',
        repEmail: email,
        repCell: '083 555 0001',
      }),
    });
    assert.equal(res.status, 202, await res.text());
    // The membership is written when an admin approves the signup.
    await approvePendingSignup(app, T, ADMIN, 'beta-cc');
    const u = await repo.getUser(subFor(email));
    assert.ok(u?.memberships.some((m) => m.tenantId === T));
    assert.equal(u?.displayName, 'Chair Person');
  });

  test('grantClubRep (the seed CLI’s grant) keeps the name', async () => {
    const { grantClubRep } = await import('../src/tenant-admin.js');
    const { CognitoIdentityProviderClient } =
      await import('@aws-sdk/client-cognito-identity-provider');
    const email = 'seeded@names.test';
    await profileWithName(subFor(email), email, 'Seeded Rep');
    const clubs = await repo.listClubs(T);
    await grantClubRep(new CognitoIdentityProviderClient({}), 'test-pool', T, email, [clubs[0].id]);
    const u = await repo.getUser(subFor(email));
    assert.ok(u?.memberships.some((m) => m.tenantId === T && m.role === 'rep'));
    assert.equal(u?.displayName, 'Seeded Rep');
  });
});
