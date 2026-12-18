/**
 * Results posts change alerts (plan Task 11) against dynalite with the REAL repo, loader and
 * diff: `checkResultPostsChanges` after a sync run or a confirmation, and its notices.
 *
 *  - a change notifies every downloader exactly once (email + a WhatsApp attempt), and the
 *    same signature, a handled signature, a final weekend or the feature off sends nothing;
 *  - quiet hours (before 07:00 / from 20:00 SAST) hold the notice, and a later in-window run
 *    with NO new data sends it; the 12-hour per-recipient throttle holds a second notice;
 *  - the real sender (dry-run: NOTIFY_DRY_RUN=1, nothing leaves the process) skips WhatsApp as
 *    template-pending while the template is pending (forced here: Meta approved
 *    `result_posts_changed_v1` on 18 Dec 2026), sends it once registered, `no-cell` without a cell and
 *    `no-link` without an origin — the email always goes;
 *  - an admin removed since the download is skipped (`not-admin`);
 *  - a loader failure never fails `runTenantSync`; a check out of time flags `checkDue` and the
 *    next cron run (even a dry run that pulled nothing) checks it;
 *  - the confirmation trigger checks only the weekend holding the fixture, and the confirm
 *    route stores the "confirmed by the office" change.
 *
 * Each test seeds its own tenant, so the throttle and notice state never leak between tests.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { Series, StoredFixtureResult, TenantConfig } from '../src/types.js';
import { fingerprintPosts } from '../../engine/src/resultPostsDiff.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubResultPostsAlerts';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1'; // belt and braces: the real senders never leave the process
delete process.env.FROM_EMAIL;
delete process.env.WHATSAPP_ACCESS_TOKEN;

let ddb: Server;
let repo: typeof import('../src/repo.js');
let watch: typeof import('../src/result-posts-watch.js');
let harness: typeof import('../src/local-harness.js');
/** The local stack's environment: the harness's test-only setters refuse anything else. */
const LOCAL = { STAGE: 'local', LOCAL_AUTH: '1' } as NodeJS.ProcessEnv;
let posts: typeof import('../src/result-posts.js');
let run: typeof import('../src/medicoach-sync/run.js');

const FROM = '2026-10-17';
const TO = '2026-10-18';
const NEXT_FROM = '2026-10-24';
const NEXT_TO = '2026-10-25';
/** 10:00 SAST on the Monday after the weekend: inside the notice window. */
const IN = new Date('2026-10-19T08:00:00.000Z');
/** 21:00 SAST: quiet hours. */
const QUIET = new Date('2026-10-19T19:00:00.000Z');
const hours = (d: Date, h: number) => new Date(d.getTime() + h * 3_600_000);
const ORIGIN = 'https://dolphins.club.example.com';

type Notice = import('../src/result-posts-watch.js').ResultPostsNotice;
type NoticeResult = import('../src/result-posts-watch.js').ResultPostsNoticeResult;

/** A capturing sender: every channel "sent". */
const capture = () => {
  const sent: Notice[] = [];
  const sendNotice = async (n: Notice): Promise<NoticeResult[]> => {
    sent.push(n);
    return n.channels.map((channel) => ({
      channel,
      status: 'sent',
      messageId: `m-${sent.length}`,
    }));
  };
  return { sent, sendNotice };
};

const SYNC_CHANGED = {
  kind: 'sync' as const,
  summary: { status: 'ok', counts: { resultsStored: 1, resultsCleared: 0 } },
};
const SYNC_QUIET = {
  kind: 'sync' as const,
  summary: { status: 'ok', counts: { resultsStored: 0, resultsCleared: 0 } },
};

