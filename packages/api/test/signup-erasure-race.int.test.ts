/**
 * POPIA erasure vs the public signup links (docs/guides/popia-compliance.md): a club or
 * official signup that races a tenant erasure must not leave the person's details behind.
 * A club signup files a pending row (docs/api/signup.md), so that row and its login pointer
 * are what must not survive.
 * Real Hono app on an in-process dynalite. The interleavings are made with a pass-through
 * HTTP proxy in front of dynalite that can run a step just before a chosen request reaches
 * the table, or fail a chosen read, so production code carries no test hooks. Run with
 * tsx --test.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
// Erasure deletes uploads strictly (a failure stops it), so give it a real store: the
// dev:local on-disk twin, in a throwaway dir.
process.env.LOCAL_UPLOADS_DIR = mkdtempSync(path.join(os.tmpdir(), 'sc-erasure-race-'));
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
let armed: {
  pkPrefix: string;
  op?: 'PutItem' | 'GetItem';
  /** Extra test on the parsed request (e.g. only the strongly consistent fence read). */
  match?: (req: Record<string, unknown>) => boolean;
  /** Let this many matching requests through first. */
  skip?: number;
  step: () => Promise<void>;
} | null = null;

/**
 * One armed read failure: let `skip` GetItems whose `pk` starts with `pkPrefix` through,
 * then answer the next one with a DynamoDB InternalServerError instead of forwarding it.
 */
let failGet: {
  pkPrefix: string;
  skip: number;
  op?: 'GetItem' | 'PutItem' | 'UpdateItem' | 'DeleteItem' | 'BatchWriteItem';
} | null = null;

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
            RequestItems?: Record<
              string,
              Array<{ DeleteRequest?: { Key?: { pk?: { S?: string } } } }>
            >;
          };
          // A BatchWriteItem: the first delete's pk (the erasure's tiers are one batch each here).
          const batch = parsed.RequestItems && Object.values(parsed.RequestItems)[0]?.[0];
          return (parsed.Item ?? parsed.Key ?? batch?.DeleteRequest?.Key)?.pk?.S;
        };
        if (failGet && op === (failGet.op ?? 'GetItem') && pk()?.startsWith(failGet.pkPrefix)) {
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
        if (
          armed &&
          op === (armed.op ?? 'PutItem') &&
          pk()?.startsWith(armed.pkPrefix) &&
          (!armed.match || armed.match(JSON.parse(body.toString())))
        ) {
          if (armed.skip) armed.skip -= 1;
          else {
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

const noDrain = async () => {};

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

/** Nothing of a club signup is left: no pending row, no login pointer, no club, no USER#. */
async function assertNoSignupLeft(T: string, email: string) {
  const sub = subFor(email);
  assert.equal(await repo.getPendingSignup(T, 'late-cc'), null, 'no pending row survives');
  assert.deepEqual(await repo.listSignupPointers(sub), [], 'no login pointer survives');
  assert.equal(await repo.getClub(T, 'late-cc'), null, 'no club survives');
}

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
    await erasure.runTenantErasure(
      T,
      async (m) => {
        deletedLogins.push(m.email);
        // A rep submits the signup form while the operator's run is under way.
        late = await clubSignup(token);
      },
      { drain: noDrain, waitUntil: noDrain },
    );

    assert.deepEqual(deletedLogins, ['member@erase-run.test']);
    assert.ok(late, 'the signup was attempted');
    assert.equal((late as Response).status, 404, 'the link is already dead');
    assert.equal(await repo.getUser(subFor('lee@late.test')), null, 'no USER# record survives');
    await assertNoSignupLeft(T, 'lee@late.test');
    assert.deepEqual(await repo.listTenantUsers(T), []);
    assert.equal(await repo.getToken(token), null);
  });

  test('a pending signup is erased with the union, and its login with it', async () => {
    const T = 'erase-pending';
    await makeTenant(T);
    const token = await mintClubLink(T);
    assert.equal((await clubSignup(token)).status, 202);
    assert.equal((await repo.listSignupPointers(subFor('lee@late.test'))).length, 1);
    const deletedLogins: string[] = [];
    await erasure.runTenantErasure(
      T,
      async (m) => {
        deletedLogins.push(m.email);
      },
      { loginProven: async () => false, drain: noDrain, waitUntil: noDrain },
    );
    assert.deepEqual(deletedLogins, ['lee@late.test'], 'the pending rep login is removed');
    await assertNoSignupLeft(T, 'lee@late.test');
  });

  test('erasure keeps a pending rep login that was proved, or that the signup did not create', async () => {
    const T = 'erase-pending-keep';
    await makeTenant(T);
    const plant = (email: string, clubId: string, createdBySignup?: boolean) =>
      repo.createPendingSignup({
        tenant: T,
        clubId,
        status: 'pending',
        sub: subFor(email),
        clubName: clubId,
        district: 'North',
        repName: 'Rep',
        repEmail: email,
        submittedAt: new Date().toISOString(),
        ...(createdBySignup === undefined ? {} : { createdBySignup }),
      });
    await plant('proved@keep.test', 'proved-cc', true);
    await plant('notmine@keep.test', 'notmine-cc', false);
    await plant('legacy@keep.test', 'legacy-cc');
    await plant('gone@keep.test', 'gone-cc', true);
    const asked: string[] = [];
    const deletedLogins: string[] = [];
    await erasure.runTenantErasure(
      T,
      async (m) => {
        deletedLogins.push(m.email);
      },
      {
        loginProven: async (email) => {
          asked.push(email);
          return email === 'proved@keep.test';
        },
        drain: noDrain,
        waitUntil: noDrain,
      },
    );
    assert.deepEqual(deletedLogins, ['gone@keep.test'], 'only the unproven created login goes');
    assert.deepEqual(asked.sort(), ['gone@keep.test', 'proved@keep.test']);
    for (const email of [
      'proved@keep.test',
      'notmine@keep.test',
      'legacy@keep.test',
      'gone@keep.test',
    ])
      await assertNoSignupLeft(T, email);
  });

  test('without a proof check, erasure deletes no pending rep login', async () => {
    const T = 'erase-pending-nocheck';
    await makeTenant(T);
    const token = await mintClubLink(T);
    assert.equal((await clubSignup(token)).status, 202);
    const deletedLogins: string[] = [];
    await erasure.runTenantErasure(
      T,
      async (m) => {
        deletedLogins.push(m.email);
      },
      { drain: noDrain, waitUntil: noDrain },
    );
    assert.deepEqual(deletedLogins, [], 'fails safe: a login is kept when nobody can check it');
    await assertNoSignupLeft(T, 'lee@late.test');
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
  test('club signup: 410, and its pending row and login pointer are undone', async () => {
    const T = 'race-club';
    await makeTenant(T);
    const token = await mintClubLink(T);
    // The whole erasure runs between this request's link check and its pending-row write.
    armed = {
      pkPrefix: `TENANT#${T}#SIGNUP`,
      step: async () => {
        await erasure.runTenantErasure(T, async () => {}, { drain: noDrain, waitUntil: noDrain });
      },
    };
    const res = await clubSignup(token);
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 410, await res.clone().text());
    assert.match(((await res.json()) as { error: string }).error, /no longer valid/);
    await assertNoSignupLeft(T, 'lee@late.test');
    assert.equal(await repo.getUser(subFor('lee@late.test')), null);
    assert.deepEqual(await repo.listTenantUsers(T), []);
  });

  test('club signup by someone with an account: 410, and their record is not touched', async () => {
    const T = 'race-existing';
    await makeTenant(T);
    const token = await mintClubLink(T);
    const email = 'multi@union.test';
    const sub = subFor(email);
    await repo.putUser({
      sub,
      email,
      memberships: [
        { tenantId: 'other-union', role: 'rep', clubIds: ['their-club'] },
        { tenantId: T, role: 'rep', clubIds: ['home-club'] },
      ],
      onboardingSeen: {},
    } as never);
    const before = await repo.getUser(sub);
    armed = {
      pkPrefix: `TENANT#${T}#SIGNUP`,
      step: () => repo.revokeSignupLinks(T),
    };
    const res = await clubSignup(token, { repEmail: email });
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 410, await res.clone().text());
    await assertNoSignupLeft(T, email);
    assert.deepEqual(await repo.getUser(sub), before, 'a signup never writes the USER# record');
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
    assert.equal(res.status, 202, await res.clone().text());
    assert.equal((await repo.getPendingSignup(T, 'late-cc'))?.status, 'pending');
    assert.equal(await repo.getClub(T, 'late-cc'), null, 'the club waits for approval');
    const ump = await umpireSignup(await mintUmpireLink(T));
    assert.equal(ump.status, 200, await ump.clone().text());
    assert.equal((await repo.listUmpires(T)).length, 1);
  });
});

