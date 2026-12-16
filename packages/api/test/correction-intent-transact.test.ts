/**
 * `putCorrectionIntent` on real DynamoDB (no DYNAMO_ENDPOINT, so the TransactWriteItems path,
 * which dynalite lacks). The client is mocked: the snapshot and its open-index row go in ONE
 * transaction; a cancellation whose first reason is ConditionalCheckFailed (the snapshot exists)
 * returns the stored snapshot; any other failure is thrown.
 */
import { test, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';

delete process.env.DYNAMO_ENDPOINT;
process.env.TABLE_NAME = 'SmartClubTransactUnit';
process.env.AWS_REGION ??= 'af-south-1';
process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';

const ddb = mockClient(DynamoDBDocumentClient);
const repo = await import('../src/repo.js');

const T = 'dolphins';
const KEY = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const intent = (at: string) => ({
  seriesId: 's1',
  fixtureId: 'f1',
  idempotencyKey: KEY,
  before: null,
  at,
  actor: { sub: 'sub-admin', email: 'office@union.test', role: 'admin' as const },
});

const cancelled = (codes: Array<string>) =>
  new TransactionCanceledException({
    message: 'Transaction cancelled',
    $metadata: {},
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

describe('putCorrectionIntent: the TransactWriteItems path', () => {
  beforeEach(() => ddb.reset());

  test('writes the snapshot (conditional) and its open-index row in one transaction', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    const mine = intent('2026-12-16T10:00:00.000Z');
    assert.deepEqual(await repo.putCorrectionIntent(T, mine), mine);
    const calls = ddb.commandCalls(TransactWriteCommand);
    assert.equal(calls.length, 1);
    const items = calls[0].args[0].input.TransactItems!;
    assert.equal(items.length, 2);
    assert.equal(items[0].Put?.ConditionExpression, 'attribute_not_exists(sk)');
    assert.match(String(items[0].Put?.Item?.sk), /^RESULTCORRINTENT#/);
    assert.match(String(items[1].Put?.Item?.sk), /^RESULTCORROPEN#2026-12-16T10:00:00.000Z#/);
    assert.equal(items[0].Put?.Item?.expiresAt, items[1].Put?.Item?.expiresAt);
    assert.equal(ddb.commandCalls(PutCommand).length, 0, 'never two separate puts');
  });

  test('cancelled [ConditionalCheckFailed, None]: the stored snapshot is returned, not the new one', async () => {
    const first = intent('2026-12-16T09:00:00.000Z');
    ddb.on(TransactWriteCommand).rejects(cancelled(['ConditionalCheckFailed', 'None']));
    ddb.on(GetCommand).resolves({
      Item: {
        pk: `TENANT#${T}#FIXRESULT`,
        sk: `RESULTCORRINTENT#s1#f1#${KEY}`,
        ...first,
        expiresAt: 1,
      },
    });
    const got = await repo.putCorrectionIntent(T, intent('2026-12-16T10:00:00.000Z'));
    assert.deepEqual(got, first);
    assert.equal(ddb.commandCalls(GetCommand).length, 1);
  });

  test('any other cancellation (e.g. throttled) is thrown, not read as "already there"', async () => {
    ddb.on(TransactWriteCommand).rejects(cancelled(['None', 'ThrottlingError']));
    await assert.rejects(
      repo.putCorrectionIntent(T, intent('2026-12-16T10:00:00.000Z')),
      (err: Error) => err.name === 'TransactionCanceledException',
    );
    assert.equal(ddb.commandCalls(GetCommand).length, 0);
  });
});
