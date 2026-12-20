/**
 * Canary ID numbers (security plan Task 0.2.3) and the EMF metric line. Pure: no table.
 *
 * A canary ID must pass every check the platform makes on an RSA ID (a real date, the Luhn
 * digit), so a registration or clearance lookup with it reaches the canary check, while using a
 * citizenship digit Home Affairs never issues (3–9), so it is never a real person's number.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { luhnValid } from '../src/roster-normalize.js';
import { dobFromSaId } from '../src/player-identity.js';
import { emitMetric, setMetricSinkForTests } from '../src/metrics.js';

// canary.ts imports repo.ts, which needs a table name at load (no table is ever touched here).
process.env.TABLE_NAME ??= 'CanaryUnitTest';
const { CANARY_CITIZENSHIP_DIGITS, isCanaryRangeSaId, makeCanarySaId, saIdCheckDigit } =
  await import('../src/canary.js');

test('saIdCheckDigit agrees with the platform Luhn check on real-format IDs', () => {
  for (const id of ['8001015009087', '9202204720083', '0805145800084']) {
    assert.equal(luhnValid(id), true, id);
    assert.equal(saIdCheckDigit(id.slice(0, 12)), id[12], id);
  }
});

test('canary IDs pass the platform checks and use an unissued citizenship digit', () => {
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  for (let i = 0; i < 200; i++) {
    const id = makeCanarySaId(
      { year: 2005 + (i % 10), month: 1 + (i % 12), day: 1 + (i % 28) },
      rand,
    );
    assert.match(id, /^\d{13}$/);
    assert.equal(luhnValid(id), true, `${id} Luhn`);
    assert.ok(dobFromSaId(id), `${id} has a real date`);
    assert.ok((CANARY_CITIZENSHIP_DIGITS as readonly string[]).includes(id[10]), id);
    assert.equal(id[11], '8');
    assert.equal(isCanaryRangeSaId(id), true);
  }
});

test('issued citizenship digits (0, 1, 2) are never in the canary range', () => {
  for (const id of ['8001015009087', '9202204720083', '0805145800084'])
    assert.equal(isCanaryRangeSaId(id), false, id);
});

test('emitMetric writes one EMF line under SmartClub with a Stage dimension set', () => {
  const lines: string[] = [];
  setMetricSinkForTests((l) => lines.push(l));
  try {
    emitMetric('RegistrationLookup', { Via: 'link' });
    emitMetric('ClearanceRequest');
  } finally {
    setMetricSinkForTests(null);
  }
  assert.equal(lines.length, 2);
  const [a, b] = lines.map((l) => JSON.parse(l));
  assert.equal(a._aws.CloudWatchMetrics[0].Namespace, 'SmartClub');
  assert.deepEqual(a._aws.CloudWatchMetrics[0].Dimensions, [['Stage'], ['Stage', 'Via']]);
  assert.equal(a.RegistrationLookup, 1);
  assert.equal(a.Via, 'link');
  assert.ok('Stage' in a);
  assert.deepEqual(b._aws.CloudWatchMetrics[0].Dimensions, [['Stage']]);
});

test('emitMetric is silent outside Lambda when no sink is set', () => {
  const was = process.env.AWS_LAMBDA_FUNCTION_NAME;
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  const orig = console.log;
  let printed = 0;
  console.log = () => void printed++;
  try {
    emitMetric('ClearanceRequest');
  } finally {
    console.log = orig;
    if (was !== undefined) process.env.AWS_LAMBDA_FUNCTION_NAME = was;
  }
  assert.equal(printed, 0);
});
