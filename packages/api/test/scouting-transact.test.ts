/**
 * The TransactWriteItems path of the Scouting repo writes (ADR 0025) — the one AWS runs.
 * dynalite has no TransactWriteItems, so the int tests exercise the sequential fallback; here
 * DYNAMO_ENDPOINT is unset and the document client's `send` is replaced by a script, so each
 * test pins the transaction the repo sends and how it reads each cancellation:
 *   - file commit: manifest Put + SCOUTSHA# Put, both attribute_not_exists; [_, CCF] → read the
 *     claim → duplicate; [CCF, _] → exists; TransactionConflict → retried
 *   - file delete: both rows in one transaction, the claim only while it names the file
 *   - list add: entry Put + count `ADD n :1` under `n < :max`; [_, CCF] → full; [CCF, _] → exists
 *   - list remove: Get, then Delete + `ADD n :-1`; [CCF, _] → already gone
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

process.env.TABLE_NAME = 'ScoutTransactTest';
delete process.env.DYNAMO_ENDPOINT;
process.env.AWS_REGION ??= 'af-south-1';
process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';

type Sent = { name: string; input: Record<string, unknown> };
type Script = (cmd: Sent) => Record<string, unknown> | Error;

const proto = DynamoDBDocumentClient.prototype as unknown as {
  send: (cmd: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }) => Promise<unknown>;
};
const realSend = proto.send;
let sent: Sent[] = [];
let script: Script = () => ({});

const cancelled = (...codes: string[]) =>
  Object.assign(new Error('Transaction cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

let repo: typeof import('../src/repo.js');

before(async () => {
  proto.send = async (cmd) => {
    const s = { name: cmd.constructor.name, input: cmd.input };
    sent.push(s);
    const out = script(s);
    if (out instanceof Error) throw out;
    return out;
  };
  repo = await import('../src/repo.js');
});
after(() => {
  proto.send = realSend;
});

const T = 'scouttx';
const file = {
  fileId: 'file-aaaaaaaaaaaaaaaa',
  kind: 'pro' as const,
  name: 'cards.csv',
  bytes: 10,
  sha256: 'a'.repeat(64),
  summary: { matches: 1 },
  uploadedAt: '2026-12-01T00:00:00.000Z',
  uploadedBy: 'operator@platform',
  objectKey: `${T}/scouting/pro/file-aaaaaaaaaaaaaaaa.csv`,
} as unknown as import('../src/scouting-source.js').StoredScoutFile;
const entry = { list: 'watchlist' as const, key: 'A Player|Hub', at: 'now', by: 'op' };

type TxItem = Record<
  string,
  { Key?: Record<string, string>; Item?: Record<string, unknown> } & Record<string, unknown>
>;
const txItems = (s: Sent) => s.input.TransactItems as TxItem[];

describe('commitScoutFile (transaction)', () => {
  test('one transaction: the manifest row and the sha claim, neither overwritten', async () => {
    sent = [];
    script = () => ({});
    assert.deepEqual(await repo.commitScoutFile(T, file), { ok: true });
    assert.deepEqual(
      sent.map((s) => s.name),
      ['TransactWriteCommand'],
    );
    const [manifest, sha] = txItems(sent[0]);
    assert.equal(manifest.Put.Item!.sk, 'SCOUTFILE#pro#file-aaaaaaaaaaaaaaaa');
    assert.equal(manifest.Put.ConditionExpression, 'attribute_not_exists(pk)');
    assert.equal(sha.Put.Item!.pk, `TENANT#${T}#SCOUTFILE`);
    assert.equal(sha.Put.Item!.sk, `SCOUTSHA#${'a'.repeat(64)}`);
    assert.equal(sha.Put.Item!.fileId, file.fileId);
    assert.equal(sha.Put.Item!.name, 'cards.csv');
    assert.equal(sha.Put.ConditionExpression, 'attribute_not_exists(pk)');
  });

  test('the claim is taken: read it and answer the duplicate', async () => {
    sent = [];
    script = (s) =>
      s.name === 'TransactWriteCommand'
        ? cancelled('None', 'ConditionalCheckFailed')
        : { Item: { fileId: 'file-other', name: 'first.csv' } };
    assert.deepEqual(await repo.commitScoutFile(T, file), {
      ok: false,
      reason: 'duplicate',
      existing: { fileId: 'file-other', name: 'first.csv' },
    });
    assert.deepEqual(
      sent.map((s) => s.name),
      ['TransactWriteCommand', 'GetCommand'],
    );
  });

  test('the manifest row exists: an idempotent re-commit, nothing read', async () => {
    sent = [];
    script = () => cancelled('ConditionalCheckFailed', 'ConditionalCheckFailed');
    assert.deepEqual(await repo.commitScoutFile(T, file), { ok: false, reason: 'exists' });
    assert.equal(sent.length, 1);
  });

  test('a TransactionConflict is retried', async () => {
    sent = [];
    let n = 0;
    script = () => (n++ === 0 ? cancelled('None', 'TransactionConflict') : {});
    assert.deepEqual(await repo.commitScoutFile(T, file), { ok: true });
    assert.equal(sent.length, 2);
  });
});

describe('deleteScoutFile (transaction)', () => {
  test('both rows in one transaction; the claim only while it names this file', async () => {
    sent = [];
    script = () => ({});
    await repo.deleteScoutFile(T, file);
    assert.equal(sent.length, 1);
    const [manifest, sha] = txItems(sent[0]);
    assert.equal(manifest.Delete.Key!.sk, 'SCOUTFILE#pro#file-aaaaaaaaaaaaaaaa');
    assert.equal(sha.Delete.Key!.sk, `SCOUTSHA#${'a'.repeat(64)}`);
    assert.equal(sha.Delete.ConditionExpression, 'attribute_not_exists(pk) OR fileId = :f');
    assert.deepEqual(sha.Delete.ExpressionAttributeValues, { ':f': file.fileId });
  });
});

describe('shared list count (transaction)', () => {
  test('add: entry Put + count ADD under the cap, in one transaction', async () => {
    sent = [];
    script = () => ({});
    assert.equal(await repo.addScoutListEntry(T, entry, 2000), 'added');
    assert.equal(sent.length, 1);
    const [put, bump] = txItems(sent[0]);
    assert.equal(put.Put.ConditionExpression, 'attribute_not_exists(pk)');
    assert.match(String(put.Put.Item!.sk), /^LIST#watchlist#[0-9a-f]{40}$/);
    assert.deepEqual(bump.Update.Key, { pk: `TENANT#${T}#SCOUTLIST`, sk: 'COUNT#watchlist' });
    assert.equal(bump.Update.UpdateExpression, 'ADD n :one');
    assert.equal(bump.Update.ConditionExpression, 'attribute_not_exists(n) OR n < :max');
    assert.deepEqual(bump.Update.ExpressionAttributeValues, { ':one': 1, ':max': 2000 });
  });

  test('add: a failed count condition is list_full, a failed entry condition is exists', async () => {
    script = () => cancelled('None', 'ConditionalCheckFailed');
    assert.equal(await repo.addScoutListEntry(T, entry, 2000), 'full');
    script = () => cancelled('ConditionalCheckFailed', 'None');
    assert.equal(await repo.addScoutListEntry(T, entry, 2000), 'exists');
  });

  test('remove: Get, then Delete + count decrement in one transaction', async () => {
    sent = [];
    script = (s) => (s.name === 'GetCommand' ? { Item: { ...entry, pk: 'p', sk: 's' } } : {});
    assert.deepEqual(await repo.deleteScoutListEntry(T, 'watchlist', entry.key), entry);
    assert.deepEqual(
      sent.map((s) => s.name),
      ['GetCommand', 'TransactWriteCommand'],
    );
    const [del, drop] = txItems(sent[1]);
    assert.equal(del.Delete.ConditionExpression, 'attribute_exists(pk)');
    assert.equal(drop.Update.UpdateExpression, 'ADD n :minus');
    assert.deepEqual(drop.Update.ExpressionAttributeValues, { ':minus': -1 });
  });

  test('remove: gone between the read and the write is a no-op', async () => {
    script = (s) =>
      s.name === 'GetCommand'
        ? { Item: { ...entry } }
        : cancelled('ConditionalCheckFailed', 'None');
    assert.equal(await repo.deleteScoutListEntry(T, 'watchlist', entry.key), null);
  });
});
