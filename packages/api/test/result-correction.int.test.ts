/**
 * Result corrections (contract §9) end to end: the REAL Hono app and the REAL sync puller on
 * in-process dynalite, a stub medicoach over HTTP (it checks the HMAC signature on every
 * request) and a mocked Lambda client for the queued sync run.
 *
 *  Guards     — admin only; sync off, an unmapped fixture and an unconfigured connection are
 *               409s with their own codes; the window (fixture day → day + 8, SAST) is checked
 *               before medicoach is called; an undated fixture is closed; a bad body is a 400.
 *  Prefill    — passed through as medicoach sent it, signed, for this tenant and fixture ref.
 *  Submit     — forwards the draft, rev, idempotency key and the admin as the actor; returns
 *               `{ ok, corrected, syncQueued }`; queues ONE async invoke of the sync Lambda.
 *  Errors     — medicoach's 422/409 pass through with status, code and extras; 5xx and
 *               unreachable are 502 `medicoach_unreachable`.
 *  Audit      — `fixture-result.correct` with scores, winner, method and result line before →
 *               after (after = medicoach's `result`): exactly ONE entry per applied correction;
 *               a replay, a retry or a refusal writes none. "Before" is snapshotted per key
 *               before medicoach is asked, so a lost answer + cron + retry keeps the original.
 *  Actor      — the dialog's name (normalised) is medicoach's `actor.name` and is kept as the
 *               admin's `displayName`; without one, the email.
 *  Confirm    — ONLY the result medicoach stamped (`result.recordedAt`) is confirmed for the
 *               admin when the sync lands it, once; any other result (a scorer's) stays
 *               unconfirmed and reads "changed since confirmed"; a result the cron stored while
 *               medicoach answered is confirmed at once; `result: null` arms nothing; a stale
 *               unapplied pending row is garbage-collected.
 *  Retry      — the same idempotency key answered `replay: true` is a 200 and arms nothing new.
 */
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import type {
  AuditChange,
  AuditDetail,
  AuditEntry,
  Series,
  StoredFixtureResult,
  TenantConfig,
} from '../src/types.js';
import { dynaliteEnv, startDynalite, stopDynalite } from './dynalite-harness.js';
import { medicoachVerifiedPathAndQuery } from './medicoach-mirror.js';

const DDB_PORT = 4911; // unique
const TABLE = 'SmartClubResultCorrectionTest';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';
const SECRET = 'stub-correction-secret';

const T = 'dolphins';
const devAuth = (sub: string, email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub, email, memberships })).toString('base64');
const ADMIN = devAuth('sub-admin', 'office@union.test', [
  { tenantId: T, role: 'admin', clubIds: [] },
]);
const REP = devAuth('sub-rep', 'rep@club.test', [{ tenantId: T, role: 'rep', clubIds: ['a'] }]);

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let puller: typeof import('../src/medicoach-sync/puller.js');
let contract: typeof import('../src/medicoach-sync-contract.js');
let correction: typeof import('../src/medicoach-sync/summary-correction.js');
let confirmMod: typeof import('../src/medicoach-sync/correction-confirm.js');
let cron: typeof import('../src/medicoach-sync/cron.js');
let sweepMod: typeof import('../src/medicoach-sync/correction-sweep.js');
let runMod: typeof import('../src/medicoach-sync/run.js');

/* ── stub medicoach ── */
interface Seen {
  method: string;
  url: string;
  body: string;
  signed: boolean;
}
let stub: Server;
let stubUrl = '';
let seen: Seen[] = [];
type Reply = { status: number; body: unknown };
let reply: (req: Seen) => Reply | Promise<Reply> = () => ({ status: 500, body: {} });

const lambdaMock = mockClient(LambdaClient);

