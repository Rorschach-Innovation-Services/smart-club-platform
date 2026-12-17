/**
 * POPIA erasure vs the public signup links (docs/guides/popia-compliance.md): a club or
 * official signup that races a tenant erasure must not leave the person's details behind.
 * Real Hono app on an in-process dynalite. The interleavings are made with a pass-through
 * HTTP proxy in front of dynalite that can run a step just before a chosen request reaches
 * the table, or fail a chosen read, so production code carries no test hooks. Run with
 * tsx --test.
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
 * One armed interleaving: when a request of kind `op` (default PutItem) whose `pk` starts
 * with `pkPrefix` arrives, run `step` (once) and only then forward the request.
 */
let armed: { pkPrefix: string; op?: 'PutItem' | 'GetItem'; step: () => Promise<void> } | null =
  null;

/**
 * One armed read failure: let `skip` GetItems whose `pk` starts with `pkPrefix` through,
 * then answer the next one with a DynamoDB InternalServerError instead of forwarding it.
 */
let failGet: { pkPrefix: string; skip: number } | null = null;

function startProxy(): Promise<Server> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      try {
        const target = String(req.headers['x-amz-target'] ?? '');
        const op = target.slice(target.lastIndexOf('.') + 1);
        const pk = () => {
          const parsed = JSON.parse(body.toString()) as {
            Item?: { pk?: { S?: string } };
            Key?: { pk?: { S?: string } };
          };
          return (parsed.Item ?? parsed.Key)?.pk?.S;
        };
        if (failGet && op === 'GetItem' && pk()?.startsWith(failGet.pkPrefix)) {
          if (failGet.skip > 0) failGet.skip -= 1;
          else {
            failGet = null;
            res.writeHead(500, { 'content-type': 'application/x-amz-json-1.0' }).end(
              JSON.stringify({
                __type: 'com.amazonaws.dynamodb.v20120810#InternalServerError',
                message: 'injected read failure',
              }),
            );
            return;
          }
        }
        if (armed && op === (armed.op ?? 'PutItem') && pk()?.startsWith(armed.pkPrefix)) {
          const { step } = armed;
          armed = null;
          await step();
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

/** The stored audit history of one record, read through the admin audit route. */
async function auditHistory(tenant: string, type: string, id: string) {
  const res = await app.request(`/admin/audit/entity/${type}/${encodeURIComponent(id)}`, {
    headers: { 'x-tenant': tenant, 'x-dev-auth': devAuth(`admin@${tenant}.test`, tenant) },
  });
  assert.equal(res.status, 200, await res.clone().text());
  return ((await res.json()) as { items: Array<{ action: string; outcome: string }> }).items;
}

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

  test('club signup by a rep of another club in the same union: they keep that club', async () => {
    const T = 'race-added';
    await makeTenant(T);
    const token = await mintClubLink(T);
    const email = 'rep@added.test';
    const sub = subFor(email);
    await repo.putUser({
      sub,
      email,
      memberships: [
        { tenantId: T, role: 'rep', clubIds: ['home-club'] },
        { tenantId: 'elsewhere', role: 'rep', clubIds: ['far-club'] },
      ],
      onboardingSeen: {},
    } as never);
    armed = {
      pkPrefix: `TENANT#${T}#CLUB#`,
      step: () => repo.revokeSignupLinks(T),
    };
    const res = await clubSignup(token, { repEmail: email });
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 410, await res.clone().text());
    assert.equal(await repo.getClub(T, 'late-cc'), null);
    const user = await repo.getUser(sub);
    assert.ok(user, 'their account stays');
    assert.deepEqual(
      user!.memberships.map((m) => [m.tenantId, m.role, m.clubIds]).sort(),
      [
        ['elsewhere', 'rep', ['far-club']],
        [T, 'rep', ['home-club']],
      ].sort(),
      'only late-cc is taken off their membership in this union',
    );
    assert.equal((await repo.listTenantUsers(T)).length, 1);
  });

  test('club signup by an admin of the union: their record is not touched', async () => {
    const T = 'race-admin';
    await makeTenant(T);
    const token = await mintClubLink(T);
    const email = 'chief@admin.test';
    const sub = subFor(email);
    await repo.putUser({
      sub,
      email,
      memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
      onboardingSeen: {},
    } as never);
    const before = await repo.getUser(sub);
    armed = {
      pkPrefix: `TENANT#${T}#CLUB#`,
      step: () => repo.revokeSignupLinks(T),
    };
    const res = await clubSignup(token, { repEmail: email });
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 410, await res.clone().text());
    assert.equal(await repo.getClub(T, 'late-cc'), null);
    assert.deepEqual(await repo.getUser(sub), before);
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

describe('a replayed club signup that races the erasure', () => {
  test('the chair resubmits while the union is erased: 410, and no account is left behind', async () => {
    const T = 'race-replay';
    await makeTenant(T);
    const token = await mintClubLink(T);
    const first = await clubSignup(token, { repEmail: 'chair@replay.test' });
    assert.equal(first.status, 201, await first.clone().text());
    const sub = subFor('chair@replay.test');
    // The resubmit has matched the existing club (the replay path); the whole erasure
    // (links, club, the chair's USER# record) runs just before it reads the chair's record.
    armed = {
      pkPrefix: `USER#${sub}`,
      op: 'GetItem',
      step: async () => {
        await erasure.runTenantErasure(T, async () => {});
      },
    };
    const res = await clubSignup(token, { repEmail: 'chair@replay.test' });
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 410, await res.clone().text());
    assert.match(((await res.json()) as { error: string }).error, /no longer valid/);
    assert.equal(await repo.getUser(sub), null, 'the replay does not recreate the account');
    assert.deepEqual(await repo.listTenantUsers(T), []);
    assert.equal(await repo.getClub(T, 'late-cc'), null);
  });

  test('a replay with a live link still answers 200 with the existing club', async () => {
    const T = 'replay-calm';
    await makeTenant(T);
    const token = await mintClubLink(T);
    assert.equal((await clubSignup(token, { repEmail: 'calm@replay.test' })).status, 201);
    const res = await clubSignup(token, { repEmail: 'calm@replay.test' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await res.json(), { clubId: 'late-cc', replayed: true });
    assert.ok(await repo.getUser(subFor('calm@replay.test')));
  });

  test('a replay that changed nothing, its link revoked meanwhile: 410, the record intact', async () => {
    const T = 'replay-revoked-unchanged';
    await makeTenant(T);
    const token = await mintClubLink(T);
    assert.equal((await clubSignup(token, { repEmail: 'same@replay.test' })).status, 201);
    const sub = subFor('same@replay.test');
    const before = await repo.getUser(sub);
    assert.ok(before?.memberships.some((m) => m.tenantId === T && m.clubIds.includes('late-cc')));
    // An admin rotates the link just as the replay reads the chair's record (club on it already).
    armed = { pkPrefix: `USER#${sub}`, op: 'GetItem', step: () => repo.revokeSignupLinks(T) };
    const res = await clubSignup(token, { repEmail: 'same@replay.test' });
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 410, await res.clone().text());
    assert.deepEqual(await repo.getUser(sub), before);
    assert.ok(await repo.getClub(T, 'late-cc'), 'the replay leaves the club alone');
  });

  test('a replay that appended the club, its link revoked meanwhile: only that club comes off', async () => {
    const T = 'replay-revoked-added';
    await makeTenant(T);
    const token = await mintClubLink(T);
    assert.equal((await clubSignup(token, { repEmail: 'two@replay.test' })).status, 201);
    const sub = subFor('two@replay.test');
    // The chair's membership has since lost this club and holds another one of the union's.
    const profile = (await repo.getUser(sub))!;
    const memberships = profile.memberships.map((m) =>
      m.tenantId === T ? { ...m, clubIds: ['other-cc'] } : m,
    );
    await repo.putUser({ ...profile, memberships });
    armed = { pkPrefix: `USER#${sub}`, op: 'GetItem', step: () => repo.revokeSignupLinks(T) };
    const res = await clubSignup(token, { repEmail: 'two@replay.test' });
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 410, await res.clone().text());
    const after = await repo.getUser(sub);
    assert.ok(after, 'the record stays');
    assert.deepEqual(after.memberships, memberships);
  });

  test('a replay whose re-check read fails: 500, the membership kept, no audit row', async () => {
    const T = 'replay-recheck-fails';
    await makeTenant(T);
    const token = await mintClubLink(T);
    assert.equal((await clubSignup(token, { repEmail: 'flaky@replay.test' })).status, 201);
    const sub = subFor('flaky@replay.test');
    // The membership has lost the club, so the replay writes it back before the re-check.
    const profile = (await repo.getUser(sub))!;
    await repo.putUser({
      ...profile,
      memberships: profile.memberships.filter((m) => m.tenantId !== T),
    });
    const trail = await auditHistory(T, 'club', 'late-cc');
    assert.equal(trail.length, 1, 'precondition: the first signup is in the trail');
    // The first TOKEN# read is the link check up front; fail the re-check after the writes.
    failGet = { pkPrefix: `TOKEN#${token}`, skip: 1 };
    const res = await clubSignup(token, { repEmail: 'flaky@replay.test' });
    assert.equal(failGet, null, 'the re-check read was failed');
    assert.equal(res.status, 500, await res.clone().text());
    const after = await repo.getUser(sub);
    assert.ok(
      after?.memberships.some((m) => m.tenantId === T && m.clubIds.includes('late-cc')),
      'the membership the replay wrote is kept',
    );
    assert.deepEqual(await auditHistory(T, 'club', 'late-cc'), trail);
  });
});

