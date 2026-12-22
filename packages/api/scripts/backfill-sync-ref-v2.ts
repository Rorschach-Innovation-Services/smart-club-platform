/**
 * Backfill (sync contract §11, deploy step 3): store the peppered v2 ref key (`syncRefV2Key`)
 * on every player row of a tenant that lacks one. New and rewritten rows are stamped on write
 * (`sync-ref-v2.ts` `withSyncRefV2Key`); this covers the rows written before the pepper was set.
 *
 *   npx sst shell --stage <stage> -- npx tsx packages/api/scripts/backfill-sync-ref-v2.ts \
 *     --stage <stage> --tenant <tenant>                    (DRY RUN: counts only)
 *   APPLY=1 npx sst shell --stage <stage> -- npx tsx … --stage <stage> --tenant <tenant>   (writes)
 *   … --verify     (exit 1 if a row still has no v2 key, or medicoach has not acknowledged a
 *                    person's dual-write under it: the gate before features.syncRefV2Only)
 *
 * Access pattern: the per-club player Query the other player backfills use (listClubs, then
 * listPlayers per club) — no table scan. Each write is conditional
 * (`repo.setPlayerSyncRefV2KeyIfAbsent`: the row must exist and still lack the key), so a re-run
 * writes nothing and a row stamped meanwhile is left alone. Idempotent.
 *
 * A key is derived only from a row whose identity fields still hash to its natural key (see
 * `deriveSyncRefV2Key`); any other row is counted as "cannot derive" and never written — it
 * would name someone else. `--verify` counts those as missing.
 *
 * Writes nothing medicoach sees: the player push already derives the same key from the row. For
 * medicoach to LEARN each person's v2 ref, every person must be pushed once with `refV2`:
 * `npm run enqueue-players -- --tenant <t> --all --confirm` (`--all` includes the people sent as
 * `remove`). The flush records each acknowledgement (any answer other than `error` to a push
 * carrying `refV2`, contract §11.2); `--verify` fails until every person (opted-out people aside) is acknowledged under
 * the key their rows carry. Only then switch the tenant to v2-only.
 *
 * `--verify --phase-b` (contract §11.6, the gate before `features.syncRefV1Off`): a person counts
 * as reached when medicoach acknowledged them OR they carry a v2-only mark (whatever key: that is
 * the key Phase B sends). The verify also fails while any outbox row is parked for an alias
 * refusal or waits for a dual-write resend, while any owed erase is for a person not reached, and
 * while any opted-out person is not reached (none of these can be delivered once v1 is off). Reads: the
 * tenant's SYNC-partition Queries (acks, marks, outbox), no scan.
 *
 * Refusals: `--stage` must equal the sst shell's stage; the pepper (`SyncRefPepper`) must be set
 * and well-formed for a dry run or APPLY (`--verify` alone needs none). Logs counts and club ids
 * only: never a ref, a key, a natural key, an ID number or a name.
 *
 * Exit status: 0 ok; 1 for a bad flag, a refusal, an unknown tenant, or a failed --verify.
 */
import { pathToFileURL } from 'node:url';
import type { PlayerRegistration } from '../src/types.js';
import type { SyncRefPepper } from '../src/sync-ref-v2.js';

const USAGE =
  'usage: [APPLY=1] backfill-sync-ref-v2 --stage <stage> --tenant <tenant> [--verify [--phase-b]]';

export interface RefV2BackfillArgs {
  stage: string;
  tenant: string;
  verify: boolean;
  /** With --verify: the §11.6 Phase B gate (see the header). */
  phaseB?: boolean;
}

