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
  });
});

describe('run', () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);

  test('a tenant that is not a declared decoy is refused without --declare-decoy', async () => {
    const args = script.parseSeedCanariesArgs(['--tenant=dolphins', '--club=decoy-cc', '--apply']);
    assert.equal(await script.runSeedCanaries(args, { repo, log }), 1);
    assert.equal(await repo.getCanaryConfig(), null);
    assert.deepEqual(await repo.listPlayers(T, 'decoy-cc'), []);
    assert.match(lines.at(-1)!, /decoy tenant only/);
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
      assert.equal(await script.runSeedCanaries(args, { repo, log }), 1);
      assert.match(lines.at(-1)!, /holds 1 real player/);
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
    assert.equal(await script.runSeedCanaries(args, { repo, log }), 0);
    assert.equal(await repo.getCanaryConfig(), null);
    assert.deepEqual(await repo.listPlayers(T, 'decoy-cc'), []);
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
    assert.equal(await script.runSeedCanaries(args, { repo, log }), 1);
    assert.equal(await repo.getCanaryConfig(), null);
  });

  test('--apply writes the config row and ordinary-looking players, queued for nothing', async () => {
    const args = script.parseSeedCanariesArgs([
      '--tenant=dolphins',
      '--club=decoy-cc',
      '--count=3',
      '--email=canary+{n}@example.invalid',
      '--declare-decoy',
      '--apply',
    ]);
    assert.equal(await script.runSeedCanaries(args, { repo, log }), 0);
    const cfg = (await repo.getCanaryConfig())!;
    assert.deepEqual(cfg.decoyTenants, [T]);
    const players = await repo.listPlayers(T, 'decoy-cc');
    assert.equal(players.length, 3);
    assert.deepEqual(new Set(cfg.naturalKeys), new Set(players.map((p) => p.naturalKey)));
    for (const p of players) {
      assert.equal(luhnValid(p.idNumber!), true);
      assert.equal(canary.isCanaryRangeSaId(p.idNumber!), true);
      assert.equal(p.status, 'active');
      assert.match(p.email!, /^canary\+[123]@example\.invalid$/);
    }
    assert.deepEqual(await repo.listPendingPlayerSync(T), []);
    // Every list path that excludes canaries now drops all three.
    canary.resetCanaryCache();
    assert.deepEqual(await canary.excludeCanaryPlayers(players), []);

    // Re-running adds, never replaces.
    assert.equal(
      await script.runSeedCanaries(
        script.parseSeedCanariesArgs([
          '--tenant=dolphins',
          '--club=decoy-cc',
          '--count=1',
          '--apply',
        ]),
        { repo, log },
      ),
      0,
    );
    // A declared decoy needs no --declare-decoy again; the list is kept.
    const after = (await repo.getCanaryConfig())!;
    assert.equal(after.naturalKeys.length, 4);
    assert.deepEqual(after.decoyTenants, [T]);
  });
});
