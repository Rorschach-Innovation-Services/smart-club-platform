/**
 * One-off backfill (ADR 0025, erasure): result confirmations and pending corrections stop
 * storing emails. `RESULTCONF#.confirmedBy` and `RESULTCORR#.correctedBy` written before the
 * change hold the admin's email; this rewrites each to the admin's opaque id (Cognito `sub`).
 *
 *   npx sst shell --stage <stage> -- npm --prefix packages/api run backfill-result-confirmers -- \
 *     --stage <stage> --tenant <tenant>            # dry run: prints the plan
 *   … --confirm                                    # writes it
 *
 * No scans. Per tenant: the series list (one Query), then per series two Queries of the results
 * partition (`RESULTCONF#<series>#`, `RESULTCORR#<series>#`). Emails are mapped to subs through
 * the tenant's user markers (one gsi1 Query, as Team & Access reads them), then the platform
 * operators' markers (one Query): an operator who confirmed may have no membership left in the
 * tenant. Matching is case-insensitive. An email matching no account, or more than one, becomes
 * `former-staff` (shown as "Former staff member"): the email is still removed.
 *
 * Deliberately, someone who has left the union but still has a USER# profile (a member of
 * another union, say) is not in this tenant's markers, so their old confirmations become
 * `former-staff` too. The backfill names only people who are still staff of this union (or
 * platform operators) and never reaches into another tenant's membership to do it.
 *
 * Every write is conditional on the row still holding the email it read, so a confirmation
 * re-made meanwhile is left alone, and a re-run is a no-op. Rows of a series that no longer
 * exists are not visited (deleting a series deletes them). Intent snapshots
 * (RESULTCORRINTENT#) are not touched: they expire in 30 days (DynamoDB TTL).
 *
 * Prints counts and series/fixture ids only, never an email.
 */
import { pathToFileURL } from 'node:url';
import { FORMER_STAFF } from './confirmer-label.js';

type RepoModule = typeof import('./repo.js');
export type BackfillRepo = Pick<
  RepoModule,
  | 'listSeries'
  | 'listSeriesResultConfirmers'
  | 'listTenantUsers'
  | 'listOperators'
  | 'rewriteResultConfirmer'
  | 'rewritePendingCorrector'
>;

export interface ConfirmerRewrite {
  kind: 'confirmation' | 'pending';
  seriesId: string;
  fixtureId: string;
  /** The email the row holds now. */
  from: string;
  /** The sub it becomes, or `former-staff`. */
  to: string;
}

export interface BackfillSummary {
  series: number;
  /** Rows already holding an id. */
  alreadyIds: number;
  rewrites: ConfirmerRewrite[];
  /** Of `rewrites`: no account found (→ former-staff). */
  unmapped: number;
  /** Written (with --confirm); a row changed meanwhile is skipped. */
  written: number;
  skipped: number;
}

/**
 * email (lower-case) → sub. An email held by two or more accounts maps to nothing (ambiguous:
 * it becomes `former-staff` rather than the wrong person).
 */
export function emailToSub(users: Array<{ sub: string; email: string }>): Map<string, string> {
  const subs = new Map<string, Set<string>>();
  for (const u of users) {
    const email = u.email?.trim().toLowerCase();
    if (!email || !u.sub) continue;
    if (!subs.has(email)) subs.set(email, new Set());
    subs.get(email)!.add(u.sub);
  }
  const out = new Map<string, string>();
  for (const [email, set] of subs) if (set.size === 1) out.set(email, [...set][0]);
  return out;
}

/** The id an email-holding row becomes. */
export function confirmerIdFor(email: string, map: Map<string, string>): string {
  return map.get(email.trim().toLowerCase()) ?? FORMER_STAFF;
}

