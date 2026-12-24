/**
 * Lost races on the Scouting write routes (ADR 0025), through the real Hono app with the AWS
 * (TransactWriteItems) repo path: DYNAMO_ENDPOINT is unset and the document client's `send` is
 * replaced by a script, so a test can make every read and write answer exactly as a lost race
 * would. dynalite cannot produce these interleavings on demand.
 *   - list add: two rounds both lost (`exists` then gone again, or replaced then removed) →
 *     409 `list_conflict`, nothing audited (never a 201 for an entry that was not written)
 *   - file commit: `exists` (a concurrent commit of the same fileId) whose row is gone on the
 *     re-read → 409 `commit_conflict`, nothing audited, the copied object removed
 *   - file commit: a transaction that throws keeps the pending upload (retryable) and removes
 *     the copied object only when the re-read finds no manifest row for the fileId
 *   - the read-before-write gets are strongly consistent
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

process.env.TABLE_NAME = 'ScoutRacesTest';
delete process.env.DYNAMO_ENDPOINT;
process.env.LOCAL_AUTH = '1';
process.env.STAGE = 'local';
process.env.USER_POOL_ID = 'test-pool';
process.env.UPLOADS_BUCKET = 'test-uploads';
process.env.AWS_REGION ??= 'af-south-1';
process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';
process.env.AWS_MAX_ATTEMPTS = '1';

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
const ccf = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });

const T = 'scoutraces';
const OPERATOR = Buffer.from(
  JSON.stringify({
    sub: 'op-1',
    email: 'operator@platform',
    memberships: [{ tenantId: '*', role: 'operator', clubIds: [] }],
  }),
).toString('base64');
const headers = { 'x-dev-auth': OPERATOR, 'content-type': 'application/json' };
const base = `/platform/tenants/${T}/scouting`;

const tenantItem = {
  tenant: T,
  branding: { name: 'Races union', title: 'Races', logoUrl: '', colors: {}, copy: {} },
  submissionDeadline: '2026-12-31',
  knownClubs: [],
  leagues: [],
  districts: [],
  features: { scouting: true },
};

/** Answers the tenant config read and the erasure-fence read (no fence); the rest goes to `rest`. */
const withTenant =
  (rest: Script): Script =>
  (s) => {
    const key = s.input.Key as { pk?: string; sk?: string } | undefined;
    if (s.name === 'GetCommand' && key?.sk === 'CONFIG') return { Item: tenantItem };
    if (s.name === 'GetCommand' && key?.sk === 'FENCE') return {};
    return rest(s);
  };

/** Any write that touched an audit partition (TENANT#<t>#AUDIT#…). */
const auditWrites = () =>
  sent.filter((s) => JSON.stringify(s.input).includes('#AUDIT#') && s.name !== 'QueryCommand');

let app: (typeof import('../src/index.js'))['app'];
let uploadsDir: string;

before(async () => {
  uploadsDir = await mkdtemp(path.join(tmpdir(), 'scouting-races-'));
  process.env.LOCAL_UPLOADS_DIR = uploadsDir;
  proto.send = async (cmd) => {
    const s = { name: cmd.constructor.name, input: cmd.input };
    sent.push(s);
    const out = script(s);
    if (out instanceof Error) throw out;
    return out;
  };
  app = (await import('../src/index.js')).app;
});
after(async () => {
  proto.send = realSend;
  await rm(uploadsDir, { recursive: true, force: true });
});

