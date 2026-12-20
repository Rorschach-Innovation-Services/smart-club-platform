/**
 * Contract §9 client: correct a fixture's result with medicoach's summary scorecard.
 *
 *   GET  /integrations/smartclub/fixtures/<ref>/summary-correction?tenant=<t>  → the prefill
 *   POST /integrations/smartclub/fixtures/<ref>/summary-correction             → the correction
 *   POST /integrations/smartclub/fixtures/<ref>/summary-correction/reconcile   → was it applied?
 *
 * Signed like every other medicoach call (`signRequest`). Like the other clients, an empty
 * sync URL or secret is a dry run: nothing is sent and `{ status: 'dry-run' }` comes back.
 *
 * Outcomes:
 *  - 2xx with a body that matches §9 → `{ status: 'ok', data }`;
 *  - a §9 error body (`{ error, code, ...extra }`, any 4xx) → `MedicoachCorrectionError`
 *    carrying medicoach's HTTP status, code and extras, for the route to pass through;
 *  - 401/403 (medicoach refused our signature or secret, or — §10 — this tenant's sync key:
 *    `syncKeyCode`) → `MedicoachCorrectionAuthError`;
 *  - unreachable, a timeout, 5xx, or a body outside the contract →
 *    `MedicoachCorrectionUnavailableError` (technical text only). Of those, no answer at all
 *    (unreachable, a timeout) is the subclass `MedicoachCorrectionUnreachableError`: an answer
 *    is about one request, no answer is about medicoach (the reconcile sweep stops on it).
 *  - a ref outside `[A-Za-z0-9._:~-]` (or `.` / `..`) → the contract's `UnsafePathSegmentError`, thrown
 *    before anything is sent (refs travel as literal path segments; see `summaryCorrectionPath`).
 *
 * PERSONAL DATA: the draft and the prefill carry player names. Never log a body.
 */
import type { z } from 'zod';
import {
  CorrectionErrorSchema,
  CorrectionOutcomeResponseSchema,
  CorrectionPrefillResponseSchema,
  CorrectionReconcileResponseSchema,
  type CorrectionOutcomeSchema,
  type CorrectionPrefillSchema,
  signRequest,
  summaryCorrectionPath,
  syncKeyRefusalCode,
  type SyncKeyRefusalCode,
  summaryCorrectionPathAndQuery,
  summaryCorrectionReconcilePath,
  type CorrectionReconcileRequest,
  type CorrectionSubmitRequest,
} from '../medicoach-sync-contract.js';
import type {
  CorrectionWindow,
  ResultCorrectionOutcome,
  ResultCorrectionPrefill,
} from '../result-correction-types.js';
import { correctionWindowView } from '../correction-window.js';

// Compile-time drift checks: the §9 zod shapes and the shared plain types must be assignable
// both ways (`Required`: zod infers an `unknown` field as optional). Kept here, not in the
// contract module: the web app compiles that one without strictNullChecks, where zod infers
// every field optional.
type PrefillWire = Required<z.infer<typeof CorrectionPrefillSchema>>;
type OutcomeWire = Required<z.infer<typeof CorrectionOutcomeSchema>>;
void ((x: PrefillWire): ResultCorrectionPrefill => x);
void ((x: ResultCorrectionPrefill): PrefillWire => x);
void ((x: OutcomeWire): ResultCorrectionOutcome => x);
void ((x: ResultCorrectionOutcome): OutcomeWire => x);

/** The prefill is a read: medicoach answers fast or not at all. */
const PREFILL_TIMEOUT_MS = 10_000;
/**
 * The submit validates and writes in medicoach: give it most of the API Lambda's 30 s, and
 * leave the rest for smart club's own writes. A timeout is safe to retry: the client re-sends
 * the same idempotency key.
 */
const SUBMIT_TIMEOUT_MS = 20_000;

export interface CorrectionClientDeps {
  url: string;
  secret: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export type CorrectionCallResult<T> = { status: 'dry-run' } | { status: 'ok'; data: T };

/** Medicoach refused (a §9 error body): pass its status, code and extras through. */
export class MedicoachCorrectionError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'MedicoachCorrectionError';
  }
}

