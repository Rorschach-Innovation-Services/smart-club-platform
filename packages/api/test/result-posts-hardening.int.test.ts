/**
 * Results posts hardening (review fixes), against dynalite with the REAL repo, loader, diff,
 * cron and app:
 *
 *  - the cron checks results posts for a tenant without the medicoach sync (held notice sent);
 *  - the stored watch never names a player after a BAT change (the notice does), and carries a
 *    TTL 30 days after `watchUntil`;
 *  - a confirmation's notice is never sent after the response: a slow send keeps the route
 *    waiting; a closed gate claims nothing and leaves `checkDue` for the cron;
 *  - a check that throws flags its weekend `checkDue`;
 *  - a re-download drops `lastNotifiedSignature`, so the same change is news again;
 *  - "Mark as handled" stops a notice a racing check was about to claim;
 *  - the watched-weekend listing skips weekends too old to be watched;
 *  - a server fingerprint over the limits is refused (400 `rp-validation`), never stored;
 *  - one weekend's slide edits are capped in bytes.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type {
  ResultPostsSlideOverride,
  Series,
  StoredFixtureResult,
  StoredFixtureScorecard,
  TenantConfig,
} from '../src/types.js';
import { fingerprintPosts } from '../../engine/src/resultPostsDiff.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubResultPostsHardening';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';
delete process.env.FROM_EMAIL;
delete process.env.WHATSAPP_ACCESS_TOKEN;

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let watch: typeof import('../src/result-posts-watch.js');
let harness: typeof import('../src/local-harness.js');
let posts: typeof import('../src/result-posts.js');
let cron: typeof import('../src/medicoach-sync/cron.js');

/** The local stack's environment: the harness's test-only setters refuse anything else. */
const LOCAL = { STAGE: 'local', LOCAL_AUTH: '1' } as NodeJS.ProcessEnv;
const FROM = '2026-10-17';
const TO = '2026-10-18';
/** 10:00 SAST on the Monday after the weekend: inside the notice window. */
const IN = new Date('2026-10-19T08:00:00.000Z');
/** 21:00 SAST: quiet hours. */
const QUIET = new Date('2026-10-18T19:00:00.000Z');
const hours = (d: Date, h: number) => new Date(d.getTime() + h * 3_600_000);
const ORIGIN = 'https://dolphins.club.example.com';

type Notice = import('../src/result-posts-watch.js').ResultPostsNotice;
type NoticeResult = import('../src/result-posts-watch.js').ResultPostsNoticeResult;

const capture = (delayMs = 0) => {
  const sent: Notice[] = [];
  const done: Notice[] = [];
  const sendNotice = async (n: Notice): Promise<NoticeResult[]> => {
    sent.push(n);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    done.push(n);
    return n.channels.map((channel) => ({ channel, status: 'sent' }));
  };
  return { sent, done, sendNotice };
};

const P = (id: string, name: string) => ({ teamId: id, clubId: id, name });
const series = (fixtures: unknown[], names = ['Alpha', 'Bravo']): Series =>
  ({
    id: 's-premier',
    name: 's-premier',
    leagueKey: 'premier',
    startDate: '2026-09-01',
    teams: ['c1', 'c2'],
    participants: [P('c1', names[0]), P('c2', names[1])],
    fixtures,
    kind: 'series',
    maxOvers: 20,
    approved: true,
    released: true,
    releasedAt: '2026-09-01T00:00:00.000Z',
    version: 1,
  }) as unknown as Series;
