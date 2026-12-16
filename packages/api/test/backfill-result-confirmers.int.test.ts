/**
 * The confirmer backfill (ADR 0025, erasure) against in-process dynalite: confirmations and
 * pending corrections holding an email are rewritten to the account's opaque id (`sub`), an
 * unmappable email to `former-staff`; dry run by default; per-series Queries only (never a
 * scan); re-runs are no-ops; a row changed meanwhile is left alone.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { Series, TenantConfig } from '../src/types.js';
import { dynaliteEnv, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = 4915; // unique
const TABLE = 'SmartClubBackfillConfirmersTest';
dynaliteEnv(DDB_PORT, TABLE);

const T = 'dolphins';
let ddb: Server;
let repo: typeof import('../src/repo.js');
let cli: typeof import('../src/backfill-result-confirmers.js');

const series = (id: string) =>
  ({
    id,
    name: `Series ${id}`,
    teams: ['a', 'b'],
    fixtures: [
      { id: 'f1', round: 1, date: '2026-12-01', home: 'a', away: 'b' },
      { id: 'f2', round: 1, date: '2026-12-01', home: 'b', away: 'a' },
    ],
    kind: 'series',
    version: 1,
  }) as unknown as Series;

const conf = (seriesId: string, fixtureId: string, confirmedBy: string) => ({
  seriesId,
  fixtureId,
  recordedAt: '2026-12-01T10:00:00.000Z',
  confirmedAt: '2026-12-01T12:00:00.000Z',
  confirmedBy,
});

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
  cli = await import('../src/backfill-result-confirmers.js');
  await repo.putTenantConfig({
    tenant: T,
    branding: { name: 'Dolphins', title: 'Dolphins', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
  } as unknown as TenantConfig);
  await repo.putUser({
    sub: 'sub-office',
    email: 'Office@Union.test',
    memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
    onboardingSeen: {},
  });
  // An operator with no membership in this tenant any more.
  await repo.putUser({
    sub: 'sub-operator',
    email: 'ops@platform.test',
    memberships: [{ tenantId: '*', role: 'operator', clubIds: [] }],
    onboardingSeen: {},
  });
  await repo.putSeries(T, series('s1'));
  await repo.putSeries(T, series('s2'));
  await repo.putResultConfirmation(T, conf('s1', 'f1', 'office@union.test'));
  await repo.putResultConfirmation(T, conf('s1', 'f2', 'gone@union.test'));
  await repo.putResultConfirmation(T, conf('s2', 'f1', 'ops@platform.test'));
  // Already an id: untouched.
  await repo.putResultConfirmation(T, conf('s2', 'f2', 'sub-office'));
  await repo.putPendingCorrection(T, {
    seriesId: 's1',
    fixtureId: 'f1',
    idempotencyKey: 'key-backfill-1',
    correctedAt: '2026-12-01T11:00:00.000Z',
    correctedBy: 'office@union.test',
    expectedRecordedAt: '2026-12-01T10:00:00.000Z',
    resultText: 'Alpha won',
  });
});

after(async () => {
  await stopDynalite(ddb);
});

describe('backfill-result-confirmers', () => {
  test('emails map case-insensitively; one held by two accounts is ambiguous', () => {
    const map = cli.emailToSub([
      { sub: 'a', email: 'X@y.test' },
      { sub: 'b', email: 'dup@y.test' },
      { sub: 'c', email: 'DUP@y.test' },
    ]);
    assert.equal(cli.confirmerIdFor('x@Y.test', map), 'a');
    assert.equal(cli.confirmerIdFor('dup@y.test', map), 'former-staff');
    assert.equal(cli.confirmerIdFor('nobody@y.test', map), 'former-staff');
  });

  test('a dry run plans every rewrite and writes nothing', async () => {
    const out = await cli.backfillResultConfirmers(repo, T, { confirm: false });
    assert.equal(out.series, 2);
    assert.equal(out.alreadyIds, 1);
    assert.equal(out.written, 0);
    const plan = out.rewrites.map((r) => `${r.kind} ${r.seriesId}/${r.fixtureId} → ${r.to}`);
    assert.deepEqual(plan.sort(), [
      'confirmation s1/f1 → sub-office',
      'confirmation s1/f2 → former-staff',
      'confirmation s2/f1 → sub-operator',
      'pending s1/f1 → sub-office',
    ]);
    assert.equal(out.unmapped, 1);
    assert.equal(
      (await repo.getResultConfirmation(T, 's1', 'f1'))?.confirmedBy,
      'office@union.test',
    );
  });

  test('--confirm rewrites the rows (Query and conditional writes only, never a scan); a re-run is a no-op', async () => {
    const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
    const original = DynamoDBDocumentClient.prototype.send;
    const sent: string[] = [];
    DynamoDBDocumentClient.prototype.send = function (this: unknown, command: unknown, ...rest) {
      sent.push((command as { constructor: { name: string } }).constructor.name);
      return (original as (...a: unknown[]) => unknown).call(this, command, ...rest);
    } as typeof original;
    let out;
    try {
      out = await cli.backfillResultConfirmers(repo, T, { confirm: true });
    } finally {
      DynamoDBDocumentClient.prototype.send = original;
    }
    assert.equal(out.written, 4);
    assert.equal(sent.filter((n) => /Scan/.test(n)).length, 0, sent.join(', '));
    assert.ok(sent.includes('QueryCommand'));
    assert.equal((await repo.getResultConfirmation(T, 's1', 'f1'))?.confirmedBy, 'sub-office');
    assert.equal((await repo.getResultConfirmation(T, 's1', 'f2'))?.confirmedBy, 'former-staff');
    assert.equal((await repo.getResultConfirmation(T, 's2', 'f1'))?.confirmedBy, 'sub-operator');
    assert.equal((await repo.getResultConfirmation(T, 's2', 'f2'))?.confirmedBy, 'sub-office');
    assert.equal((await repo.getPendingCorrection(T, 's1', 'f1'))?.correctedBy, 'sub-office');
    // Nothing else on the rows changed.
    assert.equal(
      (await repo.getResultConfirmation(T, 's1', 'f1'))?.recordedAt,
      conf('', '', '').recordedAt,
    );

    const again = await cli.backfillResultConfirmers(repo, T, { confirm: true });
    assert.equal(again.rewrites.length, 0);
    assert.equal(again.alreadyIds, 5);
  });

  test('a row re-confirmed meanwhile (no longer the email read) is left alone', async () => {
    await repo.putResultConfirmation(T, conf('s1', 'f1', 'office@union.test'));
    // Another admin confirms between the read and the write.
    assert.equal(
      await repo.rewriteResultConfirmer(T, 's1', 'f1', 'someone-else@union.test', 'sub-x'),
      false,
    );
    assert.equal(
      (await repo.getResultConfirmation(T, 's1', 'f1'))?.confirmedBy,
      'office@union.test',
    );
    const out = await cli.backfillResultConfirmers(repo, T, { confirm: true });
    assert.equal(out.written, 1);
  });

  test('the stage guard: the shell stage, from SST_STAGE or SST_RESOURCE_App', () => {
    assert.equal(cli.resolveStage({ SST_STAGE: 'prod' }), 'prod');
    assert.equal(cli.resolveStage({ SST_RESOURCE_App: '{"name":"x","stage":"dev"}' }), 'dev');
    assert.equal(cli.resolveStage({}), null);
  });
});
