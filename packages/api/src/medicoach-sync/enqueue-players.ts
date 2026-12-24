/**
 * Backfill the medicoach player sync (ADR 0019): queue every person who belongs on a medicoach
 * team, so the cron pushes them (≈500 per 15-minute run).
 *
 *   npx sst shell --stage dev -- npm --prefix packages/api run enqueue-players -- \
 *     --tenant dolphins [--confirm]
 *
 * Dry run (default): counts by intent — upsert (eligible), not eligible (inactive /
 * placeholder-only / waiting on a clearance), possible duplicates (held for review) — and,
 * when MedicoachSyncUrl/MedicoachSyncSecret are set, asks medicoach what it WOULD do
 * (`dryRun: true`, writes nothing there): predicted created / linked / updated / unchanged /
 * needs-review / unmapped-team, plus which fields an `updated` would change (field names and
 * counts only). Go-live gate: plausible `created` (mostly newly registered players) and no
 * surprise spike of `updated` diffs.
 *
 * `--all` (the sync ref v2 re-push, contract §11.4 step 3) queues EVERY person smart club holds
 * rows for instead, the inactive / pending / placeholder-only ones (sent as `remove`) included:
 * medicoach may hold any of them, and each must be pushed once with `refV2` before the tenant is
 * switched to v2-only. Check with `backfill-sync-ref-v2 --verify`.
 *
 * `--confirm` (player sync must be on for the tenant) queues every eligible person. Players
 * the bundle already carried resolve by ref and come back `unchanged`/`updated`. Re-run it
 * after any import CLI that wrote players outside the API.
 *
 * Fan-out tenants (recipe `placement.fanOut`) also get the local fan-out prediction: players
 * with fan-out sides, the add-only memberships, rows missing gender/dob, and the unclassified
 * leagues (never fan out). In the medicoach prediction, any `unmapped-team` lists the missing
 * TEAM refs and any held removal is counted: both are stop-and-investigate before --confirm
 * (docs/runbooks/medicoach-client-onboarding.md).
 *
 * Output is counts only: no names, natural keys or PLAYER refs (PERSONAL DATA). Team refs are
 * printed for `unmapped-team` (they name a club side, not a person).
 */
import { pathToFileURL } from 'node:url';
import { medicoachSyncSecret, medicoachSyncUrl } from '../env.js';
import {
  syncRefPepper,
  syncRefV1OffRequested,
  syncRefV2Only,
  type SyncRefPepper,
} from '../sync-ref-v2.js';
import type { PlayerSyncRefV2Ack, PlayerSyncV2OnlyMark } from '../types.js';
import { playerSyncEnabled, unclassifiedLeagueKeys } from './player-placement.js';
import { PlayerPushEntrySchema, type PlayerPushEntry } from '../medicoach-sync-contract.js';
import {
  buildPlayerEntry,
  entryRefV2,
  phaseBRefV2,
  playerPushBatchSize,
  intentOf,
  loadPlayerSyncSnapshot,
  possibleDuplicates,
  postPlayerBatch,
  type PlayerSyncSnapshot,
} from './players.js';

type RepoModule = typeof import('../repo.js');

const USAGE = 'usage: enqueue-players --tenant <t> [--all] [--confirm]';

export class UsageError extends Error {
  constructor(message: string) {
    super(`${message}\n${USAGE}`);
    this.name = 'UsageError';
  }
}

export function parseArgs(argv: string[]): { tenant: string; confirm: boolean; all: boolean } {
  let tenant: string | undefined;
  let confirm = false;
  let all = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--tenant') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new UsageError('--tenant needs a value');
      tenant = v;
    } else if (flag === '--confirm') confirm = true;
    else if (flag === '--all') all = true;
    else throw new UsageError(`unknown argument: ${flag}`);
  }
  if (!tenant) throw new UsageError('--tenant is required');
  return { tenant, confirm, all };
}

export interface BackfillPlan {
  /** Natural keys to queue (upsert intent, no unresolved possible duplicate). */
  eligible: string[];
  /**
   * EVERY person smart club holds rows for, the ones the flush would send `remove` included
   * (inactive, pending, placeholder-only): `--all`, the sync ref v2 re-push (contract §11.4 step
   * 3). Medicoach may hold any of them, and only a pushed dual-write teaches it the alias.
   */
  everyone: string[];
  counts: { persons: number; upsert: number; notEligible: number; possibleDuplicates: number };
  /** Fan-out tenants only: the local prediction of the add-only sides. */
  fanOut?: {
    players: number;
    memberships: number;
    placementDataGaps: number;
    unclassifiedLeagues: string[];
  };
}