const fx = (id: string, date: string) => ({
  id,
  round: 1,
  date,
  time: '10:00',
  home: 'c1',
  away: 'c2',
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
const config = (tenant: string, features: Record<string, boolean> = {}): TenantConfig =>
  ({
    tenant,
    branding: { name: 'KZN Coastal', title: 'KZN Coastal', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    features: { medicoachSync: true, resultPosts: true, ...features },
    resultPosts: { template: 'dolphins-pipeline' },
    leagues: [{ key: 'premier', label: 'Premier League', district: 'D' }],
  }) as unknown as TenantConfig;
const EXTRAS = { byes: 0, legByes: 0, wides: 0, noBalls: 0, penalties: 0, total: 0 };
/** Alpha's innings with one batter (`batter`, `runs`*), Bravo's with one bowler. */
const card = (f: string, batter: string, runs: number): StoredFixtureScorecard => ({
  seriesId: 's-premier',
  fixtureId: f,
  medicoachMatchId: `m-${f}`,
  medicoachTournamentId: 't-1',
  schemaVersion: 1,
  fetchedAt: '2026-10-18T18:00:00.000Z',
  available: true,
  innings: [
    {
      battingTeamName: 'Alpha',
      totalRuns: 160,
      wickets: 5,
      overs: '20',
      extras: EXTRAS,
      batters: [
        {
          order: 1,
          name: batter,
          runs,
          ballsFaced: 50,
          fours: 8,
          sixes: 2,
          strikeRate: 160,
          howOut: 'not out',
        },
      ],
      bowlers: [],
      fallOfWickets: [],
    },
    {
      battingTeamName: 'Bravo',
      totalRuns: 120,
      wickets: 9,
      overs: '20',
      extras: EXTRAS,
      batters: [],
      bowlers: [],
      fallOfWickets: [],
    },
  ],
});

const admin = async (tenant: string, sub: string) =>
  repo.putUser({
    sub,
    email: `${sub}@example.com`,
    memberships: [{ tenantId: tenant, role: 'admin', clubIds: [] }],
    onboardingSeen: {},
  });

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

/** A tenant with one result in the 17–18 Oct weekend, downloaded by `${T}-a1` at 18 Oct 18:00Z. */
const seed = async (T: string, features: Record<string, boolean> = {}) => {
  await repo.putTenantConfig(config(T, features));
  await repo.putSeries(T, series([fx('f1', FROM)]));
  await repo.putFixtureResultIfNewer(T, result(T, 'f1', `${FROM}T16:00:00.000Z`));
  await admin(T, `${T}-a1`);
  await download(T, FROM, TO, `${T}-a1`, new Date(`${TO}T18:00:00.000Z`));
};
/** Change f1's home score (a newer result). */
const rescore = (T: string, at: string, homeScore: string) =>
  repo.putFixtureResultIfNewer(T, result(T, 'f1', at, { homeScore }));

const SYNC = {
  kind: 'sync' as const,
  summary: { status: 'ok', counts: { resultsStored: 1, resultsCleared: 0 } },
};
const quiet = { log: () => {}, captureException: () => {} };
const opts = (now: Date, sendNotice: (n: Notice) => Promise<NoticeResult[]>) => ({
  now: () => now,
  linkOrigin: async () => ORIGIN,
  whatsappTemplateStatus: () => 'registered',
  sendNotice,
  ...quiet,
});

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
  cron = await import('../src/medicoach-sync/cron.js');
});

after(async () => {
  harness.setResultPostsNoticeSender(null);
  harness.setResultPostsConfirmWaitMs(null);
  harness.setResultPostsClock(null);
  await stopDynalite(ddb);
});

// First: the cron lists EVERY tenant, so this runs before any other tenant exists.
describe('the cron without the medicoach sync', () => {
  test('a resultPosts-on, medicoachSync-off tenant gets its held notice sent by the cron', async () => {
    const T = 't-nosync';
    await seed(T, { medicoachSync: false });
    await rescore(T, `${FROM}T17:00:00.000Z`, '170/5 (20)');
    const { sent, sendNotice } = capture();
    // Quiet hours: the change is found and stored, the notice held.
    const held = await watch.checkResultPostsChanges(T, SYNC, { repo, ...opts(QUIET, sendNotice) });
    assert.equal(held.held, 1);
    assert.equal(sent.length, 0);

    harness.setResultPostsClock(IN.toISOString(), LOCAL);
    harness.setResultPostsNoticeSender(sendNotice, LOCAL);
    try {
      await cron.runAllTenants();
    } finally {
      harness.setResultPostsClock(null);
      harness.setResultPostsNoticeSender(null);
    }
    assert.equal(sent.length, 1);
    assert.deepEqual(
      sent.map((n) => n.recipient.sub),
      [`${T}-a1`],
    );
    assert.ok(sent[0].lines.some((l) => l.includes('score 160/5 → 170/5')));
  });
});

describe('the cron when the medicoach pull fails', () => {
  test('a medicoachSync + resultPosts tenant still gets its results-posts check (held notice sent)', async () => {
    const T = 't-pullfails';
    await seed(T);
    await rescore(T, `${FROM}T17:00:00.000Z`, '175/5 (20)');
    const { sent, sendNotice } = capture();
    const held = await watch.checkResultPostsChanges(T, SYNC, { repo, ...opts(QUIET, sendNotice) });
    assert.equal(held.held, 1);

    // Medicoach is down: nothing listens on this port, so the pull throws.
    const env = { url: process.env.MEDICOACH_SYNC_URL, secret: process.env.MEDICOACH_SYNC_SECRET };
    process.env.MEDICOACH_SYNC_URL = `http://127.0.0.1:${await freePort()}`;
    process.env.MEDICOACH_SYNC_SECRET = 'test-secret';
    harness.setResultPostsClock(IN.toISOString(), LOCAL);
    harness.setResultPostsNoticeSender(sendNotice, LOCAL);
    const error = console.error;
    console.error = () => {};
    try {
      await assert.rejects(
        cron.runAllTenants(),
        /medicoach sync failed for 1 tenant\(s\): t-pullfails/,
      );
    } finally {
      console.error = error;
      harness.setResultPostsClock(null);
      harness.setResultPostsNoticeSender(null);
      if (env.url === undefined) delete process.env.MEDICOACH_SYNC_URL;
      else process.env.MEDICOACH_SYNC_URL = env.url;
      if (env.secret === undefined) delete process.env.MEDICOACH_SYNC_SECRET;
      else process.env.MEDICOACH_SYNC_SECRET = env.secret;
    }
    assert.deepEqual(
      sent.map((n) => n.recipient.sub),
      [`${T}-a1`],
    );
    assert.ok(sent[0].lines.some((l) => l.includes('score 160/5 → 175/5')));
  });
});

describe('POPIA: stored change lines never name a player', () => {
  test('after a BAT change the watch item holds no player name; the notice names the new top batter', async () => {
    const T = 't-popia';
    await repo.putTenantConfig(config(T));
    await repo.putSeries(T, series([fx('f1', FROM)]));
    await repo.putFixtureResultIfNewer(T, result(T, 'f1', `${FROM}T16:00:00.000Z`));
    await repo.putFixtureScorecard(T, card('f1', 'Ann Opener', 80));
    await admin(T, `${T}-a1`);
    await download(T, FROM, TO, `${T}-a1`, new Date(`${TO}T18:00:00.000Z`));
    await repo.putFixtureScorecard(T, card('f1', 'Zanele Mkhize', 95));

    const { sent, sendNotice } = capture();
    const s = await watch.checkResultPostsChanges(T, SYNC, { repo, ...opts(IN, sendNotice) });
    assert.equal(s.notified, 1);
    assert.ok(
      sent[0].lines.some((l) => l === 'Alpha v Bravo: top batter changed (now Zanele Mkhize 95*)'),
      sent[0].lines.join('\n'),
    );
    const w = (await repo.getResultPostsWatch(T, FROM))!;
    const json = JSON.stringify(w);
    for (const name of ['Zanele Mkhize', 'Ann Opener']) assert.ok(!json.includes(name), name);
    assert.ok(w.pendingChanges!.lines.includes('Alpha v Bravo: top batter changed'));

    // "Mark as handled" stores the name-free lines too.
    const res = await app.request('/admin/result-posts/handled', {
      method: 'POST',
      headers: {
        'x-tenant': T,
        'x-dev-auth': devAuth(`${T}-a1`, T),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ from: FROM }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok(!JSON.stringify(await repo.getResultPostsWatch(T, FROM)).includes('Zanele'));
  });

  test('a download sets a DynamoDB TTL 30 days after watchUntil', async () => {
    const T = 't-ttl';
    await seed(T);
    const w = (await repo.getResultPostsWatch(T, FROM))!;
    assert.equal(
      w.expiresAt,
      Math.floor(Date.parse('2026-10-25T21:59:59.999Z') / 1000) + 2_592_000,
    );
  });
});

describe('a confirmation never sends after its response', () => {
  /** A weekend inside its watch window today, whatever day the suite runs. */
  const day = (offset: number) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + offset);
    return d.toISOString().slice(0, 10);
  };
  const seedToday = async (T: string) => {
    const from = day(-1);
    const to = day(0);
    await repo.putTenantConfig(config(T));
    await repo.putSeries(T, series([fx('f1', from)]));
    const recordedAt = `${from}T16:00:00.000Z`;
    await repo.putFixtureResultIfNewer(T, result(T, 'f1', recordedAt));
    await admin(T, `${T}-a1`);
    await download(T, from, to, `${T}-a1`, new Date(Date.now() - 60_000));
    return { from, recordedAt };
  };
  /** 12:00 SAST today: inside the notice window. */
  const noonToday = () => `${new Date().toISOString().slice(0, 10)}T10:00:00.000Z`;

  test('a notice claimed before the wait ends is finished before the route answers (slow sender)', async () => {
    const T = 't-slow';
    const { from, recordedAt } = await seedToday(T);
    const { sent, done, sendNotice } = capture(2_500);
    harness.setResultPostsClock(noonToday(), LOCAL);
    harness.setResultPostsNoticeSender(sendNotice, LOCAL);
    harness.setResultPostsConfirmWaitMs(1_500, LOCAL);
    try {
      const res = await app.request('/series/s-premier/fixtures/f1/result/confirm', {
        method: 'POST',
        headers: {
          'x-tenant': T,
          'x-dev-auth': devAuth(`${T}-a1`, T),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ recordedAt }),
      });
      assert.equal(res.status, 200, await res.clone().text());
      // Answered only once the claimed send finished (2.5 s, past the 1.5 s wait).
      assert.equal(sent.length, 1);
      assert.equal(done.length, 1, 'the send finished before the response');
      const w = (await repo.getResultPostsWatch(T, from))!;
      assert.equal(w.checkDue, undefined, 'check and notice done: flag cleared');
      assert.ok(w.notices?.some((r) => r.sub === `${T}-a1` && r.status === 'sent'));
    } finally {
      harness.setResultPostsConfirmWaitMs(null);
      harness.setResultPostsNoticeSender(null);
      harness.setResultPostsClock(null);
    }
  });

  test('once the gate closed nothing is claimed: checkDue stays for the cron', async () => {
    const T = 't-gate';
    const { from } = await seedToday(T);
    await repo.putResultConfirmation(T, {
      seriesId: 's-premier',
      fixtureId: 'f1',
      recordedAt: `${from}T16:00:00.000Z`,
      confirmedAt: new Date().toISOString(),
      confirmedBy: 'x',
    });
    const now = new Date(noonToday());
    const weekends = await watch.markResultPostsConfirmationDue(T, 's-premier', 'f1', {
      repo,
      now: () => now,
      ...quiet,
    });
    assert.equal(weekends.length, 1);
    const gate = watch.createResultPostsWaitGate();
    assert.equal(gate.close(), false, 'nothing entered: closed');
    const { sent, sendNotice } = capture();
    const s = await watch.checkResultPostsChanges(
      T,
      { kind: 'confirmation', seriesId: 's-premier', fixtureId: 'f1' },
      { repo, weekends, gate, ...opts(now, sendNotice) },
    );
    assert.equal(sent.length, 0);
    assert.equal(s.deferred, 1);
    const w = (await repo.getResultPostsWatch(T, from))!;
    assert.ok(w.checkDue, 'left for the next cron run');
    assert.ok(w.pendingChanges?.lines.some((l) => l.includes('confirmed by the office')));
    assert.equal(w.lastNotifiedAt, undefined, 'nobody claimed');
  });
});

