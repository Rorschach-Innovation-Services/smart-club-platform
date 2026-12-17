/**
 * Results posts reliability, against dynalite with the REAL repo, loader, diff and app:
 *
 *  - a platform operator who downloaded is alerted (email, and WhatsApp with a cell) without
 *    an admin membership of the union; a user who is neither admin nor operator is skipped;
 *  - a confirmation first flags the weekend `checkDue`; an inline check that runs out of time
 *    leaves it, and the next cron run (nothing pulled) checks the weekend and sends the alert;
 *    a check that finishes clears it;
 *  - "Sync now" takes an optional `{ from, to }`: validated (400 `sync-validation`), and the
 *    scorecard sweep fetches that window's fixtures first, within its cap and deadline.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { Series, StoredFixtureResult, TenantConfig } from '../src/types.js';
import { fingerprintPosts } from '../../engine/src/resultPostsDiff.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubResultPostsReliability';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';
delete process.env.FROM_EMAIL;
delete process.env.WHATSAPP_ACCESS_TOKEN;

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let watch: typeof import('../src/result-posts-watch.js');
let harness: typeof import('../src/local-harness.js');
/** The local stack's environment: the harness's test-only setters refuse anything else. */
const LOCAL = { STAGE: 'local', LOCAL_AUTH: '1' } as NodeJS.ProcessEnv;
let posts: typeof import('../src/result-posts.js');
let run: typeof import('../src/medicoach-sync/run.js');
let scorecards: typeof import('../src/medicoach-sync/scorecard-fetch.js');

const FROM = '2026-10-17';
const TO = '2026-10-18';
/** 10:00 SAST on the Monday after the weekend: inside the notice window. */
const IN = new Date('2026-10-19T08:00:00.000Z');
const ORIGIN = 'https://dolphins.club.example.com';

type Notice = import('../src/result-posts-watch.js').ResultPostsNotice;
type NoticeResult = import('../src/result-posts-watch.js').ResultPostsNoticeResult;

const capture = () => {
  const sent: Notice[] = [];
  const sendNotice = async (n: Notice): Promise<NoticeResult[]> => {
    sent.push(n);
    return n.channels.map((channel) => ({ channel, status: 'sent' }));
  };
  return { sent, sendNotice };
};

const P = (id: string, name: string) => ({ teamId: id, clubId: id, name });
const series = (fixtures: unknown[]): Series =>
  ({
    id: 's-premier',
    name: 's-premier',
    leagueKey: 'premier',
    startDate: '2026-09-01',
    teams: ['c1', 'c2', 'c3', 'c4'],
    participants: [P('c1', 'Alpha'), P('c2', 'Bravo'), P('c3', 'Charlie'), P('c4', 'Delta')],
    fixtures,
    kind: 'series',
    maxOvers: 20,
    approved: true,
    released: true,
    releasedAt: '2026-09-01T00:00:00.000Z',
    version: 1,
  }) as unknown as Series;
const fx = (id: string, date: string, home = 'c1', away = 'c2') => ({
  id,
  round: 1,
  date,
  time: '10:00',
  home,
  away,
});
const result = (
  tenant: string,
  f: string,
  at: string,
  over: Partial<StoredFixtureResult> = {},
): StoredFixtureResult => ({
  seriesId: 's-premier',
  fixtureId: f,
  ref: `smartclub:${tenant}:fixture:s-premier:${f}`,
  orderAt: at,
  recordedAt: at,
  resultSource: 'live',
  noResult: false,
  storedAt: at,
  homeScore: '160/5 (20)',
  awayScore: '120/9 (20)',
  winner: 'home',
  summary: 'won by 40 runs',
  ...over,
});
const config = (tenant: string): TenantConfig =>
  ({
    tenant,
    branding: { name: 'KZN Coastal', title: 'KZN Coastal', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    features: { medicoachSync: true, resultPosts: true },
    resultPosts: { template: 'dolphins-pipeline' },
    leagues: [{ key: 'premier', label: 'Premier League', district: 'D' }],
  }) as unknown as TenantConfig;

const download = async (tenant: string, from: string, to: string, sub: string, at: Date) => {
  const built = await posts.loadWeekendPosts(tenant, from, to, { repo, now: () => at });
  await repo.putResultPostsDownload(tenant, {
    from,
    to,
    fingerprint: fingerprintPosts(built),
    downloadedAt: at.toISOString(),
    downloadedBy: { sub },
    watchUntil: posts.resultPostsWatchUntil(to),
  });
};

const devAuth = (sub: string, tenant: string) =>
  Buffer.from(
    JSON.stringify({
      sub,
      email: `${sub}@example.com`,
      memberships: [{ tenantId: tenant, role: 'admin', clubIds: [] }],
    }),
  ).toString('base64');

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
  ({ app } = await import('../src/index.js'));
  watch = await import('../src/result-posts-watch.js');
  harness = await import('../src/local-harness.js');
  posts = await import('../src/result-posts.js');
  run = await import('../src/medicoach-sync/run.js');
  scorecards = await import('../src/medicoach-sync/scorecard-fetch.js');
});

