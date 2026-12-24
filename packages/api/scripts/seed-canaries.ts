/**
 * Seed canary players (security plan Task 0.2, item 3). OPERATOR-RUN; dry run by default.
 *
 *   sst shell --stage <stage> -- npx tsx packages/api/scripts/seed-canaries.ts \
 *     --tenant=<decoy slug> --club=<clubId> [--declare-decoy] [--count=3] [--team=<leagueKey>] \
 *     [--email=<monitored address with {n}>] [--cell=<monitored number>]     (dry run)
 *   … --apply                                                               (writes)
 *   … --list                                                                (config summary only)
 *   … --tenant=<decoy slug> --retire=<ref> [--apply]               (retire one canary; dry run)
 *
 * A canary is an ordinary-looking player row whose key tag (HMAC of its natural key under
 * `CanaryKeySecret`) is listed in the platform canary config row (`PLATFORM#CANARY` / `CONFIG`).
 * No legitimate flow ever looks one up, so a registration or clearance lookup of a canary identity
 * raises `CanaryTouched` (see src/canary.ts), and in the decoy tenant the roster screens, exports,
 * the Medicoach push and every message send leave canaries out (failing closed).
 *
 * Where they go (owner decision, Dec 2026): a DECOY TENANT only, never a real tenant's club. The
 * decoy tenant and club are created through the operator portal like any other (so they look
 * real); this CLI then seeds the players. It enforces it:
 *
 * - the tenant must be listed in the config row's `decoyTenants`; `--declare-decoy` adds it, in
 *   the same config write as the new canaries (never on a dry run);
 * - EVERY run (dry or apply, first seed or later) refuses a tenant that holds any player that is
 *   not already a listed canary: a real tenant always has real players;
 * - every generated ID number is refused if any player row on the stage, in any tenant, already
 *   has its natural key (it is drawn again).
 *
 * Secret: `CanaryKeySecret` must be set (`sst secret set CanaryKeySecret $(openssl rand -hex 32)
 * --stage <stage>`). Without it the CLI refuses to seed: the stage stays dark.
 *
 * ID numbers (src/canary.ts makeCanarySaId): 13-digit RSA IDs shaped exactly like a junior
 * citizen's (a real date of birth, a uniform sequence, citizenship 0, 8, a valid Luhn digit), so no
 * digit gives a decoy away. Such a number can be one Home Affairs has issued to someone who is not
 * on the platform; see docs/runbooks/canary-players.md ("Why a decoy cannot hurt a real person")
 * for what keeps that harmless. The numbers are printed MASKED and are written nowhere but the
 * canary player rows themselves; the config row holds HMAC tags only.
 *
 * Write order (--apply):
 *   1. publish the new tags (and the tenant declaration) with a version-conditioned write; a
 *      concurrent run makes it re-read and merge, so no run ever drops another's tags;
 *   2. wait CANARY_ACTIVATION_MS: a warm API container serves its cached config for up to
 *      CANARY_MAX_STALE_MS, so only after that does every container know the new tags (or refuse
 *      to serve the decoy tenant at all);
 *   3. re-check the tenant and the numbers, then write the players WITHOUT the Medicoach
 *      player-sync hook (repo.createCanaryPlayer), so a canary is never queued for the push.
 * A run stopped between 1 and 3 leaves listed tags with no rows: harmless. Re-runnable: each run
 * adds `--count` new canaries.
 *
 * Retiring (`--retire=<ref>`, the 12-digit reference `--list` prints and the `canary-touched` log
 * line names): deletes that canary's rows in the decoy tenant (without the sync hook), then
 * removes its tag with the same version-conditioned write. Use it when a lookup alarm turns out
 * to be a real person who holds the same number (see the runbook).
 *
 * Exit status: 1 for a bad flag, a missing secret, an unknown tenant or club, a tenant that is not
 * a declared decoy, a tenant holding real players, or a config write that kept conflicting; else 0.
 */
import { randomInt } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  CANARY_ACTIVATION_MS,
  canaryKeyTag,
  canaryTagRef,
  makeCanarySaId,
  resetCanaryCache,
} from '../src/canary.js';
import { canaryKeySecret } from '../src/env.js';
import { computeIsMinor, dobFromSaId, playerNaturalKey } from '../src/player-identity.js';
import type { PlayerRegistration } from '../src/types.js';

