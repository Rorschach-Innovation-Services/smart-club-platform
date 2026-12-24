import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  CHANGES_PATH,
  LIVE_PATH,
  MATCHES_PATH,
  SUMMARY_CORRECTION_PATH_PREFIX,
  parseSyncKeyring,
  verifySyncRequest,
  type FixtureChange,
  type SyncKeyring,
  type SyncResult,
} from '../../packages/api/src/medicoach-sync-contract';
import type { InningsScorecardWire } from '../../packages/api/src/medicoach-sync-contract';
import { medicoachVerifiedPathAndQuery } from '../../packages/api/test/medicoach-mirror';

/**
 * TEST-ONLY stub of medicoach's sync API for the results-posts e2e suite. It serves the
 * contract endpoints the API's puller and scorecard fetch call, and refuses (401) any request
 * whose HMAC signature (X-Sync-Timestamp / X-Sync-Signature, medicoach-sync-contract.ts) does
 * not verify: legacy v1 against the shared secret, or sync auth v2 (contract §10, an
 * `X-Sync-Key-Id`) against the key of that id, which must be bound to the request's tenant
 * (`opts.keyring`, default: the `MEDICOACH_SYNC_KEYS` the API is started with):
 *
 *   GET /integrations/smartclub/changes?tenant=&since=&limit=   an incremental, paged feed
 *   GET /integrations/smartclub/matches/:id/scorecard?…         one match's scorecard (or 404)
 *   GET /integrations/smartclub/live?tenant=&date=              no live matches
 *   GET  …/fixtures/:ref/summary-correction?tenant=            §9 prefill (when one is set)
 *   POST …/fixtures/:ref/summary-correction                    §9 submit: answers the set
 *        result and publishes it on the feed, as medicoach's own confirm would
 *   POST …/fixtures/:ref/summary-correction/reconcile          §9 reconcile: `applied: false`
 *
 * Its state is changed while it runs through an unsigned control API on the same port
 * (`/__stub/…`, loopback only), so specs in Playwright workers can drive it while the server
 * itself lives in the runner (global-setup.ts starts it, global-teardown.ts stops it):
 *
 *   POST /__stub/reset                       forget every change, card, failure and delay
 *   PUT  /__stub/fixture      FixtureChange  publish (or re-publish) a fixture change
 *   PUT  /__stub/scorecard    { matchId, card | null }   set (or drop → 404) a match's card
 *   POST /__stub/fail         { status | null }          answer /changes with this HTTP status
 *   POST /__stub/delay        { changesMs?, scorecardMs? }
 *   POST /__stub/page-size    { size | null }            cap a /changes page (forces paging)
 *   GET  /__stub/requests                    what the API asked for, and whether it was signed
 *   PUT  /__stub/correction   { ref, prefill, result }   arm §9 for a fixture: the GET's `data`
 *        and the corrected result (scores, winner, method, summary) the POST applies
 *   GET  /__stub/corrections                 the §9 POST bodies received
 *
 * The feed is incremental like medicoach's: every publish gets the next sequence number; the
 * cursor is `stub-<seq>` and a pull returns the changes after it. Sequence numbers start at the
 * stub's boot time in ms, so a cursor the API stored in an earlier run never hides new changes.
 */

export interface StubScorecard {
  available: boolean;
  matchId: string;
  matchState?: string;
  innings?: InningsScorecardWire[];
}

interface Published {
  seq: number;
  change: FixtureChange;
}

export interface StubRequestLog {
  method: string;
  path: string;
  verified: boolean;
  status: number;
}

/** A §9 correction armed for one fixture ref (PUT /__stub/correction). */
export interface StubCorrection {
  ref: string;
  /** The GET's `data` (a ResultCorrectionPrefill). */
  prefill: Record<string, unknown>;
  /** What the POST applies: §1's result fields for the corrected card. */
  result: Pick<SyncResult, 'homeScore' | 'awayScore' | 'winner' | 'method' | 'summary'>;
}

export interface MedicoachStub {
  url: string;
  close: () => Promise<void>;
}

