/**
 * Medicoach scorecards (FIXSCORECARD#): the ball-by-ball card behind a pulled result, kept so
 * each side's captain's report can show it and ask for it to be confirmed.
 *
 *   GET {MedicoachSyncUrl}/integrations/smartclub/matches/<matchId>/scorecard?tournamentId=<id>
 *
 * signed exactly like `/changes` (contract HMAC). Two triggers:
 *   - the puller, right after it stores a result that carries both medicoach ids (never for
 *     `import`-sourced results — migrations/backfills have no card to confirm);
 *   - `sweepScorecards`, once per tenant sync run: recent results with no card yet (a fetch
 *     that failed), or whose card is older than the result, are fetched again. Bounded and
 *     sequential.
 *
 * A stored card with `available: true` flags the scorecard answer of every SUBMITTED captain's
 * report for the fixture answered against an older card as `stale` (best-effort).
 *
 * Outcomes: 200 → the row is stored. `available: false` is NOT terminal at first: medicoach can
 * publish a card after the result (scoring finished later), so the stub is re-checked by the
 * sweep at most every SCORECARD_UNAVAILABLE_RECHECK_MS for SCORECARD_UNAVAILABLE_WINDOW_MS
 * after the first `available: false` (the stub's `fetchedAt`; `lastCheckedAt` moves), then
 * flipped terminal. 404 → the same non-terminal stub (re-checked on the same cadence and
 * window): a 404 can be transient, e.g. a result that arrives before its match row. A 404 or
 * `available: false` NEVER replaces an available card already stored for the same match: the
 * card is kept and only its `lastCheckedAt` moves. Anything else (network, 5xx, 401, a body
 * that fails the schema) → logged, nothing written, and the next sweep retries. Never throws.
 * The optional v2 detail (`perOver`, `balls`, batters' / bowlers' `dots`) degrades alone: a
 * malformed one (e.g. an older medicoach build) is dropped with a warning naming the field, and
 * the rest of the card is stored.
 *
 * Logs carry fixture ids and HTTP statuses only — never a scorecard (it holds player names).
 */
import {
  InningsScorecardWireSchema,
  ScorecardBatterWireSchema,
  ScorecardBowlerWireSchema,
  ScorecardResponseSchema,
  UnsafePathSegmentError,
  literalPathSegment,
  scorecardPathAndQuery,
  medicoachHttpErrorMessage,
  signRequest,
} from '../medicoach-sync-contract.js';
import type { StoredFixtureResult, StoredFixtureScorecard } from '../types.js';
import type { PullerDeps } from './puller.js';

/** Results older than this (by `recordedAt`) are left alone by the sweep. */
export const SCORECARD_SWEEP_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** Max fetches one sweep makes — the rest wait for the next run. */
export const SCORECARD_SWEEP_MAX_FETCHES = 25;
/**
 * Consecutive failed fetches after which a sweep gives up until the next run: a medicoach
 * that is down must not spend the cron's 5-minute budget (shared by every tenant) on timeouts.
 */
export const SCORECARD_SWEEP_MAX_CONSECUTIVE_FAILURES = 3;
/** How long after the first `available: false` the sweep keeps re-checking for a card. */
export const SCORECARD_UNAVAILABLE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
/** How often (at most) the sweep re-checks a non-terminal `available: false` stub. */
export const SCORECARD_UNAVAILABLE_RECHECK_MS = 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 10_000;
/**
 * The most a stored card may weigh (serialized bytes), well under DynamoDB's 400 KB item limit
 * (attribute names and the key also count). A scorecard v2 card whose deliveries (`balls`) push
 * it past this is stored without them; `dots` and `perOver` are small and stay.
 */
export const SCORECARD_ITEM_MAX_BYTES = 350_000;

/**
 * A match whose id smart club can't send: logged once, and the fixture's card marked terminal
 * (an available card of this same match is kept as it is, now terminal; anything else becomes an
 * `available: false` stub) so it is never asked for again. A card already terminal (an imported
 * CSA card, or this mark) is left alone. Never throws. `'skipped'`: there is no terminal outcome
 * of its own, and this is the one that means "no request, not a failure, nothing to retry".
 */