/** Parse argv (flags only; APPLY comes from the environment). Throws on anything unknown. */
export function parseRefV2BackfillArgs(argv: string[]): RefV2BackfillArgs {
  const out: Partial<RefV2BackfillArgs> = { verify: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.includes('=')
      ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]
      : [a, undefined];
    if (flag === '--verify' && inline === undefined) out.verify = true;
    else if (flag === '--phase-b' && inline === undefined) out.phaseB = true;
    else if (flag === '--stage' || flag === '--tenant') {
      const v = inline ?? argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value`);
      out[flag === '--stage' ? 'stage' : 'tenant'] = v;
    } else throw new Error(`unknown argument "${a}"`);
  }
  if (!out.stage) throw new Error('--stage is required');
  if (!out.tenant) throw new Error('--tenant is required');
  if (out.phaseB && !out.verify) throw new Error('--phase-b needs --verify');
  return out as RefV2BackfillArgs;
}

/** One row to write: where it is and the key. Never logged. */
export interface RefV2Write {
  clubId: string;
  naturalKey: string;
  syncRefV2Key: string;
}

export interface RefV2Plan {
  clubs: number;
  rows: number;
  /** Rows that already carry a well-formed v2 key. */
  present: number;
  /** Rows a key can be derived for and that lack one. */
  writes: RefV2Write[];
  /** Rows that lack a key and cannot get one (identity no longer hashes to the natural key). */
  underivable: number;
  /** Per club: [rows, would write, cannot derive] (club ids carry no personal data). */
  byClub: Array<{ clubId: string; rows: number; writes: number; underivable: number }>;
}

/** Plan the backfill from each club's rows. Pure. `pepper` null ⇒ nothing is derivable. */
export function planSyncRefV2Backfill(
  rosters: ReadonlyArray<{ clubId: string; players: PlayerRegistration[] }>,
  pepper: SyncRefPepper | null,
  derive: (p: PlayerRegistration, pepper: SyncRefPepper | null) => string | null,
  isKey: (v: unknown) => boolean,
): RefV2Plan {
  const plan: RefV2Plan = {
    clubs: rosters.length,
    rows: 0,
    present: 0,
    writes: [],
    underivable: 0,
    byClub: [],
  };
  for (const { clubId, players } of rosters) {
    let writes = 0;
    let underivable = 0;
    for (const p of players) {
      plan.rows++;
      if (isKey(p.syncRefV2Key)) {
        plan.present++;
        continue;
      }
      const key = derive(p, pepper);
      if (!key) {
        underivable++;
        continue;
      }
      writes++;
      plan.writes.push({ clubId: p.clubId || clubId, naturalKey: p.naturalKey, syncRefV2Key: key });
    }
    plan.underivable += underivable;
    plan.byClub.push({ clubId, rows: players.length, writes, underivable });
  }
  return plan;
}

type RepoModule = typeof import('../src/repo.js');
export type RefV2BackfillRepo = Pick<
  RepoModule,
  | 'getTenantConfig'
  | 'listClubs'
  | 'listPlayers'
  | 'setPlayerSyncRefV2KeyIfAbsent'
  | 'listPlayerSyncRefV2Acks'
  | 'listPlayerSyncOptOuts'
  | 'listPlayerSyncV2OnlyMarks'
  | 'listPendingPlayerSync'
>;

export interface RefV2BackfillDeps {
  repo: RefV2BackfillRepo;
  /** The parsed pepper, or a problem / null (unset). */
  pepper: { pepper: SyncRefPepper | null; problem: string | null };
  apply: boolean;
  /** The sst shell's stage (the `--stage` guard). */
  stage: string | null;
  log?: (line: string) => void;
}

async function readRosters(repo: RefV2BackfillRepo, tenant: string) {
  const clubs = await repo.listClubs(tenant);
  const rosters: Array<{ clubId: string; players: PlayerRegistration[] }> = [];
  for (const c of clubs)
    // eslint-disable-next-line no-await-in-loop -- one club Query at a time (bounded, like the others)
    rosters.push({ clubId: c.id, players: await repo.listPlayers(tenant, c.id) });
  return rosters;
}

/** Run the backfill. Returns the exit status. */
export async function runSyncRefV2Backfill(
  args: RefV2BackfillArgs,
  deps: RefV2BackfillDeps,
): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const { deriveSyncRefV2Key, personSyncRefV2Key, SYNC_REF_V2_KEY_PATTERN } =
    await import('../src/sync-ref-v2.js');
  const isKey = (v: unknown) => typeof v === 'string' && SYNC_REF_V2_KEY_PATTERN.test(v);
  if (deps.stage !== args.stage) {
    log(`REFUSED: --stage=${args.stage} but sst shell stage is ${deps.stage ?? '(none)'}`);
    return 1;
  }
  const config = await deps.repo.getTenantConfig(args.tenant);
  if (!config) {
    log(`tenant "${args.tenant}" not found`);
    return 1;
  }
  const { pepper, problem } = deps.pepper;
  const needsPepper = deps.apply || !args.verify;
  if (needsPepper && !pepper) {
    log(
      `REFUSED: ${problem ?? 'SyncRefPepper is unset'} — set it on this stage first ` +
        '(sst secret set SyncRefPepper "<pepperKid>:<secret>")',
    );
    return 1;
  }

  if (needsPepper) {
    const plan = planSyncRefV2Backfill(
      await readRosters(deps.repo, args.tenant),
      pepper,
      deriveSyncRefV2Key,
      isKey,
    );
    log(
      `${deps.apply ? 'APPLY' : 'DRY RUN'} tenant=${args.tenant} stage=${args.stage} ` +
        `pepper=${pepper!.kid}: ${plan.clubs} club(s), ${plan.rows} player row(s), ` +
        `${plan.present} with a v2 key, ${plan.writes.length} to write, ` +
        `${plan.underivable} cannot derive`,
    );
    for (const c of plan.byClub)
      if (c.writes || c.underivable)
        log(
          `  ${c.clubId}: ${c.rows} row(s), ${c.writes} to write, ${c.underivable} cannot derive`,
        );
    if (deps.apply) {
      let written = 0;
      let raced = 0;
      for (const w of plan.writes)
        // eslint-disable-next-line no-await-in-loop -- sequential conditional writes
        if (
          await deps.repo.setPlayerSyncRefV2KeyIfAbsent(
            args.tenant,
            w.clubId,
            w.naturalKey,
            w.syncRefV2Key,
          )
        )
          written++;
        else raced++;
      log(`wrote ${written} v2 key(s)${raced ? ` (${raced} raced: already set or gone)` : ''}`);
    } else if (plan.writes.length) log('dry run: nothing written. Re-run with APPLY=1 to write.');
  }

  if (args.verify) {
    const rosters = await readRosters(deps.repo, args.tenant);
    const rows = rosters.reduce((n, r) => n + r.players.length, 0);
    const lacking = rosters.reduce(
      (n, r) => n + r.players.filter((p) => !isKey(p.syncRefV2Key)).length,
      0,
    );
    log(`verify: ${rows - lacking} of ${rows} player row(s) carry a v2 key`);
    // Medicoach must have ACKNOWLEDGED each person's dual-write under the key their rows carry
    // (any non-error answer to a push with refV2, §11.2): only then does it hold the alias, and only then
    // will the flush send that person v2-only. Opted-out people are never pushed again.
    const [acks, optedOut, marks] = await Promise.all([
      deps.repo.listPlayerSyncRefV2Acks(args.tenant),
      deps.repo.listPlayerSyncOptOuts(args.tenant),
      args.phaseB ? deps.repo.listPlayerSyncV2OnlyMarks(args.tenant) : Promise.resolve(new Map()),
    ]);
    const byNk = new Map<string, PlayerRegistration[]>();
    for (const r of rosters)
      for (const p of r.players) byNk.set(p.naturalKey, [...(byNk.get(p.naturalKey) ?? []), p]);
    let persons = 0;
    let unacked = 0;
    /** §11.6: medicoach acknowledged this person, or they carry a v2-only mark. */
    const reached = (nk: string) =>
      isKey(acks.get(nk)?.syncRefV2Key) || isKey(marks?.get(nk)?.syncRefV2Key);
    for (const [nk, personRows] of byNk) {
      if (optedOut.has(nk)) continue;
      persons++;
      if (args.phaseB) {
        // §11.6: Phase B sends the acknowledged (or marked) key, whatever the current one is.
        if (!reached(nk)) unacked++;
        continue;
      }
      const key = personSyncRefV2Key(personRows, null);
      if (!key || acks.get(nk)?.syncRefV2Key !== key) unacked++;
    }
    log(
      `verify: medicoach ${args.phaseB ? 'acknowledged or holds a v2-only mark for' : 'acknowledged'} ` +
        `${persons - unacked} of ${persons} person(s)`,
    );
    if (args.phaseB) {
      // §11.6: everything below can no longer be delivered once v1 is off, so each fails the gate.
      const outbox = await deps.repo.listPendingPlayerSync(args.tenant);
      const needsDualWrite = outbox.filter(
        (r) =>
          r.resendDualWrite === true ||
          (r.parked === true && r.parkedReason === 'ref-alias-refused'),
      ).length;
      // An owed erase goes out only under a key medicoach is known to hold (never the current
      // key, which may be unaliased or another person's alias): one without is undeliverable.
      const erasesUnaliased = outbox.filter(
        // A row parked erase-unaliased counts whatever the ack says: medicoach disproved it.
        (r) =>
          r.parkedReason === 'erase-unaliased' ||
          ((r.op === 'erase' || r.eraseFirst === true) && !reached(r.naturalKey)),
      ).length;
      // Opted-out people are never pushed again but may still be erased: counted, never skipped.
      const optedOutUnreached = [...optedOut].filter((nk) => !reached(nk)).length;
      log(
        `verify --phase-b: ${needsDualWrite} outbox row(s) need a dual-write (alias refusal / Retry); ` +
          `${erasesUnaliased} owed erase(s) with no acknowledged or marked v2 ref; ` +
          `${optedOutUnreached} opted-out person(s) with no acknowledged or marked v2 ref`,
      );
      let failed = false;
      if (needsDualWrite) {
        failed = true;
        log(
          `VERIFY FAILED: ${needsDualWrite} outbox row(s) are held for a ref alias refusal or wait ` +
            'for a dual-write resend: resolve them on the admin page (Medicoach sync → Players) ' +
            'before switching features.syncRefV1Off on.',
        );
      }
      if (erasesUnaliased) {
        failed = true;
        log(
          `VERIFY FAILED: ${erasesUnaliased} erase(s) wait for a person medicoach holds no v2 ` +
            'alias for: let them go out (dual-write) before switching features.syncRefV1Off on.',
        );
      }
      if (optedOutUnreached) {
        failed = true;
        log(
          `VERIFY FAILED: ${optedOutUnreached} opted-out person(s) have no acknowledged or marked ` +
            'v2 ref, so a later erase of them could not be delivered with v1 off. The owner ' +
            'decides: keep v1 on for this tenant, or record that these people may be left.',
        );
      }
      if (failed) return 1;
    }
    if (lacking || unacked) {
      if (lacking) log(`VERIFY FAILED: ${lacking} player row(s) still lack a v2 key`);
      if (unacked)
        log(
          `VERIFY FAILED: medicoach has not acknowledged ${unacked} person(s): run ` +
            `enqueue-players -- --tenant ${args.tenant} --all --confirm, let the flush drain, ` +
            'and check the admin page for held players. Do not switch this tenant to v2-only yet.',
        );
      return 1;
    }
  }
  return 0;
}

async function main(argv: string[]): Promise<number> {
  let args: RefV2BackfillArgs;
  try {
    args = parseRefV2BackfillArgs(argv);
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : err}\n${USAGE}`);
    return 1;
  }
  const apply = process.env.APPLY === '1';
  const [{ sstStage, syncRefPepperRaw }, { parseSyncRefPepper }, repo] = await Promise.all([
    import('../src/env.js'),
    import('../src/sync-ref-v2.js'),
    import('../src/repo.js'),
  ]);
  return runSyncRefV2Backfill(args, {
    repo,
    pepper: parseSyncRefPepper(syncRefPepperRaw()),
    apply,
    stage: sstStage(),
  });
}

// Only run as a CLI — the test imports the planner and runner directly.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((status) => process.exit(status))
    .catch((err) => {
      console.error(err instanceof Error ? err.name : 'error');
      process.exit(1);
    });
}