describe('the link re-check read fails after the signup wrote its record', () => {
  test('club signup: 500, and the club it wrote is still in the audit trail', async () => {
    const T = 'recheck-club';
    await makeTenant(T);
    const token = await mintClubLink(T);
    // The first TOKEN# read is the link check up front; fail the re-check after the writes.
    failGet = { pkPrefix: `TOKEN#${token}`, skip: 1 };
    const res = await clubSignup(token, { repEmail: 'flaky@recheck.test' });
    assert.equal(failGet, null, 'the re-check read was failed');
    assert.equal(res.status, 500, await res.clone().text());
    assert.ok(await repo.getClub(T, 'late-cc'), 'the club was written');
    const entries = await auditHistory(T, 'club', 'late-cc');
    assert.deepEqual(
      entries.map((e) => [e.action, e.outcome]),
      [['club.signup', 'failed']],
    );
  });

  test('official signup: 500, and the pending record it filed is still in the audit trail', async () => {
    const T = 'recheck-umpire';
    await makeTenant(T);
    const token = await mintUmpireLink(T);
    failGet = { pkPrefix: `TOKEN#${token}`, skip: 1 };
    const res = await umpireSignup(token);
    assert.equal(failGet, null, 'the re-check read was failed');
    assert.equal(res.status, 500, await res.clone().text());
    const [filed] = await repo.listUmpires(T);
    assert.ok(filed, 'the pending umpire was filed');
    const entries = await auditHistory(T, 'umpire', filed.id);
    assert.equal(entries.length, 1, JSON.stringify(entries));
    assert.equal(entries[0].outcome, 'failed');
  });
});