async function markUnfetchable(
  deps: ScorecardFetchDeps,
  tenant: string,
  seriesId: string,
  fixtureId: string,
  medicoachMatchId: string,
  medicoachTournamentId: string,
  at: Date,
  log: (line: string) => void,
  where: string,
): Promise<ScorecardFetchOutcome> {
  try {
    const kept = await deps.repo.getFixtureScorecard(tenant, seriesId, fixtureId);
    if (kept?.terminal) return 'skipped';
    log(
      `[medicoach-sync] ${where}: the medicoach match id can't be sent as a literal path segment — not fetched, marked terminal`,
    );
    const sameMatch =
      kept?.medicoachMatchId === medicoachMatchId &&
      kept?.medicoachTournamentId === medicoachTournamentId;
    const row: StoredFixtureScorecard =
      kept && sameMatch
        ? { ...kept, terminal: true }
        : {
            seriesId,
            fixtureId,
            medicoachMatchId,
            medicoachTournamentId,
            schemaVersion: 1,
            fetchedAt: at.toISOString(),
            available: false,
            terminal: true,
          };
    await deps.repo.putFixtureScorecard(tenant, row);
  } catch (err) {
    log(
      `[medicoach-sync] ${where}: could not mark an unfetchable match — ${err instanceof Error ? err.name : 'error'}`,
    );
  }
  return 'skipped';
}

/**
 * `row` as it can be stored: unchanged when it fits {@link SCORECARD_ITEM_MAX_BYTES}, else a
 * copy with every innings' `balls` removed (`dropped` true). Pure.
 */
export function fitScorecardForStorage(row: StoredFixtureScorecard): {
  row: StoredFixtureScorecard;
  dropped: boolean;
  bytes: number;
} {
  const bytes = Buffer.byteLength(JSON.stringify(row));
  if (bytes <= SCORECARD_ITEM_MAX_BYTES || !row.innings?.some((inn) => inn.balls)) {
    return { row, dropped: false, bytes };
  }
  const innings = row.innings.map(({ balls: _balls, ...inn }) => inn);
  return { row: { ...row, innings }, dropped: true, bytes };
}

/**
 * Removes, in place, each optional scorecard-v2 detail field of a raw scorecard body that fails
 * its own schema (`innings[i].perOver`, `innings[i].balls`, `innings[i].batters[j].dots`,
 * `innings[i].bowlers[j].dots`), so a malformed detail never fails the whole card. Returns the
 * paths dropped (paths only — never a value: they can hold player names).
 */
export function dropMalformedScorecardDetail(body: unknown): string[] {
  const dropped: string[] = [];
  const innings = (body as { innings?: unknown } | null)?.innings;
  if (!Array.isArray(innings)) return dropped;
  const shape = InningsScorecardWireSchema.shape;
  const rowDots = {
    batters: ScorecardBatterWireSchema.shape.dots,
    bowlers: ScorecardBowlerWireSchema.shape.dots,
  };
  innings.forEach((inn: unknown, i) => {
    if (!inn || typeof inn !== 'object') return;
    const o = inn as Record<string, unknown>;
    for (const field of ['perOver', 'balls'] as const)
      if (field in o && !shape[field].safeParse(o[field]).success) {
        delete o[field];
        dropped.push(`innings[${i}].${field}`);
      }
    for (const side of ['batters', 'bowlers'] as const) {
      const rows = o[side];
      if (!Array.isArray(rows)) continue;
      rows.forEach((r: unknown, j) => {
        if (!r || typeof r !== 'object' || !('dots' in r)) return;
        const row = r as Record<string, unknown>;
        if (rowDots[side].safeParse(row.dots).success) return;
        delete row.dots;
        dropped.push(`innings[${i}].${side}[${j}].dots`);
      });
    }
  });
  return dropped;
}

export type ScorecardFetchDeps = Pick<
  PullerDeps,
  'repo' | 'url' | 'secret' | 'fetch' | 'now' | 'log'
>;

