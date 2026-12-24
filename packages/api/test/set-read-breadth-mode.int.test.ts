/**
 * scripts/set-read-breadth-mode.ts: the guarded operator switch for read-limit enforcement (G6).
 * Dry run by default; APPLY=1 needs CONFIRM_TABLE to match; only `mode` changes; the row is read
 * back; one platform audit entry names the operator. Real repo on an in-process dynalite.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubReadBreadthModeTest';
dynaliteEnv(DDB_PORT, TABLE);

let server: Server;
let repo: typeof import('../src/repo.js');
let script: typeof import('../scripts/set-read-breadth-mode.js');
let types: typeof import('../src/types.js');

before(async () => {
  server = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
  script = await import('../scripts/set-read-breadth-mode.js');
  types = await import('../src/types.js');
});
after(() => stopDynalite(server));

const run = async (argv: string[], env: Record<string, string> = {}) => {
  const lines: string[] = [];
  const code = await script.runReadBreadthMode(script.parseReadBreadthModeArgs(argv), {
    repo,
    env: { TABLE_NAME: TABLE, ...env },
    log: (l) => lines.push(l),
    now: () => new Date('2026-12-24T12:00:00.000Z'),
  });
  return { code, out: lines.join('\n') };
};
const storedMode = async () => (await repo.getReadBreadthConfig({ consistent: true }))?.mode;
const CONFIRM = { APPLY: '1', CONFIRM_TABLE: TABLE };

describe('set-read-breadth-mode', () => {
  test('flags: exactly one of --status or --mode, nothing unknown', () => {
    assert.throws(() => script.parseReadBreadthModeArgs([]), /exactly one/);
    assert.throws(() => script.parseReadBreadthModeArgs(['--mode=on']), /enforce or shadow/);
    assert.throws(() => script.parseReadBreadthModeArgs(['--status', '--x']), /unknown flag/);
  });

  test('a dry run and an unconfirmed APPLY write nothing', async () => {
    const thresholds = { out: { d: { floor: 80 } } };
    await repo.putReadBreadthConfig({ mode: 'shadow', thresholds });
    const dry = await run(['--mode=enforce', '--by=ops@example.test']);
    assert.equal(dry.code, 0);
    assert.match(dry.out, /would change mode shadow -> enforce/);
    const unconfirmed = await run(['--mode=enforce', '--by=ops@example.test'], { APPLY: '1' });
    assert.equal(unconfirmed.code, 1);
    assert.match(unconfirmed.out, /CONFIRM_TABLE=SmartClubReadBreadthModeTest/);
    const wrongTable = await run(['--mode=enforce', '--by=ops@example.test'], {
      APPLY: '1',
      CONFIRM_TABLE: 'SmartClubProd',
    });
    assert.equal(wrongTable.code, 1);
    assert.equal(await storedMode(), 'shadow');
  });

  test('a write needs the operator email', async () => {
    const res = await run(['--mode=enforce'], CONFIRM);
    assert.equal(res.code, 1);
    assert.match(res.out, /--by=<your email> is required/);
    assert.equal(await storedMode(), 'shadow');
  });

  test('APPLY with the confirmed table switches the mode, keeps the thresholds, audits it', async () => {
    const res = await run(['--mode=enforce', '--by=Ops@Example.test'], CONFIRM);
    assert.equal(res.code, 0, res.out);
    assert.match(res.out, /read back: mode is enforce/);
    const row = await repo.getReadBreadthConfig({ consistent: true });
    assert.equal(row?.mode, 'enforce');
    assert.deepEqual(row?.thresholds, { out: { d: { floor: 80 } } });
    assert.equal(row?.updatedBy, 'ops@example.test');

    const feed = await repo.listAuditFeed(types.PLATFORM_TENANT, { limit: 10 });
    const entry = feed.items.find((e) => e.action === script.READ_BREADTH_MODE_ACTION);
    assert.ok(entry, 'audit entry written');
    assert.equal(entry.actor?.email, 'ops@example.test');
    assert.equal(entry.actor?.via, 'script');

    // Running it again changes nothing; switching back works the same way.
    assert.match((await run(['--mode=enforce', '--by=ops@example.test'], CONFIRM)).out, /already/);
    assert.equal((await run(['--mode=shadow', '--by=ops@example.test'], CONFIRM)).code, 0);
    assert.equal(await storedMode(), 'shadow');
  });

  test('a read-back that does not show the new mode exits 2 and writes no audit entry', async () => {
    let audited = 0;
    const code = await script.runReadBreadthMode(
      { status: false, mode: 'enforce', by: 'ops@example.test' },
      {
        repo: {
          getReadBreadthConfig: async () => ({ mode: 'shadow' }),
          putReadBreadthConfig: async () => {},
          putAuditEntry: async () => {
            audited++;
          },
        },
        env: { TABLE_NAME: TABLE, ...CONFIRM },
        log: () => {},
      },
    );
    assert.equal(code, 2);
    assert.equal(audited, 0);
  });
});
