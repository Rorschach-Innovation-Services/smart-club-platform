/**
 * Contract §9 client: correct a fixture's result with medicoach's summary scorecard.
 *
 *   GET  /integrations/smartclub/fixtures/<ref>/summary-correction?tenant=<t>  → the prefill
 *   POST /integrations/smartclub/fixtures/<ref>/summary-correction             → the correction
 *
 * Signed like every other medicoach call (`signRequest`). Like the other clients, an empty
 * sync URL or secret is a dry run: nothing is sent and `{ status: 'dry-run' }` comes back.
 *
 * Outcomes:
 *  - 2xx with a body that matches §9 → `{ status: 'ok', data }`;
 *  - a §9 error body (`{ error, code, ...extra }`, any 4xx) → `MedicoachCorrectionError`
 *    carrying medicoach's HTTP status, code and extras, for the route to pass through;
 *  - 401/403 (medicoach refused our signature or secret) → `MedicoachCorrectionAuthError`;
 *  - unreachable, a timeout, 5xx, or a body outside the contract →
 *    `MedicoachCorrectionUnavailableError` (technical text only).
 *
 * PERSONAL DATA: the draft and the prefill carry player names. Never log a body.
 */
import type { z } from 'zod';
import {
  CorrectionErrorSchema,
  CorrectionOutcomeResponseSchema,
  CorrectionPrefillResponseSchema,
  type CorrectionOutcomeSchema,
  type CorrectionPrefillSchema,
  signRequest,
  summaryCorrectionPath,
  summaryCorrectionPathAndQuery,
  type CorrectionSubmitRequest,
} from '../medicoach-sync-contract.js';
import type {
  CorrectionWindow,
  ResultCorrectionOutcome,
  ResultCorrectionPrefill,
} from '../result-correction-types.js';
import { TENANT_UTC_OFFSET_MINUTES } from '../tenant-time.js';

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
  constructor(public status: number) {
    super(`medicoach refused smart club's signature (HTTP ${status})`);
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
      ...signRequest({ secret: deps.secret, method: 'GET', pathAndQuery: pq }),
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
      ...signRequest({ secret: deps.secret, method: 'POST', pathAndQuery: path, body: json }),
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

async function send(deps: CorrectionClientDeps, pq: string, init: RequestInit): Promise<Response> {
  try {
    return await (deps.fetch ?? fetch)(`${deps.url}${pq}`, init);
  } catch (err) {
    throw new MedicoachCorrectionUnavailableError(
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
  } catch {
    body = undefined;
  }
  if (res.ok) {
    if (body === undefined)
      throw new MedicoachCorrectionUnavailableError(
        'medicoach answered with a body that is not JSON',
      );
    return body;
  }
  // 401/403 is our signature/secret, never the admin's doing; 5xx is medicoach's.
  if (res.status === 401 || res.status === 403) throw new MedicoachCorrectionAuthError(res.status);
  if (res.status >= 400 && res.status < 500) {
    const err = CorrectionErrorSchema.safeParse(body);
    if (err.success) {
      const { error, code, ...extra } = err.data;
      throw new MedicoachCorrectionError(res.status, code, error, extra);
    }
  }
  throw new MedicoachCorrectionUnavailableError(`medicoach answered HTTP ${res.status}`);
}

/**
 * Smart club's pre-check of medicoach's window (medicoach is authoritative): open from 00:00
 * SAST on the fixture day until 00:00 SAST eight days later. An undated fixture is closed, and
 * so is one whose date is a placeholder (`dateTbc`): its `date` is not a day it was played.
 */
export function correctionWindow(
  date: string | null | undefined,
  now: Date = new Date(),
  dateTbc = false,
): CorrectionWindow {
  if (dateTbc || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)))
    return { opensAt: null, closesAt: null, open: false };
  const opens = Date.parse(`${date}T00:00:00Z`) - TENANT_UTC_OFFSET_MINUTES * 60_000;
  const closes = opens + 8 * 86_400_000;
  const t = now.getTime();
  return {
    opensAt: new Date(opens).toISOString(),
    closesAt: new Date(closes).toISOString(),
    open: t >= opens && t < closes,
  };
}
