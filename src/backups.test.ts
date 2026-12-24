/**
 * infra/backups.ts (owner decision, Dec 2026; ADR 0029 decision 4): a GOVERNANCE-mode Vault Lock
 * of 35/35 days matching the plan's retention, and a cross-account copy to the dedicated backup
 * account shared with Medicoach that stays a no-op while the account id is the placeholder.
 *
 * Lives under src/ because vitest only collects src/** (see vite.config.ts).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BACKUP_ACCOUNT_ID,
  BACKUP_ACCOUNT_PLACEHOLDER,
  BACKUP_COPY_VAULT_NAME,
  BACKUP_RETENTION_DAYS,
  BACKUP_VAULT_LOCK,
  backupCopyAction,
  destinationVaultAccessPolicy,
} from '../infra/backups';

const config = readFileSync(new URL('../sst.config.ts', import.meta.url), 'utf8');

describe('Vault Lock', () => {
  it('is governance mode: changeableForDays is never set, here or in sst.config.ts', () => {
    expect(BACKUP_VAULT_LOCK).not.toHaveProperty('changeableForDays');
    expect(config).not.toMatch(/changeableForDays\s*:/);
    expect(config).toMatch(/new aws\.backup\.VaultLockConfiguration\('BackupVaultLock'/);
  });

  it('holds 35 days, min = max = the retention every rule uses', () => {
    expect(BACKUP_RETENTION_DAYS).toBe(35);
    expect(BACKUP_VAULT_LOCK).toEqual({ minRetentionDays: 35, maxRetentionDays: 35 });
  });
});

describe('cross-account copy', () => {
  it('ships as the placeholder: no copy action until the owner sets the account id', () => {
    expect(BACKUP_ACCOUNT_ID).toBe(BACKUP_ACCOUNT_PLACEHOLDER);
    expect(backupCopyAction()).toBeNull();
  });

  it('a real id targets the smartclub vault in the backup account, kept as long as the lock', () => {
    expect(backupCopyAction('123456789012')).toEqual({
      destinationVaultArn: `arn:aws:backup:af-south-1:123456789012:backup-vault:${BACKUP_COPY_VAULT_NAME}`,
      lifecycle: { deleteAfter: BACKUP_VAULT_LOCK.minRetentionDays },
    });
    expect(BACKUP_COPY_VAULT_NAME).toBe('smartclub-prod-copy');
  });

  it('anything else fails the synth loudly, never silently disabling the copy', () => {
    for (const bad of ['', '12345', '1234567890123', 'acct-123456789012', ' 123456789012'])
      expect(() => backupCopyAction(bad)).toThrow(/12-digit/);
  });

  it('the owner-applied destination policy admits only the prod account, only to copy in', () => {
    const policy = JSON.parse(destinationVaultAccessPolicy('111122223333'));
    expect(policy.Statement).toHaveLength(1);
    expect(policy.Statement[0]).toMatchObject({
      Effect: 'Allow',
      Principal: { AWS: 'arn:aws:iam::111122223333:root' },
      Action: 'backup:CopyIntoBackupVault',
    });
  });
});