/**
 * Medicoach refused smart club itself (401/403): the shared secret or the signature is wrong, so
 * no correction can work until someone fixes the connection. Nothing was changed in medicoach.
 */
export class MedicoachCorrectionAuthError extends Error {
  constructor(
    public status: number,
    /** Contract §10: medicoach refused this tenant's sync key (403 with this code). */
    public syncKeyCode: SyncKeyRefusalCode | null = null,
  ) {
    super(
      syncKeyCode
        ? `medicoach refused smart club's sync key (HTTP ${status} ${syncKeyCode})`
        : `medicoach refused smart club's signature (HTTP ${status})`,
    );
    this.name = 'MedicoachCorrectionAuthError';
  }
}

/** Medicoach could not be reached or answered outside the contract (technical text only). */
export class MedicoachCorrectionUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MedicoachCorrectionUnavailableError';
  }
}

/**
 * No answer at all: medicoach unreachable, or the request timed out. A subclass of
 * {@link MedicoachCorrectionUnavailableError} (the route maps both alike); the reconcile sweep
 * tells them apart, since no answer means every other ask would fail the same way, while a 5xx or
 * an off-contract answer is about one request.
 */
export class MedicoachCorrectionUnreachableError extends MedicoachCorrectionUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = 'MedicoachCorrectionUnreachableError';
  }
}

/** The prefill for one fixture ref. */
export async function getCorrectionPrefill(
  tenant: string,
  externalRef: string,
  deps: CorrectionClientDeps,
): Promise<CorrectionCallResult<ResultCorrectionPrefill>> {
  if (!deps.url || !deps.secret) return { status: 'dry-run' };
  const pq = summaryCorrectionPathAndQuery(externalRef, tenant);
  const res = await send(deps, pq, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      ...signRequest({ secret: deps.secret, tenant, method: 'GET', pathAndQuery: pq }),
    },
    signal: AbortSignal.timeout(deps.timeoutMs ?? PREFILL_TIMEOUT_MS),
  });
  const body = await readBody(res);
  const parsed = CorrectionPrefillResponseSchema.safeParse(body);
  if (!parsed.success)
    throw new MedicoachCorrectionUnavailableError('medicoach prefill failed the §9 contract');
  return { status: 'ok', data: parsed.data.data as PrefillWire };
}

/** Submit one correction. */
export async function submitCorrection(
  externalRef: string,
  request: CorrectionSubmitRequest,
  deps: CorrectionClientDeps,
): Promise<CorrectionCallResult<ResultCorrectionOutcome>> {
  if (!deps.url || !deps.secret) return { status: 'dry-run' };
  const path = summaryCorrectionPath(externalRef);
  const json = JSON.stringify(request);
  const res = await send(deps, path, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...signRequest({
        secret: deps.secret,
        tenant: request.tenant,
        method: 'POST',
        pathAndQuery: path,
        body: json,
      }),
    },
    body: json,
    signal: AbortSignal.timeout(deps.timeoutMs ?? SUBMIT_TIMEOUT_MS),
  });
  const body = await readBody(res);
  const parsed = CorrectionOutcomeResponseSchema.safeParse(body);
  if (!parsed.success)
    throw new MedicoachCorrectionUnavailableError('medicoach correction failed the §9 contract');
  return { status: 'ok', data: parsed.data.data as OutcomeWire };
}

/**
 * What medicoach knows about one idempotency key (§9 reconcile). `inFlight` is never sent by
 * medicoach (its key record is written with the outcome, all or nothing); it is read
 * defensively and defaults to false.
 */
export type CorrectionReconcileResult =
  | { applied: false; inFlight: boolean }
  | { applied: true; outcome: ResultCorrectionOutcome };

/** The reconcile is a read: medicoach answers fast or not at all (the sweep has 30 s a tenant). */
export const RECONCILE_TIMEOUT_MS = 5_000;

