/**
 * Turn read-limit enforcement on or off: the `mode` of the stored read-breadth row
 * (`PLATFORM#SECURITY` / `READ_BREADTH`, src/read-breadth.ts). OPERATOR-RUN; dry run by default.
 *
 *   sst shell --stage <stage> -- npx tsx packages/api/scripts/set-read-breadth-mode.ts --status
 *   … --mode=enforce --by=<your email>                   (dry run: prints the change)
 *   APPLY=1 CONFIRM_TABLE=<table> sst shell --stage <stage> -- npx tsx … --mode=enforce --by=<you>
 *   … --mode=shadow --by=<you>                           (switch back: refusals stop)
 *
 * Writes only with APPLY=1 and CONFIRM_TABLE equal to the table the shell points at
 * (src/operator-script.ts). Only `mode` changes: the stored thresholds and any other field are
 * kept. After writing, it reads the row back (strongly consistent) and checks the meter would
 * now read the new mode, then records a platform audit entry naming the operator
 * (`security.read-breadth.mode`). Containers cache the row for 5 minutes, so the change reaches
 * every one within 5 minutes. See docs/guides/security-read-breadth.md.
 *
 * Exit status: 0 done (or nothing to change, or a dry run); 1 bad flag or refused write;
 * 2 the read-back does not show the new mode; 3 the change is made but its audit entry failed.
 */
import { pathToFileURL } from 'node:url';
import { parseBreadthConfig, type BreadthMode } from '../src/read-breadth.js';
import { operatorEmail, writeOperatorAudit, writeRefusal } from '../src/operator-script.js';

const USAGE = 'usage: set-read-breadth-mode --status | --mode=<enforce|shadow> --by=<email>';
export const READ_BREADTH_MODE_ACTION = 'security.read-breadth.mode';

export interface ReadBreadthModeArgs {
  status: boolean;
  mode?: BreadthMode;
  by?: string;
}

/** Parse the CLI flags; throws (message = the reason) on anything bad or unknown. Pure. */
export function parseReadBreadthModeArgs(argv: string[]): ReadBreadthModeArgs {
  const out: ReadBreadthModeArgs = { status: false };
  for (const arg of argv) {
    const [flag, ...rest] = arg.split('=');
    const value = rest.join('=');
    if (flag === '--status') out.status = true;
    else if (flag === '--mode') {
      if (value !== 'enforce' && value !== 'shadow')
        throw new Error(`--mode must be enforce or shadow, not "${value}"`);
      out.mode = value;
    } else if (flag === '--by') out.by = value;
    else throw new Error(`unknown flag ${arg}`);
  }
  if (out.status === !!out.mode) throw new Error('give exactly one of --status or --mode');
  return out;
}

type Repo = Pick<
  typeof import('../src/repo.js'),
  'getReadBreadthConfig' | 'putReadBreadthConfig' | 'putAuditEntry'
>;

export async function runReadBreadthMode(
  args: ReadBreadthModeArgs,
  deps: {
    repo: Repo;
    env: NodeJS.ProcessEnv;
    now?: () => Date;
    log?: (line: string) => void;
  },
): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const now = deps.now?.() ?? new Date();
  const row = await deps.repo.getReadBreadthConfig({ consistent: true });
  const current = parseBreadthConfig(row).mode;
  log(`read-breadth mode: ${current}${row ? '' : ' (no row stored: the default)'}`);
  if (args.status) return 0;

  const mode = args.mode!;
  let by: string;
  try {
    by = operatorEmail(args.by);
  } catch (err) {
    log((err as Error).message);
    return 1;
  }
  if (current === mode) {
    log(`already ${mode}: nothing to change.`);
    return 0;
  }
  const refusal = writeRefusal(deps.env);
  log(`${refusal ? 'would change' : 'changing'} mode ${current} -> ${mode}`);
  if (refusal) {
    log(refusal);
    return deps.env.APPLY === '1' ? 1 : 0;
  }

  // Keep every stored field (thresholds included); only the mode and the change stamp move.
  const { rowType: _rowType, ...kept } = row ?? {};
  await deps.repo.putReadBreadthConfig({
    ...kept,
    mode,
    updatedAt: now.toISOString(),
    updatedBy: by,
  });
  const after = parseBreadthConfig(await deps.repo.getReadBreadthConfig({ consistent: true }));
  if (after.mode !== mode) {
    log(`READ-BACK FAILED: the stored row reads as ${after.mode}, not ${mode}. Investigate.`);
    return 2;
  }
  log(`read back: mode is ${after.mode}. Every container applies it within 5 minutes.`);
  try {
    await writeOperatorAudit(deps.repo, {
      by,
      action: READ_BREADTH_MODE_ACTION,
      target: { type: 'security-setting', id: 'read-breadth', label: 'Read limits' },
      changes: [{ field: 'mode', from: current, to: mode }],
      now,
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

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let args: ReadBreadthModeArgs;
  try {
    args = parseReadBreadthModeArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    process.exit(1);
  }
  const repo = await import('../src/repo.js');
  process.exit(await runReadBreadthMode(args, { repo, env: process.env }));
}
