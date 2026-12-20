/**
 * The Cognito half of undoing a club signup whose link was revoked mid-request
 * (docs/api/signup.md, docs/guides/popia-compliance.md): a login this request created is
 * deleted from the user pool by its username; a login someone already had is left alone.
 * Offline (LOCAL_AUTH=1) every Cognito call is a no-op, so this file runs with LOCAL_AUTH
 * UNSET and a fake user pool in place of the SDK client's send (Cognito is the external
 * service here; DynamoDB is a real in-process dynalite). The fake revokes the link while it
 * "provisions" the account, which is after the route checked the link and before it writes.
 * Real Hono app. Also: the login a signup creates carries no `email_verified` stamp.
 * Run with tsx --test.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { TenantConfig } from '../src/types.js';
import { startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = 4931; // unique
const TABLE = 'SmartClubSignupUndoCognitoTest';
process.env.TABLE_NAME = TABLE;
process.env.DYNAMO_ENDPOINT = `http://localhost:${DDB_PORT}`;
delete process.env.LOCAL_AUTH; // the real Cognito branch, against the fake pool below
process.env.STAGE = 'local';
process.env.USER_POOL_ID = 'test-pool';
process.env.AWS_REGION ??= 'localhost';
process.env.UPLOADS_BUCKET = 'test-uploads';
process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';
process.env.AWS_MAX_ATTEMPTS = '1';
process.env.NOTIFY_DRY_RUN = '1';

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');

/** Usernames the fake pool was asked to delete. */
const deleted: string[] = [];
/** The attributes of each AdminCreateUser, by username. */
const created = new Map<string, Array<{ Name: string; Value: string }>>();
/** Run once, inside the next AdminCreateUser (the route's account provisioning). */
let onProvision: (() => Promise<void>) | null = null;
/** Logins the pool already holds: AdminCreateUser answers UsernameExistsException. */
const existing = new Set<string>();
/** Logins whose `email_verified` is `true` (AdminGetUser). */
const verified = new Set<string>();
/** When set, AdminGetUser fails with this error name (a throttle, an outage). */
let getUserFails: string | null = null;

const subOf = (email: string) => `cog-${email}`;

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  const { CognitoIdentityProviderClient } =
    await import('@aws-sdk/client-cognito-identity-provider');
  // A fake user pool: the API's client calls send(command) on this prototype.
  (CognitoIdentityProviderClient.prototype as unknown as { send: unknown }).send = async (command: {
    constructor: { name: string };
    input: { Username?: string; UserAttributes?: Array<{ Name: string; Value: string }> };
  }) => {
    const username = command.input.Username ?? '';
    switch (command.constructor.name) {
      case 'AdminCreateUserCommand': {
        const step = onProvision;
        onProvision = null;
        if (step) await step();
        if (existing.has(username))
          throw Object.assign(new Error('exists'), { name: 'UsernameExistsException' });
        created.set(username, command.input.UserAttributes ?? []);
        return { User: { Attributes: [{ Name: 'sub', Value: subOf(username) }] } };
      }
      case 'AdminGetUserCommand': {
        if (getUserFails) throw Object.assign(new Error('fake'), { name: getUserFails });
        return {
          UserAttributes: [
            { Name: 'sub', Value: subOf(username) },
            { Name: 'email_verified', Value: verified.has(username) ? 'true' : 'false' },
          ],
        };
      }
      case 'AdminDeleteUserCommand':
        deleted.push(username);
        return {};
      default:
        return {};
    }
  };
  app = (await import('../src/index.js')).app;
  repo = await import('../src/repo.js');
});

after(async () => {
  await stopDynalite(ddb);
});

