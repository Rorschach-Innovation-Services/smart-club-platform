/**
 * Captain's reports end to end (ADR 0016, Slice 2 / Tasks 2.2–2.4): a STUB medicoach serves the
 * shared contract examples, the REAL puller stores the result and opens reports against an
 * in-process dynalite table, and the reports are then read and filed through the REAL Hono
 * app (club routes, the public submit-once link, the admin list).
 *
 * The only thing replaced is the outbound sender (SES + Meta): `sendNotice` captures each
 * notice so the test can assert who was addressed and follow the link it carried.
 *
 * Dates are relative to the real clock: link tokens are verified against `Date.now()`, so a
 * fixed match date would turn this file into a time bomb.
 */
import { test, before, after, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CaptainsReport, Series, TenantConfig } from '../src/types.js';
import {
  dynaliteEnv,
  freePort,
  startDynalite,
  stopDynalite,
  withLocalUploads,
} from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubCaptainsReports';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const SECRET = 'stub-shared-secret';
const EXAMPLES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../docs/integrations/medicoach-sync-examples',
);
const example = (name: string) =>
  JSON.parse(readFileSync(path.join(EXAMPLES, `${name}.json`), 'utf8'));

const devAuth = (email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub: 'u', email, memberships })).toString('base64');
const ADMIN = devAuth('admin@test', [{ tenantId: 'dolphins', role: 'admin', clubIds: [] }]);
const REP_UMZINTO = devAuth('rep@umzinto.test', [
  { tenantId: 'dolphins', role: 'rep', clubIds: ['umzinto'] },
]);
const REP_AW = devAuth('rep@aw.test', [
  { tenantId: 'dolphins', role: 'rep', clubIds: ['african-warriors'] },
]);
const headers = (auth?: string) => ({
  'x-tenant': 'dolphins',
  ...(auth ? { 'x-dev-auth': auth } : {}),
  'content-type': 'application/json',
});

const DAY = 24 * 3600 * 1000;
// Convention: a test that pins ANY absolute date must pin ALL its dates — a rolling isoDay()
// eventually crosses a fixed one (the time bombs that broke this suite).
const isoDay = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);
/** Yesterday: always inside the 7-day window, so the link is live. */
const MATCH_DATE = isoDay(-1);
/** Pinned, not rolling: the example result pages carry a FIXED 2026-10-04 match, which a
 * rolling today-30d go-live would overtake (from 2026-11-04 every opening test went dark).
 * Every rolling date here stays after it. */
const GO_LIVE = '2026-09-01';
const CAPTAIN_KEY = '0'.repeat(64); // the example's captainRef natural key
const CAPTAIN_REF = `smartclub:dolphins:player:${CAPTAIN_KEY}`;

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let puller: typeof import('../src/medicoach-sync/puller.js');
let contract: typeof import('../src/medicoach-sync-contract.js');

// ── Stub medicoach ──
let stub: Server;
let stubUrl = '';
let page: unknown = null;