export async function backfillResultConfirmers(
  repo: BackfillRepo,
  tenant: string,
  opts: { confirm: boolean },
): Promise<BackfillSummary> {
  const [series, members, operators] = await Promise.all([
    repo.listSeries(tenant),
    repo.listTenantUsers(tenant),
    repo.listOperators(),
  ]);
  // Tenant members first; an operator's own marker only fills an email no member holds.
  const byEmail = emailToSub(members);
  for (const [email, sub] of emailToSub(operators))
    if (!byEmail.has(email)) byEmail.set(email, sub);
  const summary: BackfillSummary = {
    series: series.length,
    alreadyIds: 0,
    rewrites: [],
    unmapped: 0,
    written: 0,
    skipped: 0,
  };
  for (const s of series) {
    const { confirmations, pending } = await repo.listSeriesResultConfirmers(tenant, s.id);
    const rows: Array<Omit<ConfirmerRewrite, 'to'>> = [
      ...confirmations.map((c) => ({
        kind: 'confirmation' as const,
        seriesId: c.seriesId,
        fixtureId: c.fixtureId,
        from: c.confirmedBy,
      })),
      ...pending.map((p) => ({
        kind: 'pending' as const,
        seriesId: p.seriesId,
        fixtureId: p.fixtureId,
        from: p.correctedBy,
      })),
    ];
    for (const r of rows) {
      if (!r.from || !r.from.includes('@')) {
        summary.alreadyIds++;
        continue;
      }
      const to = confirmerIdFor(r.from, byEmail);
      if (to === FORMER_STAFF) summary.unmapped++;
      const rewrite = { ...r, to };
      summary.rewrites.push(rewrite);
      if (!opts.confirm) continue;
      const ok =
        r.kind === 'confirmation'
          ? await repo.rewriteResultConfirmer(tenant, r.seriesId, r.fixtureId, r.from, to)
          : await repo.rewritePendingCorrector(tenant, r.seriesId, r.fixtureId, r.from, to);
      if (ok) summary.written++;
      else summary.skipped++;
    }
  }
  return summary;
}

/**
 * The stage `sst shell` runs under: `SST_STAGE`, else `SST_RESOURCE_App`'s `stage`; null when
 * neither is set. Pure over `env`.
 */
export function resolveStage(env: NodeJS.ProcessEnv = process.env): string | null {
  const direct = env.SST_STAGE?.trim();
  if (direct) return direct;
  if (!env.SST_RESOURCE_App) return null;
  try {
    const app = JSON.parse(env.SST_RESOURCE_App) as { stage?: unknown };
    return typeof app.stage === 'string' && app.stage.trim() ? app.stage.trim() : null;
  } catch {
    return null;
  }
}

/** `--name value` from argv. */
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const confirm = args.includes('--confirm');
  const tenant = flag(args, '--tenant');
  const stage = flag(args, '--stage');
  if (!tenant || !stage)
    throw new Error(
      'usage: backfill-result-confirmers --stage <stage> --tenant <tenant> [--confirm]',
    );
  // The table comes from the shell's stage: refuse to write where the operator didn't mean.
  const shellStage = resolveStage();
  if (shellStage && shellStage !== stage)
    throw new Error(`--stage ${stage} but this shell runs stage "${shellStage}" — refusing`);
  if (!shellStage && confirm)
    throw new Error('cannot tell which stage this shell runs (no SST_STAGE): refusing to write');

  const repo = await import('./repo.js');
  if (!(await repo.getTenantConfig(tenant))) throw new Error(`tenant "${tenant}" not found`);
  const summary = await backfillResultConfirmers(repo, tenant, { confirm });

  console.log(`\n── ${stage} / ${tenant}: result confirmers`);
  console.log(`   series read:          ${summary.series}`);
  console.log(`   rows already ids:     ${summary.alreadyIds}`);
  console.log(`   rows holding emails:  ${summary.rewrites.length}`);
  console.log(`     of which unmapped:  ${summary.unmapped} (→ ${FORMER_STAFF})`);
  for (const r of summary.rewrites)
    console.log(
      `   ${r.kind === 'confirmation' ? 'RESULTCONF#' : 'RESULTCORR#'}${r.seriesId}#${r.fixtureId} → ${r.to === FORMER_STAFF ? FORMER_STAFF : 'account id'}`,
    );
  if (!confirm) {
    console.log('\ndry run — re-run with --confirm to write.');
    return;
  }
  console.log(`\nwritten: ${summary.written}, skipped (changed meanwhile): ${summary.skipped}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
