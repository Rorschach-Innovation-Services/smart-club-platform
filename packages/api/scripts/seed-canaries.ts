/**
 * Seed canary players (security plan Task 0.2, item 3). OPERATOR-RUN; dry run by default.
 *
 *   sst shell --stage <stage> -- npx tsx packages/api/scripts/seed-canaries.ts \
 *     --tenant=<decoy slug> --club=<clubId> [--declare-decoy] [--count=3] [--team=<leagueKey>] \
 *     [--email=<monitored address with {n}>] [--cell=<monitored number>]     (dry run)
 *   … --apply                                                               (writes)
 *   … --list                                                                (config count only)
 *
 * A canary is an ordinary-looking player row whose natural key is listed in the platform canary
 * config row (`PLATFORM#CANARY` / `CONFIG`). No legitimate flow ever looks one up, so a
 * registration or clearance lookup of a canary identity raises `CanaryTouched` (see
 * src/canary.ts), and the roster screens, exports, the Medicoach push and every message send
 * leave canaries out (failing closed).
 *
 * Where they go (owner decision, Dec 2026): a DECOY TENANT only. There are no in-tenant decoys:
 * a canary is never seeded into a real tenant's club. A roster READ of a club holding a canary
 * raises `CanaryTouched`, so a canary in a real club would alarm on every Players view of it, and
 * a decoy row among real members is one more stranger's "record" a real admin can see. The decoy
 * tenant + club are created through the operator portal like any other (so they look real); this
 * CLI then seeds the players. The script enforces it:
 *
 * - the tenant must be listed in the canary config row's `decoyTenants`;
 * - `--declare-decoy` adds it to that list, and is refused unless the tenant holds no player that
 *   is not already a canary (a real tenant always has real players). Declaring is recorded in the
 *   same config write as the new canaries, so it never happens on a dry run.
 *
 * The script itself holds no tenant, club, name or number: every value comes from the flags or
 * is generated at run time.
 *
 * ID numbers: 13-digit RSA IDs with a real date of birth and a valid Luhn digit (so the
 * platform's own checks accept them and a lookup reaches the canary check), but citizenship digit
 * 3–9, which Home Affairs never issues (0 citizen, 1 permanent resident, 2 refugee): no real
 * person can hold one. The generated numbers are printed MASKED and never written anywhere but
 * the canary player rows themselves; the config row holds natural keys (hashes) only.
 *
 * Write order (--apply): the config row FIRST, then the players. A player row written before its
 * key is in the config would be an ordinary player to every exclusion; the reverse order leaves,
 * at worst, a listed key with no row (harmless). Players are written WITHOUT the Medicoach
 * player-sync hook (repo.createCanaryPlayer), so a canary is never queued for the push.
 * Re-runnable: each run adds `--count` new canaries.
 *
 * Exit status: 1 for a bad flag, an unknown tenant or club, a tenant that is not a declared decoy,
 * or a `--declare-decoy` of a tenant holding real players; else 0.
 */
import { randomInt } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { makeCanarySaId } from '../src/canary.js';
import { computeIsMinor, dobFromSaId, playerNaturalKey } from '../src/player-identity.js';
import type { PlayerRegistration } from '../src/types.js';

const USAGE =
  'usage: seed-canaries --tenant=<decoy slug> --club=<clubId> [--declare-decoy] [--count=<1-10>] ' +
  '[--team=<leagueKey>] ' +
  '[--email=<address with {n}>] [--cell=<number>] [--apply] | --list';

export interface SeedCanariesArgs {
  tenant?: string;
  club?: string;
  count: number;
  team?: string;
  email?: string;
  cell?: string;
  apply: boolean;
  list: boolean;
  /** Add the tenant to the config's `decoyTenants` (refused if it holds real players). */
  declareDecoy: boolean;
}

