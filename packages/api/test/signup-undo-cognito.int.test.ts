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
        created.set(username, command.input.UserAttributes ?? []);
        const step = onProvision;
        onProvision = null;
        if (step) await step();
        return { User: { Attributes: [{ Name: 'sub', Value: subOf(username) }] } };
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

const clubSignup = (token: string, repEmail: string) =>
  app.request(`/club-signup?t=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      clubName: 'Late CC',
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