const addTo = (list: string, body: unknown) =>
  app.request(`${base}/lists/${list}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

describe('list add: two lost rounds', () => {
  test('sanity: the stubbed tenant answers (a plain add is a 201)', async () => {
    sent = [];
    script = withTenant(() => ({}));
    const res = await addTo('watchlist', { op: 'add', key: 'Sanity Check|Hub' });
    assert.equal(res.status, 201, await res.clone().text());
  });

  test('added elsewhere, then removed again before the second round: 409 list_conflict', async () => {
    sent = [];
    // Every entry read finds nothing; every add transaction finds the entry already there.
    script = withTenant((s) =>
      s.name === 'TransactWriteCommand' ? cancelled('ConditionalCheckFailed', 'None') : {},
    );
    const res = await addTo('watchlist', { op: 'add', key: 'Race Twice|Hub' });
    assert.equal(res.status, 409, await res.clone().text());
    const body = (await res.json()) as { code: string; message: string };
    assert.equal(body.code, 'list_conflict');
    assert.equal(body.message, 'The list changed at the same time — reload and try again.');
    assert.equal(sent.filter((s) => s.name === 'TransactWriteCommand').length, 2, 'two rounds');
    assert.deepEqual(auditWrites(), [], 'nothing audited');
  });

  test('a status change whose entry is removed in both rounds: 409 list_conflict', async () => {
    sent = [];
    const key = 'Race Status|Lions';
    script = withTenant((s) => {
      if (s.name === 'GetCommand')
        return { Item: { list: 'tracking', key, status: 'tracked', at: 'x', by: 'y' } };
      if (s.name === 'PutCommand') return ccf(); // replace: the entry is gone
      return {};
    });
    const res = await addTo('tracking', { op: 'add', key, status: 'called-up' });
    assert.equal(res.status, 409, await res.clone().text());
    assert.equal(((await res.json()) as { code: string }).code, 'list_conflict');
    assert.equal(sent.filter((s) => s.name === 'PutCommand').length, 2, 'two rounds');
    assert.deepEqual(auditWrites(), [], 'nothing audited');
  });

  test('lost once, won on the second round: 201 and audited', async () => {
    sent = [];
    let adds = 0;
    script = withTenant((s) =>
      s.name === 'TransactWriteCommand' && !JSON.stringify(s.input).includes('#AUDIT#')
        ? adds++ === 0
          ? cancelled('ConditionalCheckFailed', 'None')
          : {}
        : {},
    );
    const res = await addTo('watchlist', { op: 'add', key: 'Race Once|Hub' });
    assert.equal(res.status, 201, await res.clone().text());
    assert.ok(auditWrites().length > 0, 'audited');
  });

  test('the entry read is strongly consistent', async () => {
    sent = [];
    script = withTenant(() => ({}));
    await addTo('watchlist', { op: 'add', key: 'Consistent|Hub' });
    const read = sent.find(
      (s) =>
        s.name === 'GetCommand' &&
        String((s.input.Key as { sk: string }).sk).startsWith('LIST#watchlist#'),
    );
    assert.equal(read?.input.ConsistentRead, true);
  });
});

describe('file commit: exists, then gone', () => {
  const fileId = 'RACE-commit-aaaaaaaaaa';

  test('409 commit_conflict, nothing audited, the promoted copy removed', async () => {
    const pending = path.join(uploadsDir, 'scouting-pending', T, 'pro', `${fileId}.csv`);
    const final = path.join(uploadsDir, T, 'scouting', 'pro', `${fileId}.csv`);
    await mkdir(path.dirname(pending), { recursive: true });
    await writeFile(pending, 'match,team\n1,Race\n');
    sent = [];
    // No manifest row on either read; the commit transaction finds one (a concurrent commit).
    script = withTenant((s) =>
      s.name === 'TransactWriteCommand' ? cancelled('ConditionalCheckFailed', 'None') : {},
    );
    const res = await app.request(`${base}/files`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fileId, kind: 'pro', name: 'race.csv', summary: { matches: 1 } }),
    });
    assert.equal(res.status, 409, await res.clone().text());
    assert.equal(((await res.json()) as { code: string }).code, 'commit_conflict');
    assert.deepEqual(auditWrites(), [], 'nothing audited');
    await assert.rejects(stat(final), 'the promoted copy is removed');
    await assert.rejects(stat(pending), 'the pending upload is removed');
    // Both manifest reads (idempotency check and post-race re-read) are strongly consistent.
    const reads = sent.filter(
      (s) =>
        s.name === 'GetCommand' &&
        String((s.input.Key as { sk: string }).sk).startsWith('SCOUTFILE#'),
    );
    assert.equal(reads.length, 2);
    for (const r of reads) assert.equal(r.input.ConsistentRead, true);
  });

  test('a commit transaction that throws removes the promoted copy', async () => {
    const id = 'RACE-throws-aaaaaaaaaa';
    const pending = path.join(uploadsDir, 'scouting-pending', T, 'pro', `${id}.csv`);
    const final = path.join(uploadsDir, T, 'scouting', 'pro', `${id}.csv`);
    await mkdir(path.dirname(pending), { recursive: true });
    await writeFile(pending, 'match,team\n2,Throws\n');
    sent = [];
    script = withTenant((s) =>
      s.name === 'TransactWriteCommand'
        ? Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' })
        : {},
    );
    const res = await app.request(`${base}/files`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fileId: id, kind: 'pro', name: 'race.csv', summary: {} }),
    });
    assert.equal(res.status, 500);
    await assert.rejects(stat(final), 'no orphaned final object');
  });
});

describe('file commit: a transaction that throws', () => {
  const setup = async (id: string, csv: string) => {
    const pending = path.join(uploadsDir, 'scouting-pending', T, 'pro', `${id}.csv`);
    const final = path.join(uploadsDir, T, 'scouting', 'pro', `${id}.csv`);
    await mkdir(path.dirname(pending), { recursive: true });
    await writeFile(pending, csv);
    return { pending, final, sha: createHash('sha256').update(csv).digest('hex') };
  };
  const commit = (id: string) =>
    app.request(`${base}/files`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fileId: id, kind: 'pro', name: 'race.csv', summary: {} }),
    });
  const throttled = () =>
    Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
  const isManifestRead = (s: Sent) =>
    s.name === 'GetCommand' &&
    String((s.input.Key as { sk?: string }).sk ?? '').startsWith('SCOUTFILE#');
  const row = (id: string, sha256: string, objectKey: string) => ({
    fileId: id,
    kind: 'pro',
    name: 'race.csv',
    bytes: 1,
    sha256,
    summary: {},
    uploadedAt: '2026-01-01T00:00:00.000Z',
    uploadedBy: 'someone@platform',
    objectKey,
  });

  test('keeps the pending upload, so a retried commit succeeds', async () => {
    const id = 'RACE-retry-aaaaaaaaaaa';
    const { pending, final } = await setup(id, 'match,team\n3,Retry\n');
    sent = [];
    script = withTenant((s) => (s.name === 'TransactWriteCommand' ? throttled() : {}));
    const first = await commit(id);
    assert.equal(first.status, 500);
    await stat(pending); // still there: the client can retry the commit
    await assert.rejects(stat(final), 'no orphaned final object');
    sent = [];
    script = withTenant(() => ({}));
    const retry = await commit(id);
    assert.equal(retry.status, 201, await retry.clone().text());
    await stat(final);
    await assert.rejects(stat(pending), 'the pending upload is removed after the commit');
  });

  test('the row landed anyway (same bytes): 200 with the stored file, the object kept', async () => {
    const id = 'RACE-landed-aaaaaaaaaa';
    const { final, sha } = await setup(id, 'match,team\n4,Landed\n');
    sent = [];
    let threw = false;
    script = withTenant((s) => {
      if (s.name === 'TransactWriteCommand') {
        threw = true;
        return throttled();
      }
      // Before the transaction: no row. After it threw: the row is there (it committed).
      if (isManifestRead(s) && threw)
        return { Item: row(id, sha, `local/${T}/scouting/pro/${id}.csv`) };
      return {};
    });
    const res = await commit(id);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(((await res.json()) as { fileId: string }).fileId, id);
    await stat(final); // the manifest row names it: never removed
  });

  test('a row with other bytes landed: 500, the object kept', async () => {
    const id = 'RACE-other-aaaaaaaaaaa';
    const { final } = await setup(id, 'match,team\n5,Other\n');
    sent = [];
    let threw = false;
    script = withTenant((s) => {
      if (s.name === 'TransactWriteCommand') {
        threw = true;
        return throttled();
      }
      if (isManifestRead(s) && threw)
        return { Item: row(id, 'f'.repeat(64), `local/${T}/scouting/pro/${id}.csv`) };
      return {};
    });
    const res = await commit(id);
    assert.equal(res.status, 500);
    await stat(final); // a manifest row names this key: not removed
  });
});