function startStub(): Promise<void> {
  stub = createServer((req, res) => {
    const check = contract.verifySignature({
      secret: SECRET,
      method: req.method ?? 'GET',
      pathAndQuery: req.url ?? '',
      body: '',
      timestampHeader: req.headers['x-sync-timestamp'] as string | undefined,
      signatureHeader: req.headers['x-sync-signature'] as string | undefined,
    });
    if (!check.ok) {
      res.writeHead(401).end('{"error":"bad signature"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(page));
  });
  return new Promise((resolve) =>
    stub.listen(0, '127.0.0.1', () => {
      stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

// ── Seed ──
const club = (id: string, chair: { name: string; email?: string; cell?: string }) =>
  ({
    id,
    name: id === 'umzinto' ? 'Umzinto CC' : id === 'african-warriors' ? 'African Warriors' : id,
    district: 'd',
    sub: '',
    chair: chair.name,
    exco: { chair },
    affiliation: 'complete',
    cqi: 0,
    docs: {},
    players: 0,
    teams: 1,
    women: 0,
    juniors: 0,
    color: '#000',
    ground: { venue: 'Ground' },
    leagues: ['premier'],
  }) as never;

const series = (id: string, leagueKey: string, teams: string[], fixtures: unknown[]): Series =>
  ({
    id,
    name: `${leagueKey} T20`,
    leagueKey,
    startDate: MATCH_DATE,
    teams,
    participants: teams.map((t) => ({
      teamId: t,
      clubId: t,
      name: t === 'umzinto' ? 'Umzinto CC' : t === 'african-warriors' ? 'African Warriors' : t,
      venue: 'Kingsmead Oval',
    })),
    fixtures,
    kind: 'series',
    approved: true,
    released: true,
    releasedAt: '2026-09-01T00:00:00.000Z',
    version: 1,
  }) as unknown as Series;

const fx = (id: string, home: string, away: string, over: Record<string, unknown> = {}) => ({
  id,
  round: 1,
  date: MATCH_DATE,
  time: '09:00',
  home,
  away,
  ...over,
});

async function seed(goLive: string | null = GO_LIVE) {
  await repo.putTenantConfig({
    tenant: 'dolphins',
    branding: { name: 'Dolphins', title: 'Dolphins', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    features: { medicoachSync: true },
    ...(goLive ? { integrations: { medicoach: { goLiveDate: goLive } } } : {}),
  } as unknown as TenantConfig);
  await repo.createClub(
    'dolphins',
    club('umzinto', { name: 'Uma Chair', email: 'chair@umzinto.test', cell: '0821234567' }),
  );
  await repo.createClub(
    'dolphins',
    club('african-warriors', { name: 'Awa Chair', email: 'chair@aw.test' }),
  );
  await repo.createClub('dolphins', club('c', { name: 'C Chair', email: 'chair@c.test' }));
  await repo.createClub('dolphins', club('d', { name: 'D Chair', email: 'chair@d.test' }));
  await repo.putSeries(
    'dolphins',
    series(
      's-planb-premier-men-t20-g1',
      'premier',
      ['umzinto', 'african-warriors'],
      [fx('f3', 'umzinto', 'african-warriors', { venueName: 'Kingsmead Oval' })],
    ),
  );
  await repo.putSeries(
    'dolphins',
    series('s-planb-promotion-men-t20-g2', 'promotion', ['c', 'd'], [fx('f7', 'c', 'd')]),
  );
  await repo.putSeries(
    'dolphins',
    series('s-planb-premier-men-t20-g2', 'premier', ['c', 'd'], [fx('f1', 'c', 'd')]),
  );
  await repo.createUmpire('dolphins', {
    id: 'u-ngubane',
    displayName: 'A.Ngubane',
    aliases: ['angubane'],
    active: true,
  });
  await repo.createUmpire('dolphins', {
    id: 'u-dlamini',
    displayName: 'S.Dlamini',
    aliases: ['sdlamini'],
    active: true,
  });
  await repo.putFixtureOfficials('dolphins', 's-planb-premier-men-t20-g1', 'f3', {
    umpires: [
      { umpireId: 'u-ngubane', name: 'A.Ngubane' },
      { umpireId: 'u-dlamini', name: 'S.Dlamini' },
    ],
  });
}

async function seedCaptain(over: Record<string, unknown> = {}) {
  await repo.createPlayer('dolphins', {
    naturalKey: CAPTAIN_KEY,
    clubId: 'umzinto',
    firstName: 'Sanele',
    lastName: 'Mthembu',
    email: 'captain@umzinto.test',
    cell: '0831234567',
    isMinor: false,
    ...over,
  } as never);
}

// ── Running the puller with a capturing sender ──
type Notice = import('../src/captains-reports.js').ReportNotice;
const notices: Notice[] = [];
const logLines: string[] = [];

const liveResultPage = (source: 'live' | 'manual' | 'import' = 'live') => {
  const p = example('changes-live-result');
  p.fixtures[0].result.source = source;
  return p;
};

const runPull = () =>
  puller.runMedicoachSync('dolphins', 'cron', {
    repo,
    url: stubUrl,
    secret: SECRET,
    log: (l) => logLines.push(l),
    captainsReports: {
      log: (l) => logLines.push(l),
      sendNotice: async (n) => {
        notices.push(n);
        return n.channels.map((channel) => ({ channel, status: 'sent' as const }));
      },
    },
  });

const reportsOf = async () =>
  (await repo.listCaptainsReports('dolphins')).sort((a, b) => a.id.localeCompare(b.id));

const tokenOf = (n: Notice) => n.url.split('/r/')[1];

const fullUmpire = (umpireId: string, name: string) => ({
  umpireId,
  name,
  ratings: { decisions: 4, pressure: 4, behaviour: 5, communication: 4, regulations: 2 },
  concerns: { lbw: true },
  otherConcern: '',
  comments: 'Solid',
});
const completeBody = {
  captainName: 'Sanele Mthembu',
  declaration: true,
  general: 'Good game',
  umpires: [fullUmpire('u-ngubane', 'A.Ngubane'), fullUmpire('u-dlamini', 'S.Dlamini')],
};

/** How many stored items (any partition) contain `needle` anywhere. */
async function tableItemsContaining(needle: string): Promise<number> {
  const { DynamoDBClient, ScanCommand } = await import('@aws-sdk/client-dynamodb');
  const c = new DynamoDBClient({
    endpoint: process.env.DYNAMO_ENDPOINT,
    region: 'localhost',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  const items = (await c.send(new ScanCommand({ TableName: TABLE }))).Items ?? [];
  return items.filter((i) => JSON.stringify(i).includes(needle)).length;
}

async function resetTable() {
  const { DynamoDBClient, ScanCommand, DeleteItemCommand } =
    await import('@aws-sdk/client-dynamodb');
  const c = new DynamoDBClient({
    endpoint: process.env.DYNAMO_ENDPOINT,
    region: 'localhost',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  const items = (await c.send(new ScanCommand({ TableName: TABLE }))).Items ?? [];
  for (const i of items)
    await c.send(new DeleteItemCommand({ TableName: TABLE, Key: { pk: i.pk, sk: i.sk } }));
}

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  app = (await import('../src/index.js')).app;
  // Dates here follow the real clock: hold the 20:00 SAST notice window open (the gate has
  // its own tests in captains-report-1800-gate.int.test.ts).
  (await import('../src/captains-reports.js')).setReportNoticeWindowOverride(() => true);
  repo = await import('../src/repo.js');
  puller = await import('../src/medicoach-sync/puller.js');
  contract = await import('../src/medicoach-sync-contract.js');
  await startStub();
});

after(async () => {
  await new Promise<void>((r) => stub.close(() => r()));
  await stopDynalite(ddb);
});

beforeEach(async () => {
  await resetTable();
  await seed();
  notices.length = 0;
  logLines.length = 0;
  page = null;
});

/** Run `fn` with SST_STAGE=prod and the link base left on its localhost fallback. */
async function onProdWithLoopbackBase<T>(fn: () => T | Promise<T>): Promise<T> {
  const prior = {
    SST_STAGE: process.env.SST_STAGE,
    CAPTAINS_REPORT_LINK_BASE_URL: process.env.CAPTAINS_REPORT_LINK_BASE_URL,
  };
  process.env.SST_STAGE = 'prod';
  delete process.env.CAPTAINS_REPORT_LINK_BASE_URL;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prior))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

describe('result → reports → notices', () => {
  test('live result with a captainRef: captain link (chair cc) for the scoring side, chair for the other', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    // The shared example names this player as the scoring side's captain.
    assert.equal((page as ReturnType<typeof example>).fixtures[0].result.captainRef, CAPTAIN_REF);
    await runPull();

    const reports = await reportsOf();
    assert.equal(reports.length, 2);
    const own = reports.find((r) => r.clubId === 'umzinto')!;
    const opp = reports.find((r) => r.clubId === 'african-warriors')!;
    assert.equal(own.status, 'pending');
    assert.equal(own.recipient.kind, 'captain');
    assert.equal(own.recipient.name, 'Sanele Mthembu');
    assert.equal(own.captainName, 'Sanele Mthembu');
    assert.equal(opp.recipient.kind, 'chair');
    assert.equal(opp.recipient.name, 'Awa Chair');
    assert.equal(own.matchDate, MATCH_DATE);
    assert.equal(own.resultSummary, 'Umzinto won by 23 runs');
    assert.deepEqual(
      own.umpiresSnapshot.map((u) => u.umpireId),
      ['u-ngubane', 'u-dlamini'],
    );
    // The player ref is never stored on the report.
    assert.ok(!JSON.stringify(reports).includes(CAPTAIN_KEY));

    assert.equal(notices.length, 2);
    const toCaptain = notices.find((n) => n.reportId === own.id)!;
    assert.equal(toCaptain.recipientKind, 'captain');
    assert.equal(toCaptain.to.email, 'captain@umzinto.test');
    assert.equal(toCaptain.ccEmail, 'chair@umzinto.test');
    assert.match(toCaptain.url, /\/r\/[^/]+$/);
    const toChair = notices.find((n) => n.reportId === opp.id)!;
    assert.equal(toChair.recipientKind, 'chair');
    assert.equal(toChair.to.email, 'chair@aw.test');
    assert.equal(toChair.ccEmail, undefined);

    // Nothing logged carries the player ref.
    assert.ok(!logLines.join('\n').includes(CAPTAIN_KEY));
  });

  test('a manual result goes to both chairs', async () => {
    page = example('changes-manual-and-cleared');
    page = { ...(page as object), hasMore: false };
    await runPull();
    const reports = (await reportsOf()).filter(
      (r) => r.seriesId === 's-planb-promotion-men-t20-g2',
    );
    assert.equal(reports.length, 2);
    assert.deepEqual(reports.map((r) => r.recipient.kind).sort(), ['chair', 'chair']);
    assert.deepEqual(notices.map((n) => n.to.email).sort(), ['chair@c.test', 'chair@d.test']);
  });

  test('an imported result opens no reports', async () => {
    await seedCaptain();
    page = liveResultPage('import');
    await runPull();
    assert.equal((await reportsOf()).length, 0);
    assert.equal(notices.length, 0);
  });

  test('no goLiveDate, or a match before it, opens nothing', async () => {
    await repo.putTenantConfig({
      ...(await repo.getTenantConfig('dolphins'))!,
      integrations: {},
    });
    page = liveResultPage('live');
    await runPull();
    assert.equal((await reportsOf()).length, 0);

    await resetTable();
    await seed(isoDay(0)); // go-live today ⇒ yesterday's match is before it
    page = liveResultPage('live');
    await runPull();
    assert.equal((await reportsOf()).length, 0);
  });

  test('a late result for a match older than 7 days still opens (expiry = received + 3 days)', async () => {
    const old = (await repo.getSeries('dolphins', 's-planb-premier-men-t20-g1'))!;
    await repo.putSeries('dolphins', {
      ...old,
      fixtures: [fx('f3', 'umzinto', 'african-warriors', { date: isoDay(-8) })],
    } as Series);
    page = liveResultPage('live');
    await runPull();
    assert.equal((await reportsOf()).length, 2);
  });

  test('the expiry is judged on SAST days, not UTC (a result at 00:30 SAST counts from that day)', async () => {
    // Match on Sun 27 Sep; the result arrives at 00:30 SAST on Mon 5 Oct (22:30Z on 4 Oct).
    // Received + 3 days = Thu 8 Oct 23:59:59 SAST (21:59:59Z), later than match + 7 days.
    // Fixed dates need a fixed go-live: the suite's rolling GO_LIVE (today-30d) crosses
    // 2026-09-27 on 2026-09-28 and silently skips the match as before-go-live.
    const cfg = (await repo.getTenantConfig('dolphins'))!;
    await repo.putTenantConfig({
      ...cfg,
      integrations: {
        ...cfg.integrations,
        medicoach: { ...cfg.integrations?.medicoach, goLiveDate: '2026-09-01' },
      },
    });
    const old = (await repo.getSeries('dolphins', 's-planb-premier-men-t20-g1'))!;
    await repo.putSeries('dolphins', {
      ...old,
      fixtures: [fx('f3', 'umzinto', 'african-warriors', { date: '2026-09-27' })],
    } as Series);
    page = liveResultPage('live');
    await puller.runMedicoachSync('dolphins', 'cron', {
      repo,
      url: stubUrl,
      secret: SECRET,
      now: () => new Date('2026-10-04T22:30:00.000Z'),
      log: (l) => logLines.push(l),
      captainsReports: {
        log: (l) => logLines.push(l),
        sendNotice: async (n) => {
          notices.push(n);
          return n.channels.map((channel) => ({ channel, status: 'sent' as const }));
        },
      },
    });
    const reports = await reportsOf();
    assert.equal(reports.length, 2);
    for (const r of reports) assert.equal(r.linkExpiresAt, '2026-10-08T21:59:59.000Z');
  });

  test('a match exactly 7 days ago still opens; no report carries a deadline', async () => {
    const old = (await repo.getSeries('dolphins', 's-planb-premier-men-t20-g1'))!;
    await repo.putSeries('dolphins', {
      ...old,
      fixtures: [fx('f3', 'umzinto', 'african-warriors', { date: isoDay(-7) })],
    } as Series);
    page = liveResultPage('live');
    await runPull();
    const reports = await reportsOf();
    assert.equal(reports.length, 2);
    for (const r of reports) assert.equal('deadline' in r, false);
  });

  test('a replay (re-pull of the same result) sends nothing again', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    assert.equal(notices.length, 2);
    await repo.putSyncCursor('dolphins', '0'); // force a full re-pull of the same page
    await runPull();
    assert.equal(notices.length, 2);
    assert.equal((await reportsOf()).length, 2);
  });

  test('a minor or contactless captain falls back to the chair', async () => {
    await seedCaptain({ isMinor: true });
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    assert.equal(own.recipient.kind, 'chair');
    assert.equal(notices.find((n) => n.reportId === own.id)!.to.email, 'chair@umzinto.test');
  });

  test('a veterans captain resolves through the VETAFFIL# record to the primary club row', async () => {
    // The captain plays for umzinto's veterans side but is registered at african-warriors.
    await repo.createPlayer('dolphins', {
      naturalKey: CAPTAIN_KEY,
      clubId: 'african-warriors',
      firstName: 'Vet',
      lastName: 'Captain',
      email: 'vet@aw.test',
      isMinor: false,
    } as never);
    await repo.putVeteransAffiliation('dolphins', {
      naturalKey: CAPTAIN_KEY,
      playerName: 'Vet Captain',
      veteransClubId: 'umzinto',
      primaryClubId: 'african-warriors',
      primaryClubName: 'African Warriors',
      createdAt: '2026-09-01T00:00:00.000Z',
      source: 'admin',
    });
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    assert.equal(own.recipient.kind, 'captain');
    assert.equal(notices.find((n) => n.reportId === own.id)!.to.email, 'vet@aw.test');
  });
});

describe('the submit-once link', () => {
  test('serves one report with no roster data; draft, submit, then 410', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    const token = tokenOf(notices.find((n) => n.reportId === own.id)!);

    const got = await app.request(`/captains-report-link/${token}`);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(got.headers.get('cache-control'), 'no-store');
    const body = (await got.json()) as {
      report: Record<string, unknown> & { recipient: Record<string, unknown> };
      registry: Array<{ id: string; displayName: string }>;
    };
    assert.equal(body.report.id, own.id);
    assert.equal(body.report.recipient.memberId, undefined);
    assert.deepEqual(Object.keys(body.report.recipient).sort(), ['kind', 'name']);
    assert.ok(!('players' in body) && !('roster' in body));
    assert.deepEqual(
      body.registry.map((u) => u.displayName),
      ['A.Ngubane', 'S.Dlamini'],
    );
    assert.ok(!JSON.stringify(body).includes('captain@umzinto.test'));

    const draft = await app.request(`/captains-report-link/${token}`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ ...completeBody, declaration: false }),
    });
    assert.equal(draft.status, 200);
    assert.equal(((await draft.json()) as { report: CaptainsReport }).report.status, 'pending');

    const incomplete = await app.request(`/captains-report-link/${token}`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ ...completeBody, declaration: false, submit: true }),
    });
    assert.equal(incomplete.status, 400);

    const submit = await app.request(`/captains-report-link/${token}`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ ...completeBody, submit: true }),
    });
    assert.equal(submit.status, 200);
    const submitted = ((await submit.json()) as { report: CaptainsReport }).report;
    assert.equal(submitted.status, 'submitted');
    assert.match(submitted.ref!, new RegExp(`^CR-${MATCH_DATE.slice(0, 4)}-0001$`));
    assert.equal(submitted.submittedVia, 'link');

    assert.equal((await app.request(`/captains-report-link/${token}`)).status, 410);
    const again = await app.request(`/captains-report-link/${token}`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ ...completeBody, submit: true }),
    });
    assert.equal(again.status, 410);
  });

  test('one umpire rated against a two-umpire appointment is accepted (averages count it once)', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    assert.equal(own.umpiresSnapshot.length, 2);
    const token = tokenOf(notices.find((n) => n.reportId === own.id)!);
    const submit = await app.request(`/captains-report-link/${token}`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({
        ...completeBody,
        umpires: [fullUmpire('u-dlamini', 'S.Dlamini')],
        submit: true,
      }),
    });
    assert.equal(submit.status, 200);
    const stored = (await reportsOf()).find((r) => r.id === own.id)!;
    assert.equal(stored.status, 'submitted');
    assert.deepEqual(
      stored.umpires!.map((u) => u.umpireId),
      ['u-dlamini'],
    );
    const { umpireRatingAverages } = await import('../../engine/src/captainsReport.js');
    const avgs = umpireRatingAverages([stored]);
    assert.equal(avgs.get('u-dlamini')!.reports, 1);
    assert.equal(avgs.has('u-ngubane'), false);
  });

  test('a forged or tampered token is 404', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const token = tokenOf(notices[0]);
    const [payload, sig] = token.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), e: 9e12 }),
    ).toString('base64url');
    assert.equal((await app.request(`/captains-report-link/${forgedPayload}.${sig}`)).status, 404);
    assert.equal((await app.request('/captains-report-link/not-a-token')).status, 404);
  });

  test('the link expires at 23:59:59 SAST on the 7th day after the match', async () => {
    const { reportLinkExpiry, signReportLinkToken, verifyReportLinkToken } =
      await import('../src/captains-reports.js');
    const exp = reportLinkExpiry('2026-10-04');
    assert.equal(new Date(exp * 1000).toISOString(), '2026-10-11T21:59:59.000Z');
    const token = signReportLinkToken({ t: 'dolphins', r: 'a~b~c', m: 'm', e: exp }, 'k');
    assert.equal(verifyReportLinkToken(token, 'k', Date.parse('2026-10-11T21:59:59Z')).ok, true);
    assert.deepEqual(verifyReportLinkToken(token, 'k', Date.parse('2026-10-11T22:00:00Z')), {
      ok: false,
      reason: 'expired',
    });
  });

  test('an expired link answers 410 and points the chair at the portal', async () => {
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    const { signReportLinkToken } = await import('../src/captains-reports.js');
    const expired = signReportLinkToken(
      {
        t: 'dolphins',
        r: own.id,
        m: own.recipient.memberId,
        e: Math.floor(Date.now() / 1000) - 60,
      },
      'local-dev-captains-report-link-secret', // env.ts LOCAL_AUTH fallback
    );
    const res = await app.request(`/captains-report-link/${expired}`);
    assert.equal(res.status, 410);
    assert.match(((await res.json()) as { error: string }).error, /club portal/);
    // The portal still files it — there is no time limit there.
    const filed = await app.request(`/club/captains-reports/${encodeURIComponent(own.id)}`, {
      method: 'PUT',
      headers: headers(REP_UMZINTO),
      body: JSON.stringify({ ...completeBody, submit: true }),
    });
    assert.equal(filed.status, 200);
  });

  test('a portal submit kills the link (first submit wins)', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    const token = tokenOf(notices.find((n) => n.reportId === own.id)!);
    const res = await app.request(`/club/captains-reports/${encodeURIComponent(own.id)}`, {
      method: 'PUT',
      headers: headers(REP_UMZINTO),
      body: JSON.stringify({ ...completeBody, submit: true }),
    });
    assert.equal(res.status, 200);
    assert.equal((await app.request(`/captains-report-link/${token}`)).status, 410);
  });
});