after(async () => {
  harness.setResultPostsNoticeSender(null);
  harness.setResultPostsConfirmWaitMs(null);
  await stopDynalite(ddb);
});

describe('operators are alerted', () => {
  test('an operator who downloaded gets the notice; someone neither admin nor operator does not', async () => {
    const T = 't-operator';
    await repo.putTenantConfig(config(T));
    await repo.putSeries(T, series([fx('f1', FROM)]));
    await repo.putFixtureResultIfNewer(T, result(T, 'f1', `${FROM}T16:00:00.000Z`));
    await repo.putUser({
      sub: 'op-1',
      email: 'op-1@platform.example.com',
      memberships: [{ tenantId: '*', role: 'operator', clubIds: [] }],
      onboardingSeen: {},
      cell: '+27825550199',
    });
    await repo.putUser({
      sub: 'rep-1',
      email: 'rep-1@example.com',
      memberships: [{ tenantId: T, role: 'rep', clubIds: ['c1'] }],
      onboardingSeen: {},
    });
    const at = new Date(`${TO}T18:00:00.000Z`);
    await download(T, FROM, TO, 'op-1', at);
    await download(T, FROM, TO, 'rep-1', at);
    await repo.putFixtureResultIfNewer(
      T,
      result(T, 'f1', `${FROM}T17:00:00.000Z`, { homeScore: '170/5 (20)' }),
    );
    const { sent, sendNotice } = capture();
    const s = await watch.checkResultPostsChanges(
      T,
      { kind: 'sync', summary: { status: 'ok', counts: { resultsStored: 1, resultsCleared: 0 } } },
      {
        repo,
        now: () => IN,
        linkOrigin: async () => ORIGIN,
        whatsappTemplateStatus: () => 'registered',
        log: () => {},
        captureException: () => {},
        sendNotice,
      },
    );
    assert.equal(s.notified, 1);
    assert.deepEqual(
      sent.map((n) => n.recipient.sub),
      ['op-1'],
    );
    assert.deepEqual(sent[0].channels, ['email', 'whatsapp']);
    assert.equal(sent[0].recipient.email, 'op-1@platform.example.com');
    assert.equal(sent[0].recipient.cell, '+27825550199');
    const w = (await repo.getResultPostsWatch(T, FROM))!;
    assert.ok(
      w.notices!.some(
        (r) => r.sub === 'rep-1' && r.status === 'skipped' && r.reason === 'not-admin',
      ),
    );
    assert.ok(!w.notices!.some((r) => r.sub === 'op-1' && r.reason === 'not-admin'));
  });
});