/** Parse the CLI flags; throws (message = the reason) on anything bad or unknown. Pure. */
export function parseSeedCanariesArgs(argv: string[]): SeedCanariesArgs {
  const out: SeedCanariesArgs = { count: 3, apply: false, list: false, declareDecoy: false };
  for (const arg of argv) {
    const [flag, ...rest] = arg.split('=');
    const value = rest.join('=').trim();
    if (arg === '--apply') out.apply = true;
    else if (arg === '--dry-run') out.apply = false;
    else if (arg === '--list') out.list = true;
    else if (arg === '--declare-decoy') out.declareDecoy = true;
    else if (flag === '--tenant' && value) out.tenant = value;
    else if (flag === '--club' && value) out.club = value;
    else if (flag === '--team' && value) out.team = value;
    else if (flag === '--email' && value) out.email = value;
    else if (flag === '--cell' && value) out.cell = value;
    else if (flag === '--count' && /^\d+$/.test(value)) out.count = Number(value);
    else throw new Error(`unknown or empty flag "${arg}"`);
  }
  if (out.list) return out;
  if (!out.tenant) throw new Error('--tenant is required');
  if (!out.club) throw new Error('--club is required');
  if (out.count < 1 || out.count > 10) throw new Error('--count must be 1 to 10');
  if (out.email && out.count > 1 && !out.email.includes('{n}'))
    throw new Error('--email needs a {n} placeholder when --count > 1 (one address per canary)');
  return out;
}

// Common South African names, so a canary reads like any other junior on a roster.
const FIRST = [
  'Sipho',
  'Thabo',
  'Liam',
  'Aiden',
  'Kyle',
  'Lwazi',
  'Ethan',
  'Musa',
  'Jayden',
  'Ayanda',
];
const LAST = [
  'Dlamini',
  'Naidoo',
  'Botha',
  'Mokoena',
  'Pillay',
  'van Wyk',
  'Khumalo',
  'Smith',
  'Ndlovu',
  'Pretorius',
];

type Rand = (n: number) => number;

/** The masked form printed in logs: date part only, never the full number. */
export const maskId = (id: string) => `${id.slice(0, 6)}•••••••`;

/** Build `count` canary player rows (pure apart from `rand` and `now`). */
export function planCanaries(
  args: Pick<SeedCanariesArgs, 'club' | 'count' | 'team' | 'email' | 'cell'>,
  rand: Rand,
  now: Date,
): PlayerRegistration[] {
  const out: PlayerRegistration[] = [];
  const at = now.toISOString();
  while (out.length < args.count) {
    // Juniors aged 12–17 at run time: the bulk of a club roster.
    const year = now.getUTCFullYear() - 12 - rand(6);
    const month = 1 + rand(12);
    const day = 1 + rand(28);
    const idNumber = makeCanarySaId({ year, month, day }, rand);
    const dob = dobFromSaId(idNumber);
    if (!dob) continue; // a pivot edge: draw again
    const naturalKey = playerNaturalKey({ idType: 'sa-id', idNumber });
    if (out.some((p) => p.naturalKey === naturalKey)) continue;
    const n = out.length + 1;
    out.push({
      naturalKey,
      clubId: args.club!,
      firstName: FIRST[rand(FIRST.length)],
      lastName: LAST[rand(LAST.length)],
      dob,
      isMinor: computeIsMinor(dob),
      idType: 'sa-id',
      idNumber,
      gender: Number(idNumber[6]) >= 5 ? 'Male' : 'Female',
      ...(args.team ? { team: args.team } : {}),
      ...(args.email ? { email: args.email.replace('{n}', String(n)) } : {}),
      ...(args.cell ? { cell: args.cell } : {}),
      status: 'active',
      registeredVia: 'portal',
      version: 0,
      consentAt: at,
      createdAt: at,
    } as PlayerRegistration);
  }
  return out;
}

type RepoModule = typeof import('../src/repo.js');

export interface SeedCanariesDeps {
  repo: RepoModule;
  rand?: Rand;
  now?: () => Date;
  log?: (line: string) => void;
}

