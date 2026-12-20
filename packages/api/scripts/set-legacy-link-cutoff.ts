/**
 * Set or clear the stored legacy-link cutoff (src/link-legacy.ts). OPERATOR-RUN; dry run by
 * default.
 *
 *   sst shell --stage <stage> -- npx tsx packages/api/scripts/set-legacy-link-cutoff.ts --list
 *   … --kind=<capreport|squad|docreq> --after=<ISO time>             (dry run)
 *   … --kind=<capreport|squad|docreq> --clear                        (dry run)
 *   … add --apply to write
 *
 * After `--after` passes, a legacy (no kid) link of that kind no longer opens, so the shared
 * CaptainsReportLinkSecret stops being a master key for it. It applies only once the kind's
 * keyring is set (link-keys.ts). Choose a time after the last legacy link of that kind expired:
 * the `LinkTokenLegacyKey` metric shows when legacy links stop arriving. See
 * docs/runbooks/link-key-rotation.md.
 *
 * Exit status: 1 for a bad flag; else 0.
 */
import { pathToFileURL } from 'node:url';
import type { LinkKind } from '../src/link-keys.js';
import { parseLegacyCutoffs } from '../src/link-legacy.js';

const KINDS: readonly LinkKind[] = ['capreport', 'squad', 'docreq'];
const USAGE =
  'usage: set-legacy-link-cutoff --list | --kind=<capreport|squad|docreq> ' +
  '(--after=<ISO time> | --clear) [--apply]';

export interface LegacyCutoffArgs {
  list: boolean;
  kind?: LinkKind;
  after?: string;
  clear: boolean;
  apply: boolean;
}

/** Parse the CLI flags; throws (message = the reason) on anything bad or unknown. Pure. */
export function parseLegacyCutoffArgs(argv: string[]): LegacyCutoffArgs {
  const out: LegacyCutoffArgs = { list: false, clear: false, apply: false };
  for (const arg of argv) {
    const [flag, ...rest] = arg.split('=');
    const value = rest.join('=');
    if (flag === '--list') out.list = true;
    else if (flag === '--clear') out.clear = true;
    else if (flag === '--apply') out.apply = true;
    else if (flag === '--kind') {
      if (!KINDS.includes(value as LinkKind)) throw new Error(`unknown --kind ${value}`);
      out.kind = value as LinkKind;
    } else if (flag === '--after') {
      if (!Number.isFinite(Date.parse(value))) throw new Error('--after must be an ISO time');
      out.after = new Date(Date.parse(value)).toISOString();
    } else throw new Error(`unknown flag ${arg}`);
  }
  if (out.list) return out;
  if (!out.kind) throw new Error('--kind is required');
  if (Boolean(out.after) === out.clear) throw new Error('give exactly one of --after or --clear');
  return out;
}

type Repo = Pick<typeof import('../src/repo.js'), 'getLinkLegacyConfig' | 'putLinkLegacyConfig'>;

/** Print the stored cutoffs, then (with --apply) write the change. Returns the exit status. */
export async function runLegacyCutoff(
  args: LegacyCutoffArgs,
  deps: { repo: Repo; now?: () => Date; log?: (line: string) => void },
): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const row = await deps.repo.getLinkLegacyConfig();
  const stored = ((row?.refuseLegacyAfter ?? {}) as Partial<Record<LinkKind, string>>) ?? {};
  const live = parseLegacyCutoffs(row);
  for (const kind of KINDS)
    log(`${kind}: ${live[kind] ? `legacy refused after ${stored[kind]}` : 'off'}`);
  if (args.list) return 0;
  const next: Partial<Record<LinkKind, string>> = {};
  for (const kind of KINDS) if (live[kind] !== undefined) next[kind] = stored[kind];
  if (args.clear) delete next[args.kind!];
  else next[args.kind!] = args.after;
  log(`${args.apply ? 'writing' : 'dry run, would write'}: ${JSON.stringify(next)}`);
  if (!args.apply) return 0;
  await deps.repo.putLinkLegacyConfig({
    refuseLegacyAfter: next,
    updatedAt: (deps.now?.() ?? new Date()).toISOString(),
  });
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let args: LegacyCutoffArgs;
  try {
    args = parseLegacyCutoffArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    process.exit(1);
  }
  const repo = await import('../src/repo.js');
  process.exit(await runLegacyCutoff(args, { repo }));
}