describe('confirmation check reliability', () => {
  /** A weekend inside its watch window today, whatever day the suite runs. */
  const day = (offset: number) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + offset);
    return d.toISOString().slice(0, 10);
  };

  const seedRoute = async (T: string) => {
    const from = day(-1);
    const to = day(0);
    await repo.putTenantConfig(config(T));
    await repo.putSeries(T, series([fx('f1', from)]));
    const recordedAt = `${from}T16:00:00.000Z`;
    await repo.putFixtureResultIfNewer(T, result(T, 'f1', recordedAt));
    await repo.putUser({
      sub: `${T}-a1`,
      email: `${T}-a1@example.com`,
      memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
      onboardingSeen: {},
    });
    await download(T, from, to, `${T}-a1`, new Date(Date.now() - 60_000));
    return { from, to, recordedAt };
  };

  const confirm = (T: string, recordedAt: string) =>
    app.request('/series/s-premier/fixtures/f1/result/confirm', {
      method: 'POST',
      headers: {
        'x-tenant': T,
        'x-dev-auth': devAuth(`${T}-a1`, T),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ recordedAt }),
    });

  test('an inline check that runs out of time leaves checkDue; the next cron run sends the alert', async () => {
    const T = 't-timeout';
    const { from, recordedAt } = await seedRoute(T);
    const { sent, sendNotice } = capture();
    harness.setResultPostsNoticeSender(sendNotice, LOCAL);
    harness.setResultPostsConfirmWaitMs(0, LOCAL); // the inline check has no time at all
    try {
      const res = await confirm(T, recordedAt);
      assert.equal(res.status, 200, await res.clone().text());
      const w = (await repo.getResultPostsWatch(T, from))!;
      assert.ok(w.checkDue, 'flagged for the next cron run');
      assert.equal(w.pendingChanges, undefined, 'the inline check did not run');
      assert.equal(sent.length, 0);
    } finally {
      harness.setResultPostsConfirmWaitMs(null);
      harness.setResultPostsNoticeSender(null);
    }

    // The cron run pulls nothing (dry run), yet checks the flagged weekend and alerts.
    const noon = new Date(`${from}T00:00:00.000Z`);
    noon.setUTCDate(noon.getUTCDate() + 1);
    noon.setUTCHours(10); // 12:00 SAST, inside the notice window and the watch
    const summary = await run.runTenantSync(T, 'cron', {
      repo,
      url: '',
      secret: '',
      now: () => noon,
      log: () => {},
      resultPosts: {
        sendNotice,
        linkOrigin: async () => ORIGIN,
        whatsappTemplateStatus: () => 'registered',
      },
    });
    assert.equal(summary.resultPosts?.checked, 1);
    assert.equal(summary.resultPosts?.notified, 1);
    assert.equal(sent.length, 1);
    assert.ok(
      sent[0].lines.some((l) => l.includes('confirmed by the office')),
      sent[0].lines.join('\n'),
    );
    const after = (await repo.getResultPostsWatch(T, from))!;
    assert.ok(after.pendingChanges);
  });

  test('an inline check that finishes clears checkDue', async () => {
    const T = 't-inline';
    const { from, recordedAt } = await seedRoute(T);
    const { sendNotice } = capture();
    harness.setResultPostsNoticeSender(sendNotice, LOCAL);
    try {
      const res = await confirm(T, recordedAt);
      assert.equal(res.status, 200, await res.clone().text());
    } finally {
      harness.setResultPostsNoticeSender(null);
    }
    const w = (await repo.getResultPostsWatch(T, from))!;
    assert.equal(w.checkDue, undefined);
    assert.ok(w.pendingChanges?.lines.some((l) => l.includes('confirmed by the office')));
  });

  test('markResultPostsConfirmationDue flags only the weekend that holds the fixture', async () => {
    const T = 't-flag';
    await repo.putTenantConfig(config(T));
    await repo.putSeries(T, series([fx('f1', FROM), fx('f2', '2026-10-24')]));
    await repo.putFixtureResultIfNewer(T, result(T, 'f1', `${FROM}T16:00:00.000Z`));
    const at = new Date(`${TO}T18:00:00.000Z`);
    await download(T, FROM, TO, 'x', at);
    await download(T, '2026-10-24', '2026-10-25', 'x', at);
    const flagged = await watch.markResultPostsConfirmationDue(T, 's-premier', 'f1', {
      repo,
      now: () => IN,
      log: () => {},
    });
    assert.deepEqual(
      flagged.map((w) => w.from),
      [FROM],
    );
    assert.ok(flagged[0].checkDue, 'returned with its flag, for the inline check');
    assert.ok((await repo.getResultPostsWatch(T, FROM))!.checkDue);
    assert.equal((await repo.getResultPostsWatch(T, '2026-10-24'))!.checkDue, undefined);
    assert.deepEqual(
      await watch.markResultPostsConfirmationDue(T, 's-premier', 'nope', { repo, now: () => IN }),
      [],
    );
  });
});