const USAGE =
  'usage: seed-canaries --tenant=<decoy slug> --club=<clubId> [--declare-decoy] [--count=<1-10>] ' +
  '[--team=<leagueKey>] ' +
  '[--email=<address with {n}>] [--cell=<number>] [--apply] | --list | ' +
  '--tenant=<decoy slug> --retire=<ref> [--apply]';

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
  /** Retire the canary with this reference (canary.ts canaryTagRef) instead of seeding. */
  retire?: string;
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
    else if (flag === '--retire' && /^[0-9a-f]{12}$/.test(value)) out.retire = value;
    else throw new Error(`unknown or empty flag "${arg}"`);
  }
  if (out.list) return out;
  if (!out.tenant) throw new Error('--tenant is required');
  if (out.retire) return out;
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

/** Draw canary `n` (1-based; numbers the --email address). Null on a date-pivot edge. Pure. */
function planCanary(
  args: Pick<SeedCanariesArgs, 'club' | 'team' | 'email' | 'cell'>,
  n: number,
  rand: Rand,
  now: Date,
): PlayerRegistration | null {
  const at = now.toISOString();
  // Juniors aged 12–17 at run time: the bulk of a club roster.
  const year = now.getUTCFullYear() - 12 - rand(6);
  const month = 1 + rand(12);
  const day = 1 + rand(28);
  const idNumber = makeCanarySaId({ year, month, day }, rand);
  const dob = dobFromSaId(idNumber);
  if (!dob) return null;
  return {
    naturalKey: playerNaturalKey({ idType: 'sa-id', idNumber }),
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
  } as PlayerRegistration;
}

/** Build `count` canary player rows with distinct keys (pure apart from `rand` and `now`). */
export function planCanaries(
  args: Pick<SeedCanariesArgs, 'club' | 'count' | 'team' | 'email' | 'cell'>,
  rand: Rand,
  now: Date,
): PlayerRegistration[] {
  const out: PlayerRegistration[] = [];
  while (out.length < args.count) {
    const p = planCanary(args, out.length + 1, rand, now);
    if (p && !out.some((q) => q.naturalKey === p.naturalKey)) out.push(p);
  }
  return out;
}

/** Draws per canary before giving up on finding a number nobody on the stage holds. */
const MAX_DRAWS = 25;
/** Config writes before giving up when other runs keep changing it. */
const MAX_PUBLISH_ATTEMPTS = 5;

type RepoModule = typeof import('../src/repo.js');

