/**
 * `repo.deleteUser` removes every row that defines a user, on an in-process dynalite:
 *
 *  - the META profile, every TENANT# roster marker AND the PLATFORM#OPERATOR marker, so a
 *    deleted operator no longer surfaces in `listOperators` (tenant creation auto-grants admin
 *    to everyone that listing returns);
 *  - other users' rows are left alone.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { UserProfile } from '../src/types.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubDeleteUserTest';
dynaliteEnv(DDB_PORT, TABLE);

let ddb: Server;
let repo: typeof import('../src/repo.js');

async function partitionRows(sub: string): Promise<Record<string, unknown>[]> {
  const { DynamoDBDocumentClient, QueryCommand } = await import('@aws-sdk/lib-dynamodb');
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const doc = DynamoDBDocumentClient.from(
    new DynamoDBClient({
      endpoint: process.env.DYNAMO_ENDPOINT,
      region: 'localhost',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }),
  );
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :p',
      ExpressionAttributeValues: { ':p': `USER#${sub}` },
    }),
  );
  return res.Items ?? [];
}

const operator = (sub: string): UserProfile => ({
  sub,
  email: `${sub}@example.com`,
  memberships: [
    { tenantId: '*', role: 'operator', clubIds: [] },
    { tenantId: 'tenant-a', role: 'admin', clubIds: [] },
    { tenantId: 'tenant-b', role: 'admin', clubIds: [] },
  ],
  onboardingSeen: {},
});

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
});

after(async () => {
  await stopDynalite(ddb);
});

describe('repo.deleteUser', () => {
  test('removes META, every TENANT# marker and the operator marker', async () => {
    await repo.putUser(operator('op-gone'));
    await repo.putUser(operator('op-stays'));

    // Precondition: the partition holds META + 2 tenant markers + the operator marker.
    const sks = (await partitionRows('op-gone')).map((r) => String(r.sk)).sort();
    assert.deepEqual(sks, ['META', 'PLATFORM#OPERATOR', 'TENANT#tenant-a', 'TENANT#tenant-b']);
    assert.ok((await repo.listOperators()).some((o) => o.sub === 'op-gone'));

    await repo.deleteUser('op-gone');

    assert.deepEqual(await partitionRows('op-gone'), []);
    assert.equal(await repo.getUser('op-gone'), null);
    const operators = await repo.listOperators();
    assert.ok(!operators.some((o) => o.sub === 'op-gone'), 'deleted operator still listed');
    for (const tenant of ['tenant-a', 'tenant-b']) {
      assert.ok(!(await repo.listTenantUsers(tenant)).some((u) => u.sub === 'op-gone'));
    }

    // The other operator is untouched.
    assert.ok(operators.some((o) => o.sub === 'op-stays'));
    assert.equal((await partitionRows('op-stays')).length, 4);
  });

  test('is a no-op for a user that does not exist', async () => {
    await repo.deleteUser('never-existed');
    assert.deepEqual(await partitionRows('never-existed'), []);
  });
});