describe('"Sync now" with a weekend', () => {
  const syncNow = (T: string, body?: string) =>
    app.request('/integrations/medicoach/sync-now', {
      method: 'POST',
      headers: {
        'x-tenant': T,
        'x-dev-auth': devAuth(`${T}-a1`, T),
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body }),
    });

  test('the window is validated (400 sync-validation); none, or a good one, runs', async () => {
    const T = 't-syncnow';
    await repo.putTenantConfig(config(T));
    for (const [body, pattern] of [
      ['{nope', /could not be read/],
      [JSON.stringify({ from: FROM }), /first and a last day/],
      [JSON.stringify({ from: 'soon', to: TO }), /real dates/],
      [JSON.stringify({ from: TO, to: FROM }), /must not be after/],
      [JSON.stringify({ from: '2026-10-01', to: '2026-10-16' }), /at most 14 days/],
    ] as const) {
      const r = await syncNow(T, body);
      const text = await r.text();
      assert.equal(r.status, 400, `${body}: ${text}`);
      const b = JSON.parse(text) as { error: string; code: string };
      assert.equal(b.code, 'sync-validation');
      assert.match(b.error, pattern);
    }
    for (const body of [undefined, '', '{}', JSON.stringify({ from: FROM, to: TO })]) {
      const r = await syncNow(T, body);
      assert.equal(r.status, 200, `${body}: ${await r.clone().text()}`);
    }
  });

  test('the sweep fetches the window’s fixtures first, within its cap and deadline', async () => {
    const T = 't-priority';
    const now = new Date('2026-10-19T08:00:00.000Z');
    await repo.putTenantConfig(config(T));
    await repo.putSeries(
      T,
      series([fx('old', '2026-10-10'), fx('wk1', FROM), fx('wk2', TO), fx('later', '2026-10-19')]),
    );
    // The weekend's results were recorded EARLIER than the others, so by default they'd go last.
    const ids = (f: string) => ({ medicoachMatchId: `m-${f}`, medicoachTournamentId: 't-1' });
    await repo.putFixtureResultIfNewer(T, result(T, 'wk1', '2026-10-18T09:00:00.000Z', ids('wk1')));
    await repo.putFixtureResultIfNewer(T, result(T, 'wk2', '2026-10-18T09:30:00.000Z', ids('wk2')));
    await repo.putFixtureResultIfNewer(T, result(T, 'old', '2026-10-18T10:00:00.000Z', ids('old')));
    await repo.putFixtureResultIfNewer(
      T,
      result(T, 'later', '2026-10-19T07:00:00.000Z', ids('later')),
    );
    const order: string[] = [];
    const fetchStub = (async (url: string) => {
      order.push(String(url).match(/matches\/m-([^/]+)\/scorecard/)![1]);
      return new Response('{"error":"Match not found"}', { status: 404 });
    }) as typeof fetch;
    const deps = {
      repo,
      url: 'https://medicoach.example.com',
      secret: 'secret',
      fetch: fetchStub,
      now: () => now,
      log: () => {},
    };

    // Default: newest result first.
    await scorecards.sweepScorecards(deps, T);
    assert.deepEqual(order, ['later', 'old', 'wk2', 'wk1']);

    // With the weekend: its fixtures first (newest first within it), then the rest.
    for (const f of ['wk1', 'wk2', 'old', 'later'])
      await repo.deleteFixtureScorecard(T, 's-premier', f);
    order.length = 0;
    const s = await scorecards.sweepScorecards(deps, T, { priority: { from: FROM, to: TO } });
    assert.deepEqual(order, ['wk2', 'wk1', 'later', 'old']);
    assert.equal(s.fetched, 4);

    // Past the deadline nothing new starts.
    for (const f of ['wk1', 'wk2', 'old', 'later'])
      await repo.deleteFixtureScorecard(T, 's-premier', f);
    order.length = 0;
    await scorecards.sweepScorecards(deps, T, {
      priority: { from: FROM, to: TO },
      deadlineMs: Date.now() - 1,
    });
    assert.deepEqual(order, []);
  });
});
