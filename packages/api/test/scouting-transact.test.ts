/**
 * The TransactWriteItems path of the Scouting repo writes (ADR 0025) — the one AWS runs.
 * dynalite has no TransactWriteItems, so the int tests exercise the sequential fallback; here
 * DYNAMO_ENDPOINT is unset and the document client's `send` is replaced by a script, so each
 * test pins the transaction the repo sends and how it reads each cancellation:
 *   - file commit: manifest Put + SCOUTSHA# Put, both attribute_not_exists; [_, CCF] → read the
 *     claim → duplicate; [CCF, _] → exists; TransactionConflict → retried
 *     (at most three attempts, then an error naming the tenant, file and cancellation codes);
 *     a taken claim that names no other file is refused with the same context
 *   - file delete: both rows in one transaction, the claim only while it names the file; a
 *     claim naming another file → the manifest row alone; TransactionConflict → retried
 *   - list add: entry Put + count `ADD n :1` under `n < :max`; [_, CCF] → full; [CCF, _] → exists
 *   - list remove: Get, then Delete + `ADD n :-1`; [CCF, _] → already gone
 *   - every read that decides a conditional write is strongly consistent
 *   - settings: the Put is conditioned on the version read
 *
 * DynamoDB Local (which runs real transactions) is not used: it needs Docker or a Java runtime,
 * and neither is part of this repo's toolchain. These scripts pin each cancellation instead.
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

  test('a conflict, then the claim is taken on the retry: the duplicate', async () => {
    sent = [];
    let n = 0;
    script = (s) =>
      s.name === 'TransactWriteCommand'
        ? n++ === 0
          ? cancelled('TransactionConflict', 'TransactionConflict')
          : cancelled('None', 'ConditionalCheckFailed')
        : { Item: { fileId: 'file-other', name: 'first.csv' } };
    assert.deepEqual(await repo.commitScoutFile(T, file), {
      ok: false,
      reason: 'duplicate',
      existing: { fileId: 'file-other', name: 'first.csv' },
    });
    assert.deepEqual(
      sent.map((s) => s.name),
      ['TransactWriteCommand', 'TransactWriteCommand', 'GetCommand'],
    );
    // The claim read is strongly consistent.
    assert.equal(sent[2].input.ConsistentRead, true);
  });

  test('a conflict, then the manifest row exists on the retry: exists', async () => {
    let n = 0;
    script = () =>
      n++ === 0 ? cancelled('None', 'TransactionConflict') : cancelled('ConditionalCheckFailed');
    assert.deepEqual(await repo.commitScoutFile(T, file), { ok: false, reason: 'exists' });
  });

  test('three conflicts: an error naming the tenant, the file and the codes (cause kept)', async () => {
    sent = [];
    const last = cancelled('None', 'TransactionConflict');
    script = () => last;
    const err = await repo.commitScoutFile(T, file).then(
      () => assert.fail('should throw'),
      (e: Error) => e,
    );
    assert.equal(sent.length, 3);
    assert.match(err.message, /commitScoutFile scouttx\/pro\/file-aaaaaaaaaaaaaaaa/);
    assert.match(err.message, /cancellation: None, TransactionConflict/);
    assert.equal(err.cause, last);
  });

  test('a claim taken by no other file (it names this one, or is gone): refused with context', async () => {
    for (const claim of [{ Item: { fileId: file.fileId, name: 'cards.csv' } }, {}]) {
      const cancel = cancelled('None', 'ConditionalCheckFailed');
      script = (s) => (s.name === 'TransactWriteCommand' ? cancel : claim);
      const err = await repo.commitScoutFile(T, file).then(
        () => assert.fail('should throw'),
        (e: Error) => e,
      );
      assert.match(err.message, /commitScoutFile scouttx\/pro\/file-aaaaaaaaaaaaaaaa/);
      assert.match(err.message, /cancellation: None, ConditionalCheckFailed/);
      assert.match(err.message, /names no other file/);
      assert.equal(err.cause, cancel);
    }
  });

  test('an error that is not a cancellation is rethrown as it was', async () => {
    const boom = Object.assign(new Error('throttled'), {
      name: 'ProvisionedThroughputExceededException',
    });
    script = () => boom;
    await assert.rejects(repo.commitScoutFile(T, file), (e) => e === boom);
  });
});

describe('strongly consistent reads before writes', () => {
  test('getScoutFile and findScoutFile (BatchGet, per table)', async () => {
    sent = [];
    script = (s) => (s.name === 'BatchGetCommand' ? { Responses: { ScoutTransactTest: [] } } : {});
    await repo.getScoutFile(T, 'pro', file.fileId);
    await repo.findScoutFile(T, file.fileId);
    assert.equal(sent[0].input.ConsistentRead, true);
    const items = sent[1].input.RequestItems as Record<string, { ConsistentRead?: boolean }>;
    assert.equal(items.ScoutTransactTest.ConsistentRead, true);
  });

  test('getScoutListEntry (and so deleteScoutListEntry)', async () => {
    sent = [];
    script = () => ({});
    await repo.getScoutListEntry(T, 'watchlist', entry.key);
    assert.equal(sent[0].input.ConsistentRead, true);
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

  test('the claim names another file: the manifest row is deleted on its own', async () => {
    sent = [];
    script = (s) =>
      s.name === 'TransactWriteCommand' ? cancelled('None', 'ConditionalCheckFailed') : {};
    await repo.deleteScoutFile(T, file);
    assert.deepEqual(
      sent.map((s) => s.name),
      ['TransactWriteCommand', 'DeleteCommand'],
    );
    assert.deepEqual(sent[1].input.Key, {
      pk: `TENANT#${T}#SCOUTFILE`,
      sk: 'SCOUTFILE#pro#file-aaaaaaaaaaaaaaaa',
    });
    assert.equal(sent[1].input.ConditionExpression, undefined);
  });

  test('a TransactionConflict is retried; three are an error with context', async () => {
    sent = [];
    let n = 0;
    script = () => (n++ === 0 ? cancelled('TransactionConflict', 'None') : {});
    await repo.deleteScoutFile(T, file);
    assert.equal(sent.length, 2);

    sent = [];
    const last = cancelled('TransactionConflict', 'None');
    script = () => last;
    const err = await repo.deleteScoutFile(T, file).then(
      () => assert.fail('should throw'),
      (e: Error) => e,
    );
    assert.equal(sent.length, 3);
    assert.match(err.message, /deleteScoutFile scouttx\/pro\/file-aaaaaaaaaaaaaaaa/);
    assert.equal(err.cause, last);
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

  test('add: a conflict is retried, and the retry can find the key taken (round 1)', async () => {
    sent = [];
    let n = 0;
    script = () =>
      n++ === 0
        ? cancelled('TransactionConflict', 'None')
        : cancelled('ConditionalCheckFailed', 'None');
    assert.equal(await repo.addScoutListEntry(T, entry, 2000), 'exists');
    assert.equal(sent.length, 2);
    n = 0;
    script = () =>
      n++ === 0
        ? cancelled('None', 'TransactionConflict')
        : cancelled('None', 'ConditionalCheckFailed');
    assert.equal(await repo.addScoutListEntry(T, entry, 2000), 'full');
  });

  test('remove: a conflict is retried', async () => {
    sent = [];
    let n = 0;
    script = (s) =>
      s.name === 'GetCommand'
        ? { Item: { ...entry } }
        : n++ === 0
          ? cancelled('TransactionConflict', 'None')
          : {};
    assert.deepEqual(await repo.deleteScoutListEntry(T, 'watchlist', entry.key), entry);
    assert.deepEqual(
      sent.map((s) => s.name),
      ['GetCommand', 'TransactWriteCommand', 'TransactWriteCommand'],
    );
  });

  test('remove: gone between the read and the write is a no-op', async () => {
    script = (s) =>
      s.name === 'GetCommand'
        ? { Item: { ...entry } }
        : cancelled('ConditionalCheckFailed', 'None');
    assert.equal(await repo.deleteScoutListEntry(T, 'watchlist', entry.key), null);
  });
});

describe('scouting settings version', () => {
  test('the first save needs no stored version; later ones the version read', async () => {
    sent = [];
    script = () => ({});
    const settings = {
      unions: [],
      tierKeywords: { highSchool: [], premier: [] },
      schoolCompetitions: [],
      websportsMinLeagueGames: 10,
    };
    assert.equal(await repo.putScoutSettings(T, settings, 'op', 0), 1);
    assert.equal(sent[0].input.ConditionExpression, 'attribute_not_exists(#v)');
    assert.equal((sent[0].input.Item as { version: number }).version, 1);
    assert.equal(await repo.putScoutSettings(T, settings, 'op', 4), 5);
    assert.equal(sent[1].input.ConditionExpression, '#v = :v');
    assert.deepEqual(sent[1].input.ExpressionAttributeValues, { ':v': 4 });
    script = () => Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' });
    assert.equal(await repo.putScoutSettings(T, settings, 'op', 4), null);
  });

  test('the read is strongly consistent; a row without a version is version 0', async () => {
    sent = [];
    script = () => ({ Item: { pk: 'p', sk: 's', unions: ['Gauteng'] } });
    const got = await repo.getScoutSettingsVersioned(T);
    assert.equal(got.version, 0);
    assert.deepEqual(got.settings.unions, ['Gauteng']);
    assert.equal('version' in got.settings, false);
    assert.equal(sent[0].input.ConsistentRead, true);
  });
});