export type ScorecardFetchOutcome = 'stored' | 'unavailable' | 'not-found' | 'error' | 'skipped';

/**
 * Fetch one match's scorecard and store it as the fixture's FIXSCORECARD# row. Skipped (no
 * request, no row) without a url/secret (dry run) or without both medicoach ids.
 */
export async function fetchAndStoreScorecard(
  deps: ScorecardFetchDeps,
  tenant: string,
  seriesId: string,
  fixtureId: string,
  medicoachMatchId: string | undefined,
  medicoachTournamentId: string | undefined,
): Promise<ScorecardFetchOutcome> {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const now = deps.now ?? (() => new Date());
  if (!deps.url || !deps.secret || !medicoachMatchId || !medicoachTournamentId) return 'skipped';
  const where = `${tenant}: scorecard for ${seriesId}/${fixtureId}`;
  // A match id that can't travel as a literal path segment can never be fetched (medicoach
  // verifies the decoded path; smart club signs what it sends). Not an error to retry: no
  // request, and a terminal "no card" stub so neither the sweep nor a later pull asks again.
  try {
    literalPathSegment(medicoachMatchId, 'matchId');
  } catch (err) {
    if (!(err instanceof UnsafePathSegmentError)) throw err;
    return markUnfetchable(
      deps,
      tenant,
      seriesId,
      fixtureId,
      medicoachMatchId,
      medicoachTournamentId,
      now(),
      log,
      where,
    );
  }
  try {
    // An imported card (scripts/import-csa-scorecards.ts) is ground truth for a match scored
    // off-platform: never fetch over it, whichever caller asks (puller or sweep).
    const kept = await deps.repo.getFixtureScorecard(tenant, seriesId, fixtureId);
    if (kept?.terminal && kept.medicoachMatchId.startsWith('csa-')) return 'skipped';
    const pq = scorecardPathAndQuery(medicoachMatchId, medicoachTournamentId, tenant);
    const res = await (deps.fetch ?? fetch)(`${deps.url}${pq}`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...signRequest({ secret: deps.secret, tenant, method: 'GET', pathAndQuery: pq }),
      },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const base = {
      seriesId,
      fixtureId,
      medicoachMatchId,
      medicoachTournamentId,
      schemaVersion: 1 as const,
      fetchedAt: now().toISOString(),
    };
    // "No card" must never destroy a card a captain may already be looking at: an available
    // card stored for this same match is kept (its lastCheckedAt moves), else a stub.
    const storeNoCard = async (stub: StoredFixtureScorecard) => {
      const existing = await deps.repo.getFixtureScorecard(tenant, seriesId, fixtureId);
      const sameMatch =
        existing?.medicoachMatchId === medicoachMatchId &&
        existing?.medicoachTournamentId === medicoachTournamentId;
      if (existing?.available && sameMatch) {
        await deps.repo.touchFixtureScorecardCheckedAt(
          tenant,
          seriesId,
          fixtureId,
          existing.fetchedAt,
          base.fetchedAt,
        );
        return;
      }
      // A non-terminal `available: false` stub for this match is still inside its re-check
      // window: keep the window's start (`fetchedAt`), note this check, and flip terminal once
      // the window has run out. A terminal stub (or none) starts a fresh window.
      if (!stub.terminal && existing && sameMatch && !existing.available && !existing.terminal) {
        const expired =
          Date.parse(base.fetchedAt) - Date.parse(existing.fetchedAt) >=
          SCORECARD_UNAVAILABLE_WINDOW_MS;
        await deps.repo.putFixtureScorecard(tenant, {
          ...stub,
          fetchedAt: existing.fetchedAt,
          lastCheckedAt: base.fetchedAt,
          ...(expired ? { terminal: true } : {}),
        });
        return;
      }
      await deps.repo.putFixtureScorecard(tenant, stub);
    };
    if (res.status === 404) {
      // Not terminal: a 404 can be transient (a result that precedes its match row, an
      // override later cleared), so it gets the same bounded re-check window as
      // `available: false` rather than being stuck without a card forever.
      await storeNoCard({ ...base, available: false });
      return 'not-found';
    }
    if (!res.ok) {
      log(
        `[medicoach-sync] ${where}: ${await medicoachHttpErrorMessage(res, tenant)} — will retry`,
      );
      return 'error';
    }
    const body: unknown = await res.json().catch(() => undefined);
    const droppedDetail = dropMalformedScorecardDetail(body);
    if (droppedDetail.length)
      log(
        `[medicoach-sync] ${where}: optional detail failed the contract and was dropped (${droppedDetail
          .slice(0, 6)
          .join(
            ', ',
          )}${droppedDetail.length > 6 ? `, +${droppedDetail.length - 6} more` : ''}) — the rest of the card is kept`,
      );
    const parsed = ScorecardResponseSchema.safeParse(body);
    if (!parsed.success || parsed.data.matchId !== medicoachMatchId) {
      // Paths only: a zod message can echo values, and the values here are player names.
      const at = parsed.success
        ? 'matchId (a different match)'
        : parsed.error.issues
            .slice(0, 3)
            .map((i) => i.path.join('.') || '(root)')
            .join(', ');
      log(`[medicoach-sync] ${where}: response failed the contract at ${at} — will retry`);
      return 'error';
    }
    const card = parsed.data;
    const fitted = fitScorecardForStorage({
      ...base,
      available: card.available,
      ...(card.matchState !== undefined ? { matchState: card.matchState } : {}),
      ...(card.available && card.innings ? { innings: card.innings } : {}),
    });
    const row = fitted.row;
    if (fitted.dropped)
      log(
        `[medicoach-sync] ${where}: card is ${Math.round(fitted.bytes / 1024)} KB with ball-by-ball — stored without balls (dots and per-over kept)`,
      );
    if (card.available) await deps.repo.putFixtureScorecard(tenant, row);
    else await storeNoCard(row);
    if (card.available) {
      // A captain who already answered saw an older card: flag the answer stale.
      // Best-effort — a failure is a log line, never the fetch's.
      const failed = (err: unknown) =>
        log(
          `[medicoach-sync] ${where}: could not flag stale scorecard answers — ${
            err instanceof Error ? err.name : 'error'
          }`,
        );
      await deps.repo
        .flagStaleCaptainsReportScorecards(tenant, seriesId, fixtureId, base.fetchedAt)
        .catch(failed);
    }
    return card.available ? 'stored' : 'unavailable';
  } catch (err) {
    log(
      `[medicoach-sync] ${where}: fetch failed — ${err instanceof Error ? err.name : 'error'} — will retry`,
    );
    return 'error';
  }
}

