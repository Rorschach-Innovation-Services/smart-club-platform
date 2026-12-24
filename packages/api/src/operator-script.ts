/**
 * The guard and the audit entry every operator script that flips a stored switch shares
 * (scripts/set-read-breadth-mode.ts, scripts/set-sync-ref-flags.ts).
 *
 * A switch is a stored row, never an env flag. A script reads it and prints what it would do.
 * It writes only with `APPLY=1` AND `CONFIRM_TABLE` equal to the table the shell points at, so a
 * shell left on the wrong stage cannot change prod by accident. After writing it reads the row
 * back (strongly consistent) and records one platform audit entry naming the operator.
 */
import { buildEntry, auditSet, auditTarget, newAuditScope, runAudited } from './audit.js';
import { PLATFORM_TENANT, type AuditChange } from './types.js';

/** Why a write is refused, or null when it may go ahead. Pure. */
export function writeRefusal(env: {
  APPLY?: string;
  CONFIRM_TABLE?: string;
  TABLE_NAME?: string;
}): string | null {
  if (env.APPLY !== '1') return 'dry run (set APPLY=1 to write)';
  const table = env.TABLE_NAME?.trim();
  if (!table) return 'TABLE_NAME is not set: run inside `sst shell --stage <stage>`';
  if (env.CONFIRM_TABLE?.trim() !== table)
    return `refused: set CONFIRM_TABLE=${table} to confirm the table this shell writes to`;
  return null;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The operator's email from `--by=<email>`; throws on a missing or malformed one. Pure. */
export function operatorEmail(by: string | undefined): string {
  const email = by?.trim().toLowerCase();
  if (!email || !EMAIL.test(email)) throw new Error('--by=<your email> is required to write');
  return email;
}

/**
 * Write one entry for an operator script's change: a platform (operator-visible) entry by
 * default, or the tenant's own feed when `tenant` is given. The actor is the operator, via
 * `script`. Throws if the table refuses it: the caller says so, since the change is already made.
 */
export async function writeOperatorAudit(
  repo: { putAuditEntry: (set: { rows: Array<{ pk: string; sk: string }> }) => Promise<void> },
  e: {
    by: string;
    action: string;
    target: { type: string; id: string; label: string };
    changes: AuditChange[];
    tenant?: string;
    now?: Date;
  },
): Promise<void> {
  const scope = newAuditScope({
    tenant: e.tenant ?? PLATFORM_TENANT,
    actor: { kind: 'user', key: `script:${e.by}`, email: e.by, operator: true, via: 'script' },
    at: (e.now ?? new Date()).toISOString(),
    visibility: e.tenant ? 'tenant' : 'operator',
  });
  runAudited(scope, () => {
    auditSet({ action: e.action });
    auditTarget({ ...e.target, op: 'update', changes: e.changes });
  });
  await repo.putAuditEntry(buildEntry(scope, { status: 200, action: e.action }));
}
