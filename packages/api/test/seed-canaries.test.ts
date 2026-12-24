/**
 * Tests for scripts/seed-canaries.ts against dynalite with the REAL repo: flag parsing, the dry
 * run writes nothing, --apply writes the config row and the players (and queues nothing for the
 * Medicoach push), generated rows look like ordinary players and pass the platform's ID checks.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { Club } from '../src/types.js';
import { luhnValid } from '../src/roster-normalize.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubSeedCanaries';
dynaliteEnv(DDB_PORT, TABLE);

const T = 'dolphins';
const REAL = 'lions';
let ddb: Server;
let repo: typeof import('../src/repo.js');
let script: typeof import('../scripts/seed-canaries.js');
let canary: typeof import('../src/canary.js');

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
  script = await import('../scripts/seed-canaries.js');
  canary = await import('../src/canary.js');
  const seed = await import('../src/seed-core.js');
  await seed.seedTenantConfig(T);
  await repo.createClub(T, {
    id: 'decoy-cc',
    name: 'Decoy CC',
    district: 'North',
    sub: '',
    affiliation: 'complete',
    cqi: 0,
    docs: {},
    players: 0,
    teams: 1,
    women: 0,
    juniors: 0,
    leagues: [],
    version: 1,
  } as unknown as Club);
});

after(() => stopDynalite(ddb));

const club = (id: string) =>
  ({
    id,
    name: id,
    district: 'North',
    sub: '',
    affiliation: 'complete',
    cqi: 0,
    docs: {},
    players: 0,
    teams: 1,
    women: 0,
    juniors: 0,
    leagues: [],
    version: 1,
  }) as unknown as Club;

describe('flags', () => {
  test('dry run by default; tenant and club required; count bounded', () => {
    const a = script.parseSeedCanariesArgs(['--tenant=t', '--club=c']);
    assert.equal(a.apply, false);
    assert.equal(a.count, 3);
    assert.throws(() => script.parseSeedCanariesArgs(['--club=c']), /--tenant/);
    assert.throws(() => script.parseSeedCanariesArgs(['--tenant=t']), /--club/);
    assert.throws(() => script.parseSeedCanariesArgs(['--tenant=t', '--club=c', '--count=0']));
    assert.throws(() => script.parseSeedCanariesArgs(['--tenant=t', '--club=c', '--count=11']));
    assert.throws(() => script.parseSeedCanariesArgs(['--tenant=t', '--club=c', '--bogus']));
    assert.throws(
      () => script.parseSeedCanariesArgs(['--tenant=t', '--club=c', '--email=a@b.c']),
      /\{n\}/,
    );
    assert.equal(script.parseSeedCanariesArgs(['--list']).list, true);
    assert.equal(a.declareDecoy, false);
    assert.equal(
      script.parseSeedCanariesArgs(['--tenant=t', '--club=c', '--declare-decoy']).declareDecoy,
      true,
    );
    // Retiring needs the tenant and a 12-hex reference, not a club.
    assert.equal(
      script.parseSeedCanariesArgs(['--tenant=t', '--retire=0123456789ab']).retire,
      '0123456789ab',
    );
    assert.throws(() => script.parseSeedCanariesArgs(['--tenant=t', '--retire=xyz']));
    assert.throws(() => script.parseSeedCanariesArgs(['--retire=0123456789ab']), /--tenant/);
  });
});

/** A deterministic `rand` (an LCG), so a test can predict the numbers a run draws. */
const lcg = (seed: number) => (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed % n;
};

