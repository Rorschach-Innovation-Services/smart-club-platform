/**
 * POPIA erasure vs the public signup links (docs/guides/popia-compliance.md): a club or
 * official signup that races a tenant erasure must not leave the person's details behind.
 * Real Hono app on an in-process dynalite. The interleavings are made with a pass-through
 * HTTP proxy in front of dynalite that can run a step just before a chosen write reaches
 * the table, so production code carries no test hooks. Run with tsx --test.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { Server } from 'node:http';
import type { TenantConfig } from '../src/types.js';

// Env must be set BEFORE importing repo/app — repo reads TABLE_NAME at module load.
const DDB_PORT = 4921; // unique: dynalite
const PROXY_PORT = 4922; // unique: the proxy the app talks to
const TABLE = 'SmartClubSignupErasureRaceTest';
process.env.TABLE_NAME = TABLE;
process.env.DYNAMO_ENDPOINT = `http://localhost:${PROXY_PORT}`;
process.env.LOCAL_AUTH = '1';
process.env.STAGE = 'local';
process.env.USER_POOL_ID = 'test-pool';
process.env.AWS_REGION ??= 'localhost';
process.env.UPLOADS_BUCKET = 'test-uploads';
process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';
process.env.AWS_MAX_ATTEMPTS = '1';
process.env.NOTIFY_DRY_RUN = '1';

let ddbServer: Server;
let proxy: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let erasure: typeof import('../src/tenant-erasure.js');

/**
 * One armed interleaving: when a PutItem whose `pk` starts with `pkPrefix` arrives, run
 * `step` (once) and only then forward the put.
 */
let armed: { pkPrefix: string; step: () => Promise<void> } | null = null;

function startProxy(): Promise<Server> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      try {
        const target = String(req.headers['x-amz-target'] ?? '');
        if (armed && target.endsWith('.PutItem')) {
          const pk = (JSON.parse(body.toString()) as { Item?: { pk?: { S?: string } } }).Item?.pk
            ?.S;
          if (pk?.startsWith(armed.pkPrefix)) {
            const { step } = armed;
            armed = null;
            await step();
          }
        }
      } catch (err) {
        res.writeHead(500).end(String(err));
        return;
      }
      const fwd = http.request(
        {
          host: 'localhost',
          port: DDB_PORT,
          method: req.method,
          path: req.url,
          headers: req.headers,
        },
        (up) => {
          res.writeHead(up.statusCode ?? 500, up.headers);
          up.pipe(res);
        },
      );
      fwd.on('error', (err) => res.writeHead(502).end(String(err)));
      fwd.end(body);
    });
  });
  return new Promise((resolve) => server.listen(PROXY_PORT, () => resolve(server)));
}

const devAuth = (email: string, tenant: string) =>
  Buffer.from(
    JSON.stringify({
      sub: `admin-${tenant}`,
      email,
      memberships: [{ tenantId: tenant, role: 'admin', clubIds: [] }],
    }),
  ).toString('base64');

/** Mirrors cognito-users.localSub: the offline sub signup provisioning resolves to. */
const subFor = (email: string) =>
  `local-${createHash('sha1').update(email.trim().toLowerCase()).digest('hex')}`;

async function makeTenant(tenant: string) {
  await repo.putTenantConfig({
    tenant,
    branding: { name: `Union ${tenant}`, title: tenant, logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-31',
    knownClubs: [],
    leagues: [],
    districts: ['North'],
  } as unknown as TenantConfig);
}

async function mintClubLink(tenant: string): Promise<string> {
  const res = await app.request('/admin/club-signup-link', {
    method: 'POST',
    headers: { 'x-tenant': tenant, 'x-dev-auth': devAuth(`admin@${tenant}.test`, tenant) },
  });
  assert.equal(res.status, 200, 'precondition: club link minted');
  return ((await res.json()) as { clubSignupLink: { token: string } }).clubSignupLink.token;
}

async function mintUmpireLink(tenant: string): Promise<string> {
  const res = await app.request('/admin/official-signup-link/umpire', {
    method: 'POST',
    headers: { 'x-tenant': tenant, 'x-dev-auth': devAuth(`admin@${tenant}.test`, tenant) },
  });
  assert.equal(res.status, 200, 'precondition: umpire link minted');
  return new URL(((await res.json()) as { url: string }).url).searchParams.get('t')!;
}

const clubSignup = (token: string, over: Record<string, unknown> = {}) =>
  app.request(`/club-signup?t=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      clubName: 'Late CC',
      district: 'North',
      repName: 'Lee Late',
      repEmail: 'lee@late.test',
      repCell: '083 555 0001',
      ...over,
    }),
  });

const umpireSignup = (token: string) =>
  app.request(`/official-signup?t=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      firstNames: 'Andile',
      surname: 'Ngubane',
      phone: '082 123 4567',
      email: 'andile@example.org',
      consent: true,
    }),
  });