const json = (res: ServerResponse, status: number, body: unknown) =>
  void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function startMedicoachStub(opts: {
  port: number;
  secret: string;
  host?: string;
  /** v2 keys by tenant; default parsed from MEDICOACH_SYNC_KEYS (empty ⇒ v1 only). */
  keyring?: SyncKeyring;
}): Promise<MedicoachStub> {
  const keyring = opts.keyring ?? parseSyncKeyring(process.env.MEDICOACH_SYNC_KEYS).keyring;
  let seq = Date.now();
  let feed = new Map<string, Published>(); // by ref: the latest publish wins
  let cards = new Map<string, StubScorecard>();
  let failStatus: number | null = null;
  let delay = { changesMs: 0, scorecardMs: 0 };
  let pageSize: number | null = null;
  let log: StubRequestLog[] = [];
  let corrections = new Map<string, StubCorrection>();
  let correctionPosts: Array<{ ref: string; body: Record<string, unknown> }> = [];

  const reset = () => {
    feed = new Map();
    cards = new Map();
    failStatus = null;
    delay = { changesMs: 0, scorecardMs: 0 };
    pageSize = null;
    log = [];
    corrections = new Map();
    correctionPosts = [];
  };

  const control = async (req: IncomingMessage, res: ServerResponse, raw: string, path: string) => {
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const route = `${req.method} ${path}`;
    if (route === 'POST /__stub/reset') {
      reset();
      return json(res, 200, { ok: true });
    }
    if (route === 'PUT /__stub/fixture') {
      const change = body as unknown as FixtureChange;
      if (!change?.ref) return json(res, 400, { error: 'a FixtureChange with a ref' });
      seq += 1;
      feed.set(change.ref, { seq, change });
      return json(res, 200, { seq });
    }
    if (route === 'PUT /__stub/scorecard') {
      const { matchId, card } = body as { matchId?: string; card?: StubScorecard | null };
      if (!matchId) return json(res, 400, { error: 'matchId' });
      if (card) cards.set(matchId, card);
      else cards.delete(matchId);
      return json(res, 200, { ok: true });
    }
    if (route === 'POST /__stub/fail') {
      failStatus = typeof body.status === 'number' ? body.status : null;
      return json(res, 200, { failStatus });
    }
    if (route === 'POST /__stub/delay') {
      delay = {
        changesMs: Number(body.changesMs ?? 0),
        scorecardMs: Number(body.scorecardMs ?? 0),
      };
      return json(res, 200, delay);
    }
    if (route === 'POST /__stub/page-size') {
      pageSize = typeof body.size === 'number' ? body.size : null;
      return json(res, 200, { pageSize });
    }
    if (route === 'GET /__stub/requests') return json(res, 200, log);
    if (route === 'PUT /__stub/correction') {
      const c = body as unknown as StubCorrection;
      if (!c?.ref || !c.prefill || !c.result)
        return json(res, 400, { error: 'a correction with ref, prefill and result' });
      corrections.set(c.ref, c);
      return json(res, 200, { ok: true });
    }
    if (route === 'GET /__stub/corrections') return json(res, 200, correctionPosts);
    return json(res, 404, { error: `no stub control route ${route}` });
  };

  const contract = async (req: IncomingMessage, res: ServerResponse, raw: string) => {
    const pathAndQuery = req.url ?? '';
    const url = new URL(pathAndQuery, 'http://stub.local');
    // Verify like DEPLOYED medicoach: API Gateway hands the Lambda a decoded rawPath, so its
    // signedPathAndQuery(c.req.path, …) signs the percent-decoded path plus the raw query.
    // The tenant a v2 key must be bound to: the query's, else the JSON body's.
    let tenant = url.searchParams.get('tenant') ?? undefined;
    if (tenant === undefined && raw)
      try {
        const t = (JSON.parse(raw) as { tenant?: unknown }).tenant;
        if (typeof t === 'string') tenant = t;
      } catch {
        /* not JSON: no tenant */
      }
    const check = verifySyncRequest({
      secret: opts.secret,
      keyring,
      tenant,
      method: req.method ?? 'GET',
      pathAndQuery: medicoachVerifiedPathAndQuery(pathAndQuery),
      body: raw,
      timestampHeader: req.headers['x-sync-timestamp'] as string | undefined,
      signatureHeader: req.headers['x-sync-signature'] as string | undefined,
      keyIdHeader: req.headers['x-sync-key-id'] as string | undefined,
      nonceHeader: req.headers['x-sync-nonce'] as string | undefined,
    });
    const answer = (status: number, body: unknown) => {
      log.push({ method: req.method ?? 'GET', path: url.pathname, verified: check.ok, status });
      json(res, status, body);
    };
    if (!check.ok && check.reason === 'tenant-forbidden')
      return answer(403, {
        error: 'sync key not bound to this tenant',
        code: 'SYNC_KEY_TENANT_FORBIDDEN',
      });
    if (!check.ok) return answer(401, { error: `bad signature (${check.reason})` });

    if (req.method === 'GET' && url.pathname === CHANGES_PATH) {
      if (delay.changesMs) await sleep(delay.changesMs);
      if (failStatus) return answer(failStatus, { error: `stub failure ${failStatus}` });
      const tenant = url.searchParams.get('tenant') ?? '';
      const since = /^stub-(\d+)$/.exec(url.searchParams.get('since') ?? '');
      const after = since ? Number(since[1]) : 0;
      const limit = Math.max(1, Number(url.searchParams.get('limit') ?? 200));
      const size = Math.min(limit, pageSize ?? limit);
      const pending = [...feed.values()]
        .filter((p) => p.seq > after && p.change.ref.startsWith(`smartclub:${tenant}:`))
        .sort((a, b) => a.seq - b.seq);
      const page = pending.slice(0, size);
      const last = page.length ? page[page.length - 1].seq : after;
      return answer(200, {
        version: 1,
        tenant,
        nextCursor: `stub-${last}`,
        hasMore: pending.length > page.length,
        fixtures: page.map((p) => p.change),
      });
    }
    if (req.method === 'GET' && url.pathname.startsWith(`${MATCHES_PATH}/`)) {
      if (delay.scorecardMs) await sleep(delay.scorecardMs);
      const matchId = decodeURIComponent(url.pathname.split('/')[4] ?? '');
      const card = cards.get(matchId);
      return card ? answer(200, card) : answer(404, { error: 'no scorecard for this match' });
    }
    const corr = new RegExp(
      `^${SUMMARY_CORRECTION_PATH_PREFIX}/([^/]+)/summary-correction(/reconcile)?$`,
    ).exec(url.pathname);
    if (corr) {
      if (corr[2]) return answer(200, { data: { applied: false } });
      const ref = decodeURIComponent(corr[1]);
      const armed = corrections.get(ref);
      if (!armed) return answer(404, { error: 'not found', code: 'FIXTURE_NOT_FOUND' });
      if (req.method === 'GET') return answer(200, { data: armed.prefill });
      const sent = JSON.parse(raw) as Record<string, unknown>;
      correctionPosts.push({ ref, body: sent });
      // The corrected result goes on the feed, newer than anything stored (§9: byte for byte
      // what the POST answers), so the next pull brings it back.
      const recordedAt = new Date().toISOString();
      seq += 1;
      const previous = feed.get(ref)?.change;
      const change: FixtureChange = {
        ref,
        syncStamp: recordedAt,
        schedule: previous?.schedule ?? {
          scheduledTime: null,
          timeTbc: false,
          dateTbc: false,
          venue: null,
          postponed: false,
          cancelled: false,
          changedAt: '2026-01-01T00:00:00.000Z',
        },
        teams: previous?.teams ?? { homeRef: null, awayRef: null },
        result: {
          ...armed.result,
          noResult: false,
          source: 'live',
          recordedAt,
          scoringSide: 'home',
          captainRef: null,
          medicoachMatchUrl: null,
        },
        resultClearedAt: null,
      };
      feed.set(ref, { seq, change });
      const prev = armed.prefill.currentResult as { summary?: string } | null | undefined;
      return answer(200, {
        data: {
          confirmed: sent.draft,
          rev: Number(armed.prefill.rev ?? 0) + 1,
          resultText: armed.result.summary,
          previousResultText: prev?.summary ?? null,
          result: { recordedAt, ...armed.result },
          replay: false,
        },
      });
    }
    if (req.method === 'GET' && url.pathname === LIVE_PATH)
      return answer(200, {
        version: 1,
        tenant: url.searchParams.get('tenant') ?? '',
        date: url.searchParams.get('date') ?? '',
        generatedAt: new Date().toISOString(),
        matches: [],
      });
    return answer(404, { error: `the stub does not serve ${req.method} ${url.pathname}` });
  };

  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://stub.local').pathname;
      const handler = path.startsWith('/__stub/')
        ? control(req, res, raw, path)
        : contract(req, res, raw);
      handler.catch((err: unknown) => json(res, 500, { error: String(err) }));
    });
  });
  const host = opts.host ?? '127.0.0.1';
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () =>
      resolve({
        url: `http://${host}:${opts.port}`,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      }),
    );
  });
}