describe('a replayed club signup', () => {
  test('a replay with a live link answers 200 and writes nothing', async () => {
    const T = 'replay-calm';
    await makeTenant(T);
    const token = await mintClubLink(T);
    assert.equal((await clubSignup(token, { repEmail: 'calm@replay.test' })).status, 202);
    const before = await repo.getPendingSignup(T, 'late-cc');
    const res = await clubSignup(token, { repEmail: 'calm@replay.test' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await res.json(), { clubId: 'late-cc', replayed: true, status: 'pending' });
    assert.deepEqual(await repo.getPendingSignup(T, 'late-cc'), before);
    assert.equal(await repo.getUser(subFor('calm@replay.test')), null);
  });
});

describe('the link re-check read fails after the signup wrote its record', () => {
  test('club signup: 500, and the signup it filed is still in the audit trail', async () => {
    const T = 'recheck-club';
    await makeTenant(T);
    const token = await mintClubLink(T);
    // The first TOKEN# read is the link check up front; fail the re-check after the writes.
    failGet = { pkPrefix: `TOKEN#${token}`, skip: 1 };
    const res = await clubSignup(token, { repEmail: 'flaky@recheck.test' });
    assert.equal(failGet, null, 'the re-check read was failed');
    assert.equal(res.status, 500, await res.clone().text());
    assert.equal((await repo.getPendingSignup(T, 'late-cc'))?.status, 'pending', 'it was filed');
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

/** A pending club signup filed straight into the table (proven unless `emailProvenAt: null`). */
function pendingSignup(
  tenant: string,
  clubId: string,
  email: string,
  over: { submittedAt?: string; emailProvenAt?: string | null } = {},
) {
  const submittedAt = over.submittedAt ?? new Date().toISOString();
  const proven = over.emailProvenAt === undefined ? submittedAt : over.emailProvenAt;
  return repo.createPendingSignup({
    tenant,
    clubId,
    status: 'pending',
    sub: subFor(email),
    clubName: clubId.replace(/-/g, ' '),
    district: 'North',
    repName: 'Rep',
    repEmail: email,
    submittedAt,
    ...(proven ? { emailProvenAt: proven } : {}),
  });
}

const decide = (tenant: string, clubId: string, action: 'approve' | 'reject') =>
  app.request(`/admin/club-signups/${clubId}/${action}`, {
    method: 'POST',
    headers: { 'x-tenant': tenant, 'x-dev-auth': devAuth(`admin@${tenant}.test`, tenant) },
  });

/** The approve route's strongly consistent read of the tenant's erasure fence item. */
const isFenceRead = (req: Record<string, unknown>) =>
  req.ConsistentRead === true &&
  String((req.Key as { pk?: { S?: string } } | undefined)?.pk?.S ?? '').endsWith('#ERASING');

describe('signup decisions under races', () => {
  test('a stale approve never lands on a submission filed after a reject', async () => {
    const T = 'race-identity';
    await makeTenant(T);
    await pendingSignup(T, 'twice-cc', 'first@race.test', {
      submittedAt: '2026-12-20T10:00:00.000Z',
    });
    // Between the approve's checks and its claim: the signup is rejected and filed again.
    armed = {
      pkPrefix: `TENANT#${T}`,
      op: 'GetItem',
      match: isFenceRead,
      // The first fence read is the tenant-write middleware's (auth.ts refuseWriteWhileErasing);
      // the second is the approve's own check, just before its claim.
      skip: 1,
      step: async () => {
        assert.equal((await decide(T, 'twice-cc', 'reject')).status, 200);
        await pendingSignup(T, 'twice-cc', 'second@race.test', {
          submittedAt: '2026-12-20T11:00:00.000Z',
          emailProvenAt: null,
        });
      },
    };
    const res = await decide(T, 'twice-cc', 'approve');
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 409, await res.clone().text());
    assert.equal(((await res.json()) as { code: string }).code, 'signup_changed');
    const row = await repo.getPendingSignup(T, 'twice-cc');
    assert.equal(row?.status, 'pending', 'the new submission waits for its own decision');
    assert.equal(row?.sub, subFor('second@race.test'));
    assert.equal(await repo.getClub(T, 'twice-cc'), null, 'no club was written');
    assert.equal(await repo.getUser(subFor('second@race.test')), null);
  });

  test('a stale reject never rejects a submission filed since', async () => {
    const T = 'race-identity-reject';
    await makeTenant(T);
    await pendingSignup(T, 'again-cc', 'first@race.test', {
      submittedAt: '2026-12-20T10:00:00.000Z',
    });
    // The reject read the first submission; the claim meets a second one filed meanwhile.
    const first = await repo.getPendingSignup(T, 'again-cc');
    assert.equal((await decide(T, 'again-cc', 'reject')).status, 200);
    await pendingSignup(T, 'again-cc', 'second@race.test', {
      submittedAt: '2026-12-20T11:00:00.000Z',
    });
    assert.equal(
      await repo.claimPendingSignup(T, 'again-cc', 'rejected', 'a', new Date().toISOString(), {
        sub: first!.sub,
        submittedAt: first!.submittedAt,
      }),
      false,
      'a claim for the first submission does not land on the second',
    );
    assert.equal((await repo.getPendingSignup(T, 'again-cc'))?.status, 'pending');
  });

  test('approve refuses a tenant being erased, before it claims anything', async () => {
    const T = 'fence-before';
    await makeTenant(T);
    await pendingSignup(T, 'fenced-cc', 'rep@fence.test');
    await repo.markTenantErasing(T, new Date().toISOString());
    const res = await decide(T, 'fenced-cc', 'approve');
    assert.equal(res.status, 409, await res.clone().text());
    assert.equal(((await res.json()) as { code: string }).code, 'tenant_erasing');
    assert.equal((await repo.getPendingSignup(T, 'fenced-cc'))?.status, 'pending');
    assert.equal(await repo.getClub(T, 'fenced-cc'), null);
  });

  test('a fence raised after the claim still stops the club and membership writes', async () => {
    const T = 'fence-after';
    await makeTenant(T);
    await pendingSignup(T, 'late-fence-cc', 'rep@fence.test');
    // Fence reads: the write middleware's, the approve's check, then the one just before the
    // writes (the third).
    armed = {
      pkPrefix: `TENANT#${T}`,
      op: 'GetItem',
      match: isFenceRead,
      skip: 2,
      step: async () => {
        await repo.markTenantErasing(T, new Date().toISOString());
      },
    };
    const res = await decide(T, 'late-fence-cc', 'approve');
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 409, await res.clone().text());
    assert.equal(await repo.getClub(T, 'late-fence-cc'), null, 'no club');
    assert.equal(await repo.getUser(subFor('rep@fence.test')), null, 'no membership');
  });

  test('a tenant with no CONFIG row takes no approval', async () => {
    assert.equal(await repo.tenantAcceptsApprovals('no-such-tenant'), false);
  });

  test('the erase run fences the tenant before it waits and lists anything', async () => {
    const T = 'fence-run';
    await makeTenant(T);
    assert.equal(await repo.tenantAcceptsApprovals(T), true);
    let fencedDuringDrain: boolean | null = null;
    await erasure.runTenantErasure(T, async () => {}, {
      waitUntil: noDrain,
      drain: async () => {
        fencedDuringDrain = !(await repo.tenantAcceptsApprovals(T));
      },
    });
    assert.equal(fencedDuringDrain, true);
    assert.ok(erasure.ERASURE_FENCE_DRAIN_MS > 30_000, 'longer than the API Lambda timeout');
  });

  test('two approvals for one rep at once keep both clubs', async () => {
    const T = 'two-clubs';
    await makeTenant(T);
    const email = 'busy@two.test';
    await pendingSignup(T, 'east-cc', email);
    await pendingSignup(T, 'west-cc', email);
    // The second approval runs whole between the first's profile read and its write.
    armed = {
      pkPrefix: `USER#${subFor(email)}`,
      step: async () => {
        assert.equal((await decide(T, 'west-cc', 'approve')).status, 200);
      },
    };
    const res = await decide(T, 'east-cc', 'approve');
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 200, await res.clone().text());
    const m = (await repo.getUser(subFor(email)))?.memberships.find((x) => x.tenantId === T);
    assert.deepEqual([...(m?.clubIds ?? [])].sort(), ['east-cc', 'west-cc']);
  });

  test('a reject cut short after its claim is finished by the next reject', async () => {
    const T = 'reject-resume';
    await makeTenant(T);
    const email = 'cut@short.test';
    await pendingSignup(T, 'cut-cc', email);
    // UpdateItem 1 is the claim; fail UpdateItem 2, the row close.
    failGet = { op: 'UpdateItem', pkPrefix: `TENANT#${T}#SIGNUP`, skip: 1 };
    const first = await decide(T, 'cut-cc', 'reject');
    assert.equal(failGet, null, 'the close was failed');
    assert.equal(first.status, 500, await first.clone().text());
    const half = await repo.getPendingSignup(T, 'cut-cc');
    assert.equal(half?.status, 'rejected');
    assert.equal(half?.sub, subFor(email), 'the row still names the login');

    const second = await decide(T, 'cut-cc', 'reject');
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(((await second.json()) as { replayed?: boolean }).replayed, undefined);
    const closed = await repo.getPendingSignup(T, 'cut-cc');
    assert.equal(closed?.sub, undefined, 'closed: login removed');
    assert.equal(closed?.repEmail, undefined, 'closed: contact details removed');
    assert.deepEqual(await repo.listSignupPointers(subFor(email)), []);

    const third = await decide(T, 'cut-cc', 'reject');
    assert.equal(((await third.json()) as { replayed?: boolean }).replayed, true);
  });

  test('a signup row that cannot be written takes its pointer back', async () => {
    const T = 'row-write-fails';
    await makeTenant(T);
    const token = await mintClubLink(T);
    failGet = { op: 'PutItem', pkPrefix: `TENANT#${T}#SIGNUP`, skip: 0 };
    const res = await clubSignup(token, { repEmail: 'nowrite@fail.test' });
    assert.equal(failGet, null, 'the row write was failed');
    assert.equal(res.status, 500, await res.clone().text());
    assert.equal(await repo.getPendingSignup(T, 'late-cc'), null, 'nothing was filed');
    assert.deepEqual(await repo.listSignupPointers(subFor('nowrite@fail.test')), []);
  });

  test('erasure keeps the login of a member who has a signup waiting in another tenant', async () => {
    const A = 'erase-member-a';
    const B = 'erase-member-b';
    await makeTenant(A);
    await makeTenant(B);
    const email = 'both@member.test';
    const sub = subFor(email);
    await repo.putUser({
      sub,
      email,
      memberships: [{ tenantId: A, role: 'rep', clubIds: [] }],
      onboardingSeen: {},
    } as never);
    await pendingSignup(B, 'b-cc', email);
    const plan = await erasure.planMemberErasure(A);
    assert.deepEqual(
      plan.map((m) => [m.email, m.action]),
      [[email, 'keep-login']],
    );
    const deletedLogins: string[] = [];
    await erasure.runTenantErasure(
      A,
      async (m) => {
        deletedLogins.push(m.email);
      },
      { drain: noDrain, waitUntil: noDrain },
    );
    assert.deepEqual(deletedLogins, [], 'the login stays for the signup in B');
    assert.equal(await repo.getUser(sub), null, 'the USER# record (no memberships left) goes');
    assert.deepEqual(
      (await repo.listSignupPointers(sub)).map((p) => p.tenant),
      [B],
    );
    assert.equal((await repo.getPendingSignup(B, 'b-cc'))?.status, 'pending');
  });
});

describe('the erasure fence and membership writes under stale saves', () => {
  test('a whole-row config save from a stale read is refused and leaves the fence up', async () => {
    const T = 'fence-stale-save';
    await makeTenant(T);
    const stale = await repo.getTenantConfig(T);
    await repo.markTenantErasing(T, new Date().toISOString());
    await assert.rejects(
      repo.putTenantConfig({ ...stale!, submissionDeadline: '2027-01-31' }),
      repo.TenantErasureUnfinishedError,
    );
    assert.equal(await repo.tenantAcceptsApprovals(T), false);
  });

  test('a tenant-admin config PUT can neither lift nor raise the fence', async () => {
    const T = 'fence-config-put';
    await makeTenant(T);
    const put = (body: unknown) =>
      app.request('/tenant/config', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'x-tenant': T,
          'x-dev-auth': devAuth(`admin@${T}.test`, T),
        },
        body: JSON.stringify(body),
      });
    const raised = await put({ erasingAt: new Date().toISOString() });
    assert.equal(raised.status, 200, await raised.clone().text());
    assert.equal(await repo.tenantAcceptsApprovals(T), true, 'a PUT cannot fence');
    await repo.markTenantErasing(T, new Date().toISOString());
    const lifted = await put({ erasingAt: null, submissionDeadline: '2027-01-31' });
    assert.equal(lifted.status, 409, await lifted.clone().text());
    assert.equal(((await lifted.json()) as { code: string }).code, 'tenant_erasing');
    assert.equal(await repo.tenantAcceptsApprovals(T), false, 'a PUT cannot lift the fence');
  });

  const recreate = (T: string) =>
    repo.createTenantConfig({ tenant: T, orgName: 'Again' } as unknown as TenantConfig);

  test('a failed erasure keeps the fence; a re-run finishes and the slug can be created again', async () => {
    const T = 'fence-rerun';
    await makeTenant(T);
    await repo.putUser({
      sub: 'rerun-admin',
      email: 'admin@rerun.test',
      memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
      onboardingSeen: {},
    });
    await assert.rejects(
      erasure.runTenantErasure(
        T,
        async () => {
          throw new Error('cognito down');
        },
        { drain: noDrain, waitUntil: noDrain },
      ),
    );
    assert.equal(await repo.tenantAcceptsApprovals(T), false, 'half-erased: still fenced');
    await erasure.runTenantErasure(T, async () => {}, { drain: noDrain, waitUntil: noDrain });
    assert.equal(await repo.getTenantConfig(T), null);
    await recreate(T);
    assert.equal(await repo.tenantAcceptsApprovals(T), true, 'the new tenant takes approvals');
  });

  test('an erasure that dies after deleting CONFIG blocks a create until it is re-run', async () => {
    const T = 'fence-died';
    await makeTenant(T);
    await repo.putClub(T, { id: 'old-cc', name: 'Old CC' } as never);
    // The fence delete is the last step: fail it, so the run dies with CONFIG already gone.
    failGet = { op: 'DeleteItem', pkPrefix: `TENANT#${T}#ERASING`, skip: 0 };
    await assert.rejects(
      erasure.runTenantErasure(T, async () => {}, { drain: noDrain, waitUntil: noDrain }),
    );
    assert.equal(failGet, null, 'the fence delete was failed');
    assert.equal(await repo.getTenantConfig(T), null, 'CONFIG is gone');
    await assert.rejects(recreate(T), repo.TenantErasureUnfinishedError);
    assert.equal(await repo.getTenantConfig(T), null, 'the refused create wrote nothing');

    // Re-running the erasure with no CONFIG row finishes it and frees the slug.
    await erasure.runTenantErasure(T, async () => {}, { drain: noDrain, waitUntil: noDrain });
    await recreate(T);
    assert.equal(await repo.tenantAcceptsApprovals(T), true);
    assert.deepEqual(await repo.listClubs(T), [], 'the new tenant inherits no old rows');
  });

  test('a create or a config save during an erasure is refused; after it, the create works', async () => {
    const T = 'fence-race-create';
    await makeTenant(T);
    await repo.putClub(T, { id: 'racing-cc', name: 'Racing CC' } as never);
    const during: string[] = [];
    await erasure.runTenantErasure(T, async () => {}, {
      waitUntil: noDrain,
      drain: async () => {
        await recreate(T).catch((e: Error) => during.push(`create:${e.name}`));
        const cfg = await repo.getTenantConfig(T);
        await repo.putTenantConfig(cfg!).catch((e: Error) => during.push(`put:${e.name}`));
      },
    });
    assert.deepEqual(during, [
      'create:ConditionalCheckFailedException',
      'put:TenantErasureUnfinishedError',
    ]);
    assert.equal(await repo.getTenantConfig(T), null, 'no save brought CONFIG back');
    await recreate(T);
    assert.deepEqual(await repo.listClubs(T), []);
  });

  test('a revoke between the approval read and write stays revoked', async () => {
    const T = 'revoke-race';
    const O = 'revoke-race-other';
    await makeTenant(T);
    const email = 'revoked@race.test';
    const sub = subFor(email);
    await repo.putUser({
      sub,
      email,
      memberships: [{ tenantId: O, role: 'rep', clubIds: ['old-cc'] }],
      onboardingSeen: {},
    });
    await pendingSignup(T, 'new-cc', email);
    // The approval read the profile with tenant O; tenant O removes the rep before it writes.
    armed = {
      pkPrefix: `USER#${sub}`,
      step: async () => {
        const now = await repo.getUser(sub, { consistent: true });
        await repo.putUser({ ...now!, memberships: [] });
      },
    };
    const res = await decide(T, 'new-cc', 'approve');
    assert.equal(armed, null, 'the interleaving ran');
    assert.equal(res.status, 200, await res.clone().text());
    const after = await repo.getUser(sub, { consistent: true });
    assert.deepEqual(
      after?.memberships.map((m) => m.tenantId),
      [T],
      'the revoked tenant O membership is not restored',
    );
  });

  test('every whole-item user write stamps a new membershipsRev', async () => {
    const sub = 'rev-stamp';
    await repo.putUser({ sub, email: 'rev@stamp.test', memberships: [], onboardingSeen: {} });
    const a = (await repo.getUser(sub, { consistent: true }))?.membershipsRev;
    await repo.putUser({ sub, email: 'rev@stamp.test', memberships: [], onboardingSeen: {} });
    const b = (await repo.getUser(sub, { consistent: true }))?.membershipsRev;
    assert.ok(a && b && a !== b);
  });
});