export interface SeedCanariesDeps {
  repo: RepoModule;
  /** The HMAC key (default: env.ts canaryKeySecret). Null ⇒ the run refuses. */
  secret?: string | null;
  rand?: Rand;
  now?: () => Date;
  log?: (line: string) => void;
  /** The activation wait (default: a real timer). Tests replace it. */
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Run the seed (dry run prints only). Returns the exit status. */
export async function runSeedCanaries(
  args: SeedCanariesArgs,
  deps: SeedCanariesDeps,
): Promise<number> {
  const { repo } = deps;
  const log = deps.log ?? ((l: string) => console.log(l));
  const secret = deps.secret !== undefined ? deps.secret : canaryKeySecret();
  const config = await repo.getCanaryConfig();
  const tags = new Set(config?.keyTags ?? []);
  const decoys = new Set(config?.decoyTenants ?? []);
  log(
    `table=${process.env.TABLE_NAME ?? '<unset>'} canary tags configured: ${tags.size}; ` +
      `decoy tenants: ${decoys.size ? [...decoys].sort().join(', ') : 'none'}; ` +
      `CanaryKeySecret: ${secret ? 'set' : 'NOT SET'}`,
  );
  if (args.list) {
    if (secret)
      for (const t of [...decoys].sort()) {
        const { canaries, real, rows } = await countPlayers(repo, t, secret, tags);
        log(`  ${t}: ${canaries} canary row(s), ${real} other row(s)`);
        for (const r of rows)
          log(`    ref=${r.ref} club=${r.clubId} id=${r.idNumber ? maskId(r.idNumber) : '-'}`);
      }
    if (tags.size && !secret) log('  WARNING: tags are configured but CanaryKeySecret is not set');
    return 0;
  }
  if (!secret) {
    log(
      'CanaryKeySecret is not set: refusing to seed (canaries stay dark). Set it first: ' +
        'sst secret set CanaryKeySecret $(openssl rand -hex 32) --stage <stage>',
    );
    return 1;
  }

  const tenant = args.tenant!;
  if (args.retire) return retireCanary(args, { repo, secret, log, tags, decoys });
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
  if (!(await refuseRealTenant(repo, tenant, secret, tags, declaring, log))) return 1;
  const club = await repo.getClub(tenant, args.club!);
  if (!club) {
    log(`club "${args.club}" not found in tenant "${tenant}"`);
    return 1;
  }

  // Draw numbers nobody on the stage holds (any tenant), and that are not already canaries.
  const rand = deps.rand ?? randomInt;
  const now = (deps.now ?? (() => new Date()))();
  const rows: PlayerRegistration[] = [];
  while (rows.length < args.count) {
    let picked: PlayerRegistration | null = null;
    for (let draw = 0; draw < MAX_DRAWS && !picked; draw++) {
      const [p] = planCanaries({ ...args, count: 1 }, rand, now);
      const n = rows.length + 1;
      if (args.email) p.email = args.email.replace('{n}', String(n));
      if (rows.some((q) => q.naturalKey === p.naturalKey)) continue;
      if (tags.has(canaryKeyTag(secret, p.naturalKey))) continue;
      if (await keyInUse(repo, p.naturalKey)) continue;
      picked = p;
    }
    if (!picked) {
      log(`could not draw an unused ID number in ${MAX_DRAWS} tries; nothing written`);
      return 1;
    }
    rows.push(picked);
  }
  const newTags = rows.map((p) => canaryKeyTag(secret, p.naturalKey));

  log(`${args.apply ? 'APPLY' : 'DRY RUN'} tenant=${tenant} club=${club.id} (${club.name})`);
  for (const p of rows)
    log(`  ${p.firstName} ${p.lastName}  id=${maskId(p.idNumber!)}  (number unused on the stage)`);
  log(`  config: ${tags.size} → ${tags.size + rows.length} key tags`);
  if (declaring) log(`  decoy tenants: + ${tenant}`);
  if (!args.apply) {
    log('dry run: nothing written (add --apply to write)');
    return 0;
  }

  // 1. Publish the tags first (see the header), over the version this run read.
  const published = await publishTags(repo, tenant, newTags, args.declareDecoy, log);
  if (!published) return 1;
  resetCanaryCache();

  // 2. Wait until every warm container has loaded the new tags (or fails closed).
  const minutes = Math.ceil(CANARY_ACTIVATION_MS / 60000);
  log(`published ${rows.length} key tag(s); waiting ${minutes} min before writing the players`);
  await (deps.sleep ?? realSleep)(CANARY_ACTIVATION_MS);

  // 3. Re-check (the world moved during the wait), then write the players.
  const after = await repo.getCanaryConfig();
  const afterTags = new Set(after?.keyTags ?? []);
  if (!(await refuseRealTenant(repo, tenant, secret, afterTags, false, log))) return 1;
  let written = 0;
  for (const p of rows) {
    if (await keyInUse(repo, p.naturalKey)) {
      log(`  a player with one drawn number appeared during the wait: that canary is not written`);
      continue;
    }
    await repo.createCanaryPlayer(tenant, p);
    written++;
  }
  log(`wrote ${written} canary player(s); the config row lists their tags`);
  return 0;
}

/**
 * Publish `newTags` (and the tenant's declaration) with a version-conditioned write: on a lost
 * race re-read, re-validate and merge. Returns false (logged) when it cannot.
 */
async function publishTags(
  repo: RepoModule,
  tenant: string,
  newTags: string[],
  mayDeclare: boolean,
  log: (line: string) => void,
): Promise<boolean> {
  for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt++) {
    const current = await repo.getCanaryConfig();
    const tags = current?.keyTags ?? [];
    const decoys = current?.decoyTenants ?? [];
    if (!decoys.includes(tenant) && !mayDeclare) {
      log(`tenant "${tenant}" is no longer a declared decoy tenant; nothing written`);
      return false;
    }
    if (newTags.some((t) => tags.includes(t))) {
      log('another run published one of these numbers; nothing written (re-run to draw again)');
      return false;
    }
    const expected = current?.version ?? 0;
    const at = new Date().toISOString();
    try {
      await repo.putCanaryConfig(
        {
          keyTags: [...tags, ...newTags],
          decoyTenants: [...new Set([...decoys, tenant])].sort(),
          version: expected + 1,
          publishedAt: at,
          updatedAt: at,
        },
        expected,
      );
      return true;
    } catch (err) {
      if (!(err instanceof repo.CanaryConfigConflictError)) throw err;
      log(`the canary config changed under this run (attempt ${attempt}); re-reading`);
    }
  }
  log(`the canary config kept changing; nothing written after ${MAX_PUBLISH_ATTEMPTS} attempts`);
  return false;
}