describe('club routes', () => {
  test('a club reads its own reports and never another club’s', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    const opp = (await reportsOf()).find((r) => r.clubId === 'african-warriors')!;

    const list = await app.request('/club/captains-reports?clubId=umzinto', {
      headers: headers(REP_UMZINTO),
    });
    assert.equal(list.status, 200);
    const mine = (await list.json()) as Array<{ id: string; recipient: Record<string, unknown> }>;
    assert.deepEqual(
      mine.map((r) => r.id),
      [own.id],
    );
    assert.equal(mine[0].recipient.memberId, undefined);

    assert.equal(
      (
        await app.request('/club/captains-reports?clubId=african-warriors', {
          headers: headers(REP_UMZINTO),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await app.request(`/club/captains-reports/${encodeURIComponent(opp.id)}`, {
          headers: headers(REP_UMZINTO),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await app.request(`/club/captains-reports/${encodeURIComponent(opp.id)}`, {
          method: 'PUT',
          headers: headers(REP_UMZINTO),
          body: JSON.stringify({ ...completeBody, submit: true }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await app.request(`/club/captains-reports/${encodeURIComponent(opp.id)}`, {
          headers: headers(REP_AW),
        })
      ).status,
      200,
    );
  });

  test('a double submit is 409', async () => {
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    const put = () =>
      app.request(`/club/captains-reports/${encodeURIComponent(own.id)}`, {
        method: 'PUT',
        headers: headers(REP_UMZINTO),
        body: JSON.stringify({ ...completeBody, submit: true }),
      });
    assert.equal((await put()).status, 200);
    const second = await put();
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as { code: string }).code, 'report_closed');
  });

  test('a losing submit never burns a CR number (allocated after the first-submit-wins write)', async () => {
    page = liveResultPage('live');
    await runPull();
    const [a, b] = await reportsOf();
    const put = (id: string, auth: string) =>
      app.request(`/club/captains-reports/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: headers(auth),
        body: JSON.stringify({ ...completeBody, submit: true }),
      });
    const repOf = (r: CaptainsReport) => (r.clubId === 'umzinto' ? REP_UMZINTO : REP_AW);
    const year = MATCH_DATE.slice(0, 4);
    // Three racing submits of one report: one wins, the others lose the conditional write.
    const racing = await Promise.all([
      put(a.id, repOf(a)),
      put(a.id, repOf(a)),
      put(a.id, repOf(a)),
    ]);
    assert.deepEqual(racing.map((r) => r.status).sort(), [200, 409, 409]);
    const first = (await racing.find((r) => r.status === 200)!.json()) as CaptainsReport;
    assert.equal(first.ref, `CR-${year}-0001`);
    const second = (await (await put(b.id, repOf(b))).json()) as CaptainsReport;
    assert.equal(second.ref, `CR-${year}-0002`, 'the two losing submits took no number');
  });

  test('an appointed pair rejects an unknown umpire id; a registry substitute is flagged', async () => {
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    const url = `/club/captains-reports/${encodeURIComponent(own.id)}`;
    const bad = await app.request(url, {
      method: 'PUT',
      headers: headers(REP_UMZINTO),
      body: JSON.stringify({ ...completeBody, umpires: [fullUmpire('u-nobody', 'X')] }),
    });
    assert.equal(bad.status, 400);
    await repo.createUmpire('dolphins', {
      id: 'u-sub',
      displayName: 'B.Sub',
      aliases: ['bsub'],
      active: true,
    });
    const ok = await app.request(url, {
      method: 'PUT',
      headers: headers(REP_UMZINTO),
      body: JSON.stringify({
        ...completeBody,
        umpires: [fullUmpire('u-ngubane', 'A.Ngubane'), fullUmpire('u-sub', 'whatever')],
      }),
    });
    assert.equal(ok.status, 200);
    const saved = (await ok.json()) as CaptainsReport;
    assert.deepEqual(
      saved.umpires.map((u) => [u.umpireId, u.name, !!u.substitute]),
      [
        ['u-ngubane', 'A.Ngubane', false],
        ['u-sub', 'B.Sub', true],
      ],
    );
  });

  test('the portal files a manual report for a fixture without one (once)', async () => {
    const post = () =>
      app.request('/club/captains-reports', {
        method: 'POST',
        headers: headers(REP_UMZINTO),
        body: JSON.stringify({
          seriesId: 's-planb-premier-men-t20-g1',
          fixtureId: 'f3',
          clubId: 'umzinto',
          ...completeBody,
        }),
      });
    const first = await post();
    assert.equal(first.status, 201);
    const created = (await first.json()) as CaptainsReport;
    assert.equal(created.status, 'submitted');
    assert.equal(created.source, 'manual');
    assert.equal(created.opponentName, 'African Warriors');
    const second = await post();
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as { code: string }).code, 'report_exists');
    // Not your fixture → 403.
    const foreign = await app.request('/club/captains-reports', {
      method: 'POST',
      headers: headers(REP_UMZINTO),
      body: JSON.stringify({
        seriesId: 's-planb-promotion-men-t20-g2',
        fixtureId: 'f7',
        clubId: 'umzinto',
        ...completeBody,
      }),
    });
    assert.equal(foreign.status, 403);
  });

  test('the portal cannot file a report for a match that has not been played yet', async () => {
    const s = (await repo.getSeries('dolphins', 's-planb-premier-men-t20-g1'))!;
    await repo.putSeries('dolphins', {
      ...s,
      fixtures: (s.fixtures as Array<Record<string, unknown>>).map((f) => ({
        ...f,
        date: isoDay(3),
      })),
    } as Series);
    const res = await app.request('/club/captains-reports', {
      method: 'POST',
      headers: headers(REP_UMZINTO),
      body: JSON.stringify({
        seriesId: 's-planb-premier-men-t20-g1',
        fixtureId: 'f3',
        clubId: 'umzinto',
        ...completeBody,
      }),
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code: string }).code, 'match_in_future');
    assert.deepEqual(await reportsOf(), []);
  });
});

describe('a cleared result', () => {
  test('voids pending reports (their links die) and flags submitted ones', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    const opp = (await reportsOf()).find((r) => r.clubId === 'african-warriors')!;
    const oppToken = tokenOf(notices.find((n) => n.reportId === opp.id)!);
    // Umzinto submits before the clear; African Warriors does not.
    await app.request(`/club/captains-reports/${encodeURIComponent(own.id)}`, {
      method: 'PUT',
      headers: headers(REP_UMZINTO),
      body: JSON.stringify({ ...completeBody, submit: true }),
    });

    // Cleared after the example's recordedAt (a clear only wins when it is newer).
    const live = liveResultPage('live');
    const clearedAt = new Date(Date.parse(live.fixtures[0].result.recordedAt) + 60_000);
    const cleared = {
      ...live,
      nextCursor: clearedAt.toISOString(),
      fixtures: [{ ...live.fixtures[0], result: null, resultClearedAt: clearedAt.toISOString() }],
    };
    page = cleared;
    await runPull();

    const after = await reportsOf();
    assert.equal(after.find((r) => r.id === opp.id)!.status, 'void');
    const flagged = after.find((r) => r.id === own.id)!;
    assert.equal(flagged.status, 'submitted');
    assert.ok(flagged.flagged?.reason);
    assert.equal((await app.request(`/captains-report-link/${oppToken}`)).status, 410);
  });
});

describe('an abandoned result', () => {
  /** The live example re-recorded as abandoned, `minutes` after its recordedAt. */
  const abandonedPage = (source: 'live' | 'manual' | 'import', minutes = 1) => {
    const p = liveResultPage(source);
    const at = new Date(Date.parse(p.fixtures[0].result.recordedAt) + minutes * 60_000);
    p.nextCursor = at.toISOString();
    Object.assign(p.fixtures[0].result, {
      homeScore: null,
      awayScore: null,
      summary: 'Abandoned',
      winner: 'none',
      method: 'abandoned',
      noResult: true,
      scoringSide: null,
      captainRef: null,
      recordedAt: at.toISOString(),
    });
    return p;
  };

  test('voids the pending side, keeps the submitted side untouched and unflagged, leaves no marker', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    const opp = (await reportsOf()).find((r) => r.clubId === 'african-warriors')!;
    const oppToken = tokenOf(notices.find((n) => n.reportId === opp.id)!);
    await app.request(`/club/captains-reports/${encodeURIComponent(own.id)}`, {
      method: 'PUT',
      headers: headers(REP_UMZINTO),
      body: JSON.stringify({ ...completeBody, submit: true }),
    });
    const submitted = (await reportsOf()).find((r) => r.id === own.id)!;
    assert.equal(submitted.status, 'submitted');

    page = abandonedPage('manual');
    await runPull();

    const after = await reportsOf();
    const kept = after.find((r) => r.id === own.id)!;
    assert.deepEqual(kept, submitted, 'the submitted report is not touched at all');
    assert.equal(kept.flagged, undefined);
    const voided = after.find((r) => r.id === opp.id)!;
    assert.equal(voided.status, 'void');
    assert.equal(voided.voidReason, 'match abandoned in medicoach');
    assert.equal((await app.request(`/captains-report-link/${oppToken}`)).status, 410);
    assert.deepEqual(await repo.listReportOpenMarkers('dolphins'), []);
    assert.equal(notices.length, 2, 'the abandonment notifies nobody');
  });

  test('an imported abandonment voids pending reports too', async () => {
    page = liveResultPage('live');
    await runPull();
    assert.equal(notices.length, 2);
    page = abandonedPage('import');
    await runPull();
    const after = await reportsOf();
    assert.equal(after.length, 2);
    for (const r of after) {
      assert.equal(r.status, 'void');
      assert.equal(r.voidReason, 'match abandoned in medicoach');
    }
    assert.deepEqual(await repo.listReportOpenMarkers('dolphins'), []);
    assert.equal(notices.length, 2);
  });
});

describe('a cleared then re-recorded result', () => {
  test('re-opens the void reports with new links and notifies each recipient exactly once more', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    assert.equal(notices.length, 2);
    const before = await reportsOf();
    const live = liveResultPage('live');
    const recordedAt = Date.parse(live.fixtures[0].result.recordedAt);
    const clearedAt = new Date(recordedAt + 60_000).toISOString();
    page = {
      ...live,
      nextCursor: clearedAt,
      fixtures: [{ ...live.fixtures[0], result: null, resultClearedAt: clearedAt }],
    };
    await runPull();
    assert.ok((await reportsOf()).every((r) => r.status === 'void'));

    const again = liveResultPage('live');
    again.nextCursor = new Date(recordedAt + 120_000).toISOString();
    again.fixtures[0].result.recordedAt = new Date(recordedAt + 120_000).toISOString();
    page = again;
    await runPull();
    const reopened = await reportsOf();
    assert.ok(reopened.every((r) => r.status === 'pending'));
    for (const r of reopened)
      assert.notEqual(
        r.recipient.memberId,
        before.find((b) => b.id === r.id)!.recipient.memberId,
        'a new link',
      );
    assert.equal(notices.length, 4, 'one new notice per re-opened report');
    assert.deepEqual(
      notices
        .slice(2)
        .map((n) => n.reportId)
        .sort(),
      reopened.map((r) => r.id).sort(),
    );
    // A replay of the re-record sends nothing more.
    await runPull();
    assert.equal(notices.length, 4);
  });
});

describe('DELETE /series', () => {
  test("removes the series' sync state and voids its pending reports; other series keep theirs", async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const SID = 's-planb-premier-men-t20-g1';
    const OTHER = 's-planb-premier-men-t20-g2';
    const snap = {
      scheduledTime: '2026-10-04T09:00:00+02:00',
      timeTbc: false,
      dateTbc: false,
      venue: 'Kingsmead Oval',
      postponed: false,
      cancelled: false,
      changedAt: '2026-10-02T10:00:00.000Z',
    };
    for (const [seriesId, fixtureId] of [
      [SID, 'f3'],
      [OTHER, 'f1'],
    ]) {
      const ref = `smartclub:dolphins:fixture:${seriesId}:${fixtureId}`;
      await repo.putPendingSync('dolphins', {
        ref,
        seriesId,
        fixtureId,
        schedule: snap,
        origin: 'admin',
        enqueuedAt: snap.changedAt,
        attempts: 0,
      });
      await repo.putSyncConflict('dolphins', {
        ref,
        seriesId,
        fixtureId,
        current: { status: 'scheduled' },
        proposed: snap,
        fields: ['time'],
        reason: 'clash',
        detail: [],
        detectedAt: snap.changedAt,
      } as never);
    }
    await repo.putReportOpenMarker('dolphins', {
      ref: `smartclub:dolphins:fixture:${SID}:f3`,
      seriesId: SID,
      fixtureId: 'f3',
      recordedAt: snap.changedAt,
      createdAt: snap.changedAt,
      attempts: 1,
    });

    const res = await app.request(`/series/${SID}`, { method: 'DELETE', headers: headers(ADMIN) });
    assert.equal(res.status, 200);
    assert.equal(await repo.getFixtureResult('dolphins', SID, 'f3'), null);
    // The series' own upsert rows are wiped; what is left of it are the delete ops medicoach
    // needs (contract §2, 2026-10-18), queued after the wipe.
    const pending = await repo.listPendingSync('dolphins');
    assert.deepEqual(
      pending.filter((p) => p.op !== 'delete').map((p) => p.seriesId),
      [OTHER],
    );
    assert.ok(pending.filter((p) => p.seriesId === SID).every((p) => p.op === 'delete'));
    assert.deepEqual(
      (await repo.listSyncConflicts('dolphins')).map((x) => x.seriesId),
      [OTHER],
    );
    assert.deepEqual(await repo.listReportOpenMarkers('dolphins'), []);
    const reports = (await reportsOf()).filter((r) => r.seriesId === SID);
    assert.equal(reports.length, 2);
    assert.ok(reports.every((r) => r.status === 'void'));
  });
});

describe('admin list', () => {
  test('filters by status and date; no late status anywhere; reps are refused', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const all = await app.request('/captains-reports', { headers: headers(ADMIN) });
    assert.equal(all.status, 200);
    assert.equal(((await all.json()) as unknown[]).length, 2);
    const pending = await app.request('/captains-reports?status=pending', {
      headers: headers(ADMIN),
    });
    assert.equal(((await pending.json()) as unknown[]).length, 2);
    const listed = (await (
      await app.request('/captains-reports', { headers: headers(ADMIN) })
    ).json()) as Array<Record<string, unknown>>;
    for (const r of listed) {
      assert.equal('late' in r, false);
      assert.equal('deadline' in r, false);
    }
    const outOfRange = await app.request(`/captains-reports?to=${isoDay(-5)}`, {
      headers: headers(ADMIN),
    });
    assert.equal(((await outOfRange.json()) as unknown[]).length, 0);
    assert.equal(
      (await app.request('/captains-reports', { headers: headers(REP_UMZINTO) })).status,
      403,
    );
  });
});

describe('admin copy link', () => {
  const copyLink = (id: string, auth = ADMIN) =>
    app.request(`/captains-reports/${encodeURIComponent(id)}/link`, { headers: headers(auth) });

  test('signs the stored recipient link on demand, no-store, round-trips to the form', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    const res = await copyLink(own.id);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const { url } = (await res.json()) as { url: string };
    const token = url.split('/r/')[1];
    assert.ok(token, url);
    const { verifyReportLinkToken } = await import('../src/captains-reports.js');
    const check = verifyReportLinkToken(
      token,
      'local-dev-captains-report-link-secret', // env.ts LOCAL_AUTH fallback
      Date.now(),
    );
    assert.ok(check.ok);
    assert.equal(check.payload.r, own.id);
    assert.equal(check.payload.m, own.recipient.memberId);
    assert.equal((await app.request(`/captains-report-link/${token}`)).status, 200);
  });

  test('admin-only (rep 403), unknown 404, submitted and void 409', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    const opp = (await reportsOf()).find((r) => r.clubId === 'african-warriors')!;
    assert.equal((await copyLink(own.id, REP_UMZINTO)).status, 403);
    assert.equal((await copyLink('not-an-id')).status, 404);
    await app.request(`/club/captains-reports/${encodeURIComponent(own.id)}`, {
      method: 'PUT',
      headers: headers(REP_UMZINTO),
      body: JSON.stringify({ ...completeBody, submit: true }),
    });
    assert.equal((await copyLink(own.id)).status, 409);
    // A cleared result voids the still-pending opposition report.
    const live = liveResultPage('live');
    const clearedAt = new Date(Date.parse(live.fixtures[0].result.recordedAt) + 60_000);
    page = {
      ...live,
      nextCursor: clearedAt.toISOString(),
      fixtures: [{ ...live.fixtures[0], result: null, resultClearedAt: clearedAt.toISOString() }],
    };
    await runPull();
    assert.equal((await reportsOf()).find((r) => r.id === opp.id)!.status, 'void');
    assert.equal((await copyLink(opp.id)).status, 409);
  });

  test('503 on prod when the link base is loopback (never a dead link)', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const own = (await reportsOf()).find((r) => r.clubId === 'umzinto')!;
    const res = await onProdWithLoopbackBase(() => copyLink(own.id));
    assert.equal(res.status, 503);
    assert.equal((await copyLink(own.id)).status, 200, 'env restored: the same link signs again');
  });
});

describe('erasure', () => {
  test("eraseClubData removes the club's reports and their NOTIFY# ledger rows", async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    const umz = (await repo.getClub('dolphins', 'umzinto'))!;
    await repo.eraseClubData('dolphins', umz);
    const left = await reportsOf();
    assert.deepEqual(
      left.map((r) => r.clubId),
      ['african-warriors'],
      "the other club's report stays",
    );
    assert.equal(await tableItemsContaining('~umzinto'), 0, 'no report or ledger row is left');
    assert.ok((await tableItemsContaining('~african-warriors')) >= 2, 'report + its ledger');
  });

  test('a result item stored with a player ref (before the fix) is scrubbed on the next pull', async () => {
    await repo.putFixtureResultIfNewer('dolphins', {
      seriesId: 's-planb-premier-men-t20-g1',
      fixtureId: 'f3',
      ref: 'smartclub:dolphins:fixture:s-planb-premier-men-t20-g1:f3',
      // Newer than the pulled result, so the pull below is a stale replay that stores nothing.
      orderAt: '2099-01-01T00:00:00.000Z',
      recordedAt: '2099-01-01T00:00:00.000Z',
      summary: 'kept',
      storedAt: '2099-01-01T00:00:00.000Z',
    });
    // Simulate the old item shape directly.
    const { DynamoDBClient, UpdateItemCommand } = await import('@aws-sdk/client-dynamodb');
    const c = new DynamoDBClient({
      endpoint: process.env.DYNAMO_ENDPOINT,
      region: 'localhost',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    });
    const { fixtureResultKey } = await import('../src/keys.js');
    const k = fixtureResultKey('dolphins', 's-planb-premier-men-t20-g1', 'f3');
    await c.send(
      new UpdateItemCommand({
        TableName: TABLE,
        Key: { pk: { S: k.pk }, sk: { S: k.sk } },
        UpdateExpression: 'SET captainRef = :r',
        ExpressionAttributeValues: { ':r': { S: CAPTAIN_REF } },
      }),
    );
    page = liveResultPage('live');
    assert.equal((await runPull()).counts.resultsStale, 1);
    const stored = await repo.getFixtureResult('dolphins', 's-planb-premier-men-t20-g1', 'f3');
    assert.ok(!JSON.stringify(stored).includes(CAPTAIN_REF));
    assert.equal(stored?.summary, 'kept');
  });

  test('eraseTenantData removes reports, counters and the NOTIFY# ledger', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    await repo.nextCaptainsReportRef('dolphins', '2026');
    await withLocalUploads(() => repo.eraseTenantData('dolphins'));
    const { DynamoDBClient, ScanCommand } = await import('@aws-sdk/client-dynamodb');
    const c = new DynamoDBClient({
      endpoint: process.env.DYNAMO_ENDPOINT,
      region: 'localhost',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    });
    const left = ((await c.send(new ScanCommand({ TableName: TABLE }))).Items ?? []).filter((i) =>
      String(i.pk?.S).includes('#CAPREPORT'),
    );
    assert.equal(left.length, 0);
  });
});

describe('durable report opening (REPORTOPEN# markers)', () => {
  const sender = {
    sendNotice: async (n: Notice) => {
      notices.push(n);
      return n.channels.map((channel) => ({ channel, status: 'sent' as const }));
    },
    log: (l: string) => logLines.push(l),
  };
  const failingDeps = {
    ...sender,
    linkSecret: () => {
      throw new Error('CAPTAINS_REPORT_LINK_SECRET not set');
    },
  };
  const LIVE_REF = 'smartclub:dolphins:fixture:s-planb-premier-men-t20-g1:f3';

  test('a notify failure after the result is stored is retried by the next run, once', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    const summary = await puller.runMedicoachSync('dolphins', 'cron', {
      repo,
      url: stubUrl,
      secret: SECRET,
      log: (l) => logLines.push(l),
      captainsReports: failingDeps,
    });
    // The result is stored and the run succeeded — the failure is deferred, not fatal.
    assert.equal(summary.status, 'ok');
    assert.equal(summary.counts.resultsStored, 1);
    assert.equal(notices.length, 0);
    const [marker] = await repo.listReportOpenMarkers('dolphins');
    assert.equal(marker.ref, LIVE_REF);
    assert.equal(marker.attempts, 1);
    assert.match(String(marker.lastError), /LINK_SECRET/);
    // The player ref is kept ONLY on the pending marker (so the retry can still address the
    // captain) — never on the stored result.
    assert.equal(marker.captainRef, CAPTAIN_REF);
    const result = await repo.getFixtureResult('dolphins', 's-planb-premier-men-t20-g1', 'f3');
    assert.ok(!JSON.stringify(result).includes(CAPTAIN_REF), 'no player ref on FIXRESULT#');

    const { retryPendingReportOpens } = await import('../src/captains-reports.js');
    const retry = await retryPendingReportOpens('dolphins', { repo, ...sender });
    assert.deepEqual(retry, { retried: 1, done: 1, failed: 0, gaveUp: 0, deferred: 0 });
    assert.equal(notices.length, 2, 'both sides notified exactly once on the retry');
    assert.deepEqual(notices.map((n) => n.recipientKind).sort(), ['captain', 'chair']);
    assert.deepEqual(await repo.listReportOpenMarkers('dolphins'), []);
    // Once the reports opened, the player ref is stored nowhere at all.
    assert.equal(await tableItemsContaining(CAPTAIN_REF), 0);
    assert.ok(!logLines.join('\n').includes(CAPTAIN_KEY));

    // A further retry run (nothing pending) and a replayed page send nothing.
    await retryPendingReportOpens('dolphins', { repo, ...sender });
    await runPull();
    assert.equal(notices.length, 2);
  });

  test('the captain erased while the opening is pending: the retry still notifies both sides, the scoring side via its chair', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await puller.runMedicoachSync('dolphins', 'cron', {
      repo,
      url: stubUrl,
      secret: SECRET,
      log: () => {},
      captainsReports: failingDeps,
    });
    const [marker] = await repo.listReportOpenMarkers('dolphins');
    assert.equal(marker.captainRef, CAPTAIN_REF);

    const counts = await repo.erasePlayerData('dolphins', CAPTAIN_KEY, { by: 'admin@test' });
    assert.equal(counts?.reportOpenMarkers, 1);
    const [scrubbed] = await repo.listReportOpenMarkers('dolphins');
    assert.equal(scrubbed.ref, marker.ref, 'marker kept — it is the retry queue for both clubs');
    assert.equal(scrubbed.captainRef, undefined);
    assert.equal(await tableItemsContaining(CAPTAIN_REF), 0);

    const { retryPendingReportOpens } = await import('../src/captains-reports.js');
    const retry = await retryPendingReportOpens('dolphins', { repo, ...sender });
    assert.deepEqual(retry, { retried: 1, done: 1, failed: 0, gaveUp: 0, deferred: 0 });
    assert.deepEqual(
      notices.map((n) => n.recipientKind),
      ['chair', 'chair'],
    );
    assert.deepEqual(notices.map((n) => n.to.email).sort(), [
      'chair@aw.test',
      'chair@umzinto.test',
    ]);
    assert.ok(notices.every((n) => !n.ccEmail));
    assert.deepEqual(await repo.listReportOpenMarkers('dolphins'), []);
    // A marker that is already gone is a no-op, not an error.
    assert.equal(await repo.scrubReportOpenMarkerCaptainRef('dolphins', marker.ref), false);
  });

  test('a notice that failed on every channel is retried (claim released); a partial success is done', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    let attempts = 0;
    // Every channel fails for the African Warriors chair; the captain's email gets through
    // while WhatsApp fails (partial success = done).
    const flaky = {
      log: () => {},
      sendNotice: async (n: Notice) => {
        attempts++;
        return n.channels.map((channel) => ({
          channel,
          status:
            n.recipientKind === 'captain' && channel === 'email'
              ? ('sent' as const)
              : ('failed' as const),
          error: 'SES throttled',
        }));
      },
    };
    const summary = await puller.runMedicoachSync('dolphins', 'cron', {
      repo,
      url: stubUrl,
      secret: SECRET,
      log: () => {},
      captainsReports: flaky,
    });
    assert.equal(summary.status, 'ok');
    assert.equal(attempts, 2, 'both sides were tried before the failure was raised');
    const [marker] = await repo.listReportOpenMarkers('dolphins');
    assert.equal(marker?.ref, LIVE_REF);
    const { NOTICE_FAILED_ERROR, retryPendingReportOpens } =
      await import('../src/captains-reports.js');
    assert.ok(marker.lastError?.startsWith(NOTICE_FAILED_ERROR));
    assert.ok(!String(marker.lastError).includes('@'), 'no address in the stored error');

    const status = (await (
      await app.request('/integrations/medicoach/status', { headers: headers(ADMIN) })
    ).json()) as { noticesFailed?: number; pendingReports?: number };
    assert.equal(status.noticesFailed, 1);

    // The next run re-sends ONLY the notice that reached nobody.
    const retry = await retryPendingReportOpens('dolphins', { repo, ...sender });
    assert.deepEqual(retry, { retried: 1, done: 1, failed: 0, gaveUp: 0, deferred: 0 });
    assert.deepEqual(
      notices.map((n) => n.recipientKind),
      ['chair'],
    );
    assert.deepEqual(await repo.listReportOpenMarkers('dolphins'), []);
    await retryPendingReportOpens('dolphins', { repo, ...sender });
    await runPull();
    assert.equal(notices.length, 1, 'nothing is sent twice');
  });

  test('gives up after the attempt limit and drops the marker', async () => {
    page = liveResultPage('live');
    await puller.runMedicoachSync('dolphins', 'cron', {
      repo,
      url: stubUrl,
      secret: SECRET,
      log: () => {},
      captainsReports: failingDeps,
    });
    const { retryPendingReportOpens, REPORT_OPEN_MAX_ATTEMPTS } =
      await import('../src/captains-reports.js');
    let gaveUp = 0;
    for (let i = 1; i < REPORT_OPEN_MAX_ATTEMPTS; i++)
      gaveUp += (await retryPendingReportOpens('dolphins', { repo, ...failingDeps })).gaveUp;
    assert.equal(gaveUp, 1);
    assert.deepEqual(await repo.listReportOpenMarkers('dolphins'), []);
    assert.equal(notices.length, 0);
  });

  test('a marker whose link window has closed is dropped without opening', async () => {
    page = liveResultPage('live');
    await puller.runMedicoachSync('dolphins', 'cron', {
      repo,
      url: stubUrl,
      secret: SECRET,
      log: () => {},
      captainsReports: failingDeps,
    });
    // The match turns out to be 8 days old by the time the retry runs.
    const s = (await repo.getSeries('dolphins', 's-planb-premier-men-t20-g1'))!;
    await repo.putSeries('dolphins', {
      ...s,
      fixtures: (s.fixtures as Array<Record<string, unknown>>).map((f) => ({
        ...f,
        date: isoDay(-8),
      })),
    } as Series);
    for (const r of await reportsOf())
      await repo.voidOrFlagCaptainsReport('dolphins', r, 'test reset');
    const { retryPendingReportOpens } = await import('../src/captains-reports.js');
    // The retry runs 4 days after the result arrived: received + 3 days has passed too.
    const retry = await retryPendingReportOpens('dolphins', {
      repo,
      ...sender,
      now: () => new Date(Date.now() + 4 * DAY),
    });
    assert.equal(retry.done, 1);
    assert.equal(notices.length, 0);
    assert.deepEqual(await repo.listReportOpenMarkers('dolphins'), []);
  });

  test('a marker whose result was cleared since is dropped without opening anything', async () => {
    page = liveResultPage('live');
    await puller.runMedicoachSync('dolphins', 'cron', {
      repo,
      url: stubUrl,
      secret: SECRET,
      log: () => {},
      captainsReports: failingDeps,
    });
    await repo.putFixtureResultIfNewer('dolphins', {
      seriesId: 's-planb-premier-men-t20-g1',
      fixtureId: 'f3',
      ref: LIVE_REF,
      // Later than the example's recordedAt whatever today is.
      orderAt: '2099-01-01T00:00:00.000Z',
      cleared: true,
      clearedAt: '2099-01-01T00:00:00.000Z',
      storedAt: new Date().toISOString(),
    });
    const { retryPendingReportOpens } = await import('../src/captains-reports.js');
    const retry = await retryPendingReportOpens('dolphins', { repo, ...sender });
    assert.equal(retry.retried, 0);
    assert.deepEqual(await repo.listReportOpenMarkers('dolphins'), []);
    assert.equal(notices.length, 0);
  });
});

describe('a corrected result (newer recordedAt, no clear)', () => {
  test('pending reports take the new summary; submitted ones are untouched; nobody is re-notified', async () => {
    await seedCaptain();
    page = liveResultPage('live');
    await runPull();
    assert.equal(notices.length, 2);
    const [first, second] = await reportsOf();
    // One side files before the correction arrives.
    await repo.submitCaptainsReport('dolphins', first, completeBody, {
      ref: 'CR-2026-0001',
      submittedBy: 'rep@test',
      via: 'portal',
    });

    const corrected = liveResultPage('live');
    corrected.nextCursor = new Date().toISOString();
    corrected.fixtures[0].result.recordedAt = new Date(
      Date.parse(corrected.fixtures[0].result.recordedAt) + 3600_000,
    ).toISOString();
    corrected.fixtures[0].result.summary = 'Umzinto won by 25 runs';
    corrected.fixtures[0].result.homeScore = '186/6 (20)';
    page = corrected;
    const summary = await runPull();
    assert.equal(summary.counts.resultsStored, 1);

    const after = await reportsOf();
    const submitted = after.find((r) => r.id === first.id)!;
    const pending = after.find((r) => r.id === second.id)!;
    assert.equal(submitted.status, 'submitted');
    assert.equal(submitted.resultSummary, 'Umzinto won by 23 runs');
    assert.equal(pending.status, 'pending');
    assert.equal(pending.resultSummary, 'Umzinto won by 25 runs');
    assert.equal(pending.recipient.memberId, second.recipient.memberId, 'same link, not re-opened');
    assert.equal(notices.length, 2, 'no second notice');
    assert.deepEqual(await repo.listReportOpenMarkers('dolphins'), []);
  });
});
