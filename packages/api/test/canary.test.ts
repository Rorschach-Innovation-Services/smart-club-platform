/**
 * Canary key tags, the tenant-scoped classifier, the config read bounds, and decoy ID numbers
 * (security plan Task 0.2.3). Pure: the config loader and the secret are injected; no table.
 *
 * A decoy ID must pass every check the platform makes on an RSA ID (a real date, the Luhn digit)
 * AND look exactly like a junior citizen's (citizenship 0, then 8, a uniform sequence), so no
 * digit gives it away. That it is not a real person's number is enforced at seed time
 * (seed-canaries.test.ts), not by the format.
 */
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { luhnValid } from '../src/roster-normalize.js';
import { dobFromSaId, playerNaturalKey } from '../src/player-identity.js';
import { emitMetric, setMetricSinkForTests } from '../src/metrics.js';

// canary.ts imports repo.ts lazily; set a table name anyway (no table is ever touched here).
process.env.TABLE_NAME ??= 'CanaryUnitTest';
const canary = await import('../src/canary.js');
const { makeCanarySaId, saIdCheckDigit, canaryKeyTag } = canary;

const SECRET = 'unit-test-canary-secret';
const DECOY = 'decoy-union';
const REAL = 'real-union';
const canaryNk = playerNaturalKey({ idNumber: '0903215003089' });
const realNk = playerNaturalKey({ idNumber: '0805145800084' });

function withConfig(row: unknown, secret: string | null = SECRET) {
  canary.setCanaryLoaderForTests(async () => row as never);
  canary.setCanarySecretForTests(() => secret);
}

function captureMetrics(): string[] {
  const lines: string[] = [];
  setMetricSinkForTests((l) => lines.push(l));
  return lines;
}

afterEach(() => {
  canary.setCanaryLoaderForTests(null);
  canary.setCanarySecretForTests(null);
  setMetricSinkForTests(null);
});

test('saIdCheckDigit agrees with the platform Luhn check on real-format IDs', () => {
  for (const id of ['8001015009087', '9202204720083', '0805145800084']) {
    assert.equal(luhnValid(id), true, id);
    assert.equal(saIdCheckDigit(id.slice(0, 12)), id[12], id);
  }
});

test("decoy IDs look exactly like a junior citizen's: real date, Luhn, citizenship 0, then 8", () => {
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const sequenceDigits = new Set<string>();
  const genders = new Set<string>();
  for (let i = 0; i < 500; i++) {
    const id = makeCanarySaId(
      { year: 2008 + (i % 6), month: 1 + (i % 12), day: 1 + (i % 28) },
      rand,
    );
    assert.match(id, /^\d{13}$/);
    assert.equal(luhnValid(id), true, `${id} Luhn`);
    assert.ok(dobFromSaId(id), `${id} has a real date`);
    assert.equal(id[10], '0', `${id} citizenship`);
    assert.equal(id[11], '8', id);
    for (const d of id.slice(6, 10)) sequenceDigits.add(d);
    genders.add(Number(id[6]) >= 5 ? 'M' : 'F');
  }
  // The sequence is uniform: every digit appears, both gender blocks are used.
  assert.equal(sequenceDigits.size, 10);
  assert.equal(genders.size, 2);
});

describe('key tags', () => {
  test('a tag is a keyed HMAC: never the natural key, and different under another secret', () => {
    const tag = canaryKeyTag(SECRET, canaryNk);
    assert.match(tag, /^[0-9a-f]{64}$/);
    assert.notEqual(tag, canaryNk);
    assert.notEqual(tag, canaryKeyTag('another-secret', canaryNk));
    assert.equal(tag, canaryKeyTag(SECRET, canaryNk));
  });
});

describe('the tenant-scoped classifier', () => {
  const row = { keyTags: [canaryKeyTag(SECRET, canaryNk)], decoyTenants: [DECOY] };

  test("a decoy tenant's canary is excluded; a real tenant excludes nothing, even the same key", async () => {
    withConfig(row);
    const rows = [{ naturalKey: canaryNk }, { naturalKey: realNk }];
    assert.deepEqual(await canary.excludeCanaryPlayers(DECOY, rows), [{ naturalKey: realNk }]);
    assert.deepEqual(await canary.excludeCanaryPlayers(REAL, rows), rows);
    assert.equal(await canary.canarySendDecision(DECOY, canaryNk), 'canary');
    assert.equal(await canary.canarySendDecision(DECOY, realNk), 'send');
    assert.equal(await canary.canarySendDecision(REAL, canaryNk), 'send');
  });

  test('a lookup of a canary key raises CanaryTouched in ANY tenant; the roster read only in the decoy', async () => {
    withConfig(row);
    const lines = captureMetrics();
    assert.equal(
      await canary.detectCanaryLookup('registration:link', [canaryNk], { tenant: REAL }),
      true,
    );
    assert.equal(
      await canary.detectCanaryLookup('registration:link', [realNk], { tenant: REAL }),
      false,
    );
    const seen = await canary.rosterForCaller('roster-read', [{ naturalKey: canaryNk }], {
      tenant: REAL,
    });
    assert.equal(seen.length, 1, "a real tenant's row is never hidden");
    assert.deepEqual(
      await canary.rosterForCaller('roster-read', [{ naturalKey: canaryNk }], { tenant: DECOY }),
      [],
    );
    const touches = lines.map((l) => JSON.parse(l)).filter((m) => 'CanaryTouched' in m);
    assert.deepEqual(touches.map((m) => m.Where).filter(Boolean), [
      'registration:link',
      'roster-read',
    ]);
  });

  test('no config row, or no tags: nothing is a canary and nothing is reported', async () => {
    for (const r of [null, { keyTags: [], decoyTenants: [DECOY] }]) {
      withConfig(r);
      const lines = captureMetrics();
      assert.deepEqual(await canary.excludeCanaryPlayers(DECOY, [{ naturalKey: canaryNk }]), [
        { naturalKey: canaryNk },
      ]);
      assert.equal(await canary.detectCanaryLookup('x', [canaryNk]), false);
      assert.equal(lines.length, 0);
    }
  });
});