describe('a resumable erasure, and grants while it runs', () => {
  const recreate = (T: string) =>
    repo.createTenantConfig({ tenant: T, orgName: 'Again' } as unknown as TenantConfig);
  const uploadsDir = () => process.env.LOCAL_UPLOADS_DIR!;

  /** A tenant with a row in every delete tier and an ID document on disk. */
  async function seedErasable(T: string) {
    await makeTenant(T);
    await repo.putClub(T, { id: 'kill-cc', name: 'Kill CC' } as never);
    const objectKey = `local/${T}/kill-cc/id.pdf`;
    mkdirSync(path.join(uploadsDir(), T, 'kill-cc'), { recursive: true });
    writeFileSync(path.join(uploadsDir(), objectKey.slice('local/'.length)), 'id');
    await repo.createPlayer(T, {
      naturalKey: 'nk-kill',
      clubId: 'kill-cc',
      firstName: 'Kill',
      lastName: 'Player',
      dob: '1994-02-02',
      isMinor: false,
      status: 'active',
      consentAt: '2026-05-01T00:00:00.000Z',
      createdAt: '2026-05-01T00:00:00.000Z',
      idDocMeta: { objectKey, size: 2, uploadedAt: '2026-05-01T00:00:00.000Z' },
    } as never);
    // A pending signup: its per-login pointer is the leaf tier, the row a child.
    await pendingSignup(T, 'signup-cc', `rep@${T}.test`);
    return path.join(uploadsDir(), objectKey.slice('local/'.length));
  }

  async function assertGone(T: string, file: string) {
    const left = await repo.tenantErasureLeftovers(T);
    assert.deepEqual(left, { items: 0, userMarkers: 0, objects: 0, versions: 0, root: false });
    assert.equal(existsSync(file), false, 'the ID document is gone');
    assert.deepEqual(await repo.listSignupPointers(subFor(`rep@${T}.test`)), []);
  }

  const stages: Array<{ name: string; kill: (T: string, file: string) => () => void }> = [
    {
      name: 'the upload deletes',
      kill: (_T, file) => {
        chmodSync(path.dirname(file), 0o500); // the delete of the file now fails
        return () => chmodSync(path.dirname(file), 0o700);
      },
    },
    ...[1, 2, 3, 4].map((tier) => ({
      name: `delete tier ${tier} (${['pointers', 'child rows', 'clubs', 'CONFIG'][tier - 1]})`,
      kill: () => {
        failGet = { op: 'BatchWriteItem' as const, pkPrefix: '', skip: tier - 1 };
        return () => {
          assert.equal(failGet, null, 'the tier delete was failed');
        };
      },
    })),
    {
      name: 'the fence lift',
      kill: (T: string) => {
        failGet = { op: 'DeleteItem' as const, pkPrefix: `TENANT#${T}#ERASING`, skip: 0 };
        return () => assert.equal(failGet, null, 'the fence delete was failed');
      },
    },
  ];

  for (const [i, stage] of stages.entries()) {
    test(`killed at ${stage.name}: a re-run finishes, and only then is the fence lifted`, async () => {
      const T = `kill-stage-${i}`;
      const file = await seedErasable(T);
      const undo = stage.kill(T, file);
      await assert.rejects(
        erasure.runTenantErasure(T, async () => {}, {
          drain: noDrain,
          waitUntil: noDrain,
          pause: noDrain,
        }),
      );
      undo();
      assert.equal(await repo.tenantAcceptsApprovals(T), false, 'still fenced');
      // "exists" while CONFIG is still stored, TenantErasureUnfinishedError once it is gone.
      await assert.rejects(recreate(T), /already exists|has not finished/, 'the slug is not free');

      await erasure.runTenantErasure(T, async () => {}, {
        drain: noDrain,
        waitUntil: noDrain,
        pause: noDrain,
      });
      await assertGone(T, file);
      await recreate(T);
      assert.equal(await repo.tenantAcceptsApprovals(T), true, 'fence lifted, slug free');
      assert.deepEqual(await repo.listClubs(T), [], 'the new tenant inherits no rows');
    });
  }

  test('a grant after the fence is refused; a removal still lands', async () => {
    const T = 'grant-refused';
    await makeTenant(T);
    const sub = 'grant-refused-user';
    await repo.putUser({
      sub,
      email: 'g@refused.test',
      memberships: [{ tenantId: T, role: 'rep', clubIds: ['a-cc', 'b-cc'] }],
      onboardingSeen: {},
    });
    await repo.markTenantErasing(T, new Date().toISOString());
    const now = (await repo.getUser(sub, { consistent: true }))!;
    for (const grant of [
      { ...now, memberships: [{ tenantId: T, role: 'admin' as const, clubIds: [] }] },
      { ...now, memberships: [{ tenantId: T, role: 'rep' as const, clubIds: ['a-cc', 'c-cc'] }] },
    ])
      await assert.rejects(repo.putUser(grant), repo.TenantErasureUnfinishedError);
    await assert.rejects(
      repo.writeUserWithAdminDelta(
        { ...now, memberships: [{ tenantId: T, role: 'admin', clubIds: [] }] },
        T,
        1,
      ),
      repo.TenantErasureUnfinishedError,
    );
    // Narrowing and removing are not grants.
    await repo.putUser({ ...now, memberships: [{ tenantId: T, role: 'rep', clubIds: ['a-cc'] }] });
    await repo.putUser({ ...now, memberships: [] });
    assert.deepEqual((await repo.getUser(sub, { consistent: true }))?.memberships, []);
  });

  test('a grant that passed its fence check before the fence, and landed after, is stripped', async () => {
    const T = 'grant-stripped';
    await makeTenant(T);
    await repo.putUser({
      sub: 'stripped-admin',
      email: 'admin@stripped.test',
      memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
      onboardingSeen: {},
    });
    const sub = 'late-grantee';
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const isHeld = new Promise<void>((r) => (held = r));
    // The grant's META write waits at the proxy, after its fence check passed.
    armed = {
      pkPrefix: `USER#${sub}`,
      step: async () => {
        held();
        await gate;
      },
    };
    const grant = repo.putUser({
      sub,
      email: 'late@stripped.test',
      memberships: [
        { tenantId: T, role: 'rep', clubIds: ['x-cc'] },
        { tenantId: 'elsewhere', role: 'rep', clubIds: ['y-cc'] },
      ],
      onboardingSeen: {},
    });
    await isHeld;
    // The erasure fences, runs its member step (the admin is erased; then the grant lands),
    // and its re-listing must strip the late membership before it lifts the fence.
    await erasure.runTenantErasure(
      T,
      async () => {
        release();
        await grant;
      },
      { drain: noDrain, waitUntil: noDrain, pause: noDrain },
    );
    const after = await repo.getUser(sub, { consistent: true });
    assert.deepEqual(
      after?.memberships.map((m) => m.tenantId),
      ['elsewhere'],
      'the late membership in the erased tenant is stripped, the other kept',
    );
    assert.equal(await repo.userTenantMarkerStored(sub, T), false);
    assert.equal(await repo.tenantAcceptsApprovals(T), false, 'no CONFIG: gone');
    await recreate(T);
    assert.equal(await repo.tenantAcceptsApprovals(T), true, 'and the fence was lifted');
  });

  test('adminCount writes never re-create a CONFIG row; removals still land', async () => {
    const T = 'admin-count-gone';
    const sub = 'admin-count-user';
    await repo.putUser({
      sub,
      email: 'ac@gone.test',
      memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
      onboardingSeen: {},
    });
    const profile = (await repo.getUser(sub, { consistent: true }))!;
    // No CONFIG row and no fence: a promotion is refused, nothing is created.
    await assert.rejects(
      repo.writeUserWithAdminDelta(
        {
          ...profile,
          memberships: [{ tenantId: 'other-t', role: 'rep', clubIds: [] }, ...profile.memberships],
        },
        'other-t',
        1,
      ),
    );
    assert.equal(await repo.getTenantConfig('other-t'), null);
    // A demotion, a prune, a recount and an offboard decrement all land without a CONFIG row.
    await repo.writeUserWithAdminDelta(
      { ...profile, memberships: [{ tenantId: T, role: 'rep', clubIds: [] }] },
      T,
      -1,
    );
    assert.equal((await repo.getUser(sub, { consistent: true }))?.memberships[0].role, 'rep');
    await repo.pruneAdminMembership({ ...profile, memberships: [] }, T);
    assert.deepEqual((await repo.getUser(sub, { consistent: true }))?.memberships, []);
    await repo.recountAdmins(T);
    await repo.decrementAdminCount(T);
    assert.equal(await repo.getTenantConfig(T), null, 'no CONFIG row was created');
  });
});