describe('failures and races', () => {
  test('a check that throws flags its weekend checkDue', async () => {
    const T = 't-throws';
    await seed(T);
    const failing = {
      ...repo,
      getFixtureScorecard: async () => {
        throw new Error('boom');
      },
    } as typeof repo;
    const { sendNotice } = capture();
    const s = await watch.checkResultPostsChanges(T, SYNC, {
      repo: failing,
      ...opts(IN, sendNotice),
    });
    assert.equal(s.failed, 1);
    assert.ok((await repo.getResultPostsWatch(T, FROM))!.checkDue);
  });

  test('after a re-download the same change is notified again', async () => {
    const T = 't-redownload';
    await seed(T);
    const { sent, sendNotice } = capture();
    await rescore(T, `${FROM}T17:00:00.000Z`, '170/5 (20)');
    await watch.checkResultPostsChanges(T, SYNC, { repo, ...opts(IN, sendNotice) });
    assert.equal(sent.length, 1);
    // Back to 160/5, downloaded again; then the same change to 170/5.
    await rescore(T, `${FROM}T18:00:00.000Z`, '160/5 (20)');
    await download(T, FROM, TO, `${T}-a1`, hours(IN, 1));
    await rescore(T, `${FROM}T19:00:00.000Z`, '170/5 (20)');
    // A day later: past the 12-hour throttle (kept across downloads), inside the window.
    const s = await watch.checkResultPostsChanges(T, SYNC, {
      repo,
      ...opts(hours(IN, 24), sendNotice),
    });
    assert.equal(s.notified, 1);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].lines.join('\n'), sent[0].lines.join('\n'), 'the same change');
  });

  test('"Mark as handled" during a check stops the notice that check was about to claim', async () => {
    const T = 't-handled';
    await seed(T);
    await rescore(T, `${FROM}T17:00:00.000Z`, '170/5 (20)');
    const racing = {
      ...repo,
      setResultPostsPendingChanges: async (
        ...a: Parameters<typeof repo.setResultPostsPendingChanges>
      ) => {
        const ok = await repo.setResultPostsPendingChanges(...a);
        // An admin marks exactly these changes handled while the check carries on.
        if (a[3]) await repo.markResultPostsHandled(a[0], a[1], a[3].signature);
        return ok;
      },
    } as typeof repo;
    const { sent, sendNotice } = capture();
    const s = await watch.checkResultPostsChanges(T, SYNC, {
      repo: racing,
      ...opts(IN, sendNotice),
    });
    assert.equal(sent.length, 0);
    assert.equal(s.notified, 0);
  });

  test('the watched listing skips weekends too old to still be watched', async () => {
    const T = 't-listing';
    await seed(T);
    // An inconsistent item (an old weekend claiming a far watchUntil) is never even read.
    await repo.putResultPostsDownload(T, {
      from: '2026-08-01',
      to: '2026-08-02',
      fingerprint: { v: 1 } as never,
      downloadedAt: '2026-08-03T07:00:00.000Z',
      downloadedBy: { sub: 'x' },
      watchUntil: '2027-01-01T00:00:00.000Z',
    });
    const listed = await repo.listWatchedResultPosts(T, IN.toISOString());
    assert.deepEqual(
      listed.map((w) => w.from),
      [FROM],
    );
    assert.equal((await repo.listResultPostsWatches(T)).length, 2);
  });
});

