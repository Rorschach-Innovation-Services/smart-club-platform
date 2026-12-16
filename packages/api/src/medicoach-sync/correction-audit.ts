/**
 * The `fixture-result.correct` audit entry of a result correction (ADR 0023, ADR 0025): one
 * shape, recorded by the correction route into its request's scope, or written standalone by
 * the sync's reconcile sweep in the name of the admin who submitted it (`via: 'reconcile'`).
 */
import {
  auditSet,
  auditTarget,
  buildEntry,
  diffFields,
  headlineOnly,
  newAuditScope,
  runAudited,
  safeAudit,
} from '../audit.js';
import { matchLabel, seriesTeamClub, seriesTeamName } from '../audit-records.js';
import type { ResultCorrectionOutcome } from '../result-correction-types.js';
import type { AuditActor, CorrectionIntent, CorrectionIntentActor, Series } from '../types.js';

export const CORRECTION_AUDIT_ACTION = 'fixture-result.correct';

/**
 * Records the entry, given `record` (which adds the target to the CURRENT audit scope). The
 * route wraps it in its request's scope; the sweep in a standalone one.
 */
export type CorrectionAuditWriter = (record: () => void) => void | Promise<void>;

/**
 * Audit a result correction (target `fixture-result`, op `correct`): scores, winner, method
 * and result line before → after. "Before" is what smart club held (the line: medicoach's
 * `previousResultText`, i.e. §1's summary before); "after" is medicoach's `result`, exactly what
 * the sync will store. Recorded once per correction (`recordAppliedCorrection` decides when).
 * A no-op outside an audit scope.
 */
export function auditResultCorrection(
  series: Series,
  fixtureId: string,
  before: CorrectionIntent['before'],
  outcome: ResultCorrectionOutcome,
): void {
  safeAudit(() => {
    const fixture = ((series.fixtures ?? []) as Array<Record<string, unknown>>).find(
      (f) => f?.id === fixtureId,
    );
    const team = seriesTeamName(series);
    const club = seriesTeamClub(series);
    const match = fixture
      ? matchLabel([
          [team(fixture.home), club(fixture.home)],
          [team(fixture.away), club(fixture.away)],
        ])
      : { label: '' };
    auditTarget({
      type: 'fixture-result',
      id: `${series.id}#${fixtureId}`,
      ...(match.label ? match : {}),
      op: 'correct',
      changes: diffFields(
        {
          summary: outcome.previousResultText ?? before?.summary ?? null,
          homeScore: before?.homeScore ?? null,
          awayScore: before?.awayScore ?? null,
          winner: before?.winner ?? null,
          method: before?.method ?? null,
        },
        {
          summary: outcome.result?.summary ?? null,
          homeScore: outcome.result?.homeScore ?? null,
          awayScore: outcome.result?.awayScore ?? null,
          winner: outcome.result?.winner ?? null,
          method: outcome.result?.method ?? null,
        },
        { fields: ['summary', 'homeScore', 'awayScore', 'winner', 'method'] },
      ),
      mentions: [{ type: 'series', id: String(series.id), label: series.name }],
    });
  });
}

/** The audit actor of an admin who submitted a correction the sweep found later. */
export function reconciledActor(a: CorrectionIntentActor): AuditActor {
  return {
    kind: 'user',
    key: a.sub,
    sub: a.sub,
    ...(a.email ? { email: a.email } : {}),
    ...(a.role ? { role: a.role } : {}),
    ...(a.operator ? { operator: true } : {}),
    // Not the console: the sync recorded it, after the admin's request lost its answer.
    via: 'reconcile',
  };
}

/**
 * Write ONE standalone `fixture-result.correct` entry in the admin's name (the sweep runs
 * outside any request). Throws if the table refuses both the entry and its headline-only
 * fallback, so the caller reports it.
 */
export async function writeReconciledCorrectionAudit(
  repo: { putAuditEntry: (set: { rows: Array<{ pk: string; sk: string }> }) => Promise<void> },
  tenant: string,
  actor: CorrectionIntentActor,
  record: () => void,
  now: Date = new Date(),
): Promise<void> {
  const scope = newAuditScope({ tenant, actor: reconciledActor(actor), at: now.toISOString() });
  runAudited(scope, () => {
    auditSet({ action: CORRECTION_AUDIT_ACTION, ...(actor.name ? { actorName: actor.name } : {}) });
    record();
  });
  const set = buildEntry(scope, { status: 200, action: CORRECTION_AUDIT_ACTION });
  try {
    await repo.putAuditEntry(set);
  } catch {
    // As the middleware does: the headline alone (nothing naming a record without its pointer).
    await repo.putAuditEntry(headlineOnly(set));
  }
}