before(async () => {
  const dynalite = (await import('dynalite')).default as (opts?: unknown) => Server;
  ddbServer = dynalite({ createTableMs: 0 });
  await new Promise<void>((resolve) => ddbServer.listen(DDB_PORT, resolve));
  proxy = await startProxy();

  const { DynamoDBClient, CreateTableCommand } = await import('@aws-sdk/client-dynamodb');
  const admin = new DynamoDBClient({
    endpoint: `http://localhost:${DDB_PORT}`,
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

  app = (await import('../src/index.js')).app;
  repo = await import('../src/repo.js');
  erasure = await import('../src/tenant-erasure.js');
});

after(async () => {
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await new Promise<void>((resolve) => ddbServer.close(() => resolve()));
});

describe('erase-tenant run revokes the signup links first', () => {
  test('a club signup made while members are being erased is refused and leaves nothing', async () => {
    const T = 'erase-run';
    await makeTenant(T);
    const token = await mintClubLink(T);
    // One single-tenant member, so the run calls deleteLogin (the fake Cognito delete).
    await repo.putUser({
      sub: 'member-1',
      email: 'member@erase-run.test',
      memberships: [{ tenantId: T, role: 'rep', clubIds: [] }],
      onboardingSeen: {},
    } as never);

    let late: Response | null = null;
    const deletedLogins: string[] = [];
    await erasure.runTenantErasure(T, async (m) => {
      deletedLogins.push(m.email);
      // A rep submits the signup form while the operator's run is under way.
      late = await clubSignup(token);
    });

    assert.deepEqual(deletedLogins, ['member@erase-run.test']);
    assert.ok(late, 'the signup was attempted');
    assert.equal((late as Response).status, 404, 'the link is already dead');
    assert.equal(await repo.getUser(subFor('lee@late.test')), null, 'no USER# record survives');
    assert.equal(await repo.getClub(T, 'late-cc'), null, 'no club survives');
    assert.deepEqual(await repo.listTenantUsers(T), []);
    assert.equal(await repo.getToken(token), null);
  });

  test('revokeSignupLinks is idempotent and leaves the config in place', async () => {
    const T = 'revoke-twice';
    await makeTenant(T);
    const club = await mintClubLink(T);
    const umpire = await mintUmpireLink(T);
    await repo.revokeSignupLinks(T);
    await repo.revokeSignupLinks(T);
    assert.equal(await repo.getToken(club), null);
    assert.equal(await repo.getToken(umpire), null);
    assert.ok(await repo.getTenantConfig(T), 'the config is erased later, not here');
    assert.equal((await clubSignup(club)).status, 404);
  });
});

describe('a signup that resolved its link before the erasure revoked it', () => {
  test('club signup: 410, and its club, USER# record and marker are undone', async () => {
    const T = 'race-club';
    await makeTenant(T);
    const token = await mintClubLink(T);
    // The whole erasure runs between this request's link check and its club write.
    armed = {
      pkPrefix: `TENANT#${T}#CLUB#`,
      step: async () => {
        await erasure.runTenantErasure(T, async () => {});
      },
    };
    const res = await clubSignup(token);
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 410, await res.clone().text());
    assert.match(((await res.json()) as { error: string }).error, /no longer valid/);
    assert.equal(await repo.getClub(T, 'late-cc'), null);
    assert.equal(await repo.getUser(subFor('lee@late.test')), null);
    assert.deepEqual(await repo.listTenantUsers(T), []);
  });

  test("club signup by someone in another union: only this request's membership is undone", async () => {
    const T = 'race-existing';
    await makeTenant(T);
    const token = await mintClubLink(T);
    const email = 'multi@union.test';
    const sub = subFor(email);
    await repo.putUser({
      sub,
      email,
      memberships: [{ tenantId: 'other-union', role: 'rep', clubIds: ['their-club'] }],
      onboardingSeen: {},
    } as never);
    armed = {
      pkPrefix: `TENANT#${T}#CLUB#`,
      step: () => repo.revokeSignupLinks(T),
    };
    const res = await clubSignup(token, { repEmail: email });
    assert.equal(res.status, 410, await res.clone().text());
    assert.equal(await repo.getClub(T, 'late-cc'), null);
    const user = await repo.getUser(sub);
    assert.ok(user, 'their account stays');
    assert.deepEqual(
      user!.memberships.map((m) => [m.tenantId, m.clubIds]),
      [['other-union', ['their-club']]],
    );
    assert.deepEqual(await repo.listTenantUsers(T), []);
    assert.equal((await repo.listTenantUsers('other-union')).length, 1);
  });

  test('official signup: 410, and the pending record it filed is removed', async () => {
    const T = 'race-umpire';
    await makeTenant(T);
    const token = await mintUmpireLink(T);
    armed = {
      pkPrefix: `TENANT#${T}#UMPIRE#`,
      step: () => repo.revokeSignupLinks(T),
    };
    const res = await umpireSignup(token);
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 410, await res.clone().text());
    assert.deepEqual(await repo.listUmpires(T), []);
  });

  test('without a race both signups still succeed', async () => {
    const T = 'no-race';
    await makeTenant(T);
    const res = await clubSignup(await mintClubLink(T), { repEmail: 'calm@club.test' });
    assert.equal(res.status, 201, await res.clone().text());
    assert.ok(await repo.getClub(T, 'late-cc'));
    assert.ok(await repo.getUser(subFor('calm@club.test')));
    const ump = await umpireSignup(await mintUmpireLink(T));
    assert.equal(ump.status, 200, await ump.clone().text());
    assert.equal((await repo.listUmpires(T)).length, 1);
  });
});
