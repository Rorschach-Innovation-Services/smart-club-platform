/**
 * Reconcile result corrections whose outcome smart club never learned (contract §9 reconcile,
 * ADR 0027). A submit can time out or fail AFTER medicoach applied it; if the admin then closes
 * the dialog without retrying, nobody would record it. Every intent snapshot therefore writes
 * an open-index row (`correctionOpenKey`), deleted once the correction is claimed (audited) or
 * definitively refused. This sweep, run by the sync Lambda for each tenant (the 15-minute cron
 * and the API-queued run), reads that index with Queries (oldest first, paged with
 * `ExclusiveStartKey`) and asks medicoach about each intent older than
 * {@link RECONCILE_AFTER_MS}:
 *
 *  - applied     → exactly the route's bookkeeping (`recordAppliedCorrection`): the pending
 *                  confirmation, the once-only `fixture-result.correct` entry in the name of the
 *                  admin who submitted it (`via: 'reconcile'`), the open row deleted;
 *  - not applied → the open row and the intent snapshot are deleted (`inFlight`, which
 *                  medicoach never sends, is handled defensively: kept);
 *  - 409 `IDEMPOTENCY_KEY_REUSED` → the key belongs to another fixture or tenant, so it says
 *                  nothing about this intent: cleaned up like "not applied", with a Sentry
 *                  warning;
 *  - 404 `FIXTURE_NOT_FOUND` → nothing committed under the key AND medicoach does not know
 *                  the tenant or the ref: terminal, like a fixture gone from its series
 *                  (dropped with one warning);
 *  - another refusal or error → the row stays and the next run asks again; one Sentry warning
 *                  once it is over 24 hours old;
 *  - a 5xx with no code, or an answer outside the contract → the same, and the sweep moves on
 *                  to the next row: the answer is about this one request, so a row medicoach
 *                  keeps failing does not block the newer ones behind it. After
 *                  {@link RECONCILE_MAX_CONSECUTIVE_FAILURES} such answers in a row the tenant's
 *                  sweep stops (medicoach itself is failing);
 *  - medicoach unreachable (no answer, or a timeout), or our signature refused → this
 *                  tenant's sweep stops at once: every other ask would fail the same way, and
 *                  the run's time is better spent on the pull.
 *
 * Rows that can never be answered do not block the ones behind them: an expired row, a stale
 * one (its snapshot gone or retaken), one with nobody to record it for, and one whose fixture
 * left its series or that medicoach answers FIXTURE_NOT_FOUND (dropped with one warning) are
 * deleted; one over
 * {@link RECONCILE_MAX_AGE_MS} is never asked about (medicoach's key binding also lasts 30 days,
 * after which "not applied" proves nothing) and is deleted after its one warning. Rows kept for
 * later are paged past, until {@link RECONCILE_BATCH} asks or the end of the index.
 *
 * Bounded by its own budget ({@link RECONCILE_BUDGET_MS}, inside the run's deadline) and a 5 s
 * timeout per ask. Never fails the sync run (the caller catches). Logs ids and counts only,
 * never a name or an email.
 */
import { fixtureSyncRef, type IdentityFixture } from '../fixture-identity.js';
import { writeReconciledCorrectionAudit } from './correction-audit.js';
import { recordAppliedCorrection, type CorrectionRecordRepo } from './correction-record.js';
import { UnsafePathSegmentError } from '../medicoach-sync-contract.js';
import {
  MedicoachCorrectionAuthError,
  MedicoachCorrectionError,
  MedicoachCorrectionUnavailableError,
  MedicoachCorrectionUnreachableError,
  reconcileCorrection,
} from './summary-correction.js';
import type { CorrectionOpenRow } from '../repo.js';

type RepoModule = typeof import('../repo.js');

/** An intent younger than this may still be answered by its own request: left alone. */
export const RECONCILE_AFTER_MS = 5 * 60_000;
/** An intent still unresolved after this long is reported to Sentry (once). */
export const RECONCILE_WARN_AFTER_MS = 24 * 60 * 60_000;
/**
 * Past this age the sweep stops asking (medicoach forgets the key at 30 days, so its answer
 * would mean nothing): the row is deleted after its one warning; the snapshot expires.
 */