describe('run', () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const SECRET = 'seed-test-canary-secret';
  /** Records the activation wait instead of sleeping; `during` runs while the run waits. */
  const waits: number[] = [];
  let during: (() => Promise<void>) | null = null;
  const sleep = async (ms: number) => {
    waits.push(ms);
    const hook = during;
    during = null;
    if (hook) await hook();
  };
  const deps = (extra: Partial<import('../scripts/seed-canaries.js').SeedCanariesDeps> = {}) => ({
    repo,
    log,
    secret: SECRET,
    sleep,
    ...extra,
  });
  const tagOf = (nk: string) => canary.canaryKeyTag(SECRET, nk);

  test('a tenant that is not a declared decoy is refused without --declare-decoy', async () => {
    const args = script.parseSeedCanariesArgs(['--tenant=dolphins', '--club=decoy-cc', '--apply']);
    assert.equal(await script.runSeedCanaries(args, deps()), 1);
    assert.equal(await repo.getCanaryConfig(), null);
    assert.deepEqual(await repo.listPlayers(T, 'decoy-cc'), []);
    assert.match(lines.at(-1)!, /decoy tenant only/);
  });

  test('without CanaryKeySecret nothing is seeded (dark), but --list still reports', async () => {
    for (const flags of [['--apply'], []]) {
      const args = script.parseSeedCanariesArgs([
        '--tenant=dolphins',
        '--club=decoy-cc',
        '--declare-decoy',
        ...flags,
      ]);
      assert.equal(await script.runSeedCanaries(args, deps({ secret: null })), 1);
      assert.match(lines.at(-1)!, /CanaryKeySecret is not set: refusing to seed/);
    }
    assert.equal(await repo.getCanaryConfig(), null);
    assert.equal(
      await script.runSeedCanaries(
        script.parseSeedCanariesArgs(['--list']),
        deps({ secret: null }),
      ),
      0,
    );
    assert.match(lines.at(-1)!, /CanaryKeySecret: NOT SET/);
  });

  test('a real tenant (it holds real players) is never declared a decoy', async () => {
    const seed = await import('../src/seed-core.js');
    await seed.seedTenantConfig(REAL);
    await repo.createClub(REAL, club('real-cc'));
    await repo.createClub(REAL, club('empty-cc'));
    const [person] = script.planCanaries(
      { club: 'real-cc', count: 1 },
      (n) => Math.floor(Math.random() * n),
      new Date(),
    );
    await repo.createCanaryPlayer(REAL, person); // listed nowhere: an ordinary player
    for (const flags of [['--apply'], []]) {
      const args = script.parseSeedCanariesArgs([
        `--tenant=${REAL}`,
        '--club=empty-cc',
        '--declare-decoy',
        ...flags,
      ]);
      assert.equal(await script.runSeedCanaries(args, deps()), 1);
      assert.match(lines.at(-1)!, /holds 1 real player\(s\): refusing to declare it a decoy/);
    }
    assert.equal(await repo.getCanaryConfig(), null);
    assert.deepEqual(await repo.listPlayers(REAL, 'empty-cc'), []);
  });

  test('dry run writes nothing and never prints a full ID number', async () => {
    const args = script.parseSeedCanariesArgs([
      '--tenant=dolphins',
      '--club=decoy-cc',
      '--count=2',
      '--declare-decoy',
    ]);
    assert.equal(await script.runSeedCanaries(args, deps()), 0);
    assert.equal(await repo.getCanaryConfig(), null);
    assert.deepEqual(await repo.listPlayers(T, 'decoy-cc'), []);
    assert.deepEqual(waits, []);
    assert.ok(
      lines.every((l) => !/\d{13}/.test(l)),
      'IDs are masked',
    );
  });

  test('an unknown club is refused', async () => {
    const args = script.parseSeedCanariesArgs([
      '--tenant=dolphins',
      '--club=nope',
      '--declare-decoy',
      '--apply',
    ]);
    assert.equal(await script.runSeedCanaries(args, deps()), 1);
    assert.equal(await repo.getCanaryConfig(), null);
  });

  test('--apply publishes the tags, waits out every cache, then writes ordinary-looking players', async () => {
    const args = script.parseSeedCanariesArgs([
      '--tenant=dolphins',
      '--club=decoy-cc',
      '--count=3',
      '--email=canary+{n}@example.invalid',
      '--declare-decoy',
      '--apply',
    ]);
    let atWait: { tags: number; rows: number } | null = null;
    during = async () => {
      atWait = {
        tags: (await repo.getCanaryConfig())!.keyTags.length,
        rows: (await repo.listPlayers(T, 'decoy-cc')).length,
      };
    };
    assert.equal(await script.runSeedCanaries(args, deps()), 0);
    // Tags first, then the wait, then the rows: no warm reader can meet an unlisted canary.
    assert.deepEqual(atWait, { tags: 3, rows: 0 });
    assert.deepEqual(waits, [canary.CANARY_ACTIVATION_MS]);
    const cfg = (await repo.getCanaryConfig())!;
    assert.deepEqual(cfg.decoyTenants, [T]);
    assert.equal(cfg.version, 1);
    const players = await repo.listPlayers(T, 'decoy-cc');
    assert.equal(players.length, 3);
    assert.deepEqual(new Set(cfg.keyTags), new Set(players.map((p) => tagOf(p.naturalKey))));
    // The config row names no decoy: no natural key, no ID number.
    const stored = JSON.stringify(cfg);
    for (const p of players) {
      assert.ok(!stored.includes(p.naturalKey), 'no natural key in the config row');
      assert.ok(!stored.includes(p.idNumber!), 'no ID number in the config row');
      assert.equal(luhnValid(p.idNumber!), true);
      assert.equal(p.idNumber![10], '0', 'looks like a citizen');
      assert.equal(p.status, 'active');
      assert.match(p.email!, /^canary\+[123]@example\.invalid$/);
    }
    assert.deepEqual(await repo.listPendingPlayerSync(T), []);
    // Every list path that excludes canaries in the decoy tenant now drops all three.
    canary.setCanarySecretForTests(() => SECRET);
    try {
      assert.deepEqual(await canary.excludeCanaryPlayers(T, players), []);
      assert.deepEqual(await canary.excludeCanaryPlayers(REAL, players), players);
    } finally {
      canary.setCanarySecretForTests(null);
    }

    // Re-running adds, never replaces. A declared decoy needs no --declare-decoy again.
    waits.length = 0;
    assert.equal(
      await script.runSeedCanaries(
        script.parseSeedCanariesArgs([
          '--tenant=dolphins',
          '--club=decoy-cc',
          '--count=1',
          '--apply',
        ]),
        deps(),
      ),
      0,
    );
    const after = (await repo.getCanaryConfig())!;
    assert.equal(after.keyTags.length, 4);
    assert.equal(after.version, 2);
    assert.deepEqual(after.decoyTenants, [T]);
    assert.equal(await script.runSeedCanaries(script.parseSeedCanariesArgs(['--list']), deps()), 0);
    assert.ok(lines.some((l) => /dolphins: 4 canary row\(s\), 0 other row\(s\)/.test(l)));
    // Each canary row is listed by its short reference and a masked number, never the number.
    const refs = lines.filter((l) => /^ {4}ref=[0-9a-f]{12} club=decoy-cc id=\d{6}•+$/.test(l));
    assert.equal(refs.length, 4);
  });

  test('the real-player check runs on EVERY apply, not only on the declaration', async () => {
    const [person] = script.planCanaries({ club: 'decoy-cc', count: 1 }, lcg(7), new Date());
    await repo.createCanaryPlayer(T, person); // an untagged row: a real member joined the decoy
    const before = (await repo.getCanaryConfig())!;
    const args = script.parseSeedCanariesArgs(['--tenant=dolphins', '--club=decoy-cc', '--apply']);
    assert.equal(await script.runSeedCanaries(args, deps()), 1);
    assert.match(lines.at(-1)!, /holds 1 real player\(s\): refusing to seed canaries into it/);
    assert.deepEqual((await repo.getCanaryConfig())!.keyTags, before.keyTags);
    await repo.deletePlayer(T, person);
  });

  test('a real player appearing during the wait stops the rows (the tags alone are harmless)', async () => {
    const [person] = script.planCanaries({ club: 'decoy-cc', count: 1 }, lcg(9), new Date());
    during = () => repo.createCanaryPlayer(T, person);
    const count = (await repo.listPlayers(T, 'decoy-cc')).length;
    const args = script.parseSeedCanariesArgs(['--tenant=dolphins', '--club=decoy-cc', '--apply']);
    assert.equal(await script.runSeedCanaries(args, deps()), 1);
    assert.equal((await repo.listPlayers(T, 'decoy-cc')).length, count + 1, 'only the real one');
    await repo.deletePlayer(T, person);
  });

  test("overlapping runs never drop each other's tags (version-conditioned write, merged retry)", async () => {
    const other = 'f'.repeat(64);
    let raced = false;
    const racingRepo = {
      ...repo,
      // Another run publishes between this run's read and its write.
      putCanaryConfig: async (cfg: Parameters<typeof repo.putCanaryConfig>[0], v: number) => {
        if (!raced) {
          raced = true;
          const cur = (await repo.getCanaryConfig())!;
          await repo.putCanaryConfig(
            { ...cur, keyTags: [...cur.keyTags, other], version: cur.version + 1 },
            cur.version,
          );
        }
        return repo.putCanaryConfig(cfg, v);
      },
    } as typeof repo;
    const before = (await repo.getCanaryConfig())!;
    const args = script.parseSeedCanariesArgs([
      '--tenant=dolphins',
      '--club=decoy-cc',
      '--count=1',
      '--apply',
    ]);
    assert.equal(await script.runSeedCanaries(args, deps({ repo: racingRepo })), 0);
    const after = (await repo.getCanaryConfig())!;
    assert.ok(after.keyTags.includes(other), "the other run's tag survives");
    assert.equal(after.keyTags.length, before.keyTags.length + 2);
    assert.equal(after.version, before.version + 2);
    assert.ok(lines.some((l) => /changed under this run/.test(l)));
  });

  test('a drawn number that any player on the stage already holds is drawn again', async () => {
    // The first number this rand draws, given to a real player in ANOTHER tenant.
    const [taken] = script.planCanaries({ club: 'real-cc', count: 1 }, lcg(42), new Date());
    await repo.createCanaryPlayer(REAL, taken);
    const asked: string[] = [];
    const watching = {
      ...repo,
      findPlayerAcrossClubs: async (...a: Parameters<typeof repo.findPlayerAcrossClubs>) => {
        asked.push(a[1]);
        return repo.findPlayerAcrossClubs(...a);
      },
    } as typeof repo;
    const args = script.parseSeedCanariesArgs([
      '--tenant=dolphins',
      '--club=decoy-cc',
      '--count=1',
      '--apply',
    ]);
    const before = new Set((await repo.listPlayers(T, 'decoy-cc')).map((p) => p.naturalKey));
    assert.equal(await script.runSeedCanaries(args, deps({ repo: watching, rand: lcg(42) })), 0);
    assert.equal(asked[0], taken.naturalKey, 'the clashing number was checked first');
    const added = (await repo.listPlayers(T, 'decoy-cc')).filter((p) => !before.has(p.naturalKey));
    assert.equal(added.length, 1);
    assert.notEqual(added[0].naturalKey, taken.naturalKey, 'and a fresh number was drawn');
  });

  test("--retire deletes the canary's row, then removes its tag; a dry run changes nothing", async () => {
    const cfg = (await repo.getCanaryConfig())!;
    const rows = (await repo.listPlayers(T, 'decoy-cc')).filter((p) =>
      cfg.keyTags.includes(tagOf(p.naturalKey)),
    );
    const victim = rows[0];
    const ref = canary.canaryTagRef(tagOf(victim.naturalKey));
    const retire = (extra: string[]) =>
      script.runSeedCanaries(
        script.parseSeedCanariesArgs(['--tenant=dolphins', `--retire=${ref}`, ...extra]),
        deps(),
      );

    assert.equal(await retire([]), 0);
    assert.match(lines.at(-1)!, /dry run: nothing written/);
    assert.deepEqual((await repo.getCanaryConfig())!.keyTags, cfg.keyTags);

    assert.equal(await retire(['--apply']), 0);
    assert.match(lines.at(-1)!, new RegExp(`ref ${ref} is retired`));
    const after = (await repo.getCanaryConfig())!;
    assert.ok(!after.keyTags.includes(tagOf(victim.naturalKey)));
    assert.equal(after.keyTags.length, cfg.keyTags.length - 1);
    assert.equal(after.version, cfg.version + 1);
    assert.equal(await repo.getPlayer(T, 'decoy-cc', victim.naturalKey), null);
    assert.equal(
      (await repo.listPendingPlayerSync(T)).length,
      0,
      'retiring queues nothing for the Medicoach push',
    );

    // An unknown reference, or a tenant that is not a decoy, changes nothing.
    assert.equal(await retire(['--apply']), 1);
    assert.match(lines.at(-1)!, /matches 0 canary tag/);
    assert.equal(
      await script.runSeedCanaries(
        script.parseSeedCanariesArgs([`--tenant=${REAL}`, `--retire=${ref}`, '--apply']),
        deps(),
      ),
      1,
    );
  });

  test('putCanaryConfig refuses a write over a version it did not read', async () => {
    const cur = (await repo.getCanaryConfig())!;
    await assert.rejects(repo.putCanaryConfig({ ...cur, version: cur.version }, cur.version - 1), {
      name: 'CanaryConfigConflictError',
    });
    await assert.rejects(repo.putCanaryConfig({ ...cur, version: 1 }, 0), {
      name: 'CanaryConfigConflictError',
    });
  });
});