/** Whether the sweep should (re)fetch the card for this result. Pure. */
export function needsScorecardFetch(
  result: StoredFixtureResult,
  card: StoredFixtureScorecard | undefined,
  nowMs: number,
): boolean {
  if (result.cleared || result.resultSource === 'import') return false;
  if (!result.medicoachMatchId || !result.medicoachTournamentId || !result.recordedAt) return false;
  const recordedMs = Date.parse(result.recordedAt);
  if (!Number.isFinite(recordedMs) || nowMs - recordedMs > SCORECARD_SWEEP_WINDOW_MS) return false;
  if (!card) return true;
  // An imported card (scripts/import-csa-scorecards.ts): the sweep never refetches it, even
  // once the fixture gains a medicoach result — the id-mismatch check below would otherwise
  // treat it as another match's card and overwrite it. (fetchAndStoreScorecard has the same
  // guard, so the puller's inline fetch on a newly stored result is covered too.)
  if (card.terminal && card.medicoachMatchId.startsWith('csa-')) return false;
  // The result now points at a different medicoach match: the stored card is not its card.
  if (
    card.medicoachMatchId !== result.medicoachMatchId ||
    card.medicoachTournamentId !== result.medicoachTournamentId
  )
    return true;
  if (card.terminal) return false;
  // A kept card that a later fetch found gone counts as checked then (see storeNoCard).
  const checkedMs = Date.parse(card.lastCheckedAt ?? card.fetchedAt);
  // No card yet, but still inside its re-check window (non-terminal): ask again now and then.
  if (!card.available && nowMs - checkedMs >= SCORECARD_UNAVAILABLE_RECHECK_MS) return true;
  return recordedMs > checkedMs;
}