describe('erasure under failures and late writes', () => {
  const recreate = (T: string) =>
    repo.createTenantConfig({ tenant: T, orgName: 'Again' } as unknown as TenantConfig);
  const player = (clubId: string, naturalKey: string) =>
    ({
      naturalKey,
      clubId,
      firstName: 'Late',
      lastName: 'Player',
      dob: '1995-03-03',
      isMinor: false,
      status: 'active',
      consentAt: '2026-05-01T00:00:00.000Z',
      createdAt: '2026-05-01T00:00:00.000Z',
    }) as never;

  test('a login delete that fails keeps the member findable and the fence up; a re-run retries it', async () => {
    const T = 'login-fails';
    await makeTenant(T);
    const solo = 'solo@login-fails.test';
    await repo.putUser({
      sub: subFor(solo),
      email: solo,
      memberships: [{ tenantId: T, role: 'rep', clubIds: [] }],
      onboardingSeen: {},
    } as never);
    // A pending rep whose login this signup created and nobody proved: it goes too.
    const pending = 'pending@login-fails.test';
    await repo.createPendingSignup({
      tenant: T,
      clubId: 'pend-cc',
      status: 'pending',
      sub: subFor(pending),
      clubName: 'pend cc',
      district: 'North',
      repName: 'Rep',
      repEmail: pending,
      submittedAt: new Date().toISOString(),
      createdBySignup: true,
    } as never);
    const opts = {
      drain: noDrain,
      waitUntil: noDrain,
      pause: noDrain,
      loginProven: async () => false,
    };

    let failNext = true;
    const deleted: string[] = [];
    const deleteLogin = async (m: { email: string }) => {
      if (failNext) {
        failNext = false;
        throw Object.assign(new Error('Cognito is down'), { name: 'InternalErrorException' });
      }
      deleted.push(m.email);
    };
    await assert.rejects(erasure.runTenantErasure(T, deleteLogin, opts), /Cognito is down/);
    assert.equal(await repo.tenantAcceptsApprovals(T), false, 'still fenced');
    assert.ok(
      await repo.getUser(subFor(solo), { consistent: true }),
      'the member is still findable',
    );
    assert.ok(await repo.getPendingSignup(T, 'pend-cc'), 'the pending rep is still findable');
    await assert.rejects(recreate(T), /already exists|has not finished/);

    await erasure.runTenantErasure(T, deleteLogin, opts);
    assert.deepEqual(deleted.sort(), [pending, solo].sort(), 'both logins deleted on the re-run');
    assert.equal(await repo.getUser(subFor(solo), { consistent: true }), null);
    await recreate(T);
    assert.equal(
      await repo.tenantAcceptsApprovals(T),
      true,
      'fence lifted only after the logins went',
    );
  });

  test('writes to a fenced tenant are refused with a public message; reads and removals go on', async () => {
    const T = 'fenced-writes';
    await makeTenant(T);
    // The token must also be the club's current link (#43 resolveRegLink).
    await repo.putClub(T, {
      id: 'fw-cc',
      name: 'FW CC',
      playerRegLink: { token: 'fw-reg-token', createdAt: new Date().toISOString() },
    } as never);
    await repo.putToken('fw-reg-token', T, 'fw-cc', new Date().toISOString());
    await repo.markTenantErasing(T, new Date().toISOString());
    const headers = {
      'content-type': 'application/json',
      'x-tenant': T,
      'x-dev-auth': devAuth(`admin@${T}.test`, T),
    };
    const refused = async (res: Response) => {
      assert.equal(res.status, 409, await res.clone().text());
      const body = (await res.json()) as { code: string; error: string };
      assert.equal(body.code, 'tenant_erasing');
      assert.match(body.error, /closing its Smart Club account/);
    };
    // A member whose token still carries the membership: create a player, edit a club.
    await refused(
      await app.request('/clubs/fw-cc/players', {
        method: 'POST',
        headers,
        body: JSON.stringify({ firstName: 'No', lastName: 'Way', dob: '1990-01-01' }),
      }),
    );
    await refused(
      await app.request('/clubs/fw-cc', { method: 'PATCH', headers, body: JSON.stringify({}) }),
    );
    // A public registration link names its tenant itself.
    await refused(
      await app.request('/register/fw-cc?t=fw-reg-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    await refused(
      await app.request('/register/fw-cc/id-doc/upload-url?t=fw-reg-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contentType: 'application/pdf', size: 10 }),
      }),
    );
    // An operator's upload URL and club create for the tenant are refused too.
    const operator = {
      'content-type': 'application/json',
      'x-dev-auth': Buffer.from(
        JSON.stringify({
          sub: 'op-1',
          email: 'op@platform.test',
          memberships: [{ tenantId: '*', role: 'operator' }],
        }),
      ).toString('base64'),
    };
    await refused(
      await app.request(`/platform/tenants/${T}/doc-intake/presign`, {
        method: 'POST',
        headers: operator,
        body: JSON.stringify({ items: [] }),
      }),
    );
    await refused(
      await app.request(`/platform/tenants/${T}/clubs`, {
        method: 'POST',
        headers: operator,
        body: JSON.stringify({ name: 'Late CC' }),
      }),
    );
    const opRead = await app.request(`/platform/tenants/${T}`, { headers: operator });
    assert.notEqual(opRead.status, 409, 'operator reads go on');
    assert.deepEqual(await repo.listPlayers(T, 'fw-cc'), [], 'nothing was written');
    // Reads and removals are not refused.
    const read = await app.request('/clubs', { headers });
    assert.equal(read.status, 200, await read.clone().text());
    const removed = await app.request('/clubs/fw-cc', { method: 'DELETE', headers });
    assert.notEqual(removed.status, 409, await removed.clone().text());
  });

  test('a row written into an erased club after the club went is still found and erased', async () => {
    const T = 'late-club-row';
    await makeTenant(T);
    await repo.putClub(T, { id: 'gone-cc', name: 'Gone CC' } as never);
    await repo.createPlayer(T, player('gone-cc', 'nk-first'));
    const seen = new Set<string>();
    await repo.eraseTenantData(T, seen);
    assert.ok(seen.has('gone-cc'), 'the run remembers the club it erased');
    // A write in flight when the fence went up lands in the deleted club's partition.
    await repo.createPlayer(T, player('gone-cc', 'nk-late'));
    const left = await repo.tenantErasureLeftovers(T, seen);
    assert.ok(left.items > 0, 'the re-walk of every seen club finds the late row');
    await repo.eraseTenantData(T, seen);
    assert.deepEqual(await repo.tenantErasureLeftovers(T, seen), {
      items: 0,
      userMarkers: 0,
      objects: 0,
      versions: 0,
      root: false,
    });
    assert.deepEqual(await repo.listPlayers(T, 'gone-cc'), []);
  });
});