/**
 * Ask medicoach whether the correction sent with `idempotencyKey` was applied. It never applies
 * anything. Same outcomes as the other calls: a §9 error body throws
 * `MedicoachCorrectionError` (e.g. 409 `IDEMPOTENCY_KEY_REUSED`: the key belongs to another
 * fixture or tenant), and an unreachable or off-contract medicoach throws
 * `MedicoachCorrectionUnavailableError`.
 *
 * The answer is `{ data: … }` like every §9 success; anything else is off-contract.
 */
export async function reconcileCorrection(
  externalRef: string,
  request: CorrectionReconcileRequest,
  deps: CorrectionClientDeps,
): Promise<CorrectionCallResult<CorrectionReconcileResult>> {
  if (!deps.url || !deps.secret) return { status: 'dry-run' };
  const path = summaryCorrectionReconcilePath(externalRef);
  const json = JSON.stringify(request);
  const res = await send(deps, path, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...signRequest({
        secret: deps.secret,
        tenant: request.tenant,
        method: 'POST',
        pathAndQuery: path,
        body: json,
      }),
    },
    body: json,
    signal: AbortSignal.timeout(deps.timeoutMs ?? RECONCILE_TIMEOUT_MS),
  });
  const body = await readBody(res);
  const parsed = CorrectionReconcileResponseSchema.safeParse(body);
  if (!parsed.success)
    throw new MedicoachCorrectionUnavailableError('medicoach reconcile failed the §9 contract');
  const data = parsed.data.data;
  if (!data.applied) return { status: 'ok', data: { applied: false, inFlight: data.inFlight } };
  const { applied: _applied, ...outcome } = data;
  return { status: 'ok', data: { applied: true, outcome: outcome as OutcomeWire } };
}

async function send(deps: CorrectionClientDeps, pq: string, init: RequestInit): Promise<Response> {
  try {
    return await (deps.fetch ?? fetch)(`${deps.url}${pq}`, init);
  } catch (err) {
    throw new MedicoachCorrectionUnreachableError(
      `medicoach unreachable: ${err instanceof Error ? err.name : 'request failed'}`,
    );
  }
}

/**
 * A 2xx body, or a thrown error: 401/403 is `MedicoachCorrectionAuthError`; a §9 error body on
 * any other 4xx becomes a `MedicoachCorrectionError`; anything else is "unavailable".
 */
async function readBody(res: Response): Promise<unknown> {
  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    // The timeout fired while the body was still arriving: no answer, like a failed send.
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'))
      throw new MedicoachCorrectionUnreachableError(`medicoach unreachable: ${err.name}`);
    body = undefined;
  }
  if (res.ok) {
    if (body === undefined)
      throw new MedicoachCorrectionUnavailableError(
        'medicoach answered with a body that is not JSON',
      );
    return body;
  }
  // 401/403 is our signature/secret, never the admin's doing; a 5xx is medicoach's failure,
  // except a coded refusal (§9: 503 CRICKET_SUMMARY_SHEET_CHECK_FAILED, retried with the same
  // key), which passes through like a 4xx. A 5xx with no code stays "unavailable".
  if (res.status === 401 || res.status === 403)
    throw new MedicoachCorrectionAuthError(res.status, syncKeyRefusalCode(res.status, body));
  if (res.status >= 400) {
    const err = CorrectionErrorSchema.safeParse(body);
    if (err.success) {
      const { error, code, ...extra } = err.data;
      throw new MedicoachCorrectionError(res.status, code, error, extra);
    }
  }
  throw new MedicoachCorrectionUnavailableError(`medicoach answered HTTP ${res.status}`);
}

/**
 * Smart club's pre-check of medicoach's window (medicoach is authoritative): open from 00:00 on
 * the fixture day (union time) until 00:00 eight days later. An undated fixture is closed, and
 * so is one whose date is a placeholder (`dateTbc`): its `date` is not a day it was played. The
 * rule is the shared `correction-window.ts`, the same code the web app's button uses.
 */
export function correctionWindow(
  date: string | null | undefined,
  now: Date = new Date(),
  dateTbc = false,
): CorrectionWindow {
  return correctionWindowView(date, now.getTime(), dateTbc);
}