const P = (id: string, name: string) => ({ teamId: id, clubId: id, name });
const series = (id: string, fixtures: unknown[]): Series =>
  ({
    id,
    name: id,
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
const fx = (id: string, date: string, home: string, away: string) => ({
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

const admin = (tenant: string, sub: string, cell?: string) =>
  repo.putUser({
    sub,
    email: `${sub}@example.com`,
    memberships: [{ tenantId: tenant, role: 'admin', clubIds: [] }],
    onboardingSeen: {},
    ...(cell ? { cell } : {}),
  });

/**
 * A tenant with two weekends of results, admins `a1` (with a cell) and `a2` (without), and
 * the 17–18 Oct weekend downloaded by both (as at Sunday evening).
 */
const seed = async (tenant: string, features: Record<string, boolean> = {}) => {
  await repo.putTenantConfig(config(tenant, features));
  await repo.putSeries(
    tenant,
    series('s-premier', [
      fx('f1', FROM, 'c1', 'c2'),
      fx('f2', TO, 'c3', 'c4'),
      fx('f3', NEXT_FROM, 'c1', 'c3'),
    ]),
  );
  await repo.putFixtureResultIfNewer(tenant, result(tenant, 'f1', `${FROM}T16:00:00.000Z`));
  await repo.putFixtureResultIfNewer(tenant, result(tenant, 'f2', `${TO}T14:00:00.000Z`));
  await repo.putFixtureResultIfNewer(tenant, result(tenant, 'f3', `${NEXT_FROM}T14:00:00.000Z`));
  await admin(tenant, `${tenant}-a1`, '082 555 0101');
  await admin(tenant, `${tenant}-a2`);
  await download(tenant, FROM, TO, `${tenant}-a1`);
  await download(tenant, FROM, TO, `${tenant}-a2`);
};

const download = async (tenant: string, from: string, to: string, sub: string) => {
  const at = new Date(`${to}T18:00:00.000Z`);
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

/** The score of f1 moves on (a later medicoach result). */
const changeScore = (tenant: string, runs: number, f = 'f1', date = FROM) =>
  repo.putFixtureResultIfNewer(
    tenant,
    // Later runs record later (a newer result replaces the stored one).
    result(tenant, f, `${date}T17:${String(runs - 150).padStart(2, '0')}:00.000Z`, {
      homeScore: `${runs}/5 (20)`,
    }),
  );

const check = (
  tenant: string,
  trigger: Parameters<typeof watch.checkResultPostsChanges>[1],
  at: Date,
  over: Partial<Parameters<typeof watch.checkResultPostsChanges>[2]> = {},
) =>
  watch.checkResultPostsChanges(tenant, trigger, {
    repo,
    now: () => at,
    linkOrigin: async () => ORIGIN,
    whatsappTemplateStatus: () => 'registered',
    log: () => {},
    captureException: () => {},
    ...over,
  });

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
  watch = await import('../src/result-posts-watch.js');
  harness = await import('../src/local-harness.js');
  posts = await import('../src/result-posts.js');
  run = await import('../src/medicoach-sync/run.js');
});

after(async () => {
  harness.setResultPostsNoticeSender(null);
  await stopDynalite(ddb);
});

describe('results posts alerts: who gets a notice, and when', () => {
  test('a change notifies each downloader exactly once, by email and WhatsApp', async () => {
    const T = 't-change';
    await seed(T);
    await changeScore(T, 170);
    const { sent, sendNotice } = capture();
    const s = await check(T, SYNC_CHANGED, IN, { sendNotice });
    assert.equal(s.checked, 1);
    assert.equal(s.changed, 1);
    assert.equal(s.notified, 2);
    assert.deepEqual(sent.map((n) => n.recipient.sub).sort(), [`${T}-a1`, `${T}-a2`]);
    const n = sent.find((x) => x.recipient.sub === `${T}-a1`)!;
    assert.deepEqual(n.channels, ['email', 'whatsapp']);
    assert.equal(n.recipient.email, `${T}-a1@example.com`);
    assert.equal(n.recipient.cell, '082 555 0101');
    assert.equal(n.orgName, 'KZN Coastal');
    assert.equal(n.weekendText, 'Sat 17 – Sun 18 Oct');
    assert.equal(n.link, `${ORIGIN}/admin/result_posts?from=${FROM}`);
    assert.ok(n.lines.includes('Alpha v Bravo: score 160/5 → 170/5'), n.lines.join('\n'));
    assert.equal(n.count, n.lines.length);

    const w = (await repo.getResultPostsWatch(T, FROM))!;
    assert.equal(w.pendingChanges?.count, n.count);
    assert.equal(w.lastNotifiedSignature, w.pendingChanges?.signature);
    assert.deepEqual(Object.keys(w.lastNotifiedAt ?? {}).sort(), [`${T}-a1`, `${T}-a2`]);
    // The comm log: one row per recipient and channel, no addresses.
    assert.equal(w.notices?.length, 4);
    assert.ok(
      w.notices!.every((r) => r.status === 'sent' && r.signature === w.lastNotifiedSignature),
    );
    assert.ok(!JSON.stringify(w.notices).includes('@example.com'));

    // The same signature again (another relevant run, nothing new): nothing.
    const again = await check(T, SYNC_CHANGED, hours(IN, 1), { sendNotice });
    assert.equal(again.checked, 1);
    assert.equal(again.notified, 0);
    assert.equal(sent.length, 2);
    // A run with nothing relevant doesn't even reload.
    assert.equal((await check(T, SYNC_QUIET, hours(IN, 2), { sendNotice })).checked, 0);
    assert.equal(sent.length, 2);
  });

  test('a handled signature sends nothing', async () => {
    const T = 't-handled';
    await seed(T);
    await changeScore(T, 171);
    const { sent, sendNotice } = capture();
    // Found in quiet hours: stored, held.
    const held = await check(T, SYNC_CHANGED, QUIET, { sendNotice });
    assert.equal(held.held, 1);
    assert.equal(sent.length, 0);
    const w = (await repo.getResultPostsWatch(T, FROM))!;
    await repo.markResultPostsHandled(T, FROM, w.pendingChanges!.signature);
    // Next morning: handled, so the held notice is dropped.
    const s = await check(T, SYNC_QUIET, hours(QUIET, 12), { sendNotice });
    assert.equal(s.notified, 0);
    assert.equal(sent.length, 0);
  });

  test('quiet hours hold the notice; a later in-window run with no new data sends it', async () => {
    const T = 't-quiet';
    await seed(T);
    await changeScore(T, 172);
    const { sent, sendNotice } = capture();
    const s = await check(T, SYNC_CHANGED, QUIET, { sendNotice });
    assert.equal(s.changed, 1);
    assert.equal(s.held, 1);
    assert.equal(sent.length, 0);
    // 05:00 SAST is still quiet.
    assert.equal((await check(T, SYNC_QUIET, hours(QUIET, 8), { sendNotice })).held, 1);
    assert.equal(sent.length, 0);
    // 07:15 SAST: the cron run pulled nothing, but the held notice goes from the stored changes.
    const morning = await check(T, SYNC_QUIET, new Date('2026-10-20T05:15:00.000Z'), {
      sendNotice,
    });
    assert.equal(morning.checked, 0); // no reload
    assert.equal(morning.notified, 2);
    assert.equal(sent.length, 2);
    assert.ok(sent[0].lines.includes('Alpha v Bravo: score 160/5 → 172/5'));
  });

  test('the throttle holds a second notice for 12 hours, then sends the latest changes', async () => {
    const T = 't-throttle';
    await seed(T);
    await changeScore(T, 173);
    const { sent, sendNotice } = capture();
    await check(T, SYNC_CHANGED, IN, { sendNotice });
    assert.equal(sent.length, 2);

    // An hour later something else changes: held by the throttle.
    await changeScore(T, 174);
    const s = await check(T, SYNC_CHANGED, hours(IN, 1), { sendNotice });
    assert.equal(s.changed, 1);
    assert.equal(s.held, 1);
    assert.equal(s.notified, 0);
    assert.equal(sent.length, 2);

    // 12 hours after the first notice it is 22:00 SAST: still quiet. Next morning it goes.
    assert.equal((await check(T, SYNC_QUIET, hours(IN, 12), { sendNotice })).notified, 0);
    const later = await check(T, SYNC_QUIET, hours(IN, 22), { sendNotice });
    assert.equal(later.notified, 2);
    assert.equal(sent.length, 4);
    assert.ok(sent[2].lines.includes('Alpha v Bravo: score 160/5 → 174/5'), sent[2].lines.join());
    // And not again.
    assert.equal((await check(T, SYNC_QUIET, hours(IN, 23), { sendNotice })).notified, 0);
  });

  test('an admin removed since the download is skipped', async () => {
    const T = 't-removed';
    await seed(T);
    await repo.putUser({
      sub: `${T}-a2`,
      email: `${T}-a2@example.com`,
      memberships: [{ tenantId: T, role: 'rep', clubIds: ['c1'] }],
      onboardingSeen: {},
    });
    await changeScore(T, 175);
    const { sent, sendNotice } = capture();
    const s = await check(T, SYNC_CHANGED, IN, { sendNotice });
    assert.equal(s.notified, 1);
    assert.deepEqual(
      sent.map((n) => n.recipient.sub),
      [`${T}-a1`],
    );
    const w = (await repo.getResultPostsWatch(T, FROM))!;
    assert.ok(
      w.notices!.some(
        (r) => r.sub === `${T}-a2` && r.status === 'skipped' && r.reason === 'not-admin',
      ),
    );
  });

  test('a weekend past watchUntil gets nothing', async () => {
    const T = 't-final';
    await seed(T);
    await changeScore(T, 176);
    const { sent, sendNotice } = capture();
    const s = await check(T, SYNC_CHANGED, new Date('2026-10-26T08:00:00.000Z'), { sendNotice });
    assert.equal(s.checked, 0);
    assert.equal(sent.length, 0);
    assert.equal((await repo.getResultPostsWatch(T, FROM))!.pendingChanges, undefined);
  });

  test('the feature off: nothing', async () => {
    const T = 't-off';
    await seed(T);
    await repo.putTenantConfig(config(T, { resultPosts: false }));
    await changeScore(T, 177);
    const { sent, sendNotice } = capture();
    const s = await check(T, SYNC_CHANGED, IN, { sendNotice });
    assert.equal(s.checked, 0);
    assert.equal(sent.length, 0);
  });
});

describe('results posts alerts: the real sender (dry-run)', () => {
  test('template pending: WhatsApp skipped, email sent; registered: sent; no cell → no-cell', async () => {
    const T = 't-pending';
    await seed(T);
    await changeScore(T, 178);
    // A pending template (forced: the registry now says registered) and the real dry-run sender.
    const s = await check(T, SYNC_CHANGED, IN, { whatsappTemplateStatus: () => 'pending' });
    assert.equal(s.notified, 2);
    const rows = (await repo.getResultPostsWatch(T, FROM))!.notices!;
    for (const sub of [`${T}-a1`, `${T}-a2`]) {
      const mine = rows.filter((r) => r.sub === sub);
      assert.deepEqual(mine.map((r) => [r.channel, r.status, r.reason ?? '']).sort(), [
        ['email', 'sent', ''],
        ['whatsapp', 'skipped', 'template-pending'],
      ]);
      assert.match(mine.find((r) => r.channel === 'email')!.messageId!, /^dry-run-/);
    }

    // The registry's own status (registered since Meta approved it): a recipient with a cell gets
    // the WhatsApp (dry-run here), and one with no cell is skipped no-cell.
    const results = await watch.sendResultPostsNotice({
      tenant: T,
      from: FROM,
      to: TO,
      recipient: { sub: 'x', name: 'there', email: 'x@example.com', cell: '082 555 0101' },
      orgName: 'KZN Coastal',
      weekendText: 'Sat 17 – Sun 18 Oct',
      count: 1,
      lines: ['Alpha v Bravo: score 160/5 → 178/5'],
      link: `${ORIGIN}/admin/result_posts?from=${FROM}`,
      channels: ['email', 'whatsapp'],
    });
    assert.deepEqual(
      results.map((r) => [r.channel, r.status, r.reason ?? '']),
      [
        ['email', 'sent', ''],
        ['whatsapp', 'sent', ''],
      ],
    );
    const noCell = await watch.sendResultPostsNotice({
      tenant: T,
      from: FROM,
      to: TO,
      recipient: { sub: 'y', name: 'there', email: 'y@example.com' },
      orgName: 'KZN Coastal',
      weekendText: 'Sat 17 – Sun 18 Oct',
      count: 1,
      lines: [],
      link: `${ORIGIN}/admin/result_posts?from=${FROM}`,
      channels: ['email', 'whatsapp'],
    });
    assert.deepEqual(
      noCell.map((r) => [r.channel, r.status, r.reason ?? '']),
      [
        ['email', 'sent', ''],
        ['whatsapp', 'skipped', 'no-cell'],
      ],
    );
  });

  test('a registered template: no cell gives no-cell; no link still emails, skips WhatsApp', async () => {
    const T = 't-nocell';
    await seed(T);
    await changeScore(T, 179);
    const { sent, sendNotice } = capture();
    // Through the check with a sender that reports what the real one would for a2 (no cell).
    const s = await check(T, SYNC_CHANGED, IN, {
      sendNotice: async (n) => {
        await sendNotice(n);
        return [
          { channel: 'email', status: 'sent', messageId: 'm' },
          n.recipient.cell
            ? { channel: 'whatsapp', status: 'sent', messageId: 'w' }
            : { channel: 'whatsapp', status: 'skipped', reason: 'no-cell' },
        ];
      },
    });
    assert.equal(s.notified, 2);
    const rows = (await repo.getResultPostsWatch(T, FROM))!.notices!;
    assert.ok(
      rows.some(
        (r) =>
          r.sub === `${T}-a2` &&
          r.channel === 'whatsapp' &&
          r.status === 'skipped' &&
          r.reason === 'no-cell',
      ),
    );
    assert.ok(
      rows.some((r) => r.sub === `${T}-a1` && r.channel === 'whatsapp' && r.status === 'sent'),
    );

    // No origin: the email still goes (with instructions), WhatsApp is skipped no-link.
    const noLink = await watch.sendResultPostsNotice({
      ...sent[0],
      link: undefined,
      channels: ['email', 'whatsapp'],
    });
    assert.deepEqual(
      noLink.map((r) => [r.channel, r.status, r.reason ?? '']),
      [
        ['email', 'sent', ''],
        ['whatsapp', 'skipped', 'no-link'],
      ],
    );
  });

  test('the email copy: subject, lines, link or instructions', async () => {
    const { resultPostsChangedEmailContent } = await import('../src/notify/email.js');
    const lines = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}`);
    const withLink = resultPostsChangedEmailContent({
      recipientName: 'there',
      orgName: 'KZN Coastal',
      weekendText: 'Sat 17 – Sun 18 Oct',
      from: FROM,
      count: 12,
      lines,
      link: `${ORIGIN}/admin/result_posts?from=${FROM}`,
    });
    assert.equal(
      withLink.subject,
      'KZN Coastal results posts for Sat 17 – Sun 18 Oct have changed',
    );
    assert.match(withLink.text, /12 changes since your download/);
    assert.match(withLink.text, /- Line 10\n…and 2 more\./);
    assert.ok(withLink.text.includes(`${ORIGIN}/admin/result_posts?from=${FROM}`));
    const noLink = resultPostsChangedEmailContent({
      recipientName: 'there',
      orgName: 'KZN Coastal',
      weekendText: 'Sat 17 – Sun 18 Oct',
      from: FROM,
      count: 1,
      lines: ['<b>x</b>'],
    });
    assert.match(noLink.text, /1 change since your download/);
    assert.match(noLink.text, /Sign in to the admin console and open Results posts/);
    assert.ok(noLink.html.includes('&lt;b&gt;x&lt;/b&gt;'));
  });

  test('weekend labels', () => {
    assert.equal(watch.resultPostsWeekendText('2026-10-17', '2026-10-18'), 'Sat 17 – Sun 18 Oct');
    assert.equal(
      watch.resultPostsWeekendText('2026-10-31', '2026-11-01'),
      'Sat 31 Oct – Sun 1 Nov',
    );
    assert.equal(watch.resultPostsWeekendText('2026-10-17', '2026-10-17'), 'Sat 17 Oct');
  });
});

describe('results posts alerts: inside the sync run and after a confirmation', () => {
  test('a loader failure never fails runTenantSync', async () => {
    const T = 't-broken';
    await seed(T);
    await changeScore(T, 180);
    const w = (await repo.getResultPostsWatch(T, FROM))!;
    // A check that ran out of time flagged the weekend: the next run reloads it.
    await repo.markResultPostsCheckDue(T, FROM, w.downloadedAt, IN.toISOString());
    const broken = new Proxy(repo, {
      get(target, prop, receiver) {
        if (prop === 'listResultConfirmations')
          return async () => {
            throw new Error('ddb down');
          };
        return Reflect.get(target, prop, receiver);
      },
    });
    const { sent, sendNotice } = capture();
    // A dry run (no medicoach url/secret): nothing pulled, but the checkDue weekend is checked.
    const summary = await run.runTenantSync(T, 'cron', {
      repo: broken,
      url: '',
      secret: '',
      now: () => IN,
      log: () => {},
      resultPosts: { sendNotice, captureException: () => {} },
    });
    assert.equal(summary.status, 'dry-run');
    assert.equal(summary.resultPosts?.failed, 1);
    assert.equal(sent.length, 0);
  });

  test('out of time: flagged checkDue, and the next cron run (nothing pulled) checks it', async () => {
    const T = 't-due';
    await seed(T);
    await changeScore(T, 181);
    const { sent, sendNotice } = capture();
    const s = await check(T, SYNC_CHANGED, IN, { sendNotice, deadlineMs: Date.now() - 1 });
    assert.equal(s.deferred, 1);
    assert.equal(s.checked, 0);
    assert.ok((await repo.getResultPostsWatch(T, FROM))!.checkDue);

    const summary = await run.runTenantSync(T, 'cron', {
      repo,
      url: '',
      secret: '',
      now: () => IN,
      log: () => {},
      resultPosts: {
        sendNotice,
        linkOrigin: async () => ORIGIN,
        whatsappTemplateStatus: () => 'registered',
      },
    });
    assert.equal(summary.resultPosts?.checked, 1);
    assert.equal(summary.resultPosts?.notified, 2);
    assert.equal(sent.length, 2);
    const w = (await repo.getResultPostsWatch(T, FROM))!;
    assert.equal(w.checkDue, undefined);
    assert.ok(w.pendingChanges);
  });

  test('a confirmation checks only the weekend that holds the fixture', async () => {
    const T = 't-confirm';
    await seed(T);
    await download(T, NEXT_FROM, NEXT_TO, `${T}-a1`);
    await repo.putResultConfirmation(T, {
      seriesId: 's-premier',
      fixtureId: 'f1',
      recordedAt: `${FROM}T16:00:00.000Z`,
      confirmedAt: IN.toISOString(),
      confirmedBy: `${T}-a1@example.com`,
    });
    const { sent, sendNotice } = capture();
    const s = await check(T, { kind: 'confirmation', seriesId: 's-premier', fixtureId: 'f1' }, IN, {
      sendNotice,
    });
    assert.equal(s.checked, 1); // 17–18 Oct only, not 24–25 Oct
    assert.equal(s.changed, 1);
    assert.equal(sent.length, 2);
    assert.ok(
      sent[0].lines.some((l) => l.includes('confirmed by the office')),
      sent[0].lines.join('\n'),
    );
    assert.equal((await repo.getResultPostsWatch(T, NEXT_FROM))!.pendingChanges, undefined);
    // A fixture that isn't in the series: nothing.
    const none = await check(
      T,
      { kind: 'confirmation', seriesId: 's-premier', fixtureId: 'nope' },
      IN,
      { sendNotice },
    );
    assert.equal(none.checked, 0);
  });
});

describe('results posts alerts: the confirm route', () => {
  test('confirming a result stores the change for the downloaded weekend', async () => {
    const T = 't-route';
    // A weekend inside its watch window today, whatever day the suite runs.
    const day = (offset: number) => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + offset);
      return d.toISOString().slice(0, 10);
    };
    const from = day(-1);
    const to = day(0);
    await repo.putTenantConfig(config(T));
    await repo.putSeries(T, series('s-premier', [fx('f1', from, 'c1', 'c2')]));
    const recordedAt = `${from}T16:00:00.000Z`;
    await repo.putFixtureResultIfNewer(T, result(T, 'f1', recordedAt));
    await admin(T, `${T}-a1`);
    await download(T, from, to, `${T}-a1`);
    const { sendNotice } = capture();
    harness.setResultPostsNoticeSender(sendNotice, LOCAL);
    try {
      const { app } = await import('../src/index.js');
      const auth = Buffer.from(
        JSON.stringify({
          sub: `${T}-a1`,
          email: `${T}-a1@example.com`,
          memberships: [{ tenantId: T, role: 'admin', clubIds: [] }],
        }),
      ).toString('base64');
      const res = await app.request('/series/s-premier/fixtures/f1/result/confirm', {
        method: 'POST',
        headers: { 'x-tenant': T, 'x-dev-auth': auth, 'content-type': 'application/json' },
        body: JSON.stringify({ recordedAt }),
      });
      assert.equal(res.status, 200, await res.clone().text());
      const w = (await repo.getResultPostsWatch(T, from))!;
      assert.ok(
        w.pendingChanges?.lines.some((l) => l.includes('confirmed by the office')),
        JSON.stringify(w.pendingChanges),
      );
    } finally {
      harness.setResultPostsNoticeSender(null);
    }
  });
});
