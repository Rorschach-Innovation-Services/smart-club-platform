/**
 * AWS Backup settings for prod (security plan Task 7.2, ADR 0029 decision 4), kept out of
 * sst.config.ts so a test can pin them (src/backups.test.ts). Owner decision (Dec 2026):
 *
 *  - **Vault Lock in GOVERNANCE mode, 35 days.** min = max = 35 = the plan's `deleteAfter`, so no
 *    job is refused by the lock. In AWS the mode is set by `changeableForDays`: ABSENT means
 *    governance (a privileged role can still remove the lock with
 *    `DeleteBackupVaultLockConfiguration`, which is how a POPIA erasure inside a recovery point
 *    can be honoured early); PRESENT means compliance after the grace period, irreversible for
 *    the life of the vault. It is never set here, and the test forbids it.
 *  - **Cross-account copy to the SAME dedicated backup account as Medicoach**, one vault per
 *    product (`smartclub-prod-copy`; Medicoach's is `medicoach-prod-copy`). `BACKUP_ACCOUNT_ID`
 *    is a reviewed CODE constant, never a deploy-time env flag. While it holds the placeholder,
 *    the copy is a no-op (no copy action) and every prod synth warns, so security fixes can
 *    still ship before the account exists. Anything else that is not a 12-digit account id
 *    throws at synth, and sst.config.ts also refuses the prod account's own id at deploy, so a
 *    typo never silently disables the copy. Owner steps: docs/runbooks/backups-and-recovery.md.
 */

/** Days each recovery point is kept, locally and in the copy. Equal to the lock's min and max. */
export const BACKUP_RETENTION_DAYS = 35;

/** The vault lock: governance mode (no `changeableForDays`), min = max = 35 days. */
export const BACKUP_VAULT_LOCK = {
  minRetentionDays: BACKUP_RETENTION_DAYS,
  maxRetentionDays: BACKUP_RETENTION_DAYS,
} as const;

/** Placeholder until the owner creates the backup account (see the runbook). */
export const BACKUP_ACCOUNT_PLACEHOLDER = 'SET-ME-BACKUP-ACCOUNT-ID';

/**
 * The dedicated backup account Medicoach and Smart Club share. Replace the placeholder with the
 * 12-digit account id in a reviewed commit once the owner has created the account, its
 * `smartclub-prod-copy` vault, that vault's governance lock and its access policy.
 */
export const BACKUP_ACCOUNT_ID: string = BACKUP_ACCOUNT_PLACEHOLDER;

/** The destination vault's name in the backup account (one vault per product). */
export const BACKUP_COPY_VAULT_NAME = 'smartclub-prod-copy';

export interface BackupCopyAction {
  destinationVaultArn: string;
  lifecycle: { deleteAfter: number };
}

/**
 * The plan rule's cross-account copy action, or null while the account id is the placeholder.
 * Throws for any other value that is not a 12-digit account id. Pure.
 */
export function backupCopyAction(
  accountId: string = BACKUP_ACCOUNT_ID,
  region = 'af-south-1',
): BackupCopyAction | null {
  if (accountId === BACKUP_ACCOUNT_PLACEHOLDER) return null;
  if (!/^\d{12}$/.test(accountId)) {
    throw new Error(
      `BACKUP_ACCOUNT_ID must be a 12-digit AWS account id or ${BACKUP_ACCOUNT_PLACEHOLDER}, got "${accountId}"`,
    );
  }
  return {
    destinationVaultArn: `arn:aws:backup:${region}:${accountId}:backup-vault:${BACKUP_COPY_VAULT_NAME}`,
    lifecycle: { deleteAfter: BACKUP_RETENTION_DAYS },
  };
}

/**
 * The access policy the OWNER applies to the destination vault in the backup account, allowing
 * only the prod account to copy into it. Documentation for the runbook; not deployed from here
 * (this stack cannot write to another account).
 */
export function destinationVaultAccessPolicy(prodAccountId: string): string {
  return JSON.stringify(
    {
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'CopyIntoBackupVaultFromSmartClubProd',
          Effect: 'Allow',
          Principal: { AWS: `arn:aws:iam::${prodAccountId}:root` },
          Action: 'backup:CopyIntoBackupVault',
          Resource: '*',
        },
      ],
    },
    null,
    2,
  );
}
