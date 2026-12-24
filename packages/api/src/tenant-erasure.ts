/**
 * The erase-tenant CLI's logic, kept apart from the script so it can be tested: argument
 * parsing, what happens to each member, and the `--dry-run` report. The script
 * (erase-tenant.ts) only wires these to Cognito and the console.
 */
import * as repo from './repo.js';
import type { UserProfile } from './types.js';

export type EraseMode = 'dry-run' | 'confirm';

/** `<tenant> --dry-run | --confirm` (exactly one of them). An error is a message to print. */
export function parseEraseArgs(
  argv: string[],
): { tenant: string; mode: EraseMode } | { error: string } {
  const usage = 'usage: erase-tenant <tenant> --dry-run | --confirm';
  const flags = argv.filter((a) => a.startsWith('--'));
  const rest = argv.filter((a) => !a.startsWith('--'));
  if (rest.length !== 1) return { error: usage };
  const tenant = rest[0];
  const unknown = flags.filter((f) => f !== '--dry-run' && f !== '--confirm');
  if (unknown.length) return { error: `unknown option ${unknown.join(', ')}\n${usage}` };
  const dryRun = flags.includes('--dry-run');
  const confirm = flags.includes('--confirm');
  if (dryRun && confirm)
    return {
      error: '--dry-run and --confirm cannot be used together: rehearse first, then erase.',
    };
  if (dryRun) return { tenant, mode: 'dry-run' };
  if (confirm) return { tenant, mode: 'confirm' };
  return {
    error: `Refusing to erase "${tenant}" without --confirm. This is irreversible. Rehearse it with --dry-run first.`,
  };
}

/** `a***@domain`: enough for an operator to recognise a member, without the full address. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

/** What erasing the tenant does to one member. */
export interface MemberErasure {
  sub: string;
  email: string;
  /**
   * `delete-account`: this was their only membership, so their USER# record and Cognito
   * account go. `remove-membership`: they belong to other tenants too; only this one is dropped.
   * `keep-login`: this was their only membership, but they have a club signup waiting in
   * another tenant: their USER# record goes, their Cognito account stays (that signup needs
   * it to be approved, and the rep needs it to sign in).
   */
  action: 'delete-account' | 'remove-membership' | 'keep-login';
  profile: UserProfile | null;
  remaining: UserProfile['memberships'];
}

/**
 * Whether somebody has proved a login's email (Cognito `email_verified=true`). The script wires
 * cognito-users.ts cognitoEmailVerified; this module stays free of Cognito.
 */
export type LoginProvenCheck = (email: string) => Promise<boolean>;

/** Without a check, every signup rep's login counts as proven, so none is deleted. */
const assumeProven: LoginProvenCheck = async () => true;

/**
 * Each member of the tenant and what erasure does to them. Read-only: the dry run prints it
 * and the real run carries it out, so both decide the same way.
 */
export async function planMemberErasure(
  tenant: string,
  opts: { loginProven?: LoginProvenCheck } = {},
): Promise<MemberErasure[]> {
  const loginProven = opts.loginProven ?? assumeProven;
  const out: MemberErasure[] = [];
  for (const u of await repo.listTenantUsers(tenant)) {
    const profile = await repo.getUser(u.sub);
    const remaining = (profile?.memberships ?? []).filter((m) => m.tenantId !== tenant);
    // A last membership normally takes the login with it, unless the person has a club signup
    // waiting in another tenant (the same rule cleanupSignupLogin applies to signup reps).
    const signupElsewhere =
      remaining.length === 0 &&
      (await repo.listSignupPointers(u.sub)).some((p) => p.tenant !== tenant);
    out.push({
      sub: u.sub,
      email: u.email,
      action:
        remaining.length > 0
          ? 'remove-membership'
          : signupElsewhere
            ? 'keep-login'
            : 'delete-account',
      profile,
      remaining,
    });
  }
  // Reps of undecided club signups (security plan Task 1.2) are not members yet. Their login
  // goes too only under the rule index.ts cleanupSignupLogin applies: this signup created it
  // (a row without `createdBySignup` never deletes one), there is no USER# record, no signup
  // waiting in another tenant, and nobody has proved the email. The signup rows go with
  // eraseTenantData.
  const seen = new Set(out.map((m) => m.sub));
  for (const r of await repo.listPendingSignups(tenant)) {
    if (!r.sub || !r.repEmail || seen.has(r.sub)) continue;
    seen.add(r.sub);
    if (r.createdBySignup !== true) continue;
    if (await repo.getUser(r.sub)) continue;
    const elsewhere = (await repo.listSignupPointers(r.sub)).some((p) => p.tenant !== tenant);
    if (elsewhere) continue;
    if (await loginProven(r.repEmail)) continue;
    out.push({
      sub: r.sub,
      email: r.repEmail,
      action: 'delete-account',
      profile: null,
      remaining: [],
    });
  }
  return out;
}

