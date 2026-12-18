/**
 * Scores arriving on a stored no-result (medicoach once nulled them in §1):
 *  - `isNoResultScoresOnlyUpdate` (puller.ts), the predicate that keeps such an update quiet;
 *  - `putNoResultScoresCarryingConfirmation` (repo.ts) on real DynamoDB's TransactWriteItems
 *    path (dynalite lacks it; the client is mocked): the result and the confirmation's carry go
 *    in ONE transaction, and each cancellation reason is handled as documented.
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
import type { StoredFixtureResult } from '../src/types.js';

delete process.env.DYNAMO_ENDPOINT;
process.env.TABLE_NAME = 'SmartClubNoResultCarryUnit';
process.env.AWS_REGION ??= 'af-south-1';
process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';

const ddb = mockClient(DynamoDBDocumentClient);
const repo = await import('../src/repo.js');
const { isNoResultScoresOnlyUpdate } = await import('../src/medicoach-sync/puller.js');

const T = 'dolphins';
const R0 = '2026-10-04T14:31:58.000Z';
const R1 = '2026-10-04T18:00:00.000Z';
const prior: StoredFixtureResult = {
  seriesId: 's1',
  fixtureId: 'f1',
  ref: `smartclub:${T}:fixture:s1:f1`,
  orderAt: R0,
  homeScore: null,
  awayScore: null,
  summary: 'Match abandoned',
  winner: 'none',
  method: 'abandoned',
  noResult: true,
  resultSource: 'live',
  recordedAt: R0,
  scoringSide: 'home',
  storedAt: R0,
};
const incoming = (over: Record<string, unknown> = {}) =>
  ({
    homeScore: '6/0 (1)',
    awayScore: null,
    summary: 'Match abandoned',
    winner: 'none',
    method: 'abandoned',
    noResult: true,
    source: 'live',
    recordedAt: R1,
    scoringSide: 'home',
    captainRef: null,
    medicoachMatchUrl: null,
    ...over,
  }) as never;

describe('isNoResultScoresOnlyUpdate', () => {
  test('a newer no-result that only adds scores', () => {
    assert.equal(isNoResultScoresOnlyUpdate(prior, incoming()), true);
    assert.equal(
      isNoResultScoresOnlyUpdate(
        { ...prior, homeScore: '6/0 (1)' },
        incoming({ homeScore: '8/0 (1.2)' }),
      ),
      true,
    );
  });
  test('anything else is an ordinary result', () => {
    const no: Array<[string, StoredFixtureResult | null, Record<string, unknown>]> = [
      ['first arrival', null, {}],
      ['a cleared prior', { ...prior, cleared: true }, {}],
      ['not newer', prior, { recordedAt: R0 }],
      ['older', prior, { recordedAt: '2026-10-04T10:00:00.000Z' }],
      ['no scores changed', prior, { homeScore: null }],
      ['now a result', prior, { noResult: false, winner: 'home', method: 'normal' }],
      [
        'was a result',
        { ...prior, noResult: false, winner: 'home', method: 'normal' },
        {
          noResult: true,
        },
      ],
      ['method changed', prior, { method: 'no-result' }],
      ['winner changed', prior, { winner: 'tie' }],
      ['summary changed', prior, { summary: 'No result' }],
      ['source changed', prior, { source: 'manual' }],
      ['scoring side changed', prior, { scoringSide: 'away' }],
      [
        'play arrived',
        prior,
        { play: { startedAt: null, endedAt: null, legalBalls: 6, deliveries: 6 } },
      ],
    ];
    for (const [what, p, over] of no)
      assert.equal(isNoResultScoresOnlyUpdate(p, incoming(over)), false, what);
  });
  test('play compared by value, not key order', () => {
    const play = { startedAt: null, endedAt: null, legalBalls: 6, deliveries: 6 };
    assert.equal(
      isNoResultScoresOnlyUpdate(
        { ...prior, play: { deliveries: 6, legalBalls: 6, endedAt: null, startedAt: null } },
        incoming({ play }),
      ),
      true,
    );
  });
});

const cancelled = (codes: string[]) =>
  new TransactionCanceledException({
    message: 'Transaction cancelled',
    $metadata: {},
    CancellationReasons: codes.map((Code) => ({ Code })),
  });
const confirmed = (recordedAt: string) => ({
  Item: {
    pk: 'x',
    sk: 'RESULTCONF#s1#f1',
    seriesId: 's1',
    fixtureId: 'f1',
    recordedAt,
    confirmedAt: '2026-10-04T16:00:00.000Z',
    confirmedBy: 'sub-office',
  },
});
/** No backoff in tests. */
const noWait = () => 0;
const item = { ...prior, homeScore: '6/0 (1)', recordedAt: R1, orderAt: R1, storedAt: R1 };