export const RECONCILE_MAX_AGE_MS = 29 * 24 * 60 * 60_000;
/** Intents asked about per tenant per run (the rest wait for the next run). */
export const RECONCILE_BATCH = 25;
/** Index rows read per Query page. */
export const RECONCILE_PAGE = 25;
/** The sweep's own time per tenant, inside the run's deadline. */
export const RECONCILE_BUDGET_MS = 30_000;
/**
 * Per-row failed answers (a 5xx with no code, or off-contract) in a row after which the tenant's
 * sweep stops: one is about that row, this many say medicoach itself is failing.
 */
export const RECONCILE_MAX_CONSECUTIVE_FAILURES = 3;

export interface CorrectionSweepDeps {
  repo: CorrectionRecordRepo &
    Pick<
      RepoModule,
      | 'pageCorrectionOpensBefore'
      | 'getCorrectionIntent'
      | 'deleteCorrectionIntent'
      | 'markCorrectionOpenWarned'
      | 'getSeries'
      | 'putAuditEntry'
    >;
  url: string;
  secret: string;
  fetch?: typeof fetch;
  now?: () => Date;
  /** The run's deadline (epoch ms): the sweep stops asking past it, or past its own budget. */
  deadlineMs?: number;
  /** This sweep's budget (ms, default {@link RECONCILE_BUDGET_MS}). */
  budgetMs?: number;
  /** Report a stuck or unanswerable intent (default: a Sentry warning). */
  warn?: (message: string, extra: Record<string, string>) => void | Promise<void>;
  log?: (line: string) => void;
}

export interface CorrectionSweepSummary {
  /** Intents asked about. */
  checked: number;
  applied: number;
  /** Of `applied`: this run wrote the audit entry (else a live replay had already). */
  recorded: number;
  notApplied: number;
  inFlight: number;
  failed: number;
  /**
   * Rows dropped without asking: expired, their snapshot gone, nothing to name the admin by,
   * or their fixture gone from its series.
   */
  dropped: number;
  /** Cleaned up after 409 IDEMPOTENCY_KEY_REUSED (the key is another fixture's or tenant's). */
  keyReused: number;
  /** Over {@link RECONCILE_MAX_AGE_MS}: never asked about, deleted after their one warning. */
  tooOld: number;
  /** Why the sweep stopped before the end of the index, if it did. */
  stopped?: 'unavailable' | 'budget';
}

async function sentryWarn(message: string, extra: Record<string, string>) {
  const { Sentry } = await import('../instrument.js');
  Sentry.captureMessage(message, {
    level: 'warning',
    tags: { feature: 'result-correction' },
    extra,
  });
}

