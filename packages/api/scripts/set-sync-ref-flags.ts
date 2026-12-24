/**
 * Switch a tenant's Medicoach sync ref switches (`features.syncRefV2Only`, contract §11 step 4;
 * `features.syncRefV1Off`, §11.6 Phase B). This is the ONLY way to change them: every CONFIG
 * write carries the stored values (repo.putTenantConfig), and the operator portal and the tenant
 * routes refuse a change. OPERATOR-RUN; dry run by default.
 *
 *   sst shell --stage <stage> -- npx tsx packages/api/scripts/set-sync-ref-flags.ts \
 *     --stage <stage> --tenant <t> --status
 *   … --stage <stage> --tenant <t> --flag syncRefV2Only --on --by <you>   (dry run: runs the gate)
 *   APPLY=1 CONFIRM_TABLE=<table> sst shell --stage <stage> -- npx tsx … (the same flags)  (writes)
 *
 * Gates, run here against the table (the same reads as backfill-sync-ref-v2.ts --verify):
 *  - syncRefV2Only on: `--verify` passes (every row has a v2 key, Medicoach acknowledged everyone).
 *  - syncRefV1Off on: syncRefV2Only is already on AND `--verify --phase-b` passes.
 *  - syncRefV2Only off: refused while syncRefV1Off is on (switch that off first). It is also
 *    UNSAFE once Medicoach holds anyone under a v2 ref alone (contract §11 "Rolling back step
 *    4"): `--i-know-v2-rollback-is-unsafe` is required, so it is a decision, not a slip.
 *  - syncRefV1Off off: allowed (the rollback), but Medicoach must accept v1 again FIRST, and the
 *    people already sent v2-only keep their marks and stay v2-only.
 * Unknown flags or switch names are refused. The write changes only that one switch, conditional
 * on the value read and on the other switch (repo.setSyncRefFeature), then reads the row back and
 * records an audit entry in the tenant's feed naming the operator (`tenant.sync-ref-flags`).
 *
 * Exit status: 0 done (or nothing to change, or a dry run that passed); 1 bad flag, refused,
 * or a gate failed; 2 the write's condition failed or the read-back disagrees; 3 the change is
 * made but its audit entry failed.
 */
import { pathToFileURL } from 'node:url';
import { operatorEmail, writeOperatorAudit, writeRefusal } from '../src/operator-script.js';

const FLAGS = ['syncRefV2Only', 'syncRefV1Off'] as const;
type Flag = (typeof FLAGS)[number];
export const SYNC_REF_FLAGS_ACTION = 'tenant.sync-ref-flags';
const UNSAFE_ACK = '--i-know-v2-rollback-is-unsafe';
const USAGE =
  'usage: set-sync-ref-flags --stage <stage> --tenant <t> (--status | --flag <syncRefV2Only|syncRefV1Off> (--on|--off) --by <email>)';

export interface SyncRefFlagArgs {
  stage: string;
  tenant: string;
  status: boolean;
  flag?: Flag;
  value?: boolean;
  by?: string;
  unsafeAck: boolean;
}

/** Parse argv; throws (message = the reason) on anything bad or unknown. Pure. */
export function parseSyncRefFlagArgs(argv: string[]): SyncRefFlagArgs {
  const out: Partial<SyncRefFlagArgs> = { status: false, unsafeAck: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.includes('=')
      ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]
      : [a, undefined];
    const takeValue = () => {
      const v = inline ?? argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === '--status' && inline === undefined) out.status = true;
    else if (flag === '--on' && inline === undefined) out.value = setOnce(out.value, true);
    else if (flag === '--off' && inline === undefined) out.value = setOnce(out.value, false);
    else if (flag === UNSAFE_ACK && inline === undefined) out.unsafeAck = true;
    else if (flag === '--stage') out.stage = takeValue();
    else if (flag === '--tenant') out.tenant = takeValue();
    else if (flag === '--by') out.by = takeValue();
    else if (flag === '--flag') {
      const v = takeValue();
      if (!(FLAGS as readonly string[]).includes(v))
        throw new Error(`unknown switch "${v}": only ${FLAGS.join(' or ')}`);
      out.flag = v as Flag;
    } else throw new Error(`unknown argument "${a}"`);
  }
  if (!out.stage) throw new Error('--stage is required');
  if (!out.tenant) throw new Error('--tenant is required');
  if (out.status) {
    if (out.flag || out.value !== undefined) throw new Error('--status takes no --flag/--on/--off');
  } else {
    if (!out.flag) throw new Error('--flag is required (or --status)');
    if (out.value === undefined) throw new Error('give --on or --off');
  }
  return out as SyncRefFlagArgs;
}

function setOnce(prev: boolean | undefined, v: boolean): boolean {
  if (prev !== undefined) throw new Error('give only one of --on or --off');
  return v;
}

type Repo = Pick<
  typeof import('../src/repo.js'),
  'getTenantConfig' | 'setSyncRefFeature' | 'putAuditEntry'
>;

export interface SyncRefFlagDeps {
  repo: Repo;
  env: NodeJS.ProcessEnv;
  /** The sst shell's stage (the `--stage` guard). */
  stage: string | null;
  /** Runs the backfill script's verify; resolves to its exit status (0 = gate passes). */
  verify: (phaseB: boolean, log: (line: string) => void) => Promise<number>;
  now?: () => Date;
  log?: (line: string) => void;
}

const stateOf = (v: boolean | undefined) => (v === undefined ? 'off (unset)' : v ? 'on' : 'off');