/** Who the backfill queues, from one snapshot of the tenant. */
export function planBackfill(snap: PlayerSyncSnapshot): BackfillPlan {
  const eligible: string[] = [];
  const everyone: string[] = [];
  const counts = { persons: 0, upsert: 0, notEligible: 0, possibleDuplicates: 0 };
  const fanOut = snap.ctx.fanOut
    ? {
        players: 0,
        memberships: 0,
        placementDataGaps: 0,
        unclassifiedLeagues: unclassifiedLeagueKeys(snap.ctx),
      }
    : undefined;
  for (const nk of [...snap.rowsByNk.keys()].sort()) {
    counts.persons++;
    everyone.push(nk);
    const intent = intentOf(snap, nk);
    if (intent.op !== 'upsert') {
      counts.notEligible++;
      continue;
    }
    counts.upsert++;
    if (fanOut) {
      const n = intent.fanOutTeamRefs?.length ?? 0;
      if (n) fanOut.players++;
      fanOut.memberships += n;
      fanOut.placementDataGaps += intent.placementDataGaps ?? 0;
    }
    // Still queued: the flush holds it as a review, which is where an admin decides.
    if (possibleDuplicates(snap, nk, intent.primary).length) counts.possibleDuplicates++;
    eligible.push(nk);
  }
  return { eligible, everyone, counts, ...(fanOut ? { fanOut } : {}) };
}

/**
 * The prediction's wire entries: eligible people minus possible duplicates (the flush holds
 * those as reviews), pre-validated the way the real flush validates, so one registration
 * that cannot fit the contract never fails a whole batch. Unfit ones are counted per club —
 * never named or keyed.
 */
export function predictionEntries(
  tenant: string,
  snap: PlayerSyncSnapshot,
  plan: BackfillPlan,
  changedAt: string,
  /** Contract §11: the pepper (default the deployed one) — `refV2` rides on each entry. */
  pepper: SyncRefPepper | null = syncRefPepper(),
  /** Contract §11: who medicoach acknowledged (v2-only for them alone); default none. */
  acks: ReadonlyMap<string, Pick<PlayerSyncRefV2Ack, 'syncRefV2Key'>> = new Map(),
  /** Contract §11.6: v2-only marks (used when `features.syncRefV1Off` is on); default none. */
  marks: ReadonlyMap<string, Pick<PlayerSyncV2OnlyMark, 'syncRefV2Key'>> = new Map(),
): {
  entries: PlayerPushEntry[];
  unfit: { total: number; byClub: Map<string, number> };
  /** §11.6: people left out because v1 is off and they have no v2 ref key (never sent v1). */
  noV2Key: number;
} {
  const v2Only = syncRefV2Only(snap.config, pepper);
  const v1Off = syncRefV1OffRequested(snap.config);
  let noV2Key = 0;
  const entries: PlayerPushEntry[] = [];
  const byClub = new Map<string, number>();
  let total = 0;
  for (const nk of plan.eligible) {
    const intent = intentOf(snap, nk);
    if (intent.op === 'upsert' && possibleDuplicates(snap, nk, intent.primary).length) continue;
    const row = { naturalKey: nk, changedAt };
    const phaseB = v1Off ? phaseBRefV2(snap, row, pepper, acks, marks) : null;
    if (phaseB && !phaseB.key) {
      noV2Key++;
      continue;
    }
    const entry = buildPlayerEntry(
      tenant,
      row,
      intent,
      phaseB ?? entryRefV2(snap, row, pepper, acks, v2Only),
    );
    if (PlayerPushEntrySchema.safeParse(entry).success) {
      entries.push(entry);
      continue;
    }
    total++;
    const club =
      intent.op === 'upsert'
        ? (snap.clubsById.get(intent.primary.clubId)?.name ?? intent.primary.clubId)
        : 'unknown club';
    byClub.set(club, (byClub.get(club) ?? 0) + 1);
  }
  return { entries, unfit: { total, byClub }, noV2Key };
}