/** A tenant with a live club signup link (the token row and the config's pointer to it). */
async function makeTenant(tenant: string): Promise<string> {
  const token = `club-link-${tenant}`;
  const createdAt = new Date().toISOString();
  await repo.putTenantConfig({
    tenant,
    branding: { name: `Union ${tenant}`, title: tenant, logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-31',
    knownClubs: [],
    leagues: [],
    districts: ['North'],
    clubSignupLink: { token, createdAt },
  } as unknown as TenantConfig);
  await repo.putSignupToken(token, tenant, createdAt);
  return token;
}

const clubSignup = (token: string, repEmail: string, clubName = 'Late CC') =>
  app.request(`/club-signup?t=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      clubName,
      district: 'North',
      repName: 'Lee Late',
      repEmail,
    }),
  });

describe('undoing a signup whose link was revoked mid-request', () => {
  test('a login this request created is deleted from the user pool by its username', async () => {
    deleted.length = 0;
    const token = await makeTenant('undo-new');
    onProvision = () => repo.deleteToken(token);
    const res = await clubSignup(token, 'New.Rep@Undo.test');
    assert.equal(onProvision, null, 'the link was revoked during provisioning');
    assert.equal(res.status, 410, await res.clone().text());
    assert.equal(await repo.getUser(subOf('new.rep@undo.test')), null);
    assert.deepEqual(deleted, ['new.rep@undo.test']);
  });

  test('someone with a login in another union keeps it', async () => {
    deleted.length = 0;
    const token = await makeTenant('undo-multi');
    const email = 'multi@undo.test';
    await repo.putUser({
      sub: subOf(email),
      email,
      memberships: [{ tenantId: 'other-union', role: 'rep', clubIds: ['their-club'] }],
      onboardingSeen: {},
    } as never);
    onProvision = () => repo.deleteToken(token);
    const res = await clubSignup(token, email);
    assert.equal(res.status, 410, await res.clone().text());
    assert.ok(await repo.getUser(subOf(email)));
    assert.deepEqual(deleted, []);
  });

  test('a signup login is created without an email_verified stamp', async () => {
    const token = await makeTenant('unverified');
    const email = 'proof@later.test';
    const res = await clubSignup(token, email);
    assert.equal(res.status, 202, await res.clone().text());
    const attrs = created.get(email) ?? [];
    assert.deepEqual(
      attrs.map((a) => a.Name),
      ['email'],
      'the address is proven by the first emailed-code sign-in, not stamped here',
    );
    assert.equal(await repo.getUser(subOf(email)), null, 'no membership until approval');
    assert.deepEqual(deleted, []);
  });
});

describe('a signup deletes only a login it created and nobody proved', () => {
  const reset = () => {
    deleted.length = 0;
    existing.clear();
    verified.clear();
    getUserFails = null;
  };

  test('an address that already had a login: recorded as not created, never deleted', async () => {
    reset();
    const email = 'victim@elsewhere.test';
    existing.add(email);
    const token = await makeTenant('keep-existing');
    const filed = await clubSignup(token, email);
    assert.equal(filed.status, 202, await filed.clone().text());
    assert.equal((await repo.getPendingSignup('keep-existing', 'late-cc'))?.createdBySignup, false);

    const token2 = await makeTenant('keep-existing-2');
    onProvision = () => repo.deleteToken(token2);
    assert.equal((await clubSignup(token2, email)).status, 410);
    assert.deepEqual(deleted, [], 'a login the signup did not create survives the undo');
  });

  test('a created login that someone has since proved is kept', async () => {
    reset();
    const email = 'proved@since.test';
    const token = await makeTenant('keep-verified');
    onProvision = async () => {
      await repo.deleteToken(token);
      verified.add(email);
    };
    assert.equal((await clubSignup(token, email)).status, 410);
    assert.deepEqual(deleted, []);
  });

  test('a created login is kept when Cognito cannot say whether it was proved', async () => {
    reset();
    const email = 'unsure@outage.test';
    const token = await makeTenant('keep-unsure');
    onProvision = async () => {
      await repo.deleteToken(token);
      getUserFails = 'TooManyRequestsException';
    };
    assert.equal((await clubSignup(token, email)).status, 410);
    assert.deepEqual(deleted, [], 'an ambiguous read fails safe');
  });

  test('an expired signup is swept by the next signup and its unproven created login deleted', async () => {
    reset();
    const token = await makeTenant('sweep-cognito');
    const old = new Date(Date.now() - 73 * 3600 * 1000).toISOString();
    const plant = (email: string, clubId: string, createdBySignup?: boolean) =>
      repo.createPendingSignup({
        tenant: 'sweep-cognito',
        clubId,
        status: 'pending',
        sub: subOf(email),
        clubName: clubId,
        district: 'North',
        repName: 'Old Rep',
        repEmail: email,
        submittedAt: old,
        ...(createdBySignup === undefined ? {} : { createdBySignup }),
      });
    await plant('junk@sweep.test', 'junk-cc', true);
    await plant('provedlater@sweep.test', 'proved-cc', true);
    await plant('legacy@sweep.test', 'legacy-cc');
    verified.add('provedlater@sweep.test');

    const res = await clubSignup(token, 'fresh@sweep.test', 'Fresh CC');
    assert.equal(res.status, 202, await res.clone().text());
    for (const id of ['junk-cc', 'proved-cc', 'legacy-cc'])
      assert.equal(await repo.getPendingSignup('sweep-cognito', id), null, `${id} swept`);
    assert.deepEqual(deleted, ['junk@sweep.test'], 'only the unproven created login goes');
  });
});