describe('validation', () => {
  test('a server fingerprint over the limits is refused (400 rp-validation), never stored', async () => {
    const T = 't-longname';
    await repo.putTenantConfig(config(T));
    await repo.putSeries(T, series([fx('f1', FROM)], ['A'.repeat(250), 'Bravo']));
    await repo.putFixtureResultIfNewer(T, result(T, 'f1', `${FROM}T16:00:00.000Z`));
    const res = await app.request('/admin/result-posts/downloads', {
      method: 'POST',
      headers: {
        'x-tenant': T,
        'x-dev-auth': devAuth(`${T}-a1`, T),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: FROM,
        to: TO,
        fingerprint: { v: 1, from: FROM, to: TO, slides: {}, cards: {}, logs: {} },
      }),
    });
    assert.equal(res.status, 400, await res.clone().text());
    const body = (await res.json()) as { code: string; error: string };
    assert.equal(body.code, 'rp-validation');
    assert.match(body.error, /too big to track/);
    assert.equal(await repo.getResultPostsWatch(T, FROM), null);
  });

  test('one weekend’s slide edits are capped in bytes: "Too many edits for one weekend"', () => {
    const big: Record<string, ResultPostsSlideOverride> = {};
    for (let i = 1; i <= 240; i++)
      big[`results:premier:group-1:${i}`] = {
        title: '😀'.repeat(posts.RESULT_POSTS_TITLE_MAX),
        highlight: '😀'.repeat(posts.RESULT_POSTS_HIGHLIGHT_MAX),
      };
    assert.ok(Object.keys(big).length < posts.RESULT_POSTS_MAX_EDITED_SLIDES);
    assert.throws(
      () => posts.applySlidePatch(big, 'results:premier:group-2:1', { title: 'One more' }),
      (err: { status?: number; message?: string; code?: string }) =>
        /Too many edits for one weekend/.test(String(err.message)),
    );
    // A small weekend is fine.
    assert.ok(posts.applySlidePatch({}, 'results:premier:group-2:1', { title: 'One more' }));
  });
});