export async function runSyncRefFlags(
  args: SyncRefFlagArgs,
  deps: SyncRefFlagDeps,
): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  if (deps.stage !== args.stage) {
    log(`REFUSED: --stage=${args.stage} but sst shell stage is ${deps.stage ?? '(none)'}`);
    return 1;
  }
  const config = await deps.repo.getTenantConfig(args.tenant, { consistent: true });
  if (!config) {
    log(`tenant "${args.tenant}" not found`);
    return 1;
  }
  const read = (c: typeof config, k: Flag) => {
    const v = (c.features as Record<string, unknown> | undefined)?.[k];
    return typeof v === 'boolean' ? v : undefined;
  };
  for (const k of FLAGS) log(`${args.tenant} features.${k}: ${stateOf(read(config, k))}`);
  if (args.status) return 0;

  const flag = args.flag!;
  const value = args.value!;
  const prev = read(config, flag);
  if ((prev ?? false) === value) {
    log(`features.${flag} is already ${value ? 'on' : 'off'}: nothing to change.`);
    return 0;
  }
  let by: string;
  try {
    by = operatorEmail(args.by);
  } catch (err) {
    log((err as Error).message);
    return 1;
  }

  // ── Gates ──
  const v2Only = read(config, 'syncRefV2Only') === true;
  const v1Off = read(config, 'syncRefV1Off') === true;
  if (flag === 'syncRefV2Only' && value) {
    log('gate: backfill-sync-ref-v2 --verify');
    if ((await deps.verify(false, log)) !== 0) {
      log('REFUSED: the --verify gate failed (see above). Nothing written.');
      return 1;
    }
  } else if (flag === 'syncRefV1Off' && value) {
    if (!v2Only) {
      log('REFUSED: switch syncRefV2Only on (and let it run) before syncRefV1Off.');
      return 1;
    }
    log('gate: backfill-sync-ref-v2 --verify --phase-b');
    if ((await deps.verify(true, log)) !== 0) {
      log('REFUSED: the --verify --phase-b gate failed (see above). Nothing written.');
      return 1;
    }
    log(
      "also check Medicoach's backfill-smartclub-ref-v2-aliases.ts --verify reads 0 for this " +
        'tenant before applying (docs/runbooks/medicoach-sync-ref-v2.md, Phase B step 2).',
    );
  } else if (flag === 'syncRefV2Only' && !value) {
    if (v1Off) {
      log('REFUSED: syncRefV1Off is on. Roll back Phase B first (Medicoach, then syncRefV1Off).');
      return 1;
    }
    if (!args.unsafeAck) {
      log(
        'REFUSED: rolling back syncRefV2Only is UNSAFE once Medicoach holds anyone under a v2 ' +
          'ref alone (contract §11: their dual-write entries are refused). Fix forward instead. ' +
          `To go ahead anyway, add ${UNSAFE_ACK}.`,
      );
      return 1;
    }
  } else {
    log(
      'rollback of Phase B: Medicoach must already accept v1 again for this tenant (removed from ' +
        'smartclub-sync-ref-v1 refuseTenants). People already sent v2-only keep their marks and ' +
        'stay v2-only; everyone else returns to dual-write.',
    );
  }

  const refusal = writeRefusal(deps.env);
  log(
    `${refusal ? 'would switch' : 'switching'} features.${flag} ${stateOf(prev)} -> ${value ? 'on' : 'off'}`,
  );
  if (refusal) {
    log(refusal);
    return deps.env.APPLY === '1' ? 1 : 0;
  }
  if (!(await deps.repo.setSyncRefFeature(args.tenant, flag, value, prev))) {
    log(
      'NOT WRITTEN: the row changed since it was read (or the other switch no longer allows ' +
        'this). Run --status and try again.',
    );
    return 2;
  }
  const after = await deps.repo.getTenantConfig(args.tenant, { consistent: true });
  if (!after || (read(after, flag) ?? false) !== value) {
    log(
      `READ-BACK FAILED: features.${flag} reads ${stateOf(after ? read(after, flag) : undefined)}.`,
    );
    return 2;
  }
  log(`read back: features.${flag} is ${value ? 'on' : 'off'}.`);
  try {
    await writeOperatorAudit(deps.repo, {
      by,
      tenant: args.tenant,
      action: SYNC_REF_FLAGS_ACTION,
      target: { type: 'tenant', id: args.tenant, label: args.tenant },
      changes: [{ field: `features.${flag}`, from: prev ?? null, to: value }],
      now: deps.now?.(),
    });
  } catch (err) {
    log(
      `the change is made, but its audit entry failed (${(err as Error).name}). Record it by hand.`,
    );
    return 3;
  }
  log('audit entry written.');
  return 0;
}

async function main(argv: string[]): Promise<number> {
  let args: SyncRefFlagArgs;
  try {
    args = parseSyncRefFlagArgs(argv);
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 1;
  }
  const [{ sstStage }, repo, backfill] = await Promise.all([
    import('../src/env.js'),
    import('../src/repo.js'),
    import('./backfill-sync-ref-v2.js'),
  ]);
  return runSyncRefFlags(args, {
    repo,
    env: process.env,
    stage: sstStage(),
    // The verify needs no pepper and writes nothing.
    verify: (phaseB, log) =>
      backfill.runSyncRefV2Backfill(
        { stage: args.stage, tenant: args.tenant, verify: true, phaseB },
        { repo, pepper: { pepper: null, problem: null }, apply: false, stage: sstStage(), log },
      ),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((status) => process.exit(status))
    .catch((err) => {
      console.error(err instanceof Error ? err.name : 'error');
      process.exit(1);
    });
}