describe('upload URLs signed before the fence', () => {
  test('files delivered during the run and after the deletion pass are gone when the fence lifts', async () => {
    const T = 'late-upload';
    await makeTenant(T);
    await repo.putClub(T, { id: 'lu-cc', name: 'LU CC' } as never);
    // No row names these files: they arrive through a URL signed just before the fence.
    const dir = path.join(process.env.LOCAL_UPLOADS_DIR!, T, 'lu-cc');
    const drop = (name: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, name), 'late');
    };
    let deadline = 0;
    let expected = 0;
    await erasure.runTenantErasure(T, async () => {}, {
      pause: noDrain,
      // Uploaded during the run, before the first deletion pass.
      drain: async () => drop('during-run.pdf'),
      waitUntil: async (d) => {
        deadline = d;
        const at = await repo.tenantErasingAt(T);
        assert.ok(at, 'still fenced while waiting');
        expected = erasure.erasureUploadDeadline(at);
        // A slow upload finishes after the first deletion pass.
        drop('after-deletion-pass.pdf');
      },
    });
    assert.equal(deadline, expected, 'the wait counts from the stored fence time');
    assert.equal(existsSync(path.join(dir, 'during-run.pdf')), false);
    assert.equal(existsSync(path.join(dir, 'after-deletion-pass.pdf')), false);
    assert.equal(existsSync(path.join(process.env.LOCAL_UPLOADS_DIR!, T)), false, 'prefix gone');
    assert.equal(await repo.tenantErasingAt(T), null, 'fence lifted');
  });

  test('a re-run keeps the first fence time, so the wait never restarts', async () => {
    const T = 'late-upload-rerun';
    await makeTenant(T);
    const first = '2026-12-20T08:00:00.000Z';
    assert.equal(await repo.markTenantErasing(T, first), first);
    assert.equal(await repo.markTenantErasing(T, new Date().toISOString()), first);
    let deadline = 0;
    await erasure.runTenantErasure(T, async () => {}, {
      drain: noDrain,
      pause: noDrain,
      waitUntil: async (d) => {
        deadline = d;
      },
    });
    assert.equal(
      deadline,
      Date.parse(first) + erasure.ERASURE_FENCE_DRAIN_MS + (300 + 600) * 1000,
      'fence time + drain + longest URL lifetime + finish margin',
    );
  });

  test('a slug that could name a shared top-level folder is never purged whole', async () => {
    await assert.rejects(repo.eraseTenantData('scouting-pending'), /not a tenant slug/);
    await assert.rejects(repo.eraseTenantData('_backups'), /not a tenant slug/);
  });
});