describe('a missing CanaryKeySecret', () => {
  test('with no tags: dark and quiet (deployable before the secret is set)', async () => {
    withConfig(null, null);
    const lines = captureMetrics();
    assert.equal(await canary.canarySendDecision(DECOY, canaryNk), 'send');
    assert.equal(await canary.detectCanaryLookup('x', [canaryNk]), false);
    assert.equal(lines.length, 0);
  });

  test('with tags: loud (CanaryConfigUnusable), the decoy fails closed, real tenants carry on', async () => {
    withConfig({ keyTags: [canaryKeyTag(SECRET, canaryNk)], decoyTenants: [DECOY] }, null);
    const lines = captureMetrics();
    await assert.rejects(canary.excludeCanaryPlayers(DECOY, [{ naturalKey: canaryNk }]), {
      name: 'CanaryConfigUnavailableError',
    });
    await assert.rejects(
      canary.rosterForCaller('roster-read', [{ naturalKey: canaryNk }], { tenant: DECOY }),
      { name: 'CanaryConfigUnavailableError' },
    );
    assert.equal(await canary.canarySendDecision(DECOY, canaryNk), 'unavailable');
    assert.equal(await canary.canarySendDecision(REAL, realNk), 'send');
    assert.deepEqual(await canary.excludeCanaryPlayers(REAL, [{ naturalKey: realNk }]), [
      { naturalKey: realNk },
    ]);
    assert.equal(await canary.detectCanaryLookup('x', [canaryNk]), false);
    const unusable = lines.map((l) => JSON.parse(l)).filter((m) => 'CanaryConfigUnusable' in m);
    assert.equal(unusable.length, 1, 'reported once per config load');
  });
});

describe('config reads', () => {
  test('a read that never answers is abandoned (and aborted) after the deadline', async () => {
    let aborted = false;
    canary.setCanaryLoaderForTests(
      (signal) =>
        new Promise(() => {
          signal.addEventListener('abort', () => (aborted = true));
        }),
    );
    canary.setCanarySecretForTests(() => SECRET);
    const started = Date.now();
    await assert.rejects(canary.excludeCanaryPlayers(DECOY, []), {
      name: 'CanaryConfigUnavailableError',
    });
    assert.ok(Date.now() - started < canary.CANARY_CONFIG_READ_TIMEOUT_MS + 1500);
    assert.equal(aborted, true);
    // Detection fails open on the same stall.
    assert.equal(await canary.detectCanaryLookup('x', [canaryNk]), false);
  });

  test('a failed refresh serves the last copy only until CANARY_MAX_STALE_MS, then fails closed', async () => {
    let fail = false;
    canary.setCanaryLoaderForTests(async () => {
      if (fail) throw new Error('ddb down');
      return { keyTags: [canaryKeyTag(SECRET, canaryNk)], decoyTenants: [DECOY] };
    });
    canary.setCanarySecretForTests(() => SECRET);
    const t0 = 1_000_000;
    assert.equal((await canary.canaryState(t0)).tags.size, 1);
    fail = true;
    assert.equal((await canary.canaryState(t0 + canary.CANARY_CACHE_MS + 1)).tags.size, 1);
    await assert.rejects(canary.canaryState(t0 + canary.CANARY_MAX_STALE_MS + 1), {
      name: 'CanaryConfigUnavailableError',
    });
    assert.ok(canary.CANARY_ACTIVATION_MS > canary.CANARY_MAX_STALE_MS);
  });

  test("a lookup touch logs the canary's short reference (to retire it), never its key", async () => {
    withConfig({ keyTags: [canaryKeyTag(SECRET, canaryNk)], decoyTenants: [DECOY] });
    captureMetrics();
    const logged: string[] = [];
    const orig = console.error;
    console.error = (l: string) => logged.push(String(l));
    try {
      assert.equal(
        await canary.detectCanaryLookup('registration-lookup', [realNk, canaryNk], {
          tenant: REAL,
          actor: 'sub-1',
        }),
        true,
      );
    } finally {
      console.error = orig;
    }
    const line = JSON.parse(logged.find((l) => l.includes('canary-touched'))!);
    assert.equal(line.canary, canary.canaryTagRef(canaryKeyTag(SECRET, canaryNk)));
    assert.match(line.canary, /^[0-9a-f]{12}$/);
    assert.equal(line.tenant, REAL);
    assert.ok(!logged.join('\n').includes(canaryNk), 'the natural key is never logged');
  });

  test('Sentry gets no actor: the touch log line keeps it in-region', async () => {
    const src = (await import('node:fs')).readFileSync(
      new URL('../src/canary.ts', import.meta.url),
      'utf8',
    );
    const capture = src.slice(src.indexOf("Sentry.captureMessage('CanaryTouched'"));
    assert.doesNotMatch(capture.slice(0, capture.indexOf('});')), /actor/);
  });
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