async function main(): Promise<void> {
  const { tenant, confirm, all } = parseArgs(process.argv.slice(2));
  const repo: RepoModule = await import('../repo.js');
  const config = await repo.getTenantConfig(tenant);
  if (!config) throw new Error(`tenant ${tenant} not found`);
  const enabled = playerSyncEnabled(config);
  const snap = await loadPlayerSyncSnapshot(repo, tenant, { config });
  const plan = planBackfill(snap);
  const line = (label: string, v: unknown) => console.log(`  ${label.padEnd(36)} ${v}`);
  console.log(`\nmedicoach player sync backfill — ${tenant}${confirm ? '' : ' (dry run)'}`);
  line('player sync enabled', enabled ? 'yes' : 'NO');
  line('persons (natural keys)', plan.counts.persons);
  line('upsert (eligible)', plan.counts.upsert);
  line('… possible duplicates (held for review)', plan.counts.possibleDuplicates);
  line('not eligible (inactive / pending / none)', plan.counts.notEligible);
  if (plan.fanOut) {
    line('fan-out: players gaining sides', plan.fanOut.players);
    line('fan-out: memberships (add-only)', plan.fanOut.memberships);
    line('fan-out: rows missing gender/dob', plan.fanOut.placementDataGaps);
    line(
      'fan-out: unclassified leagues',
      plan.fanOut.unclassifiedLeagues.length ? plan.fanOut.unclassifiedLeagues.join(', ') : 0,
    );
  }

  if (!confirm) {
    const url = medicoachSyncUrl();
    const secret = medicoachSyncSecret();
    if (!url || !secret) {
      console.log('\n  MedicoachSyncUrl/Secret unset: no medicoach prediction (dry run only).');
      return;
    }
    const { entries, unfit, noV2Key } = predictionEntries(
      tenant,
      snap,
      plan,
      new Date().toISOString(),
      syncRefPepper(),
      await repo.listPlayerSyncRefV2Acks(tenant),
      (await repo.listPlayerSyncV2OnlyMarks(tenant)) ?? new Map(),
    );
    if (noV2Key) line('not sent: features.syncRefV1Off is on and no v2 ref key', noV2Key);
    if (unfit.total) {
      // The flush would hold these too ("does not fit the sync contract"); sending them in a
      // prediction batch would fail the whole batch of 50.
      line('not sent: registration misses a field the sync needs', unfit.total);
      for (const [club, n] of [...unfit.byClub].sort()) line(`  … ${club}`, n);
    }
    const statuses: Record<string, number> = {};
    const fields: Record<string, number> = {};
    const missingTeams = new Map<string, number>();
    let heldRemovals = 0;
    let failedBatches = 0;
    // Same batch size as the real flush: MEDICOACH_SYNC_BATCH_SIZE, else the contract cap.
    // A 50-player prediction batch times out behind API Gateway's 29 s just like a real one.
    const batchSize = playerPushBatchSize();
    for (let i = 0; i < entries.length; i += batchSize) {
      try {
        // eslint-disable-next-line no-await-in-loop -- one batch at a time, like the flush
        const res = await postPlayerBatch(
          tenant,
          entries.slice(i, i + batchSize),
          {
            url,
            secret,
          },
          { dryRun: true },
        );
        for (const r of res.results) {
          statuses[r.status] = (statuses[r.status] ?? 0) + 1;
          for (const d of r.fieldDiffs ?? []) fields[d.field] = (fields[d.field] ?? 0) + 1;
          for (const t of r.missingTeamRefs ?? [])
            missingTeams.set(t, (missingTeams.get(t) ?? 0) + 1);
          heldRemovals += r.heldRemovals?.length ?? 0;
        }
      } catch (err) {
        failedBatches++;
        console.error(`  ! batch failed — ${err instanceof Error ? err.message : 'error'}`);
      }
    }
    console.log('\nmedicoach prediction (dryRun: nothing written)');
    for (const [k, v] of Object.entries(statuses).sort()) line(k, v);
    if (Object.keys(fields).length) {
      console.log('\n`updated` would change (field: players)');
      for (const [k, v] of Object.entries(fields).sort()) line(k, v);
    }
    if (heldRemovals) line('held removals (STOP: investigate)', heldRemovals);
    if (missingTeams.size) {
      console.log('\n`unmapped-team` (STOP: medicoach lacks these teams; team ref: players)');
      for (const [t, n] of [...missingTeams].sort()) line(t, n);
    }
    if (failedBatches) line('failed batches', failedBatches);
    if (all) line('--all would queue (every person, removals too)', plan.everyone.length);
    console.log(
      `\n  dry run: nothing queued. Pass --confirm to queue the ${all ? 'listed people' : 'eligible players'}.`,
    );
    return;
  }
  if (!enabled)
    throw new Error(
      'the player sync is off for this tenant (features.medicoachSync + ' +
        'integrations.medicoach.playerSync): nothing queued',
    );
  const queued = await repo.recordPlayerSyncChange(tenant, all ? plan.everyone : plan.eligible, {
    config,
  });
  line(all ? 'queued (--all: every person, removals too)' : 'queued', queued);
  console.log('  The 15-minute cron pushes them, about 500 per run ("Sync now" sends a first 50).');
}

// Only run as a CLI; tests import parseArgs/planBackfill.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(err instanceof UsageError ? 2 : 1);
  });
}