/**
 * The real run's member step: a member whose only tenant this is loses their USER# record (and,
 * through `deleteLogin`, their Cognito account); anyone else loses just this membership
 * (putUser reconciles their markers). Either way this tenant's user marker is gone before
 * repo.eraseTenantData runs, which is why the plan reports those markers apart from the
 * table-items total.
 */
export async function eraseMembers(
  members: MemberErasure[],
  deleteLogin: (m: MemberErasure) => Promise<void>,
): Promise<void> {
  for (const m of members) {
    if (m.action === 'delete-account') {
      await repo.deleteUser(m.sub);
      await deleteLogin(m);
    } else if (m.action === 'keep-login') {
      // No membership left, so the USER# record goes; the login stays for the other signup.
      await repo.deleteUser(m.sub);
    } else if (m.profile) {
      // Drop just this tenant's membership; putUser reconciles their markers.
      await repo.putUser({ ...m.profile, memberships: m.remaining });
    }
  }
}

/**
 * How long the real run waits after fencing the tenant before it lists anything: longer than
 * the API Lambda's 30 s timeout (sst.config.ts), so every signup approval that passed the fence
 * check before the fence went up has finished writing (or been stopped) by then.
 */
export const ERASURE_FENCE_DRAIN_MS = 35_000;

/**
 * The real run (`--confirm`), in order: revoke the club / official signup links, fence the
 * tenant (repo.markTenantErasing: approvals now refuse it) and wait
 * {@link ERASURE_FENCE_DRAIN_MS} for approvals already in flight, then the member step (planMemberErasure, then eraseMembers with `deleteLogin` removing each departing
 * member's Cognito account), then repo.eraseTenantData. Revoking first matters: the member step
 * makes one Cognito call per member, and a club signup landing in that window would create a
 * USER# record and Cognito account that eraseTenantData (which only drops this tenant's
 * markers) leaves behind. Returns what the CLI prints. `--dry-run` never calls this.
 */
export async function runTenantErasure(
  tenant: string,
  deleteLogin: (m: MemberErasure) => Promise<void>,
  opts: {
    loginProven?: LoginProvenCheck;
    /** Waits out in-flight approvals after the fence; tests pass a no-op. */
    drain?: () => Promise<void>;
  } = {},
): Promise<{ deleted: number; members: MemberErasure[] }> {
  await repo.revokeSignupLinks(tenant);
  await repo.markTenantErasing(tenant, new Date().toISOString());
  await (opts.drain ?? (() => new Promise<void>((r) => setTimeout(r, ERASURE_FENCE_DRAIN_MS))))();
  // Reconcile users first (before their markers are deleted by eraseTenantData).
  const members = await planMemberErasure(tenant, opts);
  await eraseMembers(members, deleteLogin);
  const deleted = await repo.eraseTenantData(tenant);
  return { deleted, members };
}

/** The `--dry-run` report: counts, and members by masked email. Nothing in it is changed. */
export function formatErasurePlan(plan: repo.TenantErasurePlan, members: MemberErasure[]): string {
  const lines: string[] = [`DRY RUN: nothing was changed. Erasing "${plan.tenant}" would:`];
  if (!plan.configFound)
    lines.push(`  (no tenant config found for "${plan.tenant}": check the slug)`);
  const deleting = members.filter((m) => m.action === 'delete-account');
  const keeping = members.filter((m) => m.action === 'remove-membership');
  const keepingLogin = members.filter((m) => m.action === 'keep-login');
  const list = (ms: MemberErasure[]) =>
    ms.length ? `: ${ms.map((m) => maskEmail(m.email)).join(', ')}` : '';
  lines.push(
    `  members: ${members.length}`,
    `    delete USER# record + Cognito account (only this tenant): ${deleting.length}${list(deleting)}`,
    `    remove this membership only (other tenants kept): ${keeping.length}${list(keeping)}`,
    `    delete USER# record, keep the login (a signup waits in another tenant): ${keepingLogin.length}${list(keepingLogin)}`,
    // The real run prints "<items> items + <links> user link(s)": the same two figures.
    `  user links removed by the member step: ${plan.userMarkers}`,
    `  table items: ${plan.items}`,
    ...plan.groups.map((g) => `    ${g.group}: ${g.items}`),
    `  upload objects named by a row: ${plan.namedObjects}`,
    `  upload objects under purged prefixes:`,
    ...plan.prefixes.map((p) => `    ${p.prefix}: ${p.objects}`),
    `  signup tokens revoked: ${plan.signupTokens}`,
    `  public address labels retired: ${plan.retiresPublicLabels ? 'yes' : 'no'}`,
  );
  return lines.join('\n');
}
