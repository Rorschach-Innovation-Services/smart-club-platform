/**
 * Tenant erasure reaches broadcast delivery rows (`<t>#BCAST#<runId>`, a recipient's name and
 * number) through the tenant's run pointers, with no scan. Rows written before the pointers
 * existed cannot be listed; erase-tenant says so until they have all expired. Real repo on an
 * in-process dynalite. Run with tsx --test.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import {
  dynaliteEnv,
  freePort,
  startDynalite,
  stopDynalite,
  withLocalUploads,
} from './dynalite-harness.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubBroadcastErasureTest';
dynaliteEnv(DDB_PORT, TABLE);

let server: Server;
let repo: typeof import('../src/repo.js');
let K: typeof import('../src/keys.js');

before(async () => {
  server = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
  K = await import('../src/keys.js');
});
after(() => stopDynalite(server));

const delivery = (runId: string, wamid: string) => ({
  runId,
  wamid,
  to: '+27820000000',
  messageKind: 'dolphins_player_welcome',
  recipientName: 'A Player',
  recipientContact: 'player@example.test',
  providerStatus: 'sent' as const,
  sentAt: '2026-12-24T10:00:00.000Z',
});

describe('broadcast deliveries in tenant erasure', () => {
  test('every delivery write leaves a run pointer, holding ids and times only', async () => {
    await repo.putBroadcastDelivery('bcast-a', delivery('run-p', 'wamid.p1'));
    const pointer = await getRaw(K.broadcastRunPointerKey('bcast-a', 'run-p'));
    assert.ok(pointer, 'pointer written');
    assert.deepEqual(Object.keys(pointer).sort(), [
      'expiresAt',
      'lastWrittenAt',
      'pk',
      'runId',
      'sk',
    ]);
  });

  test('erasure lists and deletes every run of the tenant, and no other tenant', async () => {
    const T = 'bcast-b';
    await repo.putBroadcastDelivery(T, delivery('run-1', 'wamid.a'));
    await repo.putBroadcastDelivery(T, delivery('run-1', 'wamid.b'));
    await repo.putBroadcastDelivery(T, delivery('run-2', 'wamid.c'));
    await repo.putBroadcastDelivery('bcast-other', delivery('run-1', 'wamid.d'));

    const plan = await withLocalUploads(() => repo.planTenantErasure(T));
    const group = plan.groups.find((g) => g.group === 'broadcast deliveries');
    // Three delivery rows plus the two run pointers.
    assert.equal(group?.items, 5);

    await withLocalUploads(() => repo.eraseTenantData(T));
    assert.deepEqual(await repo.listBroadcastDeliveries(T, 'run-1'), []);
    assert.deepEqual(await repo.listBroadcastDeliveries(T, 'run-2'), []);
    assert.equal(await getRaw(K.broadcastRunPointerKey(T, 'run-1')), null);
    assert.equal(await getRaw(K.broadcastRunPointerKey(T, 'run-2')), null);
    // Another tenant's run with the same id is untouched.
    assert.equal((await repo.listBroadcastDeliveries('bcast-other', 'run-1')).length, 1);
  });

  test('a delivery row without a pointer (written before pointers existed) is not listed', async () => {
    // Exactly the residue broadcastResidueNote warns about: erasure cannot reach it.
    const T = 'bcast-c';
    await putRaw({
      ...K.broadcastDeliveryKey(T, 'old-run', 'wamid.old'),
      ...delivery('old-run', 'wamid.old'),
    });
    const plan = await withLocalUploads(() => repo.planTenantErasure(T));
    assert.equal(
      plan.groups.find((g) => g.group === 'broadcast deliveries'),
      undefined,
    );
  });
});

describe('broadcast erasure order and the fence', () => {
  test('a delivery row left unprocessed keeps its pointer, so a rerun still removes it', async () => {
    const T = 'bcast-d';
    await repo.putBroadcastDelivery(T, delivery('run-x', 'wamid.x1'));
    await repo.putBroadcastDelivery(T, delivery('run-x', 'wamid.x2'));
    const stuck = K.broadcastDeliveryKey(T, 'run-x', 'wamid.x1');
    const pointer = K.broadcastRunPointerKey(T, 'run-x');

    // DynamoDB deletes a BatchWrite's keys in no set order and may return any of them as
    // unprocessed. Here the row is never processed; the pointer is accepted whenever offered.
    const { BatchWriteCommand, DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
    const original = DynamoDBDocumentClient.prototype.send;
    DynamoDBDocumentClient.prototype.send = async function (this: unknown, command: unknown) {
      if (command instanceof BatchWriteCommand) {
        const reqs = command.input.RequestItems![TABLE] as Array<{
          DeleteRequest: { Key: { pk: string; sk: string } };
        }>;
        const isStuck = (r: (typeof reqs)[number]) =>
          r.DeleteRequest.Key.pk === stuck.pk && r.DeleteRequest.Key.sk === stuck.sk;
        const rest = reqs.filter((r) => !isStuck(r));
        if (rest.length)
          await (original as (c: unknown) => Promise<unknown>).call(
            this,
            new BatchWriteCommand({ RequestItems: { [TABLE]: rest } }),
          );
        const held = reqs.filter(isStuck);
        return { UnprocessedItems: held.length ? { [TABLE]: held } : {} };
      }
      return (original as (c: unknown) => Promise<unknown>).call(this, command);
    } as typeof original;
    try {
      await assert.rejects(
        withLocalUploads(() => repo.eraseTenantData(T)),
        /still unprocessed/,
      );
    } finally {
      DynamoDBDocumentClient.prototype.send = original;
    }
    assert.ok(await getRaw(stuck), 'the unprocessed row is still stored');
    assert.ok(await getRaw(pointer), 'its pointer is still stored, so a rerun can find it');

    await withLocalUploads(() => repo.eraseTenantData(T));
    assert.equal(await getRaw(stuck), null);
    assert.equal(await getRaw(pointer), null);
    assert.deepEqual(await repo.listBroadcastDeliveries(T, 'run-x'), []);
  });

  test('nothing is written while the tenant is fenced for erasure', async () => {
    const T = 'bcast-e';
    await repo.markTenantErasing(T, new Date().toISOString());
    try {
      await assert.rejects(
        repo.putBroadcastDelivery(T, delivery('run-f', 'wamid.f1')),
        repo.TenantErasureUnfinishedError,
      );
    } finally {
      await repo.clearTenantErasing(T);
    }
    assert.equal(await getRaw(K.broadcastRunPointerKey(T, 'run-f')), null);
    assert.equal(await getRaw(K.broadcastDeliveryKey(T, 'run-f', 'wamid.f1')), null);
    assert.equal(await getRaw(K.whatsappMessageKey('wamid.f1')), null);
  });
});

describe('broadcastResidueNote', () => {
  test('says plainly which rows erasure cannot reach and when they are gone', () => {
    const note = repo.broadcastResidueNote(new Date('2027-01-10T00:00:00Z'));
    assert.ok(note);
    assert.match(note, /before 2026-12-24/);
    assert.match(note, /within 180 days/);
    assert.match(note, /all gone by 2027-06-22/);
  });

  test('is silent once every older row has expired', () => {
    assert.equal(repo.broadcastResidueNote(new Date('2027-06-22T00:00:00Z')), null);
  });
});

async function client() {
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
  return DynamoDBDocumentClient.from(
    new DynamoDBClient({
      endpoint: process.env.DYNAMO_ENDPOINT,
      region: 'localhost',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }),
  );
}

async function getRaw(Key: { pk: string; sk: string }): Promise<Record<string, unknown> | null> {
  const { GetCommand } = await import('@aws-sdk/lib-dynamodb');
  const res = await (await client()).send(new GetCommand({ TableName: TABLE, Key }));
  return (res.Item as Record<string, unknown> | undefined) ?? null;
}

async function putRaw(Item: Record<string, unknown>): Promise<void> {
  const { PutCommand } = await import('@aws-sdk/lib-dynamodb');
  await (await client()).send(new PutCommand({ TableName: TABLE, Item }));
}
