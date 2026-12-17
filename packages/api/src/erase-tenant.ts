/**
 * Platform offboarding / POPIA erasure — delete a tenant and its users.
 *
 *   sst shell --stage <stage> -- npx tsx packages/api/src/erase-tenant.ts <tenant> --dry-run
 *   sst shell --stage <stage> -- npx tsx packages/api/src/erase-tenant.ts <tenant> --confirm
 *
 * Rehearse with `--dry-run` first: it runs the same reads and changes nothing, printing per
 * member whether their account or only this membership would go (emails masked) and how many
 * table items and upload objects would be deleted, per partition / prefix
 * (repo.planTenantErasure shares its key list with repo.eraseTenantData). `--confirm` erases;
 * the two cannot be combined, and with neither nothing runs.
 *
 * Removes the tenant's config, clubs, series, player registrations, and user
 * markers (no table Scan — see repo.eraseTenantData). For each member: if the
 * tenant was their ONLY membership, their USER# record and Cognito account are
 * deleted too; multi-union users keep their other memberships. Reg-link TOKEN#
 * items are global and harmlessly resolve to a deleted club afterwards.
 */
import {
  CognitoIdentityProviderClient,
  AdminDeleteUserCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import * as repo from './repo.js';
import { userPoolId } from './env.js';
import { formatErasurePlan, parseEraseArgs, planMemberErasure } from './tenant-erasure.js';

async function main(): Promise<void> {
  const args = parseEraseArgs(process.argv.slice(2));
  if ('error' in args) {
    console.error(args.error);
    process.exit(1);
  }
  const { tenant, mode } = args;

  // Reconcile users first (before their markers are deleted by eraseTenantData).
  const members = await planMemberErasure(tenant);
  if (mode === 'dry-run') {
    console.log(formatErasurePlan(await repo.planTenantErasure(tenant), members));
    return;
  }

  const cognito = new CognitoIdentityProviderClient({});
  for (const m of members) {
    if (m.action === 'delete-account') {
      await repo.deleteUser(m.sub);
      try {
        await cognito.send(
          new AdminDeleteUserCommand({ UserPoolId: userPoolId(), Username: m.email }),
        );
      } catch (err) {
        console.warn(`could not delete Cognito user ${m.email}:`, (err as Error).message);
      }
    } else if (m.profile) {
      // Drop just this tenant's membership; putUser reconciles their markers.
      await repo.putUser({ ...m.profile, memberships: m.remaining });
    }
  }

  const deleted = await repo.eraseTenantData(tenant);
  console.log(
    `erased tenant "${tenant}": ${deleted} items + ${members.length} user link(s) removed.`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