describe('putNoResultScoresCarryingConfirmation: the TransactWriteItems path', () => {
  beforeEach(() => ddb.reset());

  test('a confirmation of the previous stamp: result + carry in one transaction', async () => {
    ddb.on(GetCommand).resolves(confirmed(R0));
    ddb.on(TransactWriteCommand).resolves({});
    assert.equal(await repo.putNoResultScoresCarryingConfirmation(T, item, R0, noWait), true);
    const calls = ddb.commandCalls(TransactWriteCommand);
    assert.equal(calls.length, 1);
    const [put, carry] = calls[0].args[0].input.TransactItems!;
    assert.equal(put.Put?.ConditionExpression, 'attribute_not_exists(pk) OR orderAt < :o');
    assert.equal(put.Put?.Item?.homeScore, '6/0 (1)');
    assert.match(String(carry.Update?.Key?.sk), /^RESULTCONF#s1#f1$/);
    // Only the stamp moves: confirmer, time, note and correctedAt are kept.
    assert.equal(carry.Update?.UpdateExpression, 'SET recordedAt = :new');
    assert.deepEqual(carry.Update?.ExpressionAttributeValues, { ':new': R1, ':old': R0 });
    assert.equal(ddb.commandCalls(PutCommand).length, 0, 'never a separate put');
  });

  test('no confirmation, or one of another version: a plain conditional put', async () => {
    for (const got of [{}, confirmed('2026-10-01T00:00:00.000Z')]) {
      ddb.reset();
      ddb.on(GetCommand).resolves(got);
      ddb.on(PutCommand).resolves({});
      assert.equal(await repo.putNoResultScoresCarryingConfirmation(T, item, R0, noWait), true);
      assert.equal(ddb.commandCalls(TransactWriteCommand).length, 0);
      assert.equal(ddb.commandCalls(PutCommand).length, 1);
    }
  });

  test('cancelled [ConditionalCheckFailed, …]: not newer, nothing stored', async () => {
    ddb.on(GetCommand).resolves(confirmed(R0));
    ddb.on(TransactWriteCommand).rejects(cancelled(['ConditionalCheckFailed', 'None']));
    assert.equal(await repo.putNoResultScoresCarryingConfirmation(T, item, R0, noWait), false);
    assert.equal(ddb.commandCalls(PutCommand).length, 0);
  });

  test('cancelled [None, ConditionalCheckFailed]: the confirmation moved on; the result is stored plainly', async () => {
    ddb.on(GetCommand).resolves(confirmed(R0));
    ddb.on(TransactWriteCommand).rejects(cancelled(['None', 'ConditionalCheckFailed']));
    ddb.on(PutCommand).resolves({});
    assert.equal(await repo.putNoResultScoresCarryingConfirmation(T, item, R0, noWait), true);
    assert.equal(ddb.commandCalls(PutCommand).length, 1);
  });

  test('a TransactionConflict is retried (re-reading the confirmation) and can then succeed', async () => {
    ddb.on(GetCommand).resolves(confirmed(R0));
    ddb
      .on(TransactWriteCommand)
      .rejectsOnce(cancelled(['TransactionConflict', 'None']))
      .resolves({});
    assert.equal(await repo.putNoResultScoresCarryingConfirmation(T, item, R0, noWait), true);
    assert.equal(ddb.commandCalls(TransactWriteCommand).length, 2);
    assert.equal(ddb.commandCalls(GetCommand).length, 2);
    assert.equal(ddb.commandCalls(PutCommand).length, 0);
  });

  test('conflict retries back off by the delay given (25–100 ms jittered by default)', async () => {
    ddb.on(GetCommand).resolves(confirmed(R0));
    ddb.on(TransactWriteCommand).rejects(cancelled(['TransactionConflict', 'None']));
    ddb.on(PutCommand).resolves({});
    const waits: number[] = [];
    const t0 = Date.now();
    await repo.putNoResultScoresCarryingConfirmation(T, item, R0, () => {
      waits.push(5);
      return 5;
    });
    // One wait before each of the two retries, actually slept.
    assert.deepEqual(waits, [5, 5]);
    assert.ok(Date.now() - t0 >= 10);
  });

  test('still conflicting after two retries: the result is stored plainly, not thrown', async () => {
    ddb.on(GetCommand).resolves(confirmed(R0));
    ddb.on(TransactWriteCommand).rejects(cancelled(['None', 'TransactionConflict']));
    ddb.on(PutCommand).resolves({});
    assert.equal(await repo.putNoResultScoresCarryingConfirmation(T, item, R0, noWait), true);
    assert.equal(ddb.commandCalls(TransactWriteCommand).length, 3);
    assert.equal(ddb.commandCalls(PutCommand).length, 1);
  });

  test('a retry that finds the confirmation withdrawn stores plainly', async () => {
    ddb.on(GetCommand).resolvesOnce(confirmed(R0)).resolves({});
    ddb.on(TransactWriteCommand).rejects(cancelled(['TransactionConflict', 'None']));
    ddb.on(PutCommand).resolves({});
    assert.equal(await repo.putNoResultScoresCarryingConfirmation(T, item, R0, noWait), true);
    assert.equal(ddb.commandCalls(TransactWriteCommand).length, 1);
    assert.equal(ddb.commandCalls(PutCommand).length, 1);
  });

  test('any other cancellation, or a non-cancellation error, is thrown', async () => {
    ddb.on(GetCommand).resolves(confirmed(R0));
    ddb.on(TransactWriteCommand).rejects(cancelled(['ThrottlingError', 'None']));
    await assert.rejects(() => repo.putNoResultScoresCarryingConfirmation(T, item, R0, noWait));
    ddb.reset();
    ddb.on(GetCommand).resolves(confirmed(R0));
    ddb.on(TransactWriteCommand).rejects(new Error('network'));
    await assert.rejects(
      () => repo.putNoResultScoresCarryingConfirmation(T, item, R0, noWait),
      /network/,
    );
  });
});