export interface ScorecardSweepSummary {
  candidates: number;
  fetched: number;
  failed: number;
  /**
   * Fetches that stored an AVAILABLE card (new or refreshed) — the ones that can change what a
   * results post shows (the results-posts change check runs on them). `available: false`
   * stubs are fetched but not counted here.
   */
  stored: number;
}

/** Options for one sweep. Absent ⇒ the default sweep (newest results first, no deadline). */
export interface ScorecardSweepOptions {
  /**
   * Fetch the cards of fixtures dated in this window (YYYY-MM-DD, inclusive) first — "Sync now"
   * from the Results posts page asks for the weekend on screen. Still at most
   * SCORECARD_SWEEP_MAX_FETCHES fetches in all.
   */
  priority?: { from: string; to: string };
  /** Wall-clock deadline (epoch ms): no new fetch starts after it; the rest wait for the next run. */
  deadlineMs?: number;
}

/**
 * Fetch the scorecards the tenant's recent results still lack (see `needsScorecardFetch`),
 * at most SCORECARD_SWEEP_MAX_FETCHES, one at a time, stopping early after
 * SCORECARD_SWEEP_MAX_CONSECUTIVE_FAILURES failures in a row. A failed fetch is counted and
 * left for the next sweep. With `opts.priority`, fixtures dated in that window go first (newest
 * result first within each part). A repo read failure throws (the caller isolates it).
 */
export async function sweepScorecards(
  deps: ScorecardFetchDeps,
  tenant: string,
  opts: ScorecardSweepOptions = {},
): Promise<ScorecardSweepSummary> {
  const summary: ScorecardSweepSummary = { candidates: 0, fetched: 0, failed: 0, stored: 0 };
  if (!deps.url || !deps.secret) return summary; // dry run
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  const [results, cards, series] = await Promise.all([
    deps.repo.listFixtureResults(tenant),
    deps.repo.listFixtureScorecards(tenant),
    opts.priority ? deps.repo.listSeries(tenant) : Promise.resolve([]),
  ]);
  const byFixture = new Map(cards.map((c) => [`${c.seriesId}#${c.fixtureId}`, c]));
  // Fixtures dated in the priority window (only read when one was asked for).
  const inWindow = new Set<string>();
  if (opts.priority) {
    const { from, to } = opts.priority;
    for (const s of series)
      for (const f of (s.fixtures ?? []) as Array<{ id?: string; date?: string }>)
        if (f?.id && f.date && f.date >= from && f.date <= to) inWindow.add(`${s.id}#${f.id}`);
  }
  const first = (r: StoredFixtureResult) => (inWindow.has(`${r.seriesId}#${r.fixtureId}`) ? 0 : 1);
  const due = results
    .filter((r) => needsScorecardFetch(r, byFixture.get(`${r.seriesId}#${r.fixtureId}`), nowMs))
    // The priority window first; then newest results first: the ones a chair is about to confirm.
    .sort(
      (a, b) => first(a) - first(b) || String(b.recordedAt).localeCompare(String(a.recordedAt)),
    );
  summary.candidates = due.length;
  let consecutiveFailures = 0;
  for (const r of due.slice(0, SCORECARD_SWEEP_MAX_FETCHES)) {
    if (consecutiveFailures >= SCORECARD_SWEEP_MAX_CONSECUTIVE_FAILURES) break;
    if (opts.deadlineMs !== undefined && Date.now() >= opts.deadlineMs) break;
    const outcome = await fetchAndStoreScorecard(
      deps,
      tenant,
      r.seriesId,
      r.fixtureId,
      r.medicoachMatchId,
      r.medicoachTournamentId,
    );
    if (outcome === 'error') {
      summary.failed++;
      consecutiveFailures++;
    } else {
      consecutiveFailures = 0;
      if (outcome !== 'skipped') summary.fetched++;
      if (outcome === 'stored') summary.stored++;
    }
  }
  return summary;
}
