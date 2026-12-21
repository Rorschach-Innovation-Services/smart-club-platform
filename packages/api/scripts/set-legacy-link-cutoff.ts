/**
 * Set or clear the stored legacy-link cutoffs (src/link-legacy.ts). OPERATOR-RUN; dry run by
 * default.
 *
 *   sst shell --stage <stage> -- npx tsx packages/api/scripts/set-legacy-link-cutoff.ts --list
 *   … --kind=<kind> --after=<ISO time>             (dry run)
 *   … --kind=<kind> --in-days=<n>                  (dry run; the cutoff is now + n days)
 *   … --kind=<kind> --clear                        (dry run)
 *   … add --apply to write
 *
 * Two families of kind share the row:
 *
 *  - Signed links (`capreport`, `squad`, `docreq`): after the cutoff a legacy (no kid) link of
 *    that kind no longer opens, so the shared CaptainsReportLinkSecret stops being a master key
 *    for it. It applies only once the kind's keyring is set (link-keys.ts). Choose a time after
 *    the last legacy link of that kind expired: the `LinkTokenLegacyKey` metric shows when
 *    legacy links stop arriving. Stored as `refuseLegacyAfter.<kind>`.
 *  - UUID-token links (`registration`, `official-signup`, `club-signup`): after the cutoff a
 *    link with no expiry of its own (minted before link expiry existed) is refused with 410
 *    `link_expired`. Stored as `refuseUnexpiringAfter.<kind>`. The owner decided (Dec 2026)
 *    that legacy registration and official-signup links stop 30 days after the deploy, so the
 *    default to run straight after the deploy is
 *      … --kind=registration --in-days=30 --apply
 *      … --kind=official-signup --in-days=30 --apply
 *    and the owner may set another date with `--after`. `RegLinkWithoutExpiry` /
 *    `SignupLinkWithoutExpiry` show how many such links are still in use.
 *
 * See docs/runbooks/link-key-rotation.md.
 *
 * Exit status: 1 for a bad flag; else 0.
 */
import { pathToFileURL } from 'node:url';
import type { LinkKind } from '../src/link-keys.js';
import {
  parseLegacyCutoffs,
  parseUnexpiringCutoffs,
  UNEXPIRING_LINK_KINDS,
  type UnexpiringLinkKind,
} from '../src/link-legacy.js';

const SIGNED_KINDS: readonly LinkKind[] = ['capreport', 'squad', 'docreq'];
type AnyKind = LinkKind | UnexpiringLinkKind;
const ALL_KINDS: readonly AnyKind[] = [...SIGNED_KINDS, ...UNEXPIRING_LINK_KINDS];
const USAGE =
  `usage: set-legacy-link-cutoff --list | --kind=<${ALL_KINDS.join('|')}> ` +
  '(--after=<ISO time> | --in-days=<n> | --clear) [--apply]';
const DAY_MS = 24 * 60 * 60 * 1000;

const isUnexpiringKind = (k: AnyKind): k is UnexpiringLinkKind =>
  (UNEXPIRING_LINK_KINDS as readonly string[]).includes(k);

export interface LegacyCutoffArgs {
  list: boolean;
  kind?: AnyKind;
  after?: string;
  inDays?: number;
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
      if (!ALL_KINDS.includes(value as AnyKind)) throw new Error(`unknown --kind ${value}`);
      out.kind = value as AnyKind;
    } else if (flag === '--after') {
      if (!Number.isFinite(Date.parse(value))) throw new Error('--after must be an ISO time');
      out.after = new Date(Date.parse(value)).toISOString();
    } else if (flag === '--in-days') {
      const n = Number(value);
      if (!value || !Number.isInteger(n) || n < 0 || n > 3650)
        throw new Error('--in-days must be a whole number of days (0 to 3650)');
      out.inDays = n;
    } else throw new Error(`unknown flag ${arg}`);
  }
  if (out.list) return out;
  if (!out.kind) throw new Error('--kind is required');
  const given = [out.after !== undefined, out.inDays !== undefined, out.clear].filter(Boolean);
  if (given.length !== 1) throw new Error('give exactly one of --after, --in-days or --clear');
  return out;
}

type Repo = Pick<typeof import('../src/repo.js'), 'getLinkLegacyConfig' | 'putLinkLegacyConfig'>;

/** Print the stored cutoffs, then (with --apply) write the change. Returns the exit status. */
export async function runLegacyCutoff(
  args: LegacyCutoffArgs,
  deps: { repo: Repo; now?: () => Date; log?: (line: string) => void },
): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const nowDate = deps.now?.() ?? new Date();
  const row = await deps.repo.getLinkLegacyConfig();
  const storedSigned = (row?.refuseLegacyAfter ?? {}) as Partial<Record<LinkKind, string>>;
  const storedUnexpiring = (row?.refuseUnexpiringAfter ?? {}) as Partial<
    Record<UnexpiringLinkKind, string>
  >;
  const liveSigned = parseLegacyCutoffs(row);
  const liveUnexpiring = parseUnexpiringCutoffs(row);
  for (const kind of SIGNED_KINDS)
    log(`${kind}: ${liveSigned[kind] ? `legacy refused after ${storedSigned[kind]}` : 'off'}`);
  for (const kind of UNEXPIRING_LINK_KINDS)
    log(
      `${kind}: ${
        liveUnexpiring[kind] ? `unexpiring links refused after ${storedUnexpiring[kind]}` : 'off'
      }`,
    );
  if (args.list) return 0;

  // Keep only the values that parse (a bad stored value is dropped on rewrite, as before).
  const nextSigned: Partial<Record<LinkKind, string>> = {};
  for (const kind of SIGNED_KINDS)
    if (liveSigned[kind] !== undefined) nextSigned[kind] = storedSigned[kind];
  const nextUnexpiring: Partial<Record<UnexpiringLinkKind, string>> = {};
  for (const kind of UNEXPIRING_LINK_KINDS)
    if (liveUnexpiring[kind] !== undefined) nextUnexpiring[kind] = storedUnexpiring[kind];

  const kind = args.kind!;
  const at =
    args.inDays !== undefined
      ? new Date(nowDate.getTime() + args.inDays * DAY_MS).toISOString()
      : args.after;
  if (isUnexpiringKind(kind)) {
    if (args.clear) delete nextUnexpiring[kind];
    else nextUnexpiring[kind] = at;
  } else {
    if (args.clear) delete nextSigned[kind];
    else nextSigned[kind] = at;
  }
  const next = { refuseLegacyAfter: nextSigned, refuseUnexpiringAfter: nextUnexpiring };
  log(`${args.apply ? 'writing' : 'dry run, would write'}: ${JSON.stringify(next)}`);
  if (!args.apply) return 0;
  await deps.repo.putLinkLegacyConfig({ ...next, updatedAt: nowDate.toISOString() });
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