const call = (method: string, path: string, body?: unknown, auth = ADMIN) =>
  app.request(path, {
    method,
    headers: { 'x-tenant': T, 'x-dev-auth': auth, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
async function json<R = Record<string, unknown>>(res: Response | Promise<Response>, status = 200) {
  const r = await res;
  const text = await r.text();
  assert.equal(r.status, status, text);
  return JSON.parse(text) as R;
}

/** YYYY-MM-DD in SAST, `days` from today. */
const sastDate = (days = 0) =>
  new Date(Date.now() + 2 * 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);

const series = (id: string, over: Partial<Series> = {}) =>
  ({
    id,
    name: `Series ${id}`,
    leagueKey: 'premier',
    startDate: sastDate(-20),
    teams: ['a', 'b'],
    participants: [
      { teamId: 'a', clubId: 'a', name: 'Alpha CC' },
      { teamId: 'b', clubId: 'b', name: 'Beta CC' },
    ],
    fixtures: [
      { id: 'f1', round: 1, date: sastDate(-1), time: '10:00', home: 'a', away: 'b' },
      { id: 'f-old', round: 1, date: sastDate(-8), time: '10:00', home: 'b', away: 'a' },
      { id: 'f-undated', round: 2, time: '10:00', home: 'a', away: 'b' },
      // A placeholder date (TBC): yesterday on paper, but not a day the game was played.
      { id: 'f-tbc', round: 3, date: sastDate(-1), dateTbc: true, home: 'b', away: 'a' },
    ],
    kind: 'series',
    approved: true,
    released: true,
    releasedAt: '2026-09-01T00:00:00.000Z',
    version: 1,
    ...over,
  }) as unknown as Series;

const R0 = '2026-12-01T10:00:00.000Z';
const stored = (seriesId: string, fixtureId: string, recordedAt: string): StoredFixtureResult => ({
  seriesId,
  fixtureId,
  ref: `smartclub:${T}:fixture:${seriesId}:${fixtureId}`,
  orderAt: recordedAt,
  homeScore: '150/4 (20)',
  awayScore: '149/9 (20)',
  summary: 'Alpha CC won by 6 wickets',
  winner: 'home',
  method: 'normal',
  noResult: false,
  resultSource: 'live',
  recordedAt,
  storedAt: recordedAt,
});

const prefill = (ref: string) => ({
  externalRef: ref,
  fixture: { date: sastDate(-1), homeName: 'Alpha CC', awayName: 'Beta CC', competitionName: null },
  window: { opensAt: '2026-12-14T22:00:00.000Z', closesAt: '2026-12-22T22:00:00.000Z', open: true },
  scoringSide: 'home',
  sides: { us: 'Alpha CC', them: 'Beta CC' },
  competitionOversPerSide: 20,
  roster: [{ id: 'p1', name: 'Sipho Ndlovu' }],
  draft: { innings: [] },
  rev: 3,
  liveRev: 17,
  origin: 'live',
  openScorerDraft: false,
  overridden: false,
  currentResult: { summary: 'Alpha CC won by 6 wickets', winner: 'home', method: 'normal' },
  validatorSha: 'abc123',
});
/** The stamp medicoach puts on the corrected result (sent without millis, on purpose). */
const R1_WIRE = '2026-12-14T09:00:00Z';
const R1 = '2026-12-14T09:00:00.000Z';
const correctedResult = (recordedAt = R1_WIRE, summary = 'Beta CC won by 2 runs') => ({
  recordedAt,
  homeScore: '148/8 (20)',
  awayScore: '150/7 (20)',
  winner: 'away',
  method: 'normal',
  summary,
});
const outcome = (over: Record<string, unknown> = {}) => ({
  data: {
    confirmed: { result: { winner: 'away' } },
    rev: 4,
    resultText: 'Beta CC won by 2 runs',
    previousResultText: 'Alpha CC won by 6 wickets',
    result: correctedResult(),
    replay: false,
    ...over,
  },
});

/** A deterministic UUID for a readable label: §9 keys are UUIDs (medicoach's z.string().uuid()). */
const K = (label: string) => {
  const h = createHash('sha1').update(label).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const draftBody = (key: string, over: Record<string, unknown> = {}) => ({
  draft: { innings: [{ total: 150 }] },
  rev: 3,
  idempotencyKey: key,
  ...over,
});

const setFeatures = async (features: Record<string, boolean>) => {
  const cfg = await repo.getTenantConfig(T);
  await repo.putTenantConfig({ ...cfg!, features } as TenantConfig);
};

/** One signed-contract page served to the REAL puller via an injected fetch. */
async function pull(fixtureId: string, recordedAt: string, summary: string) {
  const page = {
    version: 1,
    tenant: T,
    nextCursor: new Date().toISOString(),
    hasMore: false,
    fixtures: [
      {
        ref: `smartclub:${T}:fixture:s-cor:${fixtureId}`,
        syncStamp: new Date().toISOString(),
        schedule: {
          scheduledTime: `${sastDate(-1)}T10:00:00+02:00`,
          timeTbc: false,
          dateTbc: false,
          venue: null,
          postponed: false,
          cancelled: false,
          changedAt: '1970-01-01T00:00:00.000Z',
        },
        teams: { homeRef: null, awayRef: null },
        result: {
          homeScore: '148/8 (20)',
          awayScore: '150/7 (20)',
          summary,
          winner: 'away',
          method: 'normal',
          noResult: false,
          source: 'manual',
          recordedAt,
          scoringSide: 'home',
          captainRef: null,
          medicoachMatchUrl: null,
        },
        resultClearedAt: null,
      },
    ],
  };
  return puller.runMedicoachSync(T, 'manual', {
    repo,
    url: 'http://stub',
    secret: 'stub',
    fetch: (async () =>
      new Response(JSON.stringify(page), {
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch,
    onResultStored: async () => {},
    onResultCleared: async () => {},
    log: () => {},
  });
}

const resultOf = async (fixtureId: string) => {
  const all = await json<
    Array<Omit<Series, 'fixtures'> & { fixtures: Array<Record<string, unknown>> }>
  >(call('GET', '/series'));
  return all.find((s) => s.id === 's-cor')!.fixtures.find((f) => f.id === fixtureId)!.result as
    | {
        summary: string;
        confirmation: {
          confirmedBy: string;
          confirmedByLabel: string;
          note?: string;
          corrected?: { at: string };
        } | null;
        changedSinceConfirmed: boolean;
      }
    | undefined;
};

const correctionPath = (fixtureId: string, seriesId = 's-cor') =>
  `/series/${seriesId}/fixtures/${fixtureId}/result/correction`;

/** The first page of the tenant's open correction intents snapshotted before `before`. */
const listOpens = async (before: string, limit = 50) =>
  (await repo.pageCorrectionOpensBefore(T, before, limit)).rows;

/** How many `fixture-result.correct` entries the fixture-result `id` has. */
const correctEntryCount = async (id: string) =>
  (
    await json<{ items: AuditEntry[] }>(
      call('GET', `/admin/audit/entity/fixture-result/${encodeURIComponent(id)}?limit=50`),
    )
  ).items.filter((e) => e.action === 'fixture-result.correct').length;

before(async () => {
  stub = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', async () => {
      const url = req.url ?? '';
      // Verify like DEPLOYED medicoach: API Gateway hands the Lambda a decoded rawPath, so its
      // signedPathAndQuery(c.req.path, …) signs the percent-decoded path plus the raw query.
      const signed = contract.verifySignature({
        secret: SECRET,
        method: req.method ?? 'GET',
        pathAndQuery: medicoachVerifiedPathAndQuery(url),
        body: raw,
        timestampHeader: req.headers['x-sync-timestamp'] as string,
        signatureHeader: req.headers['x-sync-signature'] as string,
      }).ok;
      const s: Seen = { method: req.method ?? '', url, body: raw, signed };
      seen.push(s);
      const r = signed ? await reply(s) : { status: 401, body: { error: 'unsigned' } };
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', () => r()));
  stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  process.env.MEDICOACH_SYNC_URL = stubUrl;
  process.env.MEDICOACH_SYNC_SECRET = SECRET;
  process.env.MEDICOACH_SYNC_FUNCTION_NAME = 'smart-club-sync-fn';

  ddb = await startDynalite(DDB_PORT, TABLE);
  ({ app } = await import('../src/index.js'));
  repo = await import('../src/repo.js');
  puller = await import('../src/medicoach-sync/puller.js');
  contract = await import('../src/medicoach-sync-contract.js');
  correction = await import('../src/medicoach-sync/summary-correction.js');
  confirmMod = await import('../src/medicoach-sync/correction-confirm.js');
  cron = await import('../src/medicoach-sync/cron.js');
  sweepMod = await import('../src/medicoach-sync/correction-sweep.js');
  runMod = await import('../src/medicoach-sync/run.js');
  await repo.putTenantConfig({
    tenant: T,
    branding: { name: 'Dolphins', title: 'Dolphins', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    features: { medicoachSync: true },
  } as unknown as TenantConfig);
  await repo.putSeries(T, series('s-cor'));
  // No leagueKey: medicoach does not keep this series' results.
  await repo.putSeries(T, series('s-local', { leagueKey: undefined }));
});

after(async () => {
  lambdaMock.restore();
  await new Promise<void>((r) => stub.close(() => r()));
  await stopDynalite(ddb);
});

beforeEach(() => {
  seen = [];
  lambdaMock.reset();
  lambdaMock.on(InvokeCommand).resolves({ StatusCode: 202 });
});

/* ───────────────────────────── Window ───────────────────────────── */

describe('the correction window (SAST, fixture day → day + 8)', () => {
  test('opens at 00:00 SAST on the match day and closes at 00:00 SAST eight days later', () => {
    const w = (iso: string) => correction.correctionWindow('2026-12-05', new Date(iso));
    assert.equal(w('2026-12-04T21:59:59.999Z').open, false); // 23:59:59 SAST the day before
    assert.equal(w('2026-12-04T22:00:00.000Z').open, true); // 00:00 SAST match day
    assert.equal(w('2026-12-12T21:59:59.999Z').open, true); // day 7, 23:59:59 SAST
    assert.equal(w('2026-12-12T22:00:00.000Z').open, false); // day 8, 00:00 SAST
    assert.deepEqual(w('2026-12-06T10:00:00.000Z'), {
      opensAt: '2026-12-04T22:00:00.000Z',
      closesAt: '2026-12-12T22:00:00.000Z',
      open: true,
    });
  });

  test('an undated fixture is closed, with no instants', () => {
    assert.deepEqual(correction.correctionWindow(undefined), {
      opensAt: null,
      closesAt: null,
      open: false,
    });
    assert.equal(correction.correctionWindow('not-a-date').open, false);
  });

  test('a date still TBC is closed like an undated one, whatever the placeholder says', () => {
    const now = new Date('2026-12-06T10:00:00.000Z');
    assert.equal(correction.correctionWindow('2026-12-05', now).open, true);
    assert.deepEqual(correction.correctionWindow('2026-12-05', now, true), {
      opensAt: null,
      closesAt: null,
      open: false,
    });
  });
});

/* ───────────────────────────── Guards ───────────────────────────── */

describe('guards', () => {
  test('admin only: a club rep is refused both routes (403), medicoach is never called', async () => {
    assert.equal((await call('GET', correctionPath('f1'), undefined, REP)).status, 403);
    assert.equal(
      (await call('POST', correctionPath('f1'), draftBody(K('key-rep-0001')), REP)).status,
      403,
    );
    assert.equal(seen.length, 0);
  });

  test('the sync off is 409 medicoach_sync_off', async () => {
    await setFeatures({});
    try {
      for (const [m, b] of [
        ['GET', undefined],
        ['POST', draftBody(K('key-off-0001'))],
      ] as const) {
        const body = await json<{ code: string }>(call(m, correctionPath('f1'), b), 409);
        assert.equal(body.code, 'medicoach_sync_off');
      }
    } finally {
      await setFeatures({ medicoachSync: true });
    }
    assert.equal(seen.length, 0);
  });

  test('a fixture medicoach does not keep is 409 fixture_not_synced; unknown ids are 404', async () => {
    for (const [m, b] of [
      ['GET', undefined],
      ['POST', draftBody(K('key-map-0001'))],
    ] as const) {
      const body = await json<{ code: string }>(call(m, correctionPath('f1', 's-local'), b), 409);
      assert.equal(body.code, 'fixture_not_synced');
    }
    assert.equal((await call('GET', correctionPath('f-nope'))).status, 404);
    assert.equal((await call('GET', correctionPath('f1', 's-nope'))).status, 404);
    assert.equal(seen.length, 0);
  });

  test('no medicoach connection on this stage is 409 medicoach_not_configured', async () => {
    process.env.MEDICOACH_SYNC_SECRET = '';
    try {
      const body = await json<{ code: string }>(call('GET', correctionPath('f1')), 409);
      assert.equal(body.code, 'medicoach_not_configured');
    } finally {
      process.env.MEDICOACH_SYNC_SECRET = SECRET;
    }
  });

  test('outside the window (8 days ago, or undated) is 409 correction_window_closed before medicoach is asked', async () => {
    const old = await json<{ code: string; window: { open: boolean; closesAt: string } }>(
      call('POST', correctionPath('f-old'), draftBody(K('key-old-0001'))),
      409,
    );
    assert.equal(old.code, 'correction_window_closed');
    assert.equal(old.window.open, false);
    const undated = await json<{ code: string }>(
      call('POST', correctionPath('f-undated'), draftBody(K('key-und-0001'))),
      409,
    );
    assert.equal(undated.code, 'correction_window_closed');
    assert.equal(seen.length, 0);
    assert.equal(lambdaMock.commandCalls(InvokeCommand).length, 0);
  });

  test('a fixture whose date is TBC is closed: the submit is refused before medicoach is asked, and the prefill reads closed', async () => {
    const tbc = await json<{
      code: string;
      error: string;
      window: { opensAt: null; closesAt: null; open: boolean };
    }>(call('POST', correctionPath('f-tbc'), draftBody(K('key-tbc-0001'))), 409);
    assert.equal(tbc.code, 'correction_window_closed');
    assert.deepEqual(tbc.window, { opensAt: null, closesAt: null, open: false });
    assert.match(tbc.error, /no confirmed date/);
    assert.equal(seen.length, 0);
    // Medicoach, holding the placeholder day, would call the window open: smart club's wins.
    const ref = `smartclub:${T}:fixture:s-cor:f-tbc`;
    reply = () => ({ status: 200, body: { data: prefill(ref) } });
    const body = await json<{ window: unknown }>(call('GET', correctionPath('f-tbc')));
    assert.deepEqual(body.window, { opensAt: null, closesAt: null, open: false });
  });

  test('a malformed body is a 400 (draft, rev, idempotency key, overwrite flag)', async () => {
    for (const bad of [
      { rev: 3, idempotencyKey: K('key-bad-0001') },
      { draft: { a: 1 }, rev: -1, idempotencyKey: K('key-bad-0001') },
      { draft: { a: 1 }, rev: 3, idempotencyKey: 'short' },
      // Not a UUID (the API's old 8–128 rule would have let it through; medicoach would not).
      { draft: { a: 1 }, rev: 3, idempotencyKey: 'key-not-a-uuid-0001' },
      { draft: { a: 1 }, rev: 3, idempotencyKey: K('key-bad-0001'), overwriteScorerDraft: 'yes' },
      { draft: { a: 1 }, rev: 3, idempotencyKey: K('key-bad-0001'), liveRev: -1 },
      { draft: { a: 1 }, rev: 3, idempotencyKey: K('key-bad-0001'), liveRev: '17' },
    ])
      assert.equal(
        (await call('POST', correctionPath('f1'), bad)).status,
        400,
        JSON.stringify(bad),
      );
    assert.equal(seen.length, 0);
  });
});

/* ───────────────────────────── Prefill ───────────────────────────── */

describe('a fixture ref smart club cannot send literally', () => {
  test('is 500 fixture_ref_unsendable on the prefill and the submit; medicoach is never called', async () => {
    // A ref with a space would need percent-encoding, which deployed medicoach (verifying the
    // decoded path) could never match: refused before anything is sent.
    await repo.putSeries(
      T,
      series('s-badref', {
        fixtures: [
          {
            id: 'f1',
            round: 1,
            date: sastDate(-1),
            time: '10:00',
            home: 'a',
            away: 'b',
            syncRef: `${T}:s bad:f1`,
          },
        ],
      } as unknown as Partial<Series>),
    );
    for (const [m, b] of [
      ['GET', undefined],
      ['POST', draftBody(K('key-badref-01'))],
    ] as const) {
      const body = await json<{ code: string; error: string }>(
        call(m, correctionPath('f1', 's-badref'), b),
        500,
      );
      assert.equal(body.code, 'fixture_ref_unsendable', m);
      assert.match(body.error, /nothing was changed/);
    }
    assert.equal(seen.length, 0);
    assert.equal(lambdaMock.commandCalls(InvokeCommand).length, 0);
  });
});

describe('the prefill', () => {
  test("is medicoach's answer, asked for with a signed GET naming the tenant and the fixture ref", async () => {
    const ref = `smartclub:${T}:fixture:s-cor:f1`;
    reply = () => ({ status: 200, body: { data: prefill(ref) } });
    const body = await json(call('GET', correctionPath('f1')));
    // An older medicoach leaves out the additive §9 fields: read as no ruling, no stale lock,
    // no live book in progress.
    assert.deepEqual(body, {
      ...prefill(ref),
      override: null,
      staleLock: false,
      liveInProgress: false,
      lastBallAt: null,
      liveUnfinished: false,
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'GET');
    assert.equal(seen[0].signed, true);
    assert.equal(
      seen[0].url,
      // The ref is a literal path segment: ':' is sent (and signed) as ':'.
      `/integrations/smartclub/fixtures/${ref}/summary-correction?tenant=${T}`,
    );
  });

  test('the ruling in force and the stale lock pass through as medicoach sent them', async () => {
    const ref = `smartclub:${T}:fixture:s-cor:f1`;
    const override = {
      summary: 'Alpha CC won (awarded)',
      note: 'Beta CC fielded an ineligible player',
      at: '2026-12-14T08:00:00.000Z',
      by: 'Union Office',
    };
    reply = () => ({
      status: 200,
      body: { data: { ...prefill(ref), overridden: true, override, staleLock: true } },
    });
    const body = await json<{ override: unknown; staleLock: boolean }>(
      call('GET', correctionPath('f1')),
    );
    assert.deepEqual(body.override, override);
    assert.equal(body.staleLock, true);
  });

  test('a live book still being scored passes through (liveInProgress, lastBallAt)', async () => {
    const ref = `smartclub:${T}:fixture:s-cor:f1`;
    reply = () => ({
      status: 200,
      body: {
        data: { ...prefill(ref), liveInProgress: true, lastBallAt: '2026-12-14T09:30:00.000Z' },
      },
    });
    const body = await json<{ liveInProgress: boolean; lastBallAt: string | null }>(
      call('GET', correctionPath('f1')),
    );
    assert.equal(body.liveInProgress, true);
    assert.equal(body.lastBallAt, '2026-12-14T09:30:00.000Z');
  });

  test('an unfinished live book passes through (liveUnfinished)', async () => {
    const ref = `smartclub:${T}:fixture:s-cor:f1`;
    reply = () => ({
      status: 200,
      body: {
        data: { ...prefill(ref), liveUnfinished: true, lastBallAt: '2026-12-13T15:30:00.000Z' },
      },
    });
    const body = await json<{ liveUnfinished: boolean; liveInProgress: boolean }>(
      call('GET', correctionPath('f1')),
    );
    assert.equal(body.liveUnfinished, true);
    assert.equal(body.liveInProgress, false);
  });

  test("medicoach's 409 passes through with its code; an off-contract answer is 502", async () => {
    reply = () => ({ status: 409, body: { error: 'no medicoach team', code: 'NO_MC_TEAM' } });
    const refused = await json<{ code: string; error: string }>(
      call('GET', correctionPath('f1')),
      409,
    );
    assert.deepEqual(refused, { error: 'no medicoach team', code: 'NO_MC_TEAM' });
    reply = () => ({ status: 200, body: { data: { externalRef: 'x' } } });
    const broken = await json<{ code: string }>(call('GET', correctionPath('f1')), 502);
    assert.equal(broken.code, 'medicoach_unreachable');
  });
});

/* ───────────────────────────── Submit ───────────────────────────── */

describe('submitting a correction', () => {
  before(async () => {
    await repo.putFixtureResultIfNewer(T, stored('s-cor', 'f1', R0));
    // The office had confirmed the old result.
    await json(call('POST', '/series/s-cor/fixtures/f1/result/confirm', { recordedAt: R0 }));
  });

  test('forwards the draft with the admin as the actor, answers { ok, corrected, syncQueued } and queues ONE async sync run', async () => {
    reply = () => ({ status: 200, body: outcome() });
    const body = await json<{
      ok: boolean;
      corrected: { resultText: string; rev: number };
      syncQueued: boolean;
    }>(
      call(
        'POST',
        correctionPath('f1'),
        draftBody(K('key-main-0001'), { overwriteScorerDraft: true }),
      ),
    );
    assert.equal(body.ok, true);
    assert.equal(body.syncQueued, true);
    assert.equal(body.corrected.resultText, 'Beta CC won by 2 runs');
    assert.equal(body.corrected.rev, 4);

    assert.equal(seen.length, 1);
    const ref = `smartclub:${T}:fixture:s-cor:f1`;
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].signed, true);
    assert.equal(seen[0].url, `/integrations/smartclub/fixtures/${ref}/summary-correction`);
    assert.deepEqual(JSON.parse(seen[0].body), {
      tenant: T,
      rev: 3,
      idempotencyKey: K('key-main-0001'),
      overwriteScorerDraft: true,
      draft: { innings: [{ total: 150 }] },
      actor: { name: 'office@union.test', email: 'office@union.test' },
    });

    const invokes = lambdaMock.commandCalls(InvokeCommand);
    assert.equal(invokes.length, 1);
    const input = invokes[0].args[0].input;
    assert.equal(input.FunctionName, 'smart-club-sync-fn');
    assert.equal(input.InvocationType, 'Event');
    assert.deepEqual(JSON.parse(new TextDecoder().decode(input.Payload as Uint8Array)), {
      tenant: T,
      reason: 'result-correction',
    });
    // Nothing was pulled inside the request: the result is still the old one.
    assert.equal((await resultOf('f1'))!.summary, 'Alpha CC won by 6 wickets');
  });

  test('is audited as fixture-result.correct: scores, winner, method and result line before → after', async () => {
    const page = await json<{ items: AuditEntry[] }>(
      call('GET', `/admin/audit/entity/fixture-result/${encodeURIComponent('s-cor#f1')}?limit=50`),
    );
    const entry = page.items.find((e) => e.action === 'fixture-result.correct');
    assert.ok(entry, JSON.stringify(page.items.map((e) => e.action)));
    const { detail } = await json<{ detail: AuditDetail | null }>(
      call('GET', `/admin/audit/entry/${encodeURIComponent(entry.at)}/${entry.id}`),
    );
    const head = entry.targets.find((t) => t.type === 'fixture-result' && t.id === 's-cor#f1')!;
    assert.equal(head.op, 'correct');
    assert.equal(head.label, 'Alpha CC v Beta CC');
    const target = detail!.targets.find((t) => t.type === 'fixture-result' && t.id === 's-cor#f1')!;
    const byField = new Map(target.changes.map((c: AuditChange) => [c.field, c]));
    assert.deepEqual(byField.get('summary'), {
      field: 'summary',
      from: 'Alpha CC won by 6 wickets',
      to: 'Beta CC won by 2 runs',
    });
    assert.deepEqual(byField.get('homeScore'), {
      field: 'homeScore',
      from: '150/4 (20)',
      to: '148/8 (20)',
    });
    assert.deepEqual(byField.get('awayScore'), {
      field: 'awayScore',
      from: '149/9 (20)',
      to: '150/7 (20)',
    });
    assert.deepEqual(byField.get('winner'), { field: 'winner', from: 'home', to: 'away' });
    // Unchanged fields are not listed.
    assert.equal(byField.get('method'), undefined);
  });

  test("a DIFFERENT result landing first (a scorer's save) is NOT confirmed for the admin", async () => {
    // Older than the corrected stamp, so the corrected result can still land after it.
    await pull('f1', '2026-12-14T08:30:00.000Z', 'Alpha CC won by 5 wickets');
    const r = (await resultOf('f1'))!;
    assert.equal(r.summary, 'Alpha CC won by 5 wickets');
    assert.equal(r.confirmation, null);
    assert.equal(r.changedSinceConfirmed, true);
    const pending = await repo.getPendingCorrection(T, 's-cor', 'f1');
    assert.equal(pending?.expectedRecordedAt, R1);
    assert.equal(pending?.appliedAt, undefined);
  });

  test("the corrected result (exactly medicoach's stamp) is confirmed for the admin when the sync lands it", async () => {
    await pull('f1', R1, 'Beta CC won by 2 runs');
    let r = (await resultOf('f1'))!;
    assert.equal(r.summary, 'Beta CC won by 2 runs');
    // Confirmed by the admin's opaque id, never their email (ADR 0027).
    assert.equal(r.confirmation?.confirmedBy, 'sub-admin');
    assert.equal(r.confirmation?.note, confirmMod.CORRECTION_CONFIRM_NOTE);
    // GET /series says it was a correction, timed when the correction was made (the card
    // reads "Corrected by …").
    const pendingRow = await repo.getPendingCorrection(T, 's-cor', 'f1');
    assert.ok(pendingRow?.correctedAt);
    assert.deepEqual(r.confirmation?.corrected, { at: pendingRow.correctedAt });
    assert.equal(r.changedSinceConfirmed, false);
    // A later result from medicoach (somebody else's change) reads as changed again.
    await pull('f1', '2026-12-14T11:00:00.000Z', 'Beta CC won by 3 runs');
    r = (await resultOf('f1'))!;
    assert.equal(r.confirmation, null);
    assert.equal(r.changedSinceConfirmed, true);
  });

  test('a retry with the same key (medicoach: replay) is a 200, arms nothing new and records no second diff', async () => {
    const pendingBefore = await repo.getPendingCorrection(T, 's-cor', 'f1');
    reply = () => ({ status: 200, body: outcome({ replay: true }) });
    const body = await json<{ ok: boolean; corrected: { replay: boolean } }>(
      call('POST', correctionPath('f1'), draftBody(K('key-main-0001'))),
    );
    assert.equal(body.ok, true);
    assert.equal(body.corrected.replay, true);
    // No newer card: medicoach leaves currentRev out, read as null.
    assert.equal((body.corrected as { currentRev?: unknown }).currentRev, null);
    assert.deepEqual(await repo.getPendingCorrection(T, 's-cor', 'f1'), pendingBefore);
    // Still flagged: the retry did not confirm the later, unrelated result.
    assert.equal((await resultOf('f1'))!.changedSinceConfirmed, true);
    const page = await json<{ items: AuditEntry[] }>(
      call('GET', `/admin/audit/entity/fixture-result/${encodeURIComponent('s-cor#f1')}?limit=50`),
    );
    // The first attempt audited it (auditedAt is set): the retry writes no entry at all.
    assert.ok(pendingBefore?.auditedAt);
    const corrects = page.items.filter((e) => e.action === 'fixture-result.correct');
    assert.equal(corrects.length, 1);
    const { detail } = await json<{ detail: AuditDetail | null }>(
      call('GET', `/admin/audit/entry/${encodeURIComponent(corrects[0].at)}/${corrects[0].id}`),
    );
    assert.equal(corrects[0].targets.find((t) => t.id === 's-cor#f1')?.op, 'correct');
    assert.ok((detail?.targets.find((t) => t.id === 's-cor#f1')?.changes ?? []).length > 0);
  });

  test('a corrected result the cron stored while medicoach answered is confirmed at once', async () => {
    const R2 = '2026-12-14T12:00:00.000Z';
    reply = async () => {
      await repo.putFixtureResultIfNewer(T, {
        ...stored('s-cor', 'f1', R2),
        summary: 'Alpha CC won by 1 wicket',
      });
      return {
        status: 200,
        body: outcome({
          resultText: 'Alpha CC won by 1 wicket',
          result: correctedResult(R2, 'Alpha CC won by 1 wicket'),
        }),
      };
    };
    await json(call('POST', correctionPath('f1'), draftBody(K('key-race-0001'))));
    const r = (await resultOf('f1'))!;
    assert.equal(r.summary, 'Alpha CC won by 1 wicket');
    assert.equal(r.confirmation?.confirmedBy, 'sub-admin');
    assert.equal(r.changedSinceConfirmed, false);
  });

  test('a cron-stored result that is NOT the stamped one is not confirmed at once', async () => {
    const R3 = '2026-12-14T13:00:00.000Z';
    reply = async () => {
      await repo.putFixtureResultIfNewer(T, {
        ...stored('s-cor', 'f1', R3),
        summary: 'Scorer says Alpha CC won by 9 runs',
      });
      return {
        status: 200,
        body: outcome({ result: correctedResult('2026-12-14T13:30:00Z') }),
      };
    };
    await json(call('POST', correctionPath('f1'), draftBody(K('key-race-0002'))));
    const r = (await resultOf('f1'))!;
    assert.equal(r.summary, 'Scorer says Alpha CC won by 9 runs');
    assert.equal(r.confirmation, null);
    assert.equal(r.changedSinceConfirmed, true);
  });

  test('result: null (medicoach would report no result) arms nothing', async () => {
    const pendingBefore = await repo.getPendingCorrection(T, 's-cor', 'f1');
    reply = () => ({ status: 200, body: outcome({ result: null }) });
    const body = await json<{ ok: boolean }>(
      call('POST', correctionPath('f1'), draftBody(K('key-null-0001'))),
    );
    assert.equal(body.ok, true);
    assert.deepEqual(await repo.getPendingCorrection(T, 's-cor', 'f1'), pendingBefore);
  });

  test('without a sync function (local dev) nothing is queued: syncQueued false', async () => {
    process.env.MEDICOACH_SYNC_FUNCTION_NAME = '';
    try {
      reply = () => ({ status: 200, body: outcome() });
      const body = await json<{ syncQueued: boolean }>(
        call('POST', correctionPath('f1'), draftBody(K('key-nofn-0001'))),
      );
      assert.equal(body.syncQueued, false);
      assert.equal(lambdaMock.commandCalls(InvokeCommand).length, 0);
    } finally {
      process.env.MEDICOACH_SYNC_FUNCTION_NAME = 'smart-club-sync-fn';
    }
  });

  test('a failed invoke still answers 200 (the cron brings the result): syncQueued false', async () => {
    lambdaMock.on(InvokeCommand).rejects(new Error('throttled'));
    reply = () => ({ status: 200, body: outcome() });
    const body = await json<{ ok: boolean; syncQueued: boolean }>(
      call('POST', correctionPath('f1'), draftBody(K('key-thr-0001'))),
    );
    assert.equal(body.ok, true);
    assert.equal(body.syncQueued, false);
  });
});

describe('medicoach refusals pass through', () => {
  const cases: Array<[string, number, Record<string, unknown>]> = [
    ['CRICKET_SUMMARY_UNBALANCED', 422, { reconcile: { innings: [{ diff: 4 }] } }],
    ['CRICKET_SUMMARY_INVALID', 422, { problems: ['Innings 1: total missing'] }],
    ['SCORER_DRAFT_OPEN', 409, {}],
    ['CRICKET_SUMMARY_REV_CONFLICT', 409, { reason: 'balls-scored', rev: 5, liveRev: 21 }],
    ['LIVE_BOOK_IN_PROGRESS', 409, { lastBallAt: '2026-12-14T09:30:00.000Z' }],
    ['LIVE_BOOK_UNFINISHED', 409, { lastBallAt: '2026-12-13T15:30:00.000Z' }],
    ['PLAYOFF_NO_SUPER_OVER', 409, {}],
    ['FIXTURE_RESULT_OVERRIDDEN', 409, {}],
    ['FIXTURE_SCORED_BY_OTHER_TEAM', 409, {}],
    ['CRICKET_SCORING_MODE_CONFLICT', 409, {}],
    ['CANNOT_LINK_SHADOW_MATCH', 409, {}],
    // §9: a coded 5xx is a refusal (retry with the same key), not "unreachable".
    ['CRICKET_SUMMARY_SHEET_CHECK_FAILED', 503, {}],
    ['CORRECTION_WINDOW_CLOSED', 409, { window: { opensAt: null, closesAt: null, open: false } }],
    ['IDEMPOTENCY_KEY_REUSED', 409, {}],
    ['FIXTURE_NOT_FOUND', 404, {}],
    ['BAD_REQUEST', 400, { issues: [{ path: ['draft'] }] }],
  ];
  for (const [code, status, extra] of cases)
    test(`${status} ${code}: same status, code and extras; nothing armed, no sync queued`, async () => {
      const pendingBefore = await repo.getPendingCorrection(T, 's-cor', 'f1');
      const entriesBefore = await correctEntryCount('s-cor#f1');
      reply = () => ({ status, body: { error: `medicoach says ${code}`, code, ...extra } });
      const body = await json<Record<string, unknown>>(
        call('POST', correctionPath('f1'), draftBody(K(`key-${code.toLowerCase().slice(0, 20)}`))),
        status,
      );
      assert.deepEqual(body, { error: `medicoach says ${code}`, code, ...extra });
      assert.equal(lambdaMock.commandCalls(InvokeCommand).length, 0);
      assert.deepEqual(await repo.getPendingCorrection(T, 's-cor', 'f1'), pendingBefore);
      assert.equal(await correctEntryCount('s-cor#f1'), entriesBefore, 'no audit entry');
    });

  test("liveRev (the prefill's live-book revision) is forwarded as sent, null included", async () => {
    for (const liveRev of [17, null]) {
      seen.length = 0;
      reply = () => ({
        status: 409,
        body: { error: 'balls since', code: 'CRICKET_SUMMARY_REV_CONFLICT', rev: 3, liveRev: 18 },
      });
      await json(
        call('POST', correctionPath('f1'), draftBody(K(`key-liverev-${liveRev}`), { liveRev })),
        409,
      );
      assert.equal(seen.length, 1);
      assert.deepEqual(JSON.parse(seen[0].body).liveRev, liveRev);
    }
    // Left out by the client: left out on the wire.
    seen.length = 0;
    reply = () => ({ status: 409, body: { error: 'x', code: 'SCORER_DRAFT_OPEN' } });
    await json(call('POST', correctionPath('f1'), draftBody(K('key-liverev-none'))), 409);
    assert.equal('liveRev' in JSON.parse(seen[0].body), false);
  });

  test('replaceUnfinishedLiveBook (the admin ticked "Replace the unfinished live book") is forwarded as sent', async () => {
    reply = () => ({ status: 409, body: { error: 'x', code: 'SCORER_DRAFT_OPEN' } });
    for (const flag of [true, false]) {
      seen.length = 0;
      await json(
        call(
          'POST',
          correctionPath('f1'),
          draftBody(K(`key-unfinished-${flag}`), { replaceUnfinishedLiveBook: flag }),
        ),
        409,
      );
      assert.equal(JSON.parse(seen[0].body).replaceUnfinishedLiveBook, flag);
    }
    // Left out by the client: left out on the wire.
    seen.length = 0;
    await json(call('POST', correctionPath('f1'), draftBody(K('key-unfinished-none'))), 409);
    assert.equal('replaceUnfinishedLiveBook' in JSON.parse(seen[0].body), false);
    // Not a boolean: a 400, medicoach never asked.
    seen.length = 0;
    await json(
      call(
        'POST',
        correctionPath('f1'),
        draftBody(K('key-unfinished-bad'), { replaceUnfinishedLiveBook: 'yes' }),
      ),
      400,
    );
    assert.equal(seen.length, 0);
  });

  test('a medicoach 5xx WITHOUT a code, or an unreachable medicoach, is 502 medicoach_unreachable', async () => {
    const entriesBefore = await correctEntryCount('s-cor#f1');
    reply = () => ({ status: 503, body: { error: 'down' } });
    const down = await json<{ code: string }>(
      call('POST', correctionPath('f1'), draftBody(K('key-5xx-0001'))),
      502,
    );
    assert.equal(down.code, 'medicoach_unreachable');
    process.env.MEDICOACH_SYNC_URL = 'http://127.0.0.1:1';
    try {
      const gone = await json<{ code: string }>(
        call('POST', correctionPath('f1'), draftBody(K('key-net-0001'))),
        502,
      );
      assert.equal(gone.code, 'medicoach_unreachable');
    } finally {
      process.env.MEDICOACH_SYNC_URL = stubUrl;
    }
    assert.equal(lambdaMock.commandCalls(InvokeCommand).length, 0);
    // Nothing is known to have changed: the 502s write no audit entry either.
    assert.equal(await correctEntryCount('s-cor#f1'), entriesBefore);
  });
});

describe("medicoach refuses smart club's signature (a wrong shared secret)", () => {
  for (const status of [401, 403])
    test(`${status} → 502 medicoach_auth_failed on the prefill and the submit; nothing written`, async () => {
      const entriesBefore = await correctEntryCount('s-cor#f1');
      const pendingBefore = await repo.getPendingCorrection(T, 's-cor', 'f1');
      reply = () => ({ status, body: { error: 'bad signature', code: 'UNAUTHORIZED' } });
      for (const [m, b] of [
        ['GET', undefined],
        ['POST', draftBody(K(`key-auth-${status}`))],
      ] as const) {
        const body = await json<{ code: string; error: string }>(
          call(m, correctionPath('f1'), b),
          502,
        );
        assert.equal(body.code, 'medicoach_auth_failed', m);
        assert.match(body.error, /nothing was changed/);
      }
      assert.equal(lambdaMock.commandCalls(InvokeCommand).length, 0);
      assert.deepEqual(await repo.getPendingCorrection(T, 's-cor', 'f1'), pendingBefore);
      assert.equal(await correctEntryCount('s-cor#f1'), entriesBefore);
    });
});

describe("the actor: the admin's name, not their email", () => {
  const ADMIN2 = devAuth('sub-admin-2', 'second@union.test', [
    { tenantId: T, role: 'admin', clubIds: [] },
  ]);
  before(async () => {
    await repo.putSeries(T, series('s-actor'));
    await repo.putUser({
      sub: 'sub-admin',
      email: 'office@union.test',
      memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
      onboardingSeen: {},
    } as Parameters<typeof repo.putUser>[0]);
  });
  const actorSent = () => JSON.parse(seen[seen.length - 1].body).actor;

  test('the name is forwarded as actor.name (normalised) and kept as the profile displayName, shown by /me', async () => {
    reply = () => ({ status: 200, body: outcome() });
    await json(
      call(
        'POST',
        correctionPath('f1', 's-actor'),
        draftBody(K('key-actor-0001'), { actorName: '  Thandi\u0007   Mokoena \n' }),
      ),
    );
    assert.deepEqual(actorSent(), { name: 'Thandi Mokoena', email: 'office@union.test' });
    assert.equal((await repo.getUser('sub-admin'))?.displayName, 'Thandi Mokoena');
    // The audit entry's actor carries the name beside the email (the Activity view's
    // "Name (email)").
    const page = await json<{ items: AuditEntry[] }>(
      call(
        'GET',
        `/admin/audit/entity/fixture-result/${encodeURIComponent('s-actor#f1')}?limit=50`,
      ),
    );
    const entry = page.items.find((e) => e.action === 'fixture-result.correct');
    assert.equal(entry?.actor.name, 'Thandi Mokoena');
    assert.equal(entry?.actor.email, 'office@union.test');
    const me = await json<{ displayName?: string }>(call('GET', '/me'));
    assert.equal(me.displayName, 'Thandi Mokoena');
  });

  test('a long name is capped at 80 characters; a changed name replaces the saved one', async () => {
    reply = () => ({ status: 200, body: outcome() });
    const long = 'N'.repeat(100);
    await json(
      call(
        'POST',
        correctionPath('f1', 's-actor'),
        draftBody(K('key-actor-0002'), { actorName: long }),
      ),
    );
    assert.equal(actorSent().name, 'N'.repeat(80));
    assert.equal((await repo.getUser('sub-admin'))?.displayName, 'N'.repeat(80));
  });

  test('a refused correction does not save the name', async () => {
    reply = () => ({ status: 409, body: { error: 'draft open', code: 'SCORER_DRAFT_OPEN' } });
    await json(
      call(
        'POST',
        correctionPath('f1', 's-actor'),
        draftBody(K('key-actor-0003'), { actorName: 'Someone Else' }),
      ),
      409,
    );
    assert.equal((await repo.getUser('sub-admin'))?.displayName, 'N'.repeat(80));
  });

  test('no name (or a blank one) falls back to the email and saves nothing', async () => {
    reply = () => ({ status: 200, body: outcome() });
    await json(
      call(
        'POST',
        correctionPath('f1', 's-actor'),
        draftBody(K('key-actor-0004'), { actorName: ' \t ' }),
        ADMIN2,
      ),
    );
    assert.deepEqual(actorSent(), { name: 'second@union.test', email: 'second@union.test' });
    assert.equal(await repo.getUser('sub-admin-2'), null);
  });

  test('outside the offline stack a missing profile (offboarded) is never created: the name is skipped', async () => {
    const { rememberDisplayName } = await import('../src/index.js');
    const was = process.env.LOCAL_AUTH;
    // The route needs LOCAL_AUTH for its dev-auth token, so the save is driven directly, as a
    // deployed stage (no LOCAL_AUTH) runs it.
    delete process.env.LOCAL_AUTH;
    try {
      await rememberDisplayName('sub-offboarded', 'gone@union.test', 'Gone Admin');
    } finally {
      process.env.LOCAL_AUTH = was;
    }
    assert.equal(await repo.getUser('sub-offboarded'), null);
    // An existing profile is still updated there.
    delete process.env.LOCAL_AUTH;
    try {
      await rememberDisplayName('sub-admin', 'office@union.test', 'Prod Mode Name');
    } finally {
      process.env.LOCAL_AUTH = was;
    }
    assert.equal((await repo.getUser('sub-admin'))?.displayName, 'Prod Mode Name');
  });

  test('on the offline stack (LOCAL_AUTH=1) an admin with no profile yet (a dev-auth identity) gets one holding the name, with no memberships; /me prefills it next time', async () => {
    assert.equal(process.env.LOCAL_AUTH, '1');
    reply = () => ({ status: 200, body: outcome() });
    assert.equal(await repo.getUser('sub-admin-2'), null);
    await json(
      call(
        'POST',
        correctionPath('f1', 's-actor'),
        draftBody(K('key-actor-0005'), { actorName: 'Second Admin' }),
        ADMIN2,
      ),
    );
    assert.equal(actorSent().name, 'Second Admin');
    const created = await repo.getUser('sub-admin-2');
    assert.equal(created?.displayName, 'Second Admin');
    assert.equal(created?.email, 'second@union.test');
    // Access comes from invites and the token, never from this write.
    assert.deepEqual(created?.memberships, []);
    const me = await json<{ displayName?: string }>(call('GET', '/me', undefined, ADMIN2));
    assert.equal(me.displayName, 'Second Admin');
    // The next name replaces it in place.
    await json(
      call(
        'POST',
        correctionPath('f1', 's-actor'),
        draftBody(K('key-actor-0007'), { actorName: 'Second A. Admin' }),
        ADMIN2,
      ),
    );
    assert.equal((await repo.getUser('sub-admin-2'))?.displayName, 'Second A. Admin');
  });

  test("saving the name never touches an existing profile's memberships", async () => {
    const before = await repo.getUser('sub-admin');
    reply = () => ({ status: 200, body: outcome() });
    await json(
      call(
        'POST',
        correctionPath('f1', 's-actor'),
        draftBody(K('key-actor-0008'), { actorName: 'Thandi Mokoena' }),
      ),
    );
    const after = await repo.getUser('sub-admin');
    assert.equal(after?.displayName, 'Thandi Mokoena');
    assert.deepEqual(after?.memberships, before?.memberships);
    assert.ok((after?.memberships ?? []).length > 0);
  });

  test('a profile created meanwhile is never replaced: setUserDisplayName only creates a MISSING one', async () => {
    await repo.putUser({
      sub: 'sub-race',
      email: 'race@union.test',
      memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
      onboardingSeen: { fixtures: true },
    } as Parameters<typeof repo.putUser>[0]);
    assert.equal(
      await repo.setUserDisplayName('sub-race', 'Race Admin', { email: 'other@x.test' }),
      true,
    );
    const u = await repo.getUser('sub-race');
    assert.equal(u?.displayName, 'Race Admin');
    assert.equal(u?.email, 'race@union.test');
    assert.equal(u?.memberships.length, 1);
    assert.deepEqual(u?.onboardingSeen, { fixtures: true });
    // Without `createAs` a missing profile stays missing.
    assert.equal(await repo.setUserDisplayName('sub-none', 'Nobody'), false);
    assert.equal(await repo.getUser('sub-none'), null);
  });

  test('a token with no email is a 400: nothing is snapshotted and medicoach is never asked', async () => {
    seen = [];
    const NO_EMAIL = devAuth('sub-no-email', '', [{ tenantId: T, role: 'admin', clubIds: [] }]);
    const refused = await json<{ error: string }>(
      call('POST', correctionPath('f1', 's-actor'), draftBody(K('key-noemail-01')), NO_EMAIL),
      400,
    );
    assert.match(refused.error, /no email address/);
    assert.equal(seen.length, 0);
    assert.equal(await repo.getCorrectionIntent(T, 's-actor', 'f1', K('key-noemail-01')), null);
  });

  test('a name that poses as an identity (an email, brackets, a link) is a 400: not sent, not saved', async () => {
    const before = (await repo.getUser('sub-admin'))?.displayName;
    for (const [i, name] of [
      'ceo@club.org',
      'Thandi (ceo@club.org)',
      'https://evil.example',
    ].entries()) {
      seen = [];
      const refused = await json<{ code: string; error: string }>(
        call(
          'POST',
          correctionPath('f1', 's-actor'),
          draftBody(K(`key-badname-0${i}`), { actorName: name }),
        ),
        400,
      );
      assert.equal(refused.code, 'invalid_actor_name', name);
      assert.match(refused.error, /can't contain @/);
      assert.equal(seen.length, 0, 'medicoach never asked');
    }
    assert.equal((await repo.getUser('sub-admin'))?.displayName, before);
  });

  test('a non-text actorName is a 400 and medicoach is never asked', async () => {
    seen = [];
    await json(
      call(
        'POST',
        correctionPath('f1', 's-actor'),
        draftBody(K('key-actor-0006'), { actorName: 7 }),
      ),
      400,
    );
    assert.equal(seen.length, 0);
  });
});

describe('the narrow result read the Results tab polls', () => {
  before(async () => {
    await repo.putSeries(T, series('s-poll'));
  });

  test('null until a result is stored, then { recordedAt, summary } only; a cleared result is null again', async () => {
    const path = '/series/s-poll/fixtures/f1/result';
    assert.equal(await json(call('GET', path)), null);
    await repo.putFixtureResultIfNewer(T, stored('s-poll', 'f1', R1));
    assert.deepEqual(await json(call('GET', path)), {
      recordedAt: R1,
      summary: 'Alpha CC won by 6 wickets',
    });
    await repo.putFixtureResultIfNewer(T, {
      ...stored('s-poll', 'f1', '2026-12-14T10:00:00.000Z'),
      cleared: true,
    } as StoredFixtureResult);
    assert.equal(await json(call('GET', path)), null);
  });

  test('admins only: a club rep is refused (403)', async () => {
    await json(call('GET', '/series/s-poll/fixtures/f1/result', undefined, REP), 403);
  });
});

describe("another tenant's series and fixtures", () => {
  const OTHER = 'sharksunion';
  const at = (tenant: string, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { 'x-tenant': tenant, 'x-dev-auth': ADMIN, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  before(async () => {
    await repo.putTenantConfig({
      tenant: OTHER,
      branding: { name: 'Sharks', title: 'Sharks', logoUrl: '', colors: {}, copy: {} },
      submissionDeadline: '2026-12-01',
      knownClubs: [],
      features: { medicoachSync: true },
    } as unknown as TenantConfig);
    await repo.putSeries(OTHER, series('s-sharks'));
    await repo.putFixtureResultIfNewer(OTHER, {
      ...stored('s-sharks', 'f1', R1),
      summary: 'Sharks secret result',
    });
  });

  test('an admin of this union naming the other union (x-tenant) is refused: 403, medicoach never asked', async () => {
    reply = () => ({ status: 200, body: outcome() });
    for (const [m, p, b] of [
      ['GET', correctionPath('f1', 's-sharks'), undefined],
      ['POST', correctionPath('f1', 's-sharks'), draftBody(K('key-xt-0001'))],
      ['GET', '/series/s-sharks/fixtures/f1/result', undefined],
    ] as const)
      await json(at(OTHER, m, p, b), 403);
    assert.equal(seen.length, 0);
    assert.equal(await repo.getPendingCorrection(OTHER, 's-sharks', 'f1'), null);
  });

  test("the other union's ids under this union: 404 on the correction routes, no result on the read", async () => {
    reply = () => ({ status: 200, body: outcome() });
    await json(at(T, 'GET', correctionPath('f1', 's-sharks')), 404);
    await json(at(T, 'POST', correctionPath('f1', 's-sharks'), draftBody(K('key-xt-0002'))), 404);
    // Scoped to this union's partition: the other union's stored result is never read.
    assert.equal(await json(at(T, 'GET', '/series/s-sharks/fixtures/f1/result')), null);
    assert.equal(seen.length, 0);
  });
});

/* ───────────────────────────── Pending confirmation rules ───────────────────────────── */

describe('partial failures and delayed retries', () => {
  before(async () => {
    await repo.putSeries(T, series('s-pf'));
    await repo.putSeries(T, series('s-stale'));
  });

  /**
   * The correction entries for a fixture, each with its diff. Only an applied correction is an
   * entry (the handler records it once); replays, retries and refusals write none.
   */
  const corrections = async (id: string) => {
    const page = await json<{ items: AuditEntry[] }>(
      call('GET', `/admin/audit/entity/fixture-result/${encodeURIComponent(id)}?limit=50`),
    );
    const out: AuditChange[][] = [];
    for (const e of page.items.filter((x) => x.action === 'fixture-result.correct')) {
      const { detail } = await json<{ detail: AuditDetail | null }>(
        call('GET', `/admin/audit/entry/${encodeURIComponent(e.at)}/${e.id}`),
      );
      out.push(detail?.targets.find((t) => t.id === id)?.changes ?? []);
    }
    return out;
  };
  const withDiff = (entries: AuditChange[][]) => entries.filter((c) => c.length > 0);

  /** Run `fn` with the first RESULTCONF# write for `seriesId` failing (once). */
  async function withConfirmationFailingOnce<T>(seriesId: string, fn: () => Promise<T>) {
    const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
    const proto = DynamoDBDocumentClient.prototype as unknown as {
      send: (cmd: unknown, ...rest: unknown[]) => Promise<unknown>;
    };
    const original = proto.send;
    let failed = 0;
    proto.send = function (this: unknown, cmd: unknown, ...rest: unknown[]) {
      const c = cmd as { input: { Item?: { sk?: string } }; constructor: { name: string } };
      if (
        failed === 0 &&
        c.constructor.name === 'PutCommand' &&
        c.input.Item?.sk?.startsWith(`RESULTCONF#${seriesId}#`)
      ) {
        failed++;
        return Promise.reject(new Error('ProvisionedThroughputExceededException'));
      }
      return original.call(this, cmd, ...rest);
    };
    try {
      return await fn();
    } finally {
      proto.send = original;
      assert.equal(failed, 1, 'the confirmation write was never attempted');
    }
  }

  test('a confirmation write that throws is finished by the retry: confirmed and audited exactly once', async () => {
    reply = async () => {
      // The cron stores the corrected result while medicoach answers.
      await repo.putFixtureResultIfNewer(T, {
        ...stored('s-pf', 'f1', R1),
        summary: 'Beta CC won by 2 runs',
      });
      return { status: 200, body: outcome() };
    };
    const first = await withConfirmationFailingOnce('s-pf', async () =>
      call('POST', correctionPath('f1', 's-pf'), draftBody(K('key-pf-0001'))),
    );
    assert.equal(first.status, 500, await first.text());
    let pending = await repo.getPendingCorrection(T, 's-pf', 'f1');
    assert.equal(pending?.idempotencyKey, K('key-pf-0001'));
    assert.equal(pending?.appliedAt, undefined, 'not marked applied without a confirmation');
    assert.ok(pending?.auditedAt);
    assert.equal(await repo.getResultConfirmation(T, 's-pf', 'f1'), null);

    // The client retries with the same key; medicoach answers it as a replay.
    reply = () => ({ status: 200, body: outcome({ replay: true }) });
    await json(call('POST', correctionPath('f1', 's-pf'), draftBody(K('key-pf-0001'))));
    const conf = await repo.getResultConfirmation(T, 's-pf', 'f1');
    assert.equal(conf?.confirmedBy, 'sub-admin');
    assert.equal(conf?.note, confirmMod.CORRECTION_CONFIRM_NOTE);
    pending = await repo.getPendingCorrection(T, 's-pf', 'f1');
    assert.ok(pending?.appliedAt);

    // Two requests, ONE entry, with the diff (recorded by the attempt that failed later on).
    const entries = await corrections('s-pf#f1');
    assert.equal(entries.length, 1);
    assert.ok(entries[0].some((c) => c.field === 'summary'));
  });

  test("a delayed retry of an older key never replaces the newer correction's pending row", async () => {
    const K1_STAMP = '2026-12-14T10:00:00Z';
    const K2_STAMP = '2026-12-14T11:00:00Z';
    reply = () => ({
      status: 200,
      body: outcome({ result: correctedResult(K1_STAMP, 'K1') }),
    });
    await json(call('POST', correctionPath('f1', 's-stale'), draftBody(K('key-stale-k1'))));
    reply = () => ({
      status: 200,
      body: outcome({ result: correctedResult(K2_STAMP, 'K2') }),
    });
    await json(call('POST', correctionPath('f1', 's-stale'), draftBody(K('key-stale-k2'))));
    const k2Row = await repo.getPendingCorrection(T, 's-stale', 'f1');
    assert.equal(k2Row?.idempotencyKey, K('key-stale-k2'));

    // K1's retry arrives late: medicoach replays K1's (older) answer.
    reply = () => ({
      status: 200,
      body: outcome({ replay: true, result: correctedResult(K1_STAMP, 'K1') }),
    });
    await json(call('POST', correctionPath('f1', 's-stale'), draftBody(K('key-stale-k1'))));
    assert.deepEqual(await repo.getPendingCorrection(T, 's-stale', 'f1'), k2Row);
    assert.equal(k2Row?.expectedRecordedAt, '2026-12-14T11:00:00.000Z');
    // K1 and K2 each recorded their diff once; the late replay writes no entry.
    const entries = await corrections('s-stale#f1');
    assert.equal(entries.length, 2);
    assert.equal(withDiff(entries).length, 2);
  });

  test('back to back before a sync: the second correction\'s "before" is the first correction\'s result, not the stale one held', async () => {
    await repo.putSeries(T, series('s-b2b'));
    await repo.putFixtureResultIfNewer(T, stored('s-b2b', 'f1', R0));
    // 1st correction: Beta CC won by 2 runs (not synced back yet).
    reply = () => ({ status: 200, body: outcome() });
    await json(call('POST', correctionPath('f1', 's-b2b'), draftBody(K('key-b2b-0001'))));
    const pending = await repo.getPendingCorrection(T, 's-b2b', 'f1');
    assert.equal(pending?.appliedAt, undefined);
    // The pending row keeps the corrected result it is waiting for.
    assert.deepEqual(pending?.result, {
      homeScore: '148/8 (20)',
      awayScore: '150/7 (20)',
      winner: 'away',
      method: 'normal',
      summary: 'Beta CC won by 2 runs',
    });
    // 2nd correction straight after, before any sync: Beta CC won by 3 wickets.
    reply = () => ({
      status: 200,
      body: outcome({
        resultText: 'Beta CC won by 3 wickets',
        previousResultText: null,
        result: {
          recordedAt: '2026-12-14T09:30:00Z',
          homeScore: '148/8 (20)',
          awayScore: '149/7 (19.2)',
          winner: 'away',
          method: 'normal',
          summary: 'Beta CC won by 3 wickets',
        },
      }),
    });
    await json(call('POST', correctionPath('f1', 's-b2b'), draftBody(K('key-b2b-0002'))));
    const snap = await repo.getCorrectionIntent(T, 's-b2b', 'f1', K('key-b2b-0002'));
    assert.deepEqual(snap?.before, {
      homeScore: '148/8 (20)',
      awayScore: '150/7 (20)',
      winner: 'away',
      method: 'normal',
      summary: 'Beta CC won by 2 runs',
      recordedAt: R1,
    });
    const entries = await corrections('s-b2b#f1');
    assert.equal(entries.length, 2);
    const second = entries.find((c) =>
      c.some((x) => x.field === 'summary' && x.to === 'Beta CC won by 3 wickets'),
    )!;
    const byField = new Map(second.map((c) => [c.field, c]));
    // One consistent "before": the first correction's line AND its scores.
    assert.deepEqual(byField.get('summary'), {
      field: 'summary',
      from: 'Beta CC won by 2 runs',
      to: 'Beta CC won by 3 wickets',
    });
    assert.deepEqual(byField.get('awayScore'), {
      field: 'awayScore',
      from: '150/7 (20)',
      to: '149/7 (19.2)',
    });
    // homeScore and winner did not change between the two corrections: not listed.
    assert.equal(byField.get('homeScore'), undefined);
    assert.equal(byField.get('winner'), undefined);
  });

  test('once the previous correction has synced, "before" is the result held again', async () => {
    await repo.putSeries(T, series('s-b2b-synced'));
    await repo.putFixtureResultIfNewer(T, stored('s-b2b-synced', 'f1', R0));
    reply = () => ({ status: 200, body: outcome() });
    await json(call('POST', correctionPath('f1', 's-b2b-synced'), draftBody(K('key-b2s-0001'))));
    // The sync stores a newer result than the correction's (a scorer edited it since).
    await repo.putFixtureResultIfNewer(T, {
      ...stored('s-b2b-synced', 'f1', '2026-12-14T10:00:00.000Z'),
      summary: 'Scorer: Alpha CC won by 1 run',
    });
    reply = () => ({
      status: 200,
      body: outcome({ result: correctedResult('2026-12-14T11:00:00Z') }),
    });
    await json(call('POST', correctionPath('f1', 's-b2b-synced'), draftBody(K('key-b2s-0002'))));
    const snap = await repo.getCorrectionIntent(T, 's-b2b-synced', 'f1', K('key-b2s-0002'));
    assert.equal(snap?.before?.summary, 'Scorer: Alpha CC won by 1 run');
  });

  test('a lost answer, the cron storing the corrected result, then the retry: "before" is the ORIGINAL result', async () => {
    await repo.putSeries(T, series('s-lost'));
    await repo.putFixtureResultIfNewer(T, stored('s-lost', 'f1', R0));
    // Medicoach applies the correction, but its answer never arrives (smart club sees a 5xx).
    reply = () => ({ status: 503, body: { error: 'gateway timeout' } });
    await json(call('POST', correctionPath('f1', 's-lost'), draftBody(K('key-lost-0001'))), 502);
    const snap = await repo.getCorrectionIntent(T, 's-lost', 'f1', K('key-lost-0001'));
    assert.equal(snap?.before?.recordedAt, R0, 'the snapshot survives an unknown outcome');
    assert.equal((await corrections('s-lost#f1')).length, 0, 'no entry for the lost attempt');
    // The cron stores the corrected result before the retry arrives.
    await repo.putFixtureResultIfNewer(T, {
      ...stored('s-lost', 'f1', R1),
      homeScore: '148/8 (20)',
      awayScore: '150/7 (20)',
      winner: 'away',
      summary: 'Beta CC won by 2 runs',
    });
    // The retry: medicoach replays the correction it already applied.
    reply = () => ({ status: 200, body: outcome({ replay: true }) });
    await json(call('POST', correctionPath('f1', 's-lost'), draftBody(K('key-lost-0001'))));
    const entries = await corrections('s-lost#f1');
    assert.equal(entries.length, 1);
    const byField = new Map(entries[0].map((c) => [c.field, c]));
    assert.deepEqual(byField.get('homeScore'), {
      field: 'homeScore',
      from: '150/4 (20)',
      to: '148/8 (20)',
    });
    assert.deepEqual(byField.get('awayScore'), {
      field: 'awayScore',
      from: '149/9 (20)',
      to: '150/7 (20)',
    });
    assert.deepEqual(byField.get('winner'), { field: 'winner', from: 'home', to: 'away' });
    // A second retry of the same key changes nothing and writes nothing.
    await json(call('POST', correctionPath('f1', 's-lost'), draftBody(K('key-lost-0001'))));
    assert.equal((await corrections('s-lost#f1')).length, 1);
  });

  test('a submit that TIMES OUT, then the identical retry answered as a replay: the audit entry and the pending row are written then', async () => {
    await repo.putSeries(T, series('s-timeout'));
    await repo.putFixtureResultIfNewer(T, stored('s-timeout', 'f1', R0));
    // Medicoach commits but answers after smart club has given up on it.
    process.env.MEDICOACH_CORRECTION_TIMEOUT_MS = '150';
    reply = async () => {
      await new Promise((r) => setTimeout(r, 600));
      return { status: 200, body: outcome() };
    };
    try {
      const lost = await json<{ code: string }>(
        call('POST', correctionPath('f1', 's-timeout'), draftBody(K('key-timeout-01'))),
        502,
      );
      assert.equal(lost.code, 'medicoach_unreachable');
    } finally {
      delete process.env.MEDICOACH_CORRECTION_TIMEOUT_MS;
    }
    // Unknown outcome: the snapshot is kept, and nothing is claimed or recorded yet.
    const snap = await repo.getCorrectionIntent(T, 's-timeout', 'f1', K('key-timeout-01'));
    assert.equal(snap?.before?.recordedAt, R0);
    assert.equal(await repo.getPendingCorrection(T, 's-timeout', 'f1'), null);
    assert.equal((await corrections('s-timeout#f1')).length, 0);
    assert.equal(lambdaMock.commandCalls(InvokeCommand).length, 0);

    // The dialog's "Try again" resends the IDENTICAL body; medicoach replays its stored answer.
    reply = () => ({ status: 200, body: outcome({ replay: true }) });
    const again = await json<{ corrected: { replay: boolean } }>(
      call('POST', correctionPath('f1', 's-timeout'), draftBody(K('key-timeout-01'))),
    );
    assert.equal(again.corrected.replay, true);
    const pending = await repo.getPendingCorrection(T, 's-timeout', 'f1');
    assert.equal(pending?.idempotencyKey, K('key-timeout-01'));
    assert.equal(pending?.expectedRecordedAt, R1);
    assert.ok(pending?.auditedAt, 'the replay claimed the audit the lost attempt never did');
    const entries = await corrections('s-timeout#f1');
    assert.equal(entries.length, 1);
    assert.deepEqual(
      entries[0].find((c) => c.field === 'winner'),
      { field: 'winner', from: 'home', to: 'away' },
    );
    assert.equal(lambdaMock.commandCalls(InvokeCommand).length, 1, 'the sync run is queued now');
    // The corrected result lands: confirmed in the admin's name.
    await repo.putFixtureResultIfNewer(T, {
      ...stored('s-timeout', 'f1', R1),
      summary: 'Beta CC won by 2 runs',
    });
    await confirmMod.applyPendingCorrectionConfirmation(
      repo,
      T,
      (await repo.getFixtureResult(T, 's-timeout', 'f1'))!,
    );
    assert.equal(
      (await repo.getResultConfirmation(T, 's-timeout', 'f1'))?.confirmedBy,
      'sub-admin',
    );
    // A further retry writes nothing more.
    await json(call('POST', correctionPath('f1', 's-timeout'), draftBody(K('key-timeout-01'))));
    assert.equal((await corrections('s-timeout#f1')).length, 1);
  });

  test('a refusal drops the snapshot, so the same key re-sent after an edit snapshots afresh', async () => {
    await repo.putSeries(T, series('s-refuse'));
    await repo.putFixtureResultIfNewer(T, stored('s-refuse', 'f1', R0));
    reply = () => ({
      status: 422,
      body: { error: 'unbalanced', code: 'CRICKET_SUMMARY_UNBALANCED', reconcile: {} },
    });
    await json(call('POST', correctionPath('f1', 's-refuse'), draftBody(K('key-refuse-001'))), 422);
    assert.equal(await repo.getCorrectionIntent(T, 's-refuse', 'f1', K('key-refuse-001')), null);
    assert.equal((await corrections('s-refuse#f1')).length, 0, 'a refusal writes no entry');
    // Meanwhile a scorer's newer result lands; the edited card is sent with the same key.
    const R_SCORER = '2026-12-14T08:00:00.000Z';
    await repo.putFixtureResultIfNewer(T, {
      ...stored('s-refuse', 'f1', R_SCORER),
      homeScore: '151/4 (20)',
    });
    reply = () => ({ status: 200, body: outcome() });
    await json(call('POST', correctionPath('f1', 's-refuse'), draftBody(K('key-refuse-001'))));
    const snap = await repo.getCorrectionIntent(T, 's-refuse', 'f1', K('key-refuse-001'));
    assert.equal(snap?.before?.recordedAt, R_SCORER);
    const entries = await corrections('s-refuse#f1');
    assert.equal(entries.length, 1);
    assert.deepEqual(
      entries[0].find((c) => c.field === 'homeScore'),
      { field: 'homeScore', from: '151/4 (20)', to: '148/8 (20)' },
    );
  });

  test('IDEMPOTENCY_KEY_REUSED keeps the snapshot: the key belongs to an applied correction', async () => {
    await repo.putSeries(T, series('s-reuse'));
    await repo.putFixtureResultIfNewer(T, stored('s-reuse', 'f1', R0));
    reply = () => ({ status: 409, body: { error: 'reused', code: 'IDEMPOTENCY_KEY_REUSED' } });
    await json(call('POST', correctionPath('f1', 's-reuse'), draftBody(K('key-reuse-0001'))), 409);
    const snap = await repo.getCorrectionIntent(T, 's-reuse', 'f1', K('key-reuse-0001'));
    assert.equal(snap?.before?.recordedAt, R0);
    assert.equal(typeof (snap as unknown as { expiresAt?: number }).expiresAt, 'undefined');
    // Garbage collection: the item carries the table's TTL attribute, 30 days after the snapshot.
    const { DynamoDBDocumentClient, GetCommand } = await import('@aws-sdk/lib-dynamodb');
    const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
    const { correctionIntentKey } = await import('../src/keys.js');
    const raw = await DynamoDBDocumentClient.from(
      new DynamoDBClient({
        endpoint: process.env.DYNAMO_ENDPOINT,
        region: 'localhost',
        credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
      }),
    ).send(
      new GetCommand({
        TableName: TABLE,
        Key: correctionIntentKey(T, 's-reuse', 'f1', K('key-reuse-0001')),
      }),
    );
    assert.equal(
      raw.Item?.expiresAt,
      Math.floor(Date.parse(snap!.at) / 1000) + repo.CORRECTION_INTENT_TTL_SECONDS,
    );
  });
});

describe('the pending "confirm for the admin"', () => {
  const EXPECTED = '2026-12-14T10:00:30.000Z';
  const base = (over = {}) => ({
    seriesId: 's-cor',
    fixtureId: 'f-unit',
    idempotencyKey: K('key-unit-0001'),
    correctedAt: '2026-12-14T10:00:00.000Z',
    correctedBy: 'sub-admin',
    expectedRecordedAt: EXPECTED,
    resultText: 'Beta CC won by 2 runs',
    ...over,
  });
  const result = (recordedAt: string) => ({
    seriesId: 's-cor',
    fixtureId: 'f-unit',
    recordedAt,
  });
  /** Delete the fixture's pending row outright (test setup only; the app never does this). */
  const dropPending = async (seriesId: string, fixtureId: string) => {
    const { DynamoDBDocumentClient, DeleteCommand } = await import('@aws-sdk/lib-dynamodb');
    const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
    const keys = await import('../src/keys.js');
    const doc = DynamoDBDocumentClient.from(
      new DynamoDBClient({
        endpoint: process.env.DYNAMO_ENDPOINT,
        region: 'localhost',
        credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
      }),
    );
    await doc.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: keys.pendingCorrectionKey(T, seriesId, fixtureId),
      }),
    );
  };
  const apply = (recordedAt: string, at = '2026-12-14T10:02:00.000Z') =>
    confirmMod.applyPendingCorrectionConfirmation(repo, T, result(recordedAt), new Date(at));

  test('any result other than the stamped one is never confirmed (older, newer, the one held before)', async () => {
    await repo.putPendingCorrection(T, base());
    for (const other of [R0, '2026-12-14T10:00:29.999Z', '2026-12-14T10:01:00.000Z'])
      assert.equal(await apply(other), 'other-result', other);
    assert.equal(await repo.getResultConfirmation(T, 's-cor', 'f-unit'), null);
    assert.equal((await repo.getPendingCorrection(T, 's-cor', 'f-unit'))?.appliedAt, undefined);
  });

  test('the stamped result is confirmed once (any spelling of the same instant); a second run does not re-confirm', async () => {
    await repo.putPendingCorrection(T, base());
    assert.equal(await apply('2026-12-14T10:00:30Z'), 'applied');
    assert.equal(await apply(EXPECTED), 'already');
    const conf = (await repo.getResultConfirmation(T, 's-cor', 'f-unit'))!;
    assert.equal(conf.recordedAt, '2026-12-14T10:00:30Z');
    assert.equal(conf.confirmedBy, 'sub-admin');
  });

  test('the TTL only garbage-collects: a stale unapplied row is deleted when another result lands', async () => {
    await repo.deleteResultConfirmation(T, 's-cor', 'f-unit');
    // A fresh, unapplied row (the same key's row is never rewritten: drop the applied one).
    await dropPending('s-cor', 'f-unit');
    await repo.putPendingCorrection(T, base());
    const late = new Date(
      Date.parse('2026-12-14T10:00:00.000Z') + confirmMod.PENDING_CORRECTION_TTL_MS + 1,
    ).toISOString();
    assert.equal(await apply('2026-12-21T12:00:00.000Z', late), 'expired');
    assert.equal(await repo.getPendingCorrection(T, 's-cor', 'f-unit'), null);
    assert.equal(await repo.getResultConfirmation(T, 's-cor', 'f-unit'), null);
  });

  test('deleting the series takes the pending correction and the intent snapshots with it', async () => {
    await repo.putSeries(T, series('s-gone'));
    await repo.putPendingCorrection(T, { ...base(), seriesId: 's-gone', fixtureId: 'f1' });
    await repo.putCorrectionIntent(T, {
      seriesId: 's-gone',
      fixtureId: 'f1',
      idempotencyKey: K('key-gone-0001'),
      before: null,
      at: '2026-12-14T10:00:00.000Z',
    });
    assert.ok((await listOpens('9999')).some((r) => r.seriesId === 's-gone'));
    assert.equal((await call('DELETE', '/series/s-gone')).status, 200);
    assert.equal(await repo.getPendingCorrection(T, 's-gone', 'f1'), null);
    assert.equal(await repo.getCorrectionIntent(T, 's-gone', 'f1', K('key-gone-0001')), null);
    // …and the intent's open-index row (the reconcile sweep has nothing left to ask about).
    assert.equal(
      (await listOpens('9999')).some((r) => r.seriesId === 's-gone'),
      false,
    );
  });
});

describe('the sync Lambda runs one tenant when the API queues it', () => {
  test("recognises the queued event, not the schedule's own EventBridge event", () => {
    assert.equal(cron.isTenantSyncEvent({ tenant: T, reason: 'result-correction' }), true);
    assert.equal(
      cron.isTenantSyncEvent({ source: 'aws.events', 'detail-type': 'Scheduled Event' }),
      false,
    );
    assert.equal(cron.isTenantSyncEvent({ tenant: '', reason: 'result-correction' }), false);
    assert.equal(cron.isTenantSyncEvent(null), false);
  });

  test('a tenant with the sync off is skipped', async () => {
    await setFeatures({});
    try {
      assert.equal(await cron.runOneTenant({ tenant: T, reason: 'result-correction' }), null);
    } finally {
      await setFeatures({ medicoachSync: true });
    }
  });
});

/* ───────────────────────────── Reconcile sweep ───────────────────────────── */

describe('the reconcile sweep: corrections whose answer never reached smart club', () => {
  const RECONCILE = /\/summary-correction\/reconcile$/;
  /** Every open-index row of the tenant (the test table only). */
  const openRows = (seriesId: string) =>
    listOpens('9999', 1000).then((rows) => rows.filter((r) => r.seriesId === seriesId));
  const later = (ms: number) => () => new Date(Date.now() + ms);
  const warnings: Array<Record<string, string>> = [];
  const sweep = (now = later(6 * 60_000)) =>
    sweepMod.sweepOpenCorrections(T, {
      repo,
      url: stubUrl,
      secret: SECRET,
      now,
      warn: (_m, extra) => {
        warnings.push(extra);
      },
      log: () => {},
    });
  const reconcileSeen = () => seen.filter((x) => RECONCILE.test(x.url));
  const applied = (over: Record<string, unknown> = {}) => ({
    status: 200,
    body: { data: { applied: true, ...outcome({ replay: true, ...over }).data } },
  });
  const entryOf = async (id: string) => {
    const page = await json<{ items: AuditEntry[] }>(
      call('GET', `/admin/audit/entity/fixture-result/${encodeURIComponent(id)}?limit=50`),
    );
    return page.items.filter((e) => e.action === 'fixture-result.correct');
  };

  /** A submit whose outcome is unknown (medicoach 5xx, no code): the intent and its row stay. */
  async function submitUnknown(seriesId: string, key: string, actorName?: string) {
    await repo.putSeries(T, series(seriesId));
    await repo.putFixtureResultIfNewer(T, stored(seriesId, 'f1', R0));
    reply = () => ({ status: 500, body: {} });
    await json(
      call('POST', correctionPath('f1', seriesId), draftBody(key, actorName ? { actorName } : {})),
      502,
    );
    assert.equal((await openRows(seriesId)).length, 1, 'the unknown outcome keeps its open row');
  }

  beforeEach(async () => {
    warnings.length = 0;
    // Each test starts from an empty index (earlier suites leave unknown outcomes behind).
    for (const r of await listOpens('9999', 1000)) await repo.deleteCorrectionOpen(T, r);
  });

  test('the intent stores who sent it (sub, email, name, role); its email expires with it (30 days)', async () => {
    await submitUnknown('s-rc-who', K('key-rc-who-01'), 'Thandi Mokoena');
    const intent = (await repo.getCorrectionIntent(T, 's-rc-who', 'f1', K('key-rc-who-01')))!;
    assert.deepEqual(intent.actor, {
      sub: 'sub-admin',
      email: 'office@union.test',
      name: 'Thandi Mokoena',
      role: 'admin',
    });
    const [row] = await openRows('s-rc-who');
    assert.equal(row.at, intent.at);
    assert.equal(
      row.expiresAt,
      Math.floor(Date.parse(intent.at) / 1000) + repo.CORRECTION_INTENT_TTL_SECONDS,
    );
    assert.equal(repo.CORRECTION_INTENT_TTL_SECONDS, 30 * 24 * 60 * 60);
  });

  test('a correction answered at once leaves no open row; a definite refusal drops it too', async () => {
    await repo.putSeries(T, series('s-rc-known'));
    reply = () => ({ status: 200, body: outcome() });
    await json(call('POST', correctionPath('f1', 's-rc-known'), draftBody(K('key-rc-known1'))));
    assert.equal((await openRows('s-rc-known')).length, 0);
    reply = () => ({ status: 422, body: { error: 'bad', code: 'CRICKET_SUMMARY_INVALID' } });
    await json(
      call('POST', correctionPath('f1', 's-rc-known'), draftBody(K('key-rc-known2'))),
      422,
    );
    assert.equal((await openRows('s-rc-known')).length, 0);
  });

  test('applied: the pending confirmation and ONE audit entry in the admin’s name (via reconcile); a second sweep records nothing', async () => {
    await submitUnknown('s-rc-app', K('key-rc-app-01'), 'Thandi Mokoena');
    const intentAt = (await repo.getCorrectionIntent(T, 's-rc-app', 'f1', K('key-rc-app-01')))!.at;
    seen = [];
    reply = (req) => (RECONCILE.test(req.url) ? applied() : { status: 404, body: {} });
    const first = await sweep();
    assert.deepEqual(
      { checked: first.checked, applied: first.applied, recorded: first.recorded },
      { checked: 1, applied: 1, recorded: 1 },
    );
    // Asked with a signed POST naming the tenant and the key, and nothing else.
    const asked = reconcileSeen();
    assert.equal(asked.length, 1);
    assert.equal(asked[0].method, 'POST');
    assert.equal(asked[0].signed, true);
    assert.equal(
      asked[0].url,
      `/integrations/smartclub/fixtures/smartclub:${T}:fixture:s-rc-app:f1/summary-correction/reconcile`,
    );
    assert.deepEqual(JSON.parse(asked[0].body), { tenant: T, idempotencyKey: K('key-rc-app-01') });

    const pending = (await repo.getPendingCorrection(T, 's-rc-app', 'f1'))!;
    assert.equal(pending.idempotencyKey, K('key-rc-app-01'));
    assert.equal(pending.correctedBy, 'sub-admin');
    // Corrected when the admin sent it, not when the sweep found out.
    assert.equal(pending.correctedAt, intentAt);
    assert.equal(pending.expectedRecordedAt, R1);
    assert.ok(pending.auditedAt);
    const entries = await entryOf('s-rc-app#f1');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].actor.key, 'sub-admin');
    assert.equal(entries[0].actor.email, 'office@union.test');
    assert.equal(entries[0].actor.name, 'Thandi Mokoena');
    assert.equal(entries[0].actor.via, 'reconcile');
    assert.equal(entries[0].tenant, T);
    const { detail } = await json<{ detail: AuditDetail | null }>(
      call('GET', `/admin/audit/entry/${encodeURIComponent(entries[0].at)}/${entries[0].id}`),
    );
    const changes = detail?.targets.find((t) => t.id === 's-rc-app#f1')?.changes ?? [];
    // "Before" is the snapshot taken when the admin submitted.
    assert.deepEqual(
      changes.find((c) => c.field === 'homeScore'),
      { field: 'homeScore', from: '150/4 (20)', to: '148/8 (20)' },
    );
    assert.equal((await openRows('s-rc-app')).length, 0);

    // The sweep runs again (the next quarter hour): nothing left to ask, nothing written.
    seen = [];
    const second = await sweep();
    assert.equal(second.checked, 0);
    assert.equal(reconcileSeen().length, 0);
    assert.equal((await entryOf('s-rc-app#f1')).length, 1);

    // The corrected result lands with the next pull: confirmed in the admin's name.
    await repo.putFixtureResultIfNewer(T, {
      ...stored('s-rc-app', 'f1', R1),
      summary: 'Beta CC won by 2 runs',
    });
    await confirmMod.applyPendingCorrectionConfirmation(
      repo,
      T,
      (await repo.getFixtureResult(T, 's-rc-app', 'f1'))!,
    );
    assert.equal((await repo.getResultConfirmation(T, 's-rc-app', 'f1'))?.confirmedBy, 'sub-admin');
  });

  /** A promise and its resolver: to hold one caller at a chosen point. */
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((r) => (open = r));
    return { open, opened };
  };

  test('two sweeps interleaved (B read the empty pending row; A then put AND claimed it; only then B writes): ONE entry, A’s claim intact', async () => {
    await submitUnknown('s-rc-twice', K('key-rc-twice1'));
    reply = (req) => (RECONCILE.test(req.url) ? applied() : { status: 404, body: {} });
    const bRead = gate();
    const aClaimed = gate();
    // A writes only after B has read; A's claim (auditedAt) lands before B goes on.
    const repoA = {
      ...repo,
      putPendingCorrection: async (...a: Parameters<typeof repo.putPendingCorrection>) => {
        await bRead.opened;
        return repo.putPendingCorrection(...a);
      },
      markPendingCorrectionAudited: async (
        ...a: Parameters<typeof repo.markPendingCorrectionAudited>
      ) => {
        const won = await repo.markPendingCorrectionAudited(...a);
        aClaimed.open();
        return won;
      },
    };
    // B reads first (no row yet), then holds that stale read until A has claimed.
    let bReads = 0;
    const repoB = {
      ...repo,
      getPendingCorrection: async (...a: Parameters<typeof repo.getPendingCorrection>) => {
        const row = await repo.getPendingCorrection(...a);
        if (bReads++ === 0) {
          bRead.open();
          await aClaimed.opened;
        }
        return row;
      },
    };
    const run = (r: typeof repo) =>
      sweepMod.sweepOpenCorrections(T, {
        repo: r,
        url: stubUrl,
        secret: SECRET,
        now: later(6 * 60_000),
        warn: () => {},
        log: () => {},
      });
    const [a, b] = await Promise.all([run(repoA), run(repoB)]);
    assert.equal(a.recorded, 1);
    assert.equal(b.recorded, 0);
    assert.equal((await entryOf('s-rc-twice#f1')).length, 1);
    assert.ok((await repo.getPendingCorrection(T, 's-rc-twice', 'f1'))?.auditedAt);
  });

  test('a sweep racing a live replay (the admin pressed Try again), interleaved: ONE entry, with or without a result', async () => {
    for (const [sid, over] of [
      ['s-rc-race1', {}],
      ['s-rc-race2', { result: null }],
    ] as const) {
      await submitUnknown(sid, K(`key-${sid}`));
      reply = (req) =>
        RECONCILE.test(req.url)
          ? applied(over)
          : { status: 200, body: outcome({ replay: true, ...over }) };
      // The sweep reads (no pending row yet) and then waits while the replay records in full;
      // only then does it write and claim. Without a result it waits before its claim instead.
      const sweepRead = gate();
      const replayDone = gate();
      let reads = 0;
      const held = {
        ...repo,
        getPendingCorrection: async (...a: Parameters<typeof repo.getPendingCorrection>) => {
          const row = await repo.getPendingCorrection(...a);
          if (reads++ === 0) {
            sweepRead.open();
            await replayDone.opened;
          }
          return row;
        },
        claimCorrectionOpen: async (...a: Parameters<typeof repo.claimCorrectionOpen>) => {
          sweepRead.open();
          await replayDone.opened;
          return repo.claimCorrectionOpen(...a);
        },
      };
      const sweeping = sweepMod.sweepOpenCorrections(T, {
        repo: held,
        url: stubUrl,
        secret: SECRET,
        now: later(6 * 60_000),
        warn: () => {},
        log: () => {},
      });
      await sweepRead.opened;
      const replay = await call('POST', correctionPath('f1', sid), draftBody(K(`key-${sid}`)));
      assert.equal(replay.status, 200, await replay.text());
      assert.equal((await entryOf(`${sid}#f1`)).length, 1, `${sid}: the replay recorded it`);
      replayDone.open();
      const out = await sweeping;
      assert.equal(out.applied, 1, sid);
      assert.equal(out.recorded, 0, `${sid}: the sweep found it recorded`);
      assert.equal((await entryOf(`${sid}#f1`)).length, 1, sid);
      assert.equal((await openRows(sid)).length, 0, sid);
      // And in the other order: a replay after the sweep records nothing more.
      await json(call('POST', correctionPath('f1', sid), draftBody(K(`key-${sid}`))));
      assert.equal((await entryOf(`${sid}#f1`)).length, 1, sid);
    }
  });

  test('the same key recorded again after its claim (a stale read): the row is never rewritten, so nothing is audited or confirmed twice', async () => {
    const recordMod = await import('../src/medicoach-sync/correction-record.js');
    await repo.putSeries(T, series('s-rc-same'));
    // The corrected result is already stored, so the first record confirms at once.
    await repo.putFixtureResultIfNewer(T, {
      ...stored('s-rc-same', 'f1', R1),
      summary: 'Beta CC won by 2 runs',
    });
    const intent = {
      seriesId: 's-rc-same',
      fixtureId: 'f1',
      idempotencyKey: K('key-rc-same-1'),
      at: new Date(Date.now() - 60 * 60_000).toISOString(),
      before: null,
    };
    const input = {
      tenant: T,
      series: series('s-rc-same'),
      fixtureId: 'f1',
      intent,
      outcome: { ...outcome({ replay: true }).data } as never,
      correctedBy: 'sub-admin',
    };
    const writes: number[] = [];
    const writer = (record: () => void) => {
      writes.push(1);
      record();
    };
    const first = await recordMod.recordAppliedCorrection(repo, input, writer);
    assert.deepEqual(first, { ours: true, audited: true });
    const row1 = (await repo.getPendingCorrection(T, 's-rc-same', 'f1'))!;
    const conf1 = (await repo.getResultConfirmation(T, 's-rc-same', 'f1'))!;
    assert.ok(row1.auditedAt && row1.appliedAt);
    // A second caller whose read was taken before the first wrote (it saw no row).
    const second = await recordMod.recordAppliedCorrection(
      { ...repo, ...firstReadNull() },
      input,
      writer,
    );
    assert.deepEqual(second, { ours: true, audited: false });
    assert.equal(writes.length, 1, 'audited once');
    const row2 = (await repo.getPendingCorrection(T, 's-rc-same', 'f1'))!;
    assert.equal(row2.auditedAt, row1.auditedAt);
    assert.equal(row2.appliedAt, row1.appliedAt);
    assert.equal(row2.correctedAt, row1.correctedAt);
    assert.equal(
      (await repo.getResultConfirmation(T, 's-rc-same', 'f1'))?.confirmedAt,
      conf1.confirmedAt,
    );
  });

  /** getPendingCorrection that answers null once (a read taken before the row existed). */
  function firstReadNull() {
    let n = 0;
    return {
      getPendingCorrection: async (...a: Parameters<typeof repo.getPendingCorrection>) =>
        n++ === 0 ? null : repo.getPendingCorrection(...a),
    };
  }

  test('not applied: the open row and the intent snapshot are deleted; nothing is recorded', async () => {
    await submitUnknown('s-rc-no', K('key-rc-no-001'));
    reply = (req) =>
      RECONCILE.test(req.url)
        ? { status: 200, body: { data: { applied: false } } }
        : { status: 404, body: {} };
    const out = await sweep();
    assert.equal(out.notApplied, 1);
    assert.equal((await openRows('s-rc-no')).length, 0);
    assert.equal(await repo.getCorrectionIntent(T, 's-rc-no', 'f1', K('key-rc-no-001')), null);
    assert.equal(await repo.getPendingCorrection(T, 's-rc-no', 'f1'), null);
    assert.equal((await entryOf('s-rc-no#f1')).length, 0);
  });

  test('in flight (medicoach is still applying it): kept for the next run', async () => {
    await submitUnknown('s-rc-fly', K('key-rc-fly-01'));
    reply = (req) =>
      RECONCILE.test(req.url)
        ? { status: 200, body: { data: { applied: false, inFlight: true } } }
        : { status: 404, body: {} };
    const out = await sweep();
    assert.equal(out.inFlight, 1);
    assert.equal((await openRows('s-rc-fly')).length, 1);
    assert.ok(await repo.getCorrectionIntent(T, 's-rc-fly', 'f1', K('key-rc-fly-01')));
  });

  test('medicoach unreachable (or another refusal): kept and retried; one Sentry warning past 24 hours', async () => {
    await submitUnknown('s-rc-down', K('key-rc-down-1'));
    // A 500 is about this one ask: the sweep moves on (here, to the end of the index).
    for (const [r, stopped] of [
      [{ status: 500, body: {} }, undefined],
      [
        { status: 503, body: { error: 'busy', code: 'CRICKET_SUMMARY_SHEET_CHECK_FAILED' } },
        undefined,
      ],
    ] as const) {
      reply = () => r;
      const out = await sweep();
      assert.equal(out.failed, 1);
      assert.equal(out.stopped, stopped);
      assert.equal((await openRows('s-rc-down')).length, 1);
      assert.ok(await repo.getCorrectionIntent(T, 's-rc-down', 'f1', K('key-rc-down-1')));
    }
    assert.equal(warnings.length, 0, 'no warning while it is under 24 hours old');
    reply = () => ({ status: 500, body: {} });
    await sweep(later(25 * 60 * 60_000));
    assert.equal(warnings.length, 1);
    assert.deepEqual(
      { s: warnings[0].seriesId, f: warnings[0].fixtureId, k: warnings[0].idempotencyKey },
      { s: 's-rc-down', f: 'f1', k: K('key-rc-down-1') },
    );
    // No personal data in the warning.
    assert.equal(JSON.stringify(warnings[0]).includes('@'), false);
    await sweep(later(26 * 60 * 60_000));
    assert.equal(warnings.length, 1, 'warned once');
    // Medicoach comes back: the next run records it.
    reply = (req) => (RECONCILE.test(req.url) ? applied() : { status: 404, body: {} });
    assert.equal((await sweep(later(27 * 60 * 60_000))).recorded, 1);
    assert.equal((await entryOf('s-rc-down#f1')).length, 1);
  });

  test('409 IDEMPOTENCY_KEY_REUSED (the key is bound to another fixture or tenant): cleaned up, with a Sentry warning', async () => {
    await submitUnknown('s-rc-reuse', K('key-rc-reuse1'));
    reply = (req) =>
      RECONCILE.test(req.url)
        ? { status: 409, body: { error: 'scope', code: 'IDEMPOTENCY_KEY_REUSED' } }
        : { status: 404, body: {} };
    const out = await sweep();
    assert.equal(out.keyReused, 1);
    assert.equal(out.failed, 0);
    assert.equal((await openRows('s-rc-reuse')).length, 0);
    assert.equal(await repo.getCorrectionIntent(T, 's-rc-reuse', 'f1', K('key-rc-reuse1')), null);
    assert.equal((await entryOf('s-rc-reuse#f1')).length, 0);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].reason, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal(warnings[0].idempotencyKey, K('key-rc-reuse1'));
    assert.equal(JSON.stringify(warnings[0]).includes('@'), false);
    // Nothing left to ask about.
    seen = [];
    await sweep();
    assert.equal(reconcileSeen().length, 0);
  });

  test('an intent over 29 days old is never asked about (medicoach has forgotten the key): warned once, then its row is dropped', async () => {
    await repo.putSeries(T, series('s-rc-aged'));
    const at = new Date(Date.now() - 29.5 * 86_400_000).toISOString();
    await repo.putCorrectionIntent(T, {
      seriesId: 's-rc-aged',
      fixtureId: 'f1',
      idempotencyKey: K('key-rc-aged-1'),
      before: null,
      at,
      actor: { sub: 'sub-admin', email: 'office@union.test', role: 'admin' },
    });
    seen = [];
    reply = (req) =>
      RECONCILE.test(req.url)
        ? { status: 200, body: { data: { applied: false } } }
        : { status: 404, body: {} };
    const out = await sweep();
    assert.equal(out.tooOld, 1);
    assert.equal(out.checked, 0);
    assert.equal(reconcileSeen().length, 0, 'not asked: "not applied" would prove nothing');
    // Its row is dropped so it blocks nothing; the snapshot is left to expire (TTL), not
    // cleaned as "not applied".
    assert.equal((await openRows('s-rc-aged')).length, 0);
    assert.ok(await repo.getCorrectionIntent(T, 's-rc-aged', 'f1', K('key-rc-aged-1')));
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].reason, 'too-old');
    await sweep();
    assert.equal(warnings.length, 1, 'warned once');
  });

  /** An intent with an actor written straight to the store, `ageMs` ago. */
  const putIntent = (seriesId: string, fixtureId: string, key: string, ageMs: number) =>
    repo.putCorrectionIntent(T, {
      seriesId,
      fixtureId,
      idempotencyKey: key,
      before: null,
      at: new Date(Date.now() - ageMs).toISOString(),
      actor: { sub: 'sub-admin', email: 'office@union.test', role: 'admin' },
    });

  test('medicoach answers 404 FIXTURE_NOT_FOUND (unknown tenant or ref, nothing committed): terminal, dropped with one warning', async () => {
    await submitUnknown('s-rc-404', K('key-rc-404-1'));
    reply = (req) =>
      RECONCILE.test(req.url)
        ? { status: 404, body: { error: 'not found', code: 'FIXTURE_NOT_FOUND' } }
        : { status: 404, body: {} };
    const out = await sweep();
    assert.equal(out.checked, 1);
    assert.equal(out.dropped, 1);
    assert.equal(out.failed, 0);
    assert.equal((await openRows('s-rc-404')).length, 0);
    assert.deepEqual(
      warnings.map((w) => w.reason),
      ['FIXTURE_NOT_FOUND'],
    );
    assert.equal(JSON.stringify(warnings).includes('@'), false);
    seen = [];
    await sweep();
    assert.equal(reconcileSeen().length, 0, 'not asked again');
  });

  test("a fixture ref that can't be sent literally is terminal: dropped with one warning, medicoach never asked", async () => {
    await repo.putSeries(
      T,
      series('s-rc-badref', {
        fixtures: [
          {
            id: 'f1',
            round: 1,
            date: sastDate(-1),
            time: '10:00',
            home: 'a',
            away: 'b',
            syncRef: `${T}:s bad:f1`,
          },
        ],
      } as unknown as Partial<Series>),
    );
    await putIntent('s-rc-badref', 'f1', K('key-rc-badref-1'), 60 * 60_000);
    seen = [];
    reply = () => applied();
    const out = await sweep();
    assert.equal(out.dropped, 1);
    assert.equal(out.failed, 0);
    assert.equal(reconcileSeen().length, 0);
    assert.equal((await openRows('s-rc-badref')).length, 0);
    assert.deepEqual(
      warnings.map((w) => w.reason),
      ['ref-unsendable'],
    );
    assert.equal(JSON.stringify(warnings).includes('s bad'), false, 'never the ref');
    await sweep();
    assert.equal(warnings.length, 1, 'warned once');
  });

  test('a fixture gone from its series is terminal: dropped with one warning, not retried', async () => {
    await repo.putSeries(T, series('s-rc-gone'));
    await putIntent('s-rc-gone', 'f-removed', K('key-rc-gone-1'), 60 * 60_000);
    seen = [];
    reply = () => applied();
    const out = await sweep();
    assert.equal(out.dropped, 1);
    assert.equal(out.failed, 0);
    assert.equal(reconcileSeen().length, 0);
    assert.equal((await openRows('s-rc-gone')).length, 0);
    assert.deepEqual(
      warnings.map((w) => w.reason),
      ['fixture-gone'],
    );
  });

  test('30 rows that can never be answered, in front of a good one, do not block it (paged past)', async () => {
    await repo.putSeries(T, series('s-rc-hol'));
    // Older than the good one, so they sort in front of it: 15 whose fixture left the series,
    // 15 over 29 days old. Two Query pages' worth.
    for (let i = 0; i < 15; i++)
      await putIntent('s-rc-hol', 'f-removed', K(`key-rc-hol-gone-${i}`), 2 * 3_600_000 + i * 1000);
    for (let i = 0; i < 15; i++)
      await putIntent('s-rc-hol', 'f1', K(`key-rc-hol-old-${i}`), 29.5 * 86_400_000 + i * 1000);
    assert.equal((await openRows('s-rc-hol')).length, 30);
    await submitUnknown('s-rc-hol-good', K('key-rc-hol-good'));
    seen = [];
    reply = (req) => (RECONCILE.test(req.url) ? applied() : { status: 404, body: {} });
    const out = await sweep();
    assert.equal(out.dropped, 15);
    assert.equal(out.tooOld, 15);
    assert.equal(out.checked, 1);
    assert.equal(out.recorded, 1);
    assert.equal(reconcileSeen().length, 1, 'only the good one was asked about');
    assert.equal((await openRows('s-rc-hol')).length, 0);
    assert.equal((await openRows('s-rc-hol-good')).length, 0);
    assert.equal((await entryOf('s-rc-hol-good#f1')).length, 1);
  });

  test('rows kept for later (in flight) are paged past until 25 asks: the 26th waits for the next run', async () => {
    await repo.putSeries(T, series('s-rc-page'));
    for (let i = 0; i < 26; i++)
      await putIntent('s-rc-page', 'f1', K(`key-rc-page-${i}`), 3_600_000 - i * 1000);
    seen = [];
    reply = (req) =>
      RECONCILE.test(req.url)
        ? { status: 200, body: { data: { applied: false, inFlight: true } } }
        : { status: 404, body: {} };
    const out = await sweep();
    assert.equal(out.checked, 25);
    assert.equal(out.inFlight, 25);
    assert.equal((await openRows('s-rc-page')).length, 26);
  });

  /** The idempotency key a reconcile request asked about. */
  const keyOf = (req: Seen) => (JSON.parse(req.body) as { idempotencyKey: string }).idempotencyKey;

  test('a 500 on the head row: the good row behind it is still reconciled (no head-of-line block)', async () => {
    await repo.putSeries(T, series('s-rc-hol500'));
    // Older than the good one, so it sorts in front of it.
    await putIntent('s-rc-hol500', 'f1', K('key-rc-hol500-bad'), 2 * 3_600_000);
    await submitUnknown('s-rc-hol500-good', K('key-rc-hol500-ok'));
    seen = [];
    reply = (req) =>
      !RECONCILE.test(req.url)
        ? { status: 404, body: {} }
        : keyOf(req) === K('key-rc-hol500-bad')
          ? { status: 500, body: {} }
          : applied();
    const out = await sweep();
    assert.equal(reconcileSeen().length, 2);
    assert.equal(out.failed, 1);
    assert.equal(out.recorded, 1);
    assert.equal(out.stopped, undefined);
    assert.equal((await entryOf('s-rc-hol500-good#f1')).length, 1);
    assert.equal((await openRows('s-rc-hol500-good')).length, 0);
    // The failing row stays for the next run.
    assert.equal((await openRows('s-rc-hol500')).length, 1);
  });

  test('3 consecutive 500s stop the tenant’s sweep (the rest wait); a signature refusal stops it at once', async () => {
    await repo.putSeries(T, series('s-rc-stop'));
    for (let i = 0; i < 4; i++)
      await putIntent('s-rc-stop', 'f1', K(`key-rc-stop-${i}`), 3_600_000 - i * 1000);
    for (const [r, asked] of [
      [{ status: 500, body: {} }, sweepMod.RECONCILE_MAX_CONSECUTIVE_FAILURES],
      [{ status: 401, body: { error: 'bad signature' } }, 1],
    ] as const) {
      seen = [];
      reply = () => r;
      const out = await sweep();
      assert.equal(reconcileSeen().length, asked, String(r.status));
      assert.equal(out.failed, asked);
      assert.equal(out.stopped, 'unavailable');
      assert.equal((await openRows('s-rc-stop')).length, 4);
    }
    assert.equal(sweepMod.RECONCILE_MAX_CONSECUTIVE_FAILURES, 3);
  });

  test('medicoach unreachable (a timeout, no answer at all): the tenant’s sweep stops at the first ask', async () => {
    await repo.putSeries(T, series('s-rc-tmo'));
    for (let i = 0; i < 3; i++)
      await putIntent('s-rc-tmo', 'f1', K(`key-rc-tmo-${i}`), 3_600_000 - i * 1000);
    let asks = 0;
    const out = await sweepMod.sweepOpenCorrections(T, {
      repo,
      url: stubUrl,
      secret: SECRET,
      now: later(6 * 60_000),
      fetch: async () => {
        asks++;
        throw Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        });
      },
      warn: () => {},
      log: () => {},
    });
    assert.equal(asks, 1);
    assert.equal(out.failed, 1);
    assert.equal(out.stopped, 'unavailable');
    assert.equal((await openRows('s-rc-tmo')).length, 3);
  });

  test('the sweep has its own budget per tenant: once spent, the rest wait for the next run', async () => {
    await repo.putSeries(T, series('s-rc-budget'));
    for (let i = 0; i < 3; i++)
      await putIntent('s-rc-budget', 'f1', K(`key-rc-budget-${i}`), 3_600_000 - i * 1000);
    seen = [];
    reply = async (req) => {
      await new Promise((r) => setTimeout(r, 120));
      return RECONCILE.test(req.url)
        ? { status: 200, body: { data: { applied: false } } }
        : { status: 404, body: {} };
    };
    const out = await sweepMod.sweepOpenCorrections(T, {
      repo,
      url: stubUrl,
      secret: SECRET,
      now: later(6 * 60_000),
      budgetMs: 60,
      warn: () => {},
      log: () => {},
    });
    assert.equal(out.checked, 1);
    assert.equal(out.stopped, 'budget');
    assert.equal((await openRows('s-rc-budget')).length, 2);
    // The run's own deadline bounds it too.
    const past = await sweepMod.sweepOpenCorrections(T, {
      repo,
      url: stubUrl,
      secret: SECRET,
      now: later(6 * 60_000),
      deadlineMs: Date.now() - 1,
      warn: () => {},
      log: () => {},
    });
    assert.equal(past.checked, 0);
    assert.equal(past.stopped, 'budget');
    assert.equal(sweepMod.RECONCILE_BUDGET_MS, 30_000);
    assert.equal(correction.RECONCILE_TIMEOUT_MS, 5_000);
  });

  test('the entry cannot be written after the claim: the claim is released, and the next run records it (with or without a result)', async () => {
    for (const [sid, over] of [
      ['s-rc-fail1', {}],
      ['s-rc-fail2', { result: null }],
    ] as const) {
      await submitUnknown(sid, K(`key-${sid}`));
      reply = (req) => (RECONCILE.test(req.url) ? applied(over) : { status: 404, body: {} });
      const broken = {
        ...repo,
        putAuditEntry: async () => {
          throw Object.assign(new Error('audit store down'), { name: 'ServiceUnavailable' });
        },
      };
      const out = await sweepMod.sweepOpenCorrections(T, {
        repo: broken,
        url: stubUrl,
        secret: SECRET,
        now: later(6 * 60_000),
        warn: () => {},
        log: () => {},
      });
      assert.equal(out.failed, 1, sid);
      assert.equal((await entryOf(`${sid}#f1`)).length, 0, sid);
      // The claim was given back: no auditedAt, and the open row is still there to ask by.
      assert.equal((await repo.getPendingCorrection(T, sid, 'f1'))?.auditedAt, undefined, sid);
      assert.equal((await openRows(sid)).length, 1, sid);
      const next = await sweep();
      assert.equal(next.recorded, 1, sid);
      assert.equal((await entryOf(`${sid}#f1`)).length, 1, sid);
    }
  });

  /** The sweep, over a repo with some calls replaced (to stage a race or a failure). */
  const sweepWith = (over: Partial<typeof repo>, now = later(6 * 60_000)) =>
    sweepMod.sweepOpenCorrections(T, {
      repo: { ...repo, ...over },
      url: stubUrl,
      secret: SECRET,
      now,
      warn: (_m, extra) => {
        warnings.push(extra);
      },
      log: () => {},
    });
  const auditDown = async () => {
    throw Object.assign(new Error('audit store down'), { name: 'ServiceUnavailable' });
  };

  test('a different correction replaces the pending row between our write and our claim: the open row is claimed instead, and the entry recorded once', async () => {
    await submitUnknown('s-rc-swap', K('key-rc-swap-01'));
    reply = (req) => (RECONCILE.test(req.url) ? applied() : { status: 404, body: {} });
    const out = await sweepWith({
      markPendingCorrectionAudited: async (
        ...a: Parameters<typeof repo.markPendingCorrectionAudited>
      ) => {
        // A newer correction (another key, a later result) lands in between.
        await repo.putPendingCorrection(T, {
          seriesId: 's-rc-swap',
          fixtureId: 'f1',
          idempotencyKey: K('key-rc-swap-02'),
          correctedAt: new Date().toISOString(),
          correctedBy: 'sub-other',
          expectedRecordedAt: '2026-12-15T09:00:00.000Z',
          resultText: 'Alpha CC won by 1 run',
        });
        return repo.markPendingCorrectionAudited(...a);
      },
    });
    assert.equal(out.recorded, 1);
    assert.equal((await entryOf('s-rc-swap#f1')).length, 1);
    assert.equal((await openRows('s-rc-swap')).length, 0);
    // The newer correction's row is left as it was.
    const pending = (await repo.getPendingCorrection(T, 's-rc-swap', 'f1'))!;
    assert.equal(pending.idempotencyKey, K('key-rc-swap-02'));
    assert.equal(pending.auditedAt, undefined);
    // A later run has nothing left to record.
    assert.equal((await sweep()).checked, 0);
    assert.equal((await entryOf('s-rc-swap#f1')).length, 1);
  });

  test('the entry fails after our pending-row claim while a replay deleted the open row: the row is put back and the next run records it', async () => {
    await submitUnknown('s-rc-gone-open', K('key-rc-gone-open'));
    reply = (req) => (RECONCILE.test(req.url) ? applied() : { status: 404, body: {} });
    const [row] = await openRows('s-rc-gone-open');
    const out = await sweepWith({
      putAuditEntry: async () => {
        // A live replay saw "already audited" and finished its bookkeeping meanwhile.
        await repo.deleteCorrectionOpen(T, row);
        return auditDown();
      },
    });
    assert.equal(out.failed, 1);
    assert.equal((await entryOf('s-rc-gone-open#f1')).length, 0);
    assert.equal(
      (await repo.getPendingCorrection(T, 's-rc-gone-open', 'f1'))?.auditedAt,
      undefined,
    );
    assert.equal((await openRows('s-rc-gone-open')).length, 1, 'put back for the sweep');
    assert.equal((await sweep()).recorded, 1);
    assert.equal((await entryOf('s-rc-gone-open#f1')).length, 1);
  });

  test('an open row put back after a failed entry keeps its warning stamp: no second "still unknown" warning', async () => {
    await submitUnknown('s-rc-rewarn', K('key-rc-rewarn1'));
    const [row] = await openRows('s-rc-rewarn');
    const WARNED = '2026-12-15T08:00:00.000Z';
    await repo.markCorrectionOpenWarned(T, row, WARNED);
    // No result: the open row itself is the claim, deleted and then put back.
    reply = (req) =>
      RECONCILE.test(req.url) ? applied({ result: null }) : { status: 404, body: {} };
    const out = await sweepWith({ putAuditEntry: auditDown }, later(25 * 60 * 60_000));
    assert.equal(out.failed, 1);
    const [back] = await openRows('s-rc-rewarn');
    assert.equal(back?.warnedAt, WARNED);
    assert.equal(warnings.length, 0, 'already warned: not again');
  });

  test('recorded long after it was sent (an 8-day outage): the pending row still waits for the pull, then confirms', async () => {
    await repo.putSeries(T, series('s-rc-late'));
    await repo.putFixtureResultIfNewer(T, stored('s-rc-late', 'f1', R0));
    await putIntent('s-rc-late', 'f1', K('key-rc-late-01'), 8 * 86_400_000);
    const intent = (await repo.getCorrectionIntent(T, 's-rc-late', 'f1', K('key-rc-late-01')))!;
    reply = (req) => (RECONCILE.test(req.url) ? applied() : { status: 404, body: {} });
    assert.equal((await sweep()).recorded, 1);
    // The old result is still stored: the row is not garbage-collected, though its
    // correctedAt (when the admin sent it) is over 7 days old.
    const pending = (await repo.getPendingCorrection(T, 's-rc-late', 'f1'))!;
    assert.equal(pending.correctedAt, intent.at);
    assert.equal(pending.appliedAt, undefined);
    // The pull stores the corrected result: confirmed in the admin's name.
    assert.equal(
      await confirmMod.applyPendingCorrectionConfirmation(repo, T, stored('s-rc-late', 'f1', R1)),
      'applied',
    );
    assert.equal(
      (await repo.getResultConfirmation(T, 's-rc-late', 'f1'))?.confirmedBy,
      'sub-admin',
    );
  });

  test('an intent younger than 5 minutes is left to its own request: not asked about', async () => {
    await submitUnknown('s-rc-young', K('key-rc-young1'));
    seen = [];
    reply = (req) => (RECONCILE.test(req.url) ? applied() : { status: 404, body: {} });
    const out = await sweep(later(4 * 60_000));
    assert.equal(out.checked, 0);
    assert.equal(reconcileSeen().length, 0);
    assert.equal((await openRows('s-rc-young')).length, 1);
    // Past 5 minutes it is.
    assert.equal((await sweep(later(6 * 60_000))).recorded, 1);
  });

  test('an expired row is dropped without asking; a snapshot with no actor (older code) is dropped', async () => {
    await repo.putSeries(T, series('s-rc-old'));
    const at = new Date(Date.now() - 31 * 86_400_000).toISOString();
    await repo.putCorrectionIntent(T, {
      seriesId: 's-rc-old',
      fixtureId: 'f1',
      idempotencyKey: K('key-rc-old-01'),
      before: null,
      at,
    });
    await repo.putCorrectionIntent(T, {
      seriesId: 's-rc-old',
      fixtureId: 'f1',
      idempotencyKey: K('key-rc-old-02'),
      before: null,
      at: new Date(Date.now() - 60 * 60_000).toISOString(),
    });
    seen = [];
    reply = () => applied();
    const out = await sweep();
    assert.equal(out.dropped, 2);
    assert.equal(reconcileSeen().length, 0);
    assert.equal((await openRows('s-rc-old')).length, 0);
  });

  test('the sweep reads the index with Query and GetItem only: never a Scan', async () => {
    await submitUnknown('s-rc-query', K('key-rc-query1'));
    reply = (req) => (RECONCILE.test(req.url) ? applied() : { status: 404, body: {} });
    const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
    const original = DynamoDBDocumentClient.prototype.send;
    const sent: string[] = [];
    DynamoDBDocumentClient.prototype.send = function (this: unknown, command: unknown, ...rest) {
      sent.push((command as { constructor: { name: string } }).constructor.name);
      return (original as (...a: unknown[]) => unknown).call(this, command, ...rest);
    } as typeof original;
    try {
      assert.equal((await sweep()).recorded, 1);
    } finally {
      DynamoDBDocumentClient.prototype.send = original;
    }
    assert.ok(sent.includes('QueryCommand'), sent.join(', '));
    assert.equal(sent.filter((n) => /Scan/.test(n)).length, 0, `no scan: ${sent.join(', ')}`);
  });

  test('the sync Lambda\'s tenant run sweeps (reconcileCorrections); "Sync now" leaves it to the Lambda', async () => {
    await repo.putSeries(T, series('s-rc-run'));
    const at = new Date(Date.now() - 10 * 60_000).toISOString();
    const intent = {
      seriesId: 's-rc-run',
      fixtureId: 'f1',
      idempotencyKey: K('key-rc-run-01'),
      before: null,
      at,
      actor: { sub: 'sub-admin', email: 'office@union.test', role: 'admin' },
    };
    await repo.putCorrectionIntent(T, intent);
    const page = {
      version: 1,
      tenant: T,
      nextCursor: new Date().toISOString(),
      hasMore: false,
      fixtures: [],
    };
    reply = (req) => (RECONCILE.test(req.url) ? applied() : { status: 200, body: page });
    const deps = { repo, url: stubUrl, secret: SECRET, log: () => {} };
    // "Sync now" (no flag): not asked.
    seen = [];
    await runMod.runTenantSync(T, 'manual', deps);
    assert.equal(reconcileSeen().length, 0);
    // The Lambda's run (cron or queued): asked and recorded.
    const summary = await runMod.runTenantSync(T, 'manual', {
      ...deps,
      reconcileCorrections: true,
    });
    assert.equal(reconcileSeen().length, 1);
    assert.equal(summary.corrections?.recorded, 1);
    assert.equal((await entryOf('s-rc-run#f1')).length, 1);
  });
});