/** Run the seed (dry run prints only). Returns the exit status. */
export async function runSeedCanaries(
  args: SeedCanariesArgs,
  deps: SeedCanariesDeps,
): Promise<number> {
  const { repo } = deps;
  const log = deps.log ?? ((l: string) => console.log(l));
  const config = await repo.getCanaryConfig();
  const existing = new Set(config?.naturalKeys ?? []);
  const decoys = new Set(config?.decoyTenants ?? []);
  log(
    `table=${process.env.TABLE_NAME ?? '<unset>'} canaries configured: ${existing.size}; ` +
      `decoy tenants: ${decoys.size ? [...decoys].sort().join(', ') : 'none'}`,
  );
  if (args.list) return 0;

  const tenant = args.tenant!;
  if (!(await repo.getTenantConfig(tenant))) {
    log(`tenant "${tenant}" has no CONFIG item — create it in the operator portal first`);
    return 1;
  }
  // Decoy tenant only (see the header): never a real tenant's club.
  const declaring = !decoys.has(tenant);
  if (declaring && !args.declareDecoy) {
    log(
      `tenant "${tenant}" is not a declared decoy tenant: canaries live in a decoy tenant only. ` +
        'Create a decoy tenant in the operator portal and pass --declare-decoy on its first seed.',
    );
    return 1;
  }
  if (declaring) {
    const real = await countRealPlayers(repo, tenant, existing);
    if (real > 0) {
      log(
        `tenant "${tenant}" holds ${real} real player(s): refusing to declare it a decoy ` +
          '(canaries are never seeded into a real tenant)',
      );
      return 1;
    }
  }
  const club = await repo.getClub(tenant, args.club!);
  if (!club) {
    log(`club "${args.club}" not found in tenant "${tenant}"`);
    return 1;
  }

  const rows = planCanaries(args, deps.rand ?? randomInt, (deps.now ?? (() => new Date()))());
  for (const p of rows) {
    if (existing.has(p.naturalKey) || (await repo.getPlayer(tenant, club.id, p.naturalKey))) {
      log('generated a key that already exists; re-run to draw again');
      return 1;
    }
  }
  log(`${args.apply ? 'APPLY' : 'DRY RUN'} tenant=${tenant} club=${club.id} (${club.name})`);
  for (const p of rows)
    log(
      `  ${p.firstName} ${p.lastName}  id=${maskId(p.idNumber!)}  nk=${p.naturalKey.slice(0, 8)}…`,
    );
  log(`  config: ${existing.size} → ${existing.size + rows.length} natural keys`);
  if (declaring) log(`  decoy tenants: + ${tenant}`);
  if (!args.apply) {
    log('dry run: nothing written (add --apply to write)');
    return 0;
  }

  // Config FIRST (see the header): a canary row must never exist unlisted.
  await repo.putCanaryConfig({
    naturalKeys: [...existing, ...rows.map((p) => p.naturalKey)],
    decoyTenants: [...new Set([...decoys, tenant])].sort(),
    updatedAt: new Date().toISOString(),
  });
  for (const p of rows) await repo.createCanaryPlayer(tenant, p);
  log(`wrote ${rows.length} canary player(s) and the config row`);
  return 0;
}

/** Players in the tenant that are not canaries already listed in the config. */
async function countRealPlayers(
  repo: RepoModule,
  tenant: string,
  canaryKeys: ReadonlySet<string>,
): Promise<number> {
  let real = 0;
  for (const club of await repo.listClubs(tenant))
    for (const p of await repo.listPlayers(tenant, club.id))
      if (!canaryKeys.has(p.naturalKey)) real++;
  return real;
}

async function main(argv: string[]): Promise<number> {
  let args: SeedCanariesArgs;
  try {
    args = parseSeedCanariesArgs(argv);
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : err}\n${USAGE}`);
    return 1;
  }
  const repo = await import('../src/repo.js');
  return runSeedCanaries(args, { repo });
}

// Only run as a CLI — a test imports the helpers / runSeedCanaries directly.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((status) => process.exit(status))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
