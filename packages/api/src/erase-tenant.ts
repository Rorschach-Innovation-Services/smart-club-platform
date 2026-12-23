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
 * The real run first revokes the tenant's club and official signup links
 * (repo.revokeSignupLinks), so no public signup can add a rep while members are removed;
 * `--dry-run` revokes nothing. tenant-erasure.ts runTenantErasure holds the order.
 *
 * The real run is resumable: it fences the tenant first (no grant, signup or CONFIG write
 * lands while the fence stands), deletes upload objects and child rows before the parents and
 * CONFIG that list them, and lifts the fence only once a consistent re-listing finds nothing
 * left. If it stops part-way (crash, a refused S3 delete, "erasure ... is not complete"), the
 * fence stays up and creating the tenant again is refused: run `--confirm` again.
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
import { cognitoEmailVerified } from './cognito-users.js';
import {
  formatErasurePlan,
  parseEraseArgs,
  planMemberErasure,
  runTenantErasure,
} from './tenant-erasure.js';

async function main(): Promise<void> {
  const args = parseEraseArgs(process.argv.slice(2));
  if ('error' in args) {
    console.error(args.error);
    process.exit(1);
  }
  const { tenant, mode } = args;

  const cognito = new CognitoIdentityProviderClient({});
  // A signup rep's login is deleted only while nobody has proved its email (tenant-erasure.ts).
  const loginProven = (email: string) => cognitoEmailVerified(cognito, userPoolId(), email);

  if (mode === 'dry-run') {
    // Same reads as the real run; nothing is changed (signup links included).
    const members = await planMemberErasure(tenant, { loginProven });
    console.log(formatErasurePlan(await repo.planTenantErasure(tenant), members));
    return;
  }

  const { deleted, members } = await runTenantErasure(
    tenant,
    async (m) => {
      try {
        await cognito.send(
          new AdminDeleteUserCommand({ UserPoolId: userPoolId(), Username: m.email }),
        );
      } catch (err) {
        console.warn(`could not delete Cognito user ${m.email}:`, (err as Error).message);
      }
    },
    { loginProven },
  );
  console.log(
    `erased tenant "${tenant}": ${deleted} items + ${members.length} user link(s) removed.`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