describe('erasure and old object versions (ADR 0029 decision 5, versioned Uploads bucket)', () => {
  test('every tenant prefix, staging included, is purged of old versions strictly, before any row goes', async () => {
    const T = 'versions-purge';
    await makeTenant(T);
    await repo.putClub(T, { id: 'v-cc', name: 'V CC' } as never);
    const calls: Array<{ prefixes: string[]; strict?: boolean; clubStored: boolean }> = [];
    repo.setUploadVersionPurgeForTests(async (_keys, prefixes, opts) => {
      calls.push({ prefixes, strict: opts.strict, clubStored: !!(await repo.getClub(T, 'v-cc')) });
    });
    try {
      await repo.eraseTenantData(T);
    } finally {
      repo.setUploadVersionPurgeForTests(null);
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0].strict, true);
    assert.equal(calls[0].clubStored, true, 'the purge runs before the rows are deleted');
    for (const p of [`${T}/`, `staging/${T}/`, `scouting-pending/${T}/`])
      assert.ok(calls[0].prefixes.includes(p), `purged ${p}`);
  });

  test('a failed version purge stops the erasure with the rows (and the fence) in place', async () => {
    const T = 'versions-fail';
    await makeTenant(T);
    await repo.putClub(T, { id: 'vf-cc', name: 'VF CC' } as never);
    repo.setUploadVersionPurgeForTests(async () => {
      throw new repo.UploadDeleteError(1, 'old versions');
    });
    try {
      await assert.rejects(
        erasure.runTenantErasure(T, async () => {}, { drain: noDrain, waitUntil: noDrain }),
        repo.UploadDeleteError,
      );
    } finally {
      repo.setUploadVersionPurgeForTests(null);
    }
    assert.ok(await repo.getClub(T, 'vf-cc'), 'the club row stays for the re-run');
    assert.ok(await repo.tenantErasingAt(T), 'the fence stays up');
    // The re-run finishes it.
    await erasure.runTenantErasure(T, async () => {}, {
      drain: noDrain,
      pause: noDrain,
      waitUntil: noDrain,
    });
    assert.equal(await repo.tenantErasingAt(T), null, 'fence lifted');
  });
});