/**
 * False (logged) when the tenant holds any player that is not a listed canary. Runs on EVERY
 * seed, not only on the declaration: a decoy tenant that has since gained a real member is no
 * longer a decoy.
 */
async function refuseRealTenant(
  repo: RepoModule,
  tenant: string,
  secret: string,
  tags: ReadonlySet<string>,
  declaring: boolean,
  log: (line: string) => void,
): Promise<boolean> {
  const { real } = await countPlayers(repo, tenant, secret, tags);
  if (real === 0) return true;
  log(
    `tenant "${tenant}" holds ${real} real player(s): refusing to ` +
      `${declaring ? 'declare it a decoy' : 'seed canaries into it'} ` +
      '(canaries are never seeded into a real tenant)',
  );
  return false;
}

interface CanaryRow {
  ref: string;
  clubId: string;
  idNumber?: string;
  player: PlayerRegistration;
}

/** Players in the tenant that are listed canaries (with their rows), and those that are not. */
async function countPlayers(
  repo: RepoModule,
  tenant: string,
  secret: string,
  tags: ReadonlySet<string>,
): Promise<{ canaries: number; real: number; rows: CanaryRow[] }> {
  const rows: CanaryRow[] = [];
  let real = 0;
  for (const club of await repo.listClubs(tenant))
    for (const p of await repo.listPlayers(tenant, club.id)) {
      const tag = canaryKeyTag(secret, p.naturalKey);
      if (tags.has(tag))
        rows.push({ ref: canaryTagRef(tag), clubId: club.id, idNumber: p.idNumber, player: p });
      else real++;
    }
  return { canaries: rows.length, real, rows };
}

/**
 * `--retire=<ref>`: delete the canary's rows in the decoy tenant, then drop its tag (rows first:
 * a listed tag with no row is harmless, a row without its tag would be an ordinary player).
 */
async function retireCanary(
  args: SeedCanariesArgs,
  ctx: {
    repo: RepoModule;
    secret: string;
    log: (line: string) => void;
    tags: ReadonlySet<string>;
    decoys: ReadonlySet<string>;
  },
): Promise<number> {
  const { repo, secret, log } = ctx;
  const tenant = args.tenant!;
  const ref = args.retire!;
  if (!ctx.decoys.has(tenant)) {
    log(`tenant "${tenant}" is not a declared decoy tenant; nothing to retire`);
    return 1;
  }
  const matching = [...ctx.tags].filter((t) => canaryTagRef(t) === ref);
  if (matching.length !== 1) {
    log(`ref ${ref} matches ${matching.length} canary tag(s); nothing changed (see --list)`);
    return 1;
  }
  const [tag] = matching;
  const { rows } = await countPlayers(repo, tenant, secret, new Set([tag]));
  log(
    `${args.apply ? 'APPLY' : 'DRY RUN'} retire ref=${ref} in ${tenant}: ` +
      `${rows.length} row(s) to delete, then 1 key tag to remove`,
  );
  if (!args.apply) {
    log('dry run: nothing written (add --apply to write)');
    return 0;
  }
  for (const r of rows) await repo.deleteCanaryPlayer(tenant, r.player);
  for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt++) {
    const current = await repo.getCanaryConfig();
    const keyTags = current?.keyTags ?? [];
    if (!current || !keyTags.includes(tag)) {
      log(`deleted ${rows.length} row(s); the tag was already gone`);
      return 0;
    }
    const at = new Date().toISOString();
    try {
      await repo.putCanaryConfig(
        {
          ...current,
          keyTags: keyTags.filter((t) => t !== tag),
          version: current.version + 1,
          updatedAt: at,
        },
        current.version,
      );
      log(`deleted ${rows.length} row(s) and removed the tag: ref ${ref} is retired`);
      return 0;
    } catch (err) {
      if (!(err instanceof repo.CanaryConfigConflictError)) throw err;
      log(`the canary config changed under this run (attempt ${attempt}); re-reading`);
    }
  }
  log(`deleted ${rows.length} row(s) but the config kept changing: re-run to remove the tag`);
  return 1;
}

/** Whether any player row on the stage, in any tenant and club, has this natural key. */
async function keyInUse(repo: RepoModule, naturalKey: string): Promise<boolean> {
  for (const t of await repo.listTenants())
    if ((await repo.findPlayerAcrossClubs(t.tenant, naturalKey, '')).length) return true;
  return false;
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
