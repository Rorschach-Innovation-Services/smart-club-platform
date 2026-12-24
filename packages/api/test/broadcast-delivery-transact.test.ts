/**
 * `putBroadcastDelivery` on real DynamoDB (no DYNAMO_ENDPOINT, so the TransactWriteItems path,
 * which dynalite lacks). The client is mocked: the erasure fence check, the run pointer, the
 * delivery row and the WAMSG lookup go in ONE transaction, so a row never exists without its
 * pointer and nothing lands once the tenant is fenced.
 */
import { test, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';

delete process.env.DYNAMO_ENDPOINT;
process.env.TABLE_NAME = 'SmartClubBroadcastTransactUnit';
process.env.AWS_REGION ??= 'af-south-1';
process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';

const ddb = mockClient(DynamoDBDocumentClient);
const repo = await import('../src/repo.js');
const K = await import('../src/keys.js');

const T = 'dolphins';
const d = {
  runId: 'run-1',
  wamid: 'wamid.1',
  to: '+27820000000',
  messageKind: 'dolphins_player_welcome',
  recipientName: 'A Player',
  recipientContact: 'player@example.test',
  providerStatus: 'sent' as const,
  sentAt: '2026-12-24T10:00:00.000Z',
};

const cancelled = (codes: string[]) =>
  new TransactionCanceledException({
    message: 'Transaction cancelled',
    $metadata: {},
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

describe('putBroadcastDelivery: the TransactWriteItems path', () => {
  beforeEach(() => ddb.reset());

  test('fence check, pointer, row and lookup in one transaction', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await repo.putBroadcastDelivery(T, d);
    const calls = ddb.commandCalls(TransactWriteCommand);
    assert.equal(calls.length, 1);
    const items = calls[0].args[0].input.TransactItems!;
    assert.deepEqual(items[0].ConditionCheck?.Key, K.tenantErasingKey(T));
    assert.equal(items[0].ConditionCheck?.ConditionExpression, 'attribute_not_exists(pk)');
    assert.equal(items[1].Put?.Item?.sk, K.broadcastRunPointerKey(T, 'run-1').sk);
    assert.equal(items[2].Put?.Item?.sk, K.broadcastDeliveryKey(T, 'run-1', 'wamid.1').sk);
    assert.equal(items[3].Put?.Item?.pk, K.whatsappMessageKey('wamid.1').pk);
    assert.equal(ddb.commandCalls(PutCommand).length, 0, 'never separate puts');
  });

  test('a fenced tenant is refused with TenantErasureUnfinishedError', async () => {
    ddb.on(TransactWriteCommand).rejects(cancelled(['ConditionalCheckFailed', 'None', 'None']));
    await assert.rejects(repo.putBroadcastDelivery(T, d), repo.TenantErasureUnfinishedError);
  });

  test('any other cancellation is thrown as it is', async () => {
    ddb.on(TransactWriteCommand).rejects(cancelled(['None', 'ThrottlingError']));
    await assert.rejects(repo.putBroadcastDelivery(T, d), (err: Error) => {
      assert.equal(err.name, 'TransactionCanceledException');
      return true;
    });
  });
});