export async function sweepOpenCorrections(
  tenant: string,
  deps: CorrectionSweepDeps,
): Promise<CorrectionSweepSummary> {
  const summary: CorrectionSweepSummary = {
    checked: 0,
    applied: 0,
    recorded: 0,
    notApplied: 0,
    inFlight: 0,
    failed: 0,
    dropped: 0,
    keyReused: 0,
    tooOld: 0,
  };
  if (!deps.url || !deps.secret) return summary; // dry run: nothing can be asked
  const { repo } = deps;
  const nowDate = () => (deps.now ?? (() => new Date()))();
  const log = deps.log ?? ((l: string) => console.log(l));
  const warn = deps.warn ?? sentryWarn;
  const stopAt = Math.min(
    deps.deadlineMs ?? Number.POSITIVE_INFINITY,
    Date.now() + (deps.budgetMs ?? RECONCILE_BUDGET_MS),
  );
  const cutoff = new Date(nowDate().getTime() - RECONCILE_AFTER_MS).toISOString();
  const ageOf = (row: CorrectionOpenRow) => nowDate().getTime() - Date.parse(row.at);
  const extraOf = (row: CorrectionOpenRow, reason: string) => ({
    tenant,
    seriesId: row.seriesId,
    fixtureId: row.fixtureId,
    idempotencyKey: row.idempotencyKey,
    at: row.at,
    reason,
  });
  const report = async (row: CorrectionOpenRow, message: string, reason: string) => {
    try {
      await warn(`result-correction: ${message}`, extraOf(row, reason));
    } catch {
      /* reporting must not stop the sweep */
    }
  };
  /** The one "still unknown" warning per row (ids only), stamped so it is never repeated. */
  const warnStuck = async (row: CorrectionOpenRow, reason: string) => {
    if (row.warnedAt) return;
    await report(row, 'a correction outcome is still unknown after 24 hours', reason);
    try {
      await repo.markCorrectionOpenWarned(tenant, row, nowDate().toISOString());
    } catch {
      /* reporting must not stop the sweep */
    }
  };

  /** A row that can never be answered: one warning, then the row is dropped. */
  const dropTerminal = async (row: CorrectionOpenRow, message: string, reason: string) => {
    await report(row, message, reason);
    await repo.deleteCorrectionOpen(tenant, row);
    summary.dropped++;
    log(
      `[result-correction] ${tenant}: ${row.seriesId}/${row.fixtureId} key ${row.idempotencyKey} ${reason} — dropped`,
    );
  };

  /** Per-row failed answers in a row (reset by any other outcome of an ask). */
  let consecutiveFailures = 0;

  /** One row: `'stop'` ends this tenant's sweep. */
  const handle = async (row: CorrectionOpenRow): Promise<'next' | 'stop'> => {
    const ids = `${row.seriesId}/${row.fixtureId} key ${row.idempotencyKey}`;
    // DynamoDB's TTL deletes lag: an expired row is dropped here instead of asked about.
    if (row.expiresAt * 1000 <= nowDate().getTime()) {
      await repo.deleteCorrectionOpen(tenant, row);
      summary.dropped++;
      return 'next';
    }
    // Too old to ask: medicoach's key binding has lapsed (or is about to), so "not applied"
    // would prove nothing. Warned once, then dropped; the snapshot expires on its own.
    if (ageOf(row) > RECONCILE_MAX_AGE_MS) {
      await warnStuck(row, 'too-old');
      await repo.deleteCorrectionOpen(tenant, row);
      summary.tooOld++;
      log(`[result-correction] ${tenant}: ${ids} too old to reconcile — dropped`);
      return 'next';
    }
    try {
      const intent = await repo.getCorrectionIntent(
        tenant,
        row.seriesId,
        row.fixtureId,
        row.idempotencyKey,
      );
      // The snapshot is gone or was retaken (a refusal, then a resend): this row is stale. One
      // with no actor predates the sweep: there is nobody to record it in the name of.
      if (!intent || intent.at !== row.at || !intent.actor?.sub) {
        await repo.deleteCorrectionOpen(tenant, row);
        summary.dropped++;
        const why = !intent
          ? 'snapshot-gone'
          : intent.at !== row.at
            ? 'snapshot-retaken'
            : 'no-actor';
        log(`[result-correction] ${tenant}: ${ids} stale (${why}) — dropped`);
        return 'next';
      }
      const series = await repo.getSeries(tenant, row.seriesId);
      const fixture = ((series?.fixtures ?? []) as Array<IdentityFixture & { id?: unknown }>).find(
        (f) => f?.id === row.fixtureId,
      );
      // No ref to ask by, now or ever: dropped with one warning.
      if (!series || !fixture) {
        await dropTerminal(
          row,
          'a correction cannot be reconciled: its fixture is no longer in its series',
          'fixture-gone',
        );
        return 'next';
      }
      summary.checked++;
      const res = await reconcileCorrection(
        fixtureSyncRef(tenant, row.seriesId, fixture),
        { tenant, idempotencyKey: row.idempotencyKey },
        { url: deps.url, secret: deps.secret, ...(deps.fetch ? { fetch: deps.fetch } : {}) },
      );
      if (res.status === 'dry-run') return 'stop';
      consecutiveFailures = 0;
      if (res.data.applied) {
        const actor = intent.actor;
        const out = await recordAppliedCorrection(
          repo,
          {
            tenant,
            series,
            fixtureId: row.fixtureId,
            intent,
            outcome: res.data.outcome,
            correctedBy: actor.sub,
            // When the admin sent it, not when the sweep found out.
            correctedAt: intent.at,
            // Kept if the open row has to be put back (so it is not warned about twice).
            ...(row.warnedAt ? { openWarnedAt: row.warnedAt } : {}),
            now: nowDate,
          },
          (record) => writeReconciledCorrectionAudit(repo, tenant, actor, record, nowDate()),
        );
        summary.applied++;
        if (out.audited) summary.recorded++;
        log(
          `[result-correction] ${tenant}: reconciled ${ids} — applied${out.audited ? ', recorded' : ', already recorded'}`,
        );
      } else if (res.data.inFlight) {
        summary.inFlight++;
      } else {
        // Medicoach never applied it: there is nothing to record, and nothing left to ask.
        await repo.deleteCorrectionIntent(
          tenant,
          row.seriesId,
          row.fixtureId,
          row.idempotencyKey,
          row.at,
        );
        summary.notApplied++;
        log(`[result-correction] ${tenant}: reconciled ${ids} — not applied`);
      }
      return 'next';
    } catch (err) {
      // Any answer but a per-row failure (a refusal, or a fault of ours) breaks the run.
      if (!(err instanceof MedicoachCorrectionUnavailableError)) consecutiveFailures = 0;
      // The key was used on another fixture or tenant: medicoach's answer is about that, not
      // this intent. Nothing can be learned here, so clean up and tell Sentry (ids only).
      if (err instanceof MedicoachCorrectionError && err.code === 'IDEMPOTENCY_KEY_REUSED') {
        try {
          await repo.deleteCorrectionIntent(
            tenant,
            row.seriesId,
            row.fixtureId,
            row.idempotencyKey,
            row.at,
          );
          summary.keyReused++;
          log(`[result-correction] ${tenant}: reconcile of ${ids} — key reused elsewhere, dropped`);
          await report(
            row,
            'reconcile answered IDEMPOTENCY_KEY_REUSED (key bound to another fixture or tenant)',
            'IDEMPOTENCY_KEY_REUSED',
          );
          return 'next';
        } catch {
          /* the clean-up failed: counted as failed below, retried next run */
        }
      }
      // The fixture's ref can't travel as a literal path segment, so nothing was ever sent and
      // no later ask can be either: one warning (ids only, never the ref), then dropped.
      if (err instanceof UnsafePathSegmentError) {
        try {
          await dropTerminal(
            row,
            "a correction cannot be reconciled: its fixture ref can't be sent to medicoach",
            'ref-unsendable',
          );
          return 'next';
        } catch {
          /* the clean-up failed: counted as failed below, retried next run */
        }
      }
      // Nothing was committed under the key, and medicoach does not know this tenant or ref:
      // no later ask can answer differently.
      if (err instanceof MedicoachCorrectionError && err.code === 'FIXTURE_NOT_FOUND') {
        try {
          await dropTerminal(
            row,
            'reconcile answered FIXTURE_NOT_FOUND (medicoach does not know this tenant or fixture)',
            'FIXTURE_NOT_FOUND',
          );
          return 'next';
        } catch {
          /* the clean-up failed: counted as failed below, retried next run */
        }
      }
      summary.failed++;
      const reason = err instanceof Error ? `${err.name}: ${err.message}` : 'error';
      log(`[result-correction] ${tenant}: reconcile of ${ids} failed — ${reason}`);
      if (ageOf(row) > RECONCILE_WARN_AFTER_MS)
        await warnStuck(row, err instanceof Error ? err.name : 'error');
      // Medicoach gave no answer, or refuses our signature: every other ask would fail the same
      // way.
      if (
        err instanceof MedicoachCorrectionUnreachableError ||
        err instanceof MedicoachCorrectionAuthError
      ) {
        summary.stopped = 'unavailable';
        return 'stop';
      }
      // A 5xx with no code, or an off-contract answer: about this row, so the next one is still
      // asked, unless medicoach keeps failing every ask.
      if (
        err instanceof MedicoachCorrectionUnavailableError &&
        ++consecutiveFailures >= RECONCILE_MAX_CONSECUTIVE_FAILURES
      ) {
        summary.stopped = 'unavailable';
        return 'stop';
      }
      return 'next';
    }
  };

  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await repo.pageCorrectionOpensBefore(tenant, cutoff, RECONCILE_PAGE, startKey);
    for (const row of page.rows) {
      if (summary.checked >= RECONCILE_BATCH) return summary;
      if (Date.now() >= stopAt) {
        summary.stopped = 'budget';
        return summary;
      }
      if ((await handle(row)) === 'stop') return summary;
    }
    startKey = page.lastKey;
  } while (startKey);
  return summary;
}
