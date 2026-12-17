import { test, expect, type APIRequestContext, type Page, type Request } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { MATCHES_PATH, verifySignature } from '../packages/api/src/medicoach-sync-contract';
import {
  ballByBall,
  bat,
  card as scorecardCsv,
  hawksPair,
  type Ball,
} from '../src/scouting/__fixtures__/pro-csv-fixtures';
import { possessive } from '../src/scouting/possessive';
import {
  API_BASE,
  RUN,
  STUB_PORT,
  encodeDevAuth,
  operatorIdentity,
  tenantAdminAuth,
  type DevIdentity,
} from './helpers';

/**
 * Operator Scouting (ADR 0025) at the edges, on the real local stack. Every test stands alone:
 * it turns on what it needs and afterEach deletes every scouting file, resets the scouting
 * settings and restores each client's features and integrations as they were.
 *
 *  - Derived path: a STUB medicoach (in this worker, on STUB_PORT — the stack's
 *    MEDICOACH_SYNC_URL) serves two results with their scorecards; "Sync now" pulls them for
 *    LIONS, and Player scouting shows one event per series with the scorecards' player names,
 *    scorecard-only metrics as n/a, never zeros.
 *  - Malformed and mixed uploads on the data page: each bad file refused in the preview and
 *    never presigned.
 *  - Volume: 250 generated franchise scorecards (+ 25 ball-by-ball) uploaded in batches, then
 *    the time from opening Scouting to the Professional team.
 *  - Client isolation (dolphins ↔ lions), the flag turned off over existing data, a deleted file
 *    leaving the dashboards, and a tenant admin kept out of the page and the API.
 *  - Setting up and sharing: the settings first with names suggested from the uploads, a count
 *    on each area's tab, a shortlist one operator makes seen by another after a reload, and its
 *    Excel export (About sheet naming the client), plus the print view. The empty state and
 *    the tab counts are checked on FRESH, a client this spec creates: the seeded clients pick
 *    up synced scorecards and demo results from other specs and the demo seed. With SCOUTING_SHOTS set
 *    to a folder, these tests also save screenshots (and a print PDF) there.
 *
 * Every team and player name below is invented, for these tests only.
 */

const DOLPHINS = 'dolphins';
const LIONS = 'lions';
/** A client of this run alone (created in beforeAll): no fixtures, results or scorecards. */
const FRESH = `scout-edge-${RUN}` as const;
const TENANTS = [DOLPHINS, LIONS, FRESH] as const;
type Tenant = (typeof TENANTS)[number];

const OPERATOR: DevIdentity = operatorIdentity([...TENANTS]);
const opHeaders = (tenant: Tenant = DOLPHINS) => ({
  'content-type': 'application/json',
  'x-tenant': tenant,
  'x-dev-auth': encodeDevAuth(OPERATOR),
});
const adminHeaders = (tenant: Tenant) => ({
  'content-type': 'application/json',
  'x-tenant': tenant,
  'x-dev-auth': tenantAdminAuth(tenant),
});
const scoutingApi = (tenant: Tenant) => `${API_BASE}/platform/tenants/${tenant}/scouting`;

const isoDay = (offset: number) =>
  new Date(Date.now() + offset * 24 * 3600 * 1000).toISOString().slice(0, 10);

/* ─── Per-client state, restored after every test ─── */

interface TenantState {
  features: Record<string, boolean>;
  integrations: Record<string, unknown>;
  name: string;
}
const prior = new Map<Tenant, TenantState>();

async function getTenant(request: APIRequestContext, tenant: Tenant) {
  const res = await request.get(`${API_BASE}/platform/tenants/${tenant}`, {
    headers: opHeaders(tenant),
  });
  expect(res.ok(), `GET tenant ${tenant} → ${res.status()}`).toBeTruthy();
  return (await res.json()) as {
    features?: Record<string, boolean>;
    integrations?: Record<string, unknown>;
    branding?: { name?: string };
  };
}

async function putTenant(request: APIRequestContext, tenant: Tenant, data: object) {
  const res = await request.put(`${API_BASE}/platform/tenants/${tenant}`, {
    headers: opHeaders(tenant),
    data,
  });
  expect(res.ok(), `PUT tenant ${tenant} → ${res.status()} ${await res.text()}`).toBeTruthy();
}

async function setScouting(request: APIRequestContext, tenant: Tenant, on: boolean) {
  const cur = await getTenant(request, tenant);
  await putTenant(request, tenant, { features: { ...(cur.features ?? {}), scouting: on } });
}

/** Delete every scouting file and reset the settings (turns the flag on to do it). */
async function wipeScouting(request: APIRequestContext, tenant: Tenant) {
  await setScouting(request, tenant, true);
  const list = await request.get(`${scoutingApi(tenant)}/files`, { headers: opHeaders(tenant) });
  expect(list.ok()).toBeTruthy();
  for (const f of ((await list.json()) as { files: { fileId: string }[] }).files) {
    const del = await request.delete(`${scoutingApi(tenant)}/files/${f.fileId}`, {
      headers: opHeaders(tenant),
    });
    expect(del.ok(), `DELETE scouting file → ${del.status()}`).toBeTruthy();
  }
  // The shared lists are the client's, on the server: emptied too, so every run starts clean.
  const lists = await request.get(`${scoutingApi(tenant)}/lists`, { headers: opHeaders(tenant) });
  expect(lists.ok()).toBeTruthy();
  for (const e of ((await lists.json()) as { entries: { list: string; key: string }[] }).entries) {
    const rm = await request.post(`${scoutingApi(tenant)}/lists/${e.list}`, {
      headers: opHeaders(tenant),
      data: { op: 'remove', key: e.key },
    });
    expect(rm.ok(), `remove ${e.list} entry → ${rm.status()}`).toBeTruthy();
  }
  const reset = await request.put(`${scoutingApi(tenant)}/settings`, {
    headers: opHeaders(tenant),
    data: { unions: [], tierKeywords: { highSchool: [], premier: [] }, schoolCompetitions: [] },
  });
  expect(reset.ok()).toBeTruthy();
}

test.beforeAll(async ({ request }) => {
  // There is no API to delete a client; the stack's in-memory DB drops it on the next boot.
  const created = await request.post(`${API_BASE}/platform/tenants`, {
    headers: opHeaders(FRESH),
    data: {
      slug: FRESH,
      branding: { name: `Scouting Union ${RUN}` },
      submissionDeadline: '2027-03-01',
    },
  });
  expect(created.status(), `POST tenant → ${await created.text()}`).toBe(201);
  for (const t of TENANTS) {
    const cfg = await getTenant(request, t);
    prior.set(t, {
      features: cfg.features ?? {},
      integrations: cfg.integrations ?? {},
      name: cfg.branding?.name ?? t,
    });
  }
});

test.afterEach(async ({ request }) => {
  for (const t of TENANTS) {
    const p = prior.get(t)!;
    await wipeScouting(request, t);
    await putTenant(request, t, { features: p.features, integrations: p.integrations });
  }
});

/* ─── Browser helpers ─── */

async function signIn(page: Page, identity: DevIdentity = OPERATOR) {
  await page.addInitScript((id) => {
    localStorage.setItem('smartclub.devAuth', JSON.stringify(id));
  }, identity);
}

/** An in-app navigation (react-router listens to popstate): the query cache survives. */
async function spaNavigate(page: Page, path: string) {
  await page.evaluate((p) => {
    window.history.pushState({}, '', p);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

const provenance = (page: Page) => page.getByRole('region', { name: 'Data sources' });

/** Every presign request the page makes, with the file name it asked for. */
function watchPresigns(page: Page): string[] {
  const names: string[] = [];
  page.on('request', (req: Request) => {
    if (req.method() === 'POST' && /\/scouting\/files\/presign$/.test(new URL(req.url()).pathname))
      names.push((req.postDataJSON() as { name: string }).name);
  });
  return names;
}

/* ─── Uploading without the browser (setup for the tests that aren't about uploading) ─── */

async function apiUpload(
  request: APIRequestContext,
  tenant: Tenant,
  file: { name: string; text: string },
  kind: 'pro' | 'results' | 'websports',
  summary: Record<string, unknown>,
) {
  const bytes = Buffer.byteLength(file.text);
  const presign = await request.post(`${scoutingApi(tenant)}/files/presign`, {
    headers: opHeaders(tenant),
    data: { kind, name: file.name, bytes },
  });
  expect(presign.ok(), `presign → ${presign.status()} ${await presign.text()}`).toBeTruthy();
  const grant = (await presign.json()) as { fileId: string; uploadUrl: string };
  const put = await request.put(grant.uploadUrl, {
    headers: { 'content-type': 'text/csv' },
    data: Buffer.from(file.text),
  });
  expect(put.ok(), `PUT upload → ${put.status()}`).toBeTruthy();
  const commit = await request.post(`${scoutingApi(tenant)}/files`, {
    headers: opHeaders(tenant),
    data: { fileId: grant.fileId, kind, name: file.name, summary },
  });
  expect(commit.ok(), `commit → ${commit.status()} ${await commit.text()}`).toBeTruthy();
  return ((await commit.json()) as { fileId: string }).fileId;
}

async function setFranchise(request: APIRequestContext, tenant: Tenant, franchise: string) {
  const res = await request.put(`${scoutingApi(tenant)}/settings`, {
    headers: opHeaders(tenant),
    data: { franchise, unions: [], tierKeywords: { highSchool: [], premier: [] } },
  });
  expect(res.ok(), `PUT settings → ${res.status()} ${await res.text()}`).toBeTruthy();
}

/* ─── Generated franchise exports (invented teams) ─── */

const OPPONENTS = ['Coastal Kestrels', 'Inland Ibises', 'Northern Owls', 'Valley Falcons'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const longDate = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
};
const addDays = (iso: string, n: number) => {
  const x = new Date(`${iso}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

/** One two-over Hawks game (the hawksPair layout) against `away` on `date`. */
function hawksCard(date: string, away: string, hawksRuns = 20) {
  const short = away.split(' ').slice(-1)[0].replace(/s$/, '');
  return scorecardCsv({
    date,
    home: 'Highveld Hawks',
    away,
    innings: [
      {
        bat: 'Highveld Hawks',
        label: '1st innings',
        total: hawksRuns,
        extras: ['1w, 1nb, 0b, 1lb, 0p', 3],
        batting: bat([
          ['Ann Hawk', `(run out) Ben ${short}`, hawksRuns - 12, 4, 0, 1, 1],
          ['Bea Hawk', `(c) Cal ${short}, (b) Ben ${short}`, 4, 3, 1, 0, 2],
          ['Cara Hawk', 'not out', 5, 5, 0, 0, 2],
          ['Dee Hawk', 'not out', 0, 1, 0, 0, 1],
        ]),
        bowling: `"Ben ${short}","1","0","9","1","9.0","2","1","1"\n"Cal ${short}","1","0","${hawksRuns - 10}","0","10.0","1","0","0"`,
        overs: '2',
        fow: `"Bea Hawk","6/1","0.4"\n"Ann Hawk","17/2","1.3"`,
      },
      {
        bat: away,
        label: '2nd innings',
        total: 11,
        extras: ['0w, 0nb, 0b, 0lb, 0p', 0],
        batting: bat([
          [`Ben ${short}`, '(b) Ann Hawk', 10, 3, 1, 1, 1],
          [`Cal ${short}`, 'not out', 1, 1, 0, 0, 0],
        ]),
        bowling: `"Ann Hawk","0.4","0","11","1","16.5","1","0","0"`,
        overs: '0.4',
        fow: `"Ben ${short}","10/1","0.3"`,
      },
    ],
  });
}

/** The ball-by-ball of hawksCard(date, away): the same deliveries as the hawksPair game. */
function hawksBalls(date: string, away: string, id: string, extraSixes = 0) {
  const short = away.split(' ').slice(-1)[0].replace(/s$/, '');
  const balls: Ball[] = hawksPair()
    .ballByBall.text.split('\n')
    .slice(1)
    .map((line) => {
      const c = line.slice(1, -1).split('","');
      const swap = (s: string) => s.replace(/Kestrel/g, short);
      return [Number(c[3]), c[6], c[7], swap(c[12]), swap(c[11]), swap(c[13])] as Ball;
    });
  // Extra sixes at the end of the first innings: totals that no longer match the card.
  for (let k = 0; k < extraSixes; k++)
    balls.splice(14, 0, [1, `1.${6 + k}`, '6', 'Dee Hawk', `Cal ${short} (C)`]);
  return ballByBall({
    id,
    competition: 'Invented Pro20 2025/26',
    date: longDate(date),
    teams: ['Highveld Hawks', away],
    balls,
  });
}

const cardName = (date: string, away: string) =>
  `Scorecard CSV (Highveld Hawks vs ${away}) ${date}.csv`;
const ballsName = (date: string, away: string) =>
  `Ball by Ball (Highveld Hawks vs ${away}) ${longDate(date)}.csv`;

/** A union results export (invented clubs) for the pathway pyramid and its shortlist. */
function resultsExport(): { name: string; text: string } {
  const head =
    'Site,Competition,Division,Match Type,Date,Team 1,Team 1 Score,Team 1 Overs,Team 2,Team 2 Score,Team 2 Overs,Result,Venue,Status,Match ID';
  const sides = ['Riverside CC SU1', 'Westvale CC SU1', 'Old Summit SU1', 'Lakeview CC SU1'];
  const rows: string[] = [];
  let id = 500;
  let day = '2025-10-05';
  for (let round = 0; round < 3; round++)
    for (let a = 0; a < sides.length; a++)
      for (let b = a + 1; b < sides.length; b++) {
        const home = sides[(a + round) % sides.length];
        const away = sides[(b + round) % sides.length];
        if (home === away) continue;
        rows.push(
          [
            'Club (X)',
            'Sunday One 25/26',
            '',
            'League',
            day,
            home,
            '181/5',
            '45/45',
            away,
            '120/9',
            '45/45',
            `${home} won by 61 Runs`,
            'Invented Ground',
            '',
            String(id++),
          ]
            .map((c) => `"${c}"`)
            .join(','),
        );
        day = addDays(day, 7);
      }
  return { name: `Union results (invented) ${RUN}.csv`, text: [head, ...rows].join('\n') };
}

/* ─── a. Derived path: synced scorecards through a stub medicoach ─── */

const SYNC_SECRET = 'e2e-medicoach-sync-secret';

test('synced scorecards become one event per series with real names and honest gaps', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const lionsName = prior.get(LIONS)!.name;
  const matchDate = isoDay(-2);
  const SERIES = [
    { id: `s-e2e-scout-a-${RUN}`, name: `Scouting Sunday T20 ${RUN}`, overs: 20 },
    { id: `s-e2e-scout-b-${RUN}`, name: `Scouting Saturday 40 ${RUN}`, overs: 40 },
  ];
  const player = (series: number, role: string) => `${role} ${series ? 'Bravo' : 'Alpha'} ${RUN}`;
  const scorecardFor = (k: number) => ({
    available: true,
    matchId: `pma-scout-${k}-${RUN}`,
    matchState: 'completed',
    innings: [
      {
        battingTeamName: 'Clares',
        totalRuns: 152,
        wickets: 6,
        overs: '20.0',
        extras: { byes: 0, legByes: 1, wides: 4, noBalls: 1, penalties: 0, total: 6 },
        batters: [
          {
            order: 1,
            name: player(k, 'Opener'),
            runs: 71,
            ballsFaced: 50,
            fours: 8,
            sixes: 2,
            strikeRate: 142,
            howOut: `c Keeper b ${player(k, 'Seamer')}`,
          },
          {
            order: 2,
            name: player(k, 'Anchor'),
            runs: 40,
            ballsFaced: 38,
            fours: 3,
            sixes: 0,
            strikeRate: 105.3,
            howOut: 'not out',
          },
        ],
        bowlers: [
          {
            order: 1,
            name: player(k, 'Seamer'),
            overs: '4.0',
            maidens: 0,
            runsConceded: 31,
            wickets: 2,
            economy: 7.75,
            wides: 2,
            noBalls: 0,
          },
        ],
        fallOfWickets: [{ wicket: 1, runs: 44, overs: '5.3', batterName: player(k, 'Opener') }],
      },
      {
        battingTeamName: 'Chatsworth',
        totalRuns: 140,
        wickets: 9,
        overs: '20.0',
        extras: { byes: 1, legByes: 0, wides: 3, noBalls: 0, penalties: 0, total: 4 },
        batters: [
          {
            order: 1,
            name: player(k, 'Chaser'),
            runs: 55,
            ballsFaced: 41,
            fours: 5,
            sixes: 1,
            strikeRate: 134.1,
            howOut: `b ${player(k, 'Spinner')}`,
          },
        ],
        bowlers: [
          {
            order: 1,
            name: player(k, 'Spinner'),
            overs: '4.0',
            maidens: 1,
            runsConceded: 22,
            wickets: 3,
            economy: 5.5,
            wides: 0,
            noBalls: 0,
          },
        ],
        fallOfWickets: [{ wicket: 1, runs: 60, overs: '7.2', batterName: player(k, 'Chaser') }],
      },
    ],
  });
  const cards = new Map(SERIES.map((_, k) => [`pma-scout-${k}-${RUN}`, scorecardFor(k)]));
  const recordedAt = new Date().toISOString();
  const changes = {
    version: 1,
    tenant: LIONS,
    nextCursor: recordedAt,
    hasMore: false,
    fixtures: SERIES.map((s, k) => ({
      ref: `smartclub:${LIONS}:fixture:${s.id}:f1`,
      syncStamp: recordedAt,
      schedule: {
        scheduledTime: `${matchDate}T09:00:00+02:00`,
        timeTbc: false,
        dateTbc: false,
        venue: null,
        postponed: false,
        cancelled: false,
        changedAt: '2026-09-01T00:00:00.000Z',
      },
      teams: { homeRef: null, awayRef: null },
      result: {
        homeScore: '152/6',
        awayScore: '140/9',
        summary: 'Clares won by 12 runs',
        winner: 'home',
        method: 'normal',
        noResult: false,
        source: 'live',
        recordedAt,
        scoringSide: 'home',
        captainRef: null,
        medicoachMatchUrl: null,
        medicoachMatchId: `pma-scout-${k}-${RUN}`,
        medicoachTournamentId: `tour-scout-${RUN}`,
      },
      resultClearedAt: null,
    })),
  };

  // The stub medicoach: signed requests only; pulls get the changes, scorecards by match id,
  // pushes (the outbox) are applied.
  const stub: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const check = verifySignature({
        secret: SYNC_SECRET,
        method: req.method ?? 'GET',
        pathAndQuery: req.url ?? '',
        body: raw,
        timestampHeader: req.headers['x-sync-timestamp'] as string | undefined,
        signatureHeader: req.headers['x-sync-signature'] as string | undefined,
      });
      if (!check.ok) return void res.writeHead(401).end('{"error":"bad signature"}');
      const url = req.url ?? '';
      const json = (status: number, body: unknown) =>
        void res
          .writeHead(status, { 'content-type': 'application/json' })
          .end(JSON.stringify(body));
      if (req.method === 'POST') {
        const body = JSON.parse(raw || '{}') as { changes?: { ref: string }[] };
        return json(200, {
          version: 1,
          results: (body.changes ?? []).map((c) => ({ ref: c.ref, status: 'applied' })),
        });
      }
      if (url.startsWith(`${MATCHES_PATH}/`)) {
        const id = decodeURIComponent(url.slice(MATCHES_PATH.length + 1).split('/')[0]);
        const sc = cards.get(id);
        return sc ? json(200, sc) : json(404, { error: 'not found' });
      }
      return json(200, changes);
    });
  });
  await new Promise<void>((r) => stub.listen(STUB_PORT, '127.0.0.1', () => r()));
  try {
    const lions = getTenant(request, LIONS);
    await putTenant(request, LIONS, {
      features: { ...((await lions).features ?? {}), medicoachSync: true, scouting: true },
      integrations: { medicoach: { goLiveDate: isoDay(-30) } },
    });
    for (const s of SERIES) {
      const create = await request.post(`${API_BASE}/series`, {
        headers: adminHeaders(LIONS),
        data: {
          id: s.id,
          name: s.name,
          startDate: matchDate,
          maxOvers: s.overs,
          teams: ['clares', 'chatsworth'],
          participants: [
            { teamId: 'clares', clubId: 'clares', name: 'Clares' },
            { teamId: 'chatsworth', clubId: 'chatsworth', name: 'Chatsworth' },
          ],
          fixtures: [
            {
              id: 'f1',
              round: 1,
              date: matchDate,
              time: '09:00',
              home: 'clares',
              away: 'chatsworth',
              venueOverride: `Scouting E2E ground ${s.id}`,
            },
          ],
        },
      });
      expect(create.ok(), `POST /series → ${create.status()} ${await create.text()}`).toBeTruthy();
    }
    const sync = await request.post(`${API_BASE}/integrations/medicoach/sync-now`, {
      headers: adminHeaders(LIONS),
    });
    expect(sync.ok(), `sync-now → ${sync.status()} ${await sync.text()}`).toBeTruthy();
    const summary = (await sync.json()) as { status: string; counts: { resultsStored: number } };
    test.skip(summary.status === 'dry-run', 'the stack has no MEDICOACH_SYNC_URL/SECRET');
    expect(summary.counts.resultsStored).toBe(2);
    // The scorecards are fetched right after their results: both are on the scouting source.
    await expect
      .poll(async () => {
        const res = await request.get(`${scoutingApi(LIONS)}/source?part=scorecards`, {
          headers: opHeaders(LIONS),
        });
        const body = (await res.json()) as { items: { seriesId: string }[] };
        return body.items.filter((x) => SERIES.some((s) => s.id === x.seriesId)).length;
      })
      .toBe(2);
  } finally {
    await new Promise<void>((r) => stub.close(() => r()));
  }

  // The browser: lions' Player scouting, from the synced scorecards alone (no uploads).
  await signIn(page);
  await page.goto(`/platform/tenants/${LIONS}/scouting?tenant=${LIONS}`);
  await expect(provenance(page)).toContainText(`${lionsName}`, { timeout: 30_000 });
  await expect(provenance(page)).toContainText('2 synced scorecards');
  await expect(provenance(page)).toContainText('0 uploaded files');
  const competition = page.getByLabel('Competition');
  const options = await competition.locator('option').allTextContents();
  for (const s of SERIES) expect(options).toContain(s.name);

  for (const [k, s] of SERIES.entries()) {
    await competition.selectOption({ label: s.name });
    // Dot balls aren't on a scorecard: n/a, never 0%.
    await expect(page.getByText(/dot balls n\/a — scorecard only/).first()).toBeVisible();
    await expect(page.getByText(/\b0% dot balls/)).toHaveCount(0);
    await page.getByRole('tab', { name: 'Leaderboards' }).click();
    for (const who of ['Opener', 'Chaser'])
      await expect(page.getByText(player(k, who)).first()).toBeVisible();
    await page.getByRole('tab', { name: 'Most wickets' }).click();
    for (const who of ['Seamer', 'Spinner'])
      await expect(page.getByText(player(k, who)).first()).toBeVisible();
    await page.getByRole('tab', { name: 'Most runs' }).click();
    // Names from the other series' card are not in this event.
    await expect(page.getByText(player(1 - k, 'Opener'))).toHaveCount(0);
    await page.getByRole('tab', { name: 'Overview' }).click();
  }

  // A match: no over-by-over record on a scorecard — the charts are hidden, with the reason.
  await page.goto(
    `/platform/tenants/${LIONS}/scouting?tenant=${LIONS}&event=platform-${SERIES[0].id}&match=fx-${SERIES[0].id}-f1`,
  );
  await expect(
    page.getByText(/Run progression, runs per over and phases: n\/a — scorecard only/),
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('img', { name: 'Runs per over' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'CLA batting' }).click();
  await expect(page.getByText(player(0, 'Opener')).first()).toBeVisible();
  await expect(page.locator('body')).not.toContainText(/\b0% dot balls/);
});

/* ─── b. Malformed and mixed uploads ─── */

test('malformed and mixed uploads are refused in the preview and never presigned', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await setScouting(request, DOLPHINS, true);
  await signIn(page);
  const presigned = watchPresigns(page);
  await page.goto(`/platform/tenants/${DOLPHINS}/scouting/data?tenant=${DOLPHINS}`);
  await expect(page.getByLabel('Choose CSV files')).toBeAttached({ timeout: 30_000 });

  const date = '2025-11-02';
  const away = 'Coastal Kestrels';
  const good = { name: cardName(date, away), text: hawksCard(date, away) };
  const goodLines = good.text.split('\n');
  const binary = Buffer.alloc(4096);
  for (let i = 0; i < binary.length; i++) binary[i] = (i * 197 + 13) % 256;
  const bigBytes = 12 * 1024 * 1024 + 1;
  const big = Buffer.alloc(bigBytes, 'a');
  Buffer.from('Site,Competition,Division,Match Type,Date,Team 1,Result\n').copy(big);
  const bad: { name: string; buffer: Buffer; reason: RegExp }[] = [
    { name: 'Empty export.csv', buffer: Buffer.alloc(0), reason: /The file is empty/ },
    { name: 'Photo renamed.csv', buffer: binary, reason: /Not a recognised export/ },
    {
      name: 'Unknown columns.csv',
      buffer: Buffer.from('Player,Height,Shoe size\nAnn,1.7,6\nBea,1.6,5\n'),
      reason: /Not a recognised export/,
    },
    {
      name: 'Cut off scorecard.csv',
      buffer: Buffer.from(goodLines.slice(0, 11).join('\n')),
      reason: /This scorecard looks cut off: the Highveld Hawks innings has no TOTAL row/,
    },
    {
      name: 'Cut off at the top.csv',
      buffer: Buffer.from(goodLines.slice(0, 3).join('\n')),
      reason: /No innings found in this scorecard/,
    },
    { name: 'Notes.txt', buffer: Buffer.from('not a csv'), reason: /Only \.csv exports/ },
    { name: 'Huge results.csv', buffer: big, reason: /12\.0 MB — the limit is 12 MB per file/ },
  ];
  const conflict = {
    name: ballsName(date, away),
    text: hawksBalls(date, away, `900/edge-${RUN}`, 3),
  };

  await page.getByLabel('Choose CSV files').setInputFiles([
    { name: good.name, mimeType: 'text/csv', buffer: Buffer.from(good.text) },
    ...bad.map((b) => ({
      name: b.name,
      mimeType: b.name.endsWith('.txt') ? 'text/plain' : 'text/csv',
      buffer: b.buffer,
    })),
    { name: conflict.name, mimeType: 'text/csv', buffer: Buffer.from(conflict.text) },
  ]);
  const plan = page.getByRole('table', { name: 'Files to upload' });
  const row = (name: string) => plan.getByRole('row').filter({ hasText: name });
  await expect(row(good.name)).toContainText('New match');
  await expect(row(good.name)).toContainText('Ready');
  for (const b of bad) {
    await expect(row(b.name), b.name).toContainText('Can’t upload');
    await expect(row(b.name), b.name).toContainText(b.reason);
  }
  // The ball-by-ball that doesn't add up to its scorecard: flagged, and not uploadable.
  await expect(row(conflict.name)).toContainText('Conflicts');
  await expect(row(conflict.name)).toContainText(/doesn't add up to the scorecard/);
  await expect(row(conflict.name)).toContainText('Can’t upload');

  // Only the good file is offered, and only it is presigned and stored.
  await page.getByRole('button', { name: 'Upload 1 file' }).click();
  await expect(row(good.name)).toContainText('Uploaded');
  await expect(page.getByText('Uploaded 1 file — the dashboards now include them.')).toBeVisible();
  expect(presigned).toEqual([good.name]);
  const stored = page.getByRole('table', { name: 'Uploaded files' });
  await expect(stored.getByRole('row')).toHaveCount(2); // header + the good file
  await expect(stored).toContainText(good.name);
  const list = await request.get(`${scoutingApi(DOLPHINS)}/files`, { headers: opHeaders() });
  expect(((await list.json()) as { files: { name: string }[] }).files.map((f) => f.name)).toEqual([
    good.name,
  ]);
});

/* ─── c. Volume ─── */

test('250 franchise scorecards upload in batches and the professional team opens in time', async ({
  page,
  request,
}) => {
  test.setTimeout(600_000);
  await setScouting(request, DOLPHINS, true);
  await setFranchise(request, DOLPHINS, 'hawks');
  const MATCHES = 250;
  const WITH_BALLS = 25;
  const files: { name: string; text: string }[] = [];
  for (let i = 0; i < MATCHES; i++) {
    const date = addDays('2023-09-02', i * 3);
    const away = OPPONENTS[i % OPPONENTS.length];
    // Every tenth game has its ball-by-ball too (those keep the 20-run first innings the
    // deliveries add up to); the rest vary a little.
    const withBalls = i % (MATCHES / WITH_BALLS) === 0;
    files.push({
      name: cardName(date, away),
      text: hawksCard(date, away, withBalls ? 20 : 18 + (i % 9)),
    });
    if (withBalls)
      files.push({ name: ballsName(date, away), text: hawksBalls(date, away, `900/v${i}`) });
  }
  const balls = files.length - MATCHES;
  expect(balls).toBe(WITH_BALLS);

  await signIn(page);
  await page.goto(`/platform/tenants/${DOLPHINS}/scouting/data?tenant=${DOLPHINS}`);
  await expect(page.getByLabel('Choose CSV files')).toBeAttached({ timeout: 30_000 });
  const BATCH = 50;
  const uploadStart = Date.now();
  for (let at = 0; at < files.length; at += BATCH) {
    const batch = files.slice(at, at + BATCH);
    await page
      .getByLabel('Choose CSV files')
      .setInputFiles(
        batch.map((f) => ({ name: f.name, mimeType: 'text/csv', buffer: Buffer.from(f.text) })),
      );
    const upload = page.getByRole('button', {
      name: `Upload ${batch.length} file${batch.length === 1 ? '' : 's'}`,
    });
    await expect(upload).toBeEnabled({ timeout: 60_000 });
    await upload.click();
    await expect(
      page.getByText(
        `Uploaded ${batch.length} file${batch.length === 1 ? '' : 's'} — the dashboards now include them.`,
      ),
    ).toBeVisible({ timeout: 120_000 });
  }
  const uploadMs = Date.now() - uploadStart;
  const list = await request.get(`${scoutingApi(DOLPHINS)}/files`, { headers: opHeaders() });
  expect(((await list.json()) as { files: unknown[] }).files).toHaveLength(files.length);

  // Opening Scouting (a full load: nothing cached) to the Professional team drawn.
  const start = Date.now();
  await page.goto(`/platform/tenants/${DOLPHINS}/scouting?tenant=${DOLPHINS}`);
  await page.getByRole('tab', { name: 'Professional team' }).click();
  await expect(page.locator('.pro-note')).toContainText(
    `Uploaded scorecards · ${MATCHES} matches, ${balls} ball by ball`,
    { timeout: 60_000 },
  );
  await expect(page.getByRole('tab', { name: /Hawks/ }).first()).toBeVisible();
  const openMs = Date.now() - start;
  test.info().annotations.push(
    {
      type: 'files',
      description: `${files.length} (${MATCHES} scorecards, ${balls} ball by ball)`,
    },
    { type: 'upload-ms', description: String(uploadMs) },
    { type: 'open-to-pro-team-ms', description: String(openMs) },
  );
  console.log(
    `[volume] ${files.length} files uploaded in ${uploadMs} ms; Scouting → Professional team in ${openMs} ms`,
  );
  await expect(provenance(page)).toContainText(
    `${files.length} uploaded files (${balls} with ball-by-ball)`,
  );
  expect(openMs).toBeLessThan(15_000);
});

/* ─── d. Client isolation ─── */

test('one client’s files, names and shortlist never show for another, and survive the trip', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const dolphinsName = prior.get(DOLPHINS)!.name;
  const lionsName = prior.get(LIONS)!.name;
  await setScouting(request, DOLPHINS, true);
  await setFranchise(request, DOLPHINS, 'hawks');
  const results = resultsExport();
  await apiUpload(request, DOLPHINS, results, 'results', { rows: 18 });
  const pair = hawksPair();
  for (const f of [pair.scorecard, ...pair.more])
    await apiUpload(request, DOLPHINS, f, 'pro', { matches: 1, withBalls: 0 });

  await signIn(page);
  await page.goto(
    `/platform/tenants/${DOLPHINS}/scouting?tenant=${DOLPHINS}&view=pathways&pw=pyramid`,
  );
  await expect(provenance(page)).toContainText('4 uploaded files', { timeout: 30_000 });
  await page.getByRole('table', { name: 'Competitions' }).getByText('Sunday One 25/26').click();
  const ladder = page.getByRole('table', { name: 'Sunday One 25/26 ladder' });
  const firstSide = ladder.getByRole('row').nth(1);
  const sideName = (await firstSide.locator('td').nth(1).innerText()).split('\n')[0].trim();
  await firstSide.getByRole('button', { name: '☆ Shortlist' }).click();
  await expect(page.getByRole('tab', { name: 'Shortlist (1)' })).toBeVisible();

  // Another client, in the same tab (an in-app navigation: one query cache for both).
  await setScouting(request, LIONS, true);
  await spaNavigate(page, `/platform/tenants/${LIONS}/scouting?view=pathways&pw=pyramid`);
  await expect(page.getByText(`Platform / Clients / ${lionsName} / Scouting`)).toBeVisible();
  await expect(provenance(page)).toContainText(lionsName, { timeout: 30_000 });
  await expect(provenance(page)).toContainText('0 uploaded files');
  // The page itself (the sidebar's workspace button names the operator's current console).
  const body = page.getByRole('main');
  await expect(body).not.toContainText(dolphinsName);
  for (const leak of [
    results.name,
    pair.scorecard.name,
    'Hawk',
    'Riverside',
    'Sunday One',
    sideName,
  ])
    await expect(body, `lions shows “${leak}”`).not.toContainText(leak);
  await expect(page.getByRole('tab', { name: /^Shortlist \(\d+\)$/ })).toHaveCount(0);
  for (const area of ['Professional team', 'Schools', 'Player scouting']) {
    await page.getByRole('tab', { name: area }).click();
    await expect(provenance(page)).toContainText(lionsName);
    await expect(body).not.toContainText(/Hawk|Riverside|Sunday One/);
  }
  // Its data page lists none of them either.
  await spaNavigate(page, `/platform/tenants/${LIONS}/scouting/data`);
  await expect(page.getByText('No files uploaded yet.')).toBeVisible({ timeout: 30_000 });

  // Back to dolphins: its shortlist and files are as they were.
  await spaNavigate(page, `/platform/tenants/${DOLPHINS}/scouting?view=pathways&pw=pyramid`);
  await expect(provenance(page)).toContainText(dolphinsName, { timeout: 30_000 });
  await expect(provenance(page)).toContainText('4 uploaded files');
  await page.getByRole('tab', { name: 'Shortlist (1)' }).click();
  // The shortlist names the club (the ladder's "Old Summit SU1" is "Old Summit" there).
  await expect(page.getByRole('main')).toContainText(sideName.replace(/\s+SU1$/, ''));
  await page.getByRole('tab', { name: 'Professional team' }).click();
  await expect(page.getByRole('tab', { name: /Hawks/ }).first()).toBeVisible();
});

/* ─── e. The flag turned off over existing data ─── */

test('turning scouting off hides the data (403) and turning it on brings it back', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const name = prior.get(DOLPHINS)!.name;
  await setScouting(request, DOLPHINS, true);
  const pair = hawksPair();
  await apiUpload(request, DOLPHINS, pair.scorecard, 'pro', { matches: 1, withBalls: 0 });

  await signIn(page);
  await page.goto(`/platform/tenants/${DOLPHINS}/scouting?tenant=${DOLPHINS}`);
  await provenance(page).getByRole('button', { name: 'Show files (1)' }).click({ timeout: 30_000 });
  await expect(provenance(page)).toContainText(pair.scorecard.name);

  // Off, from the client's settings in the same tab, then Back to the open Scouting page.
  await page.getByRole('button', { name: 'Client settings' }).click();
  const flag = page.getByRole('radiogroup', { name: 'Scouting & Talent ID' });
  await flag.getByRole('radio', { name: 'Off', exact: true }).check();
  await page.getByRole('button', { name: 'Save features' }).click();
  await expect(page.locator('.toast')).toContainText('Features saved');
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/platform/tenants/${DOLPHINS}/scouting`));
  await expect(page.getByText(`Scouting is off for ${name}.`)).toBeVisible({ timeout: 30_000 });
  await expect(provenance(page)).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(pair.scorecard.name);
  // A fresh load says the same, and so do the API and the data page.
  await page.reload();
  await expect(page.getByText(`Scouting is off for ${name}.`)).toBeVisible({ timeout: 30_000 });
  for (const path of ['settings', 'files', 'source?part=scorecards']) {
    const res = await request.get(`${scoutingApi(DOLPHINS)}/${path}`, { headers: opHeaders() });
    expect(res.status(), `GET ${path} while off`).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe('scouting_disabled');
  }
  await spaNavigate(page, `/platform/tenants/${DOLPHINS}/scouting/data`);
  await expect(page.getByText(`Scouting is off for ${name}.`)).toBeVisible();
  await expect(page.getByLabel('Choose CSV files')).toHaveCount(0);

  // On again: nothing was deleted.
  await page.getByRole('button', { name: `Open ${name} settings` }).click();
  await flag.getByRole('radio', { name: 'On', exact: true }).check();
  await page.getByRole('button', { name: 'Save features' }).click();
  await expect(page.locator('.toast')).toContainText('Features saved');
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/platform/tenants/${DOLPHINS}/scouting/data`));
  await expect(page.getByRole('table', { name: 'Uploaded files' })).toContainText(
    pair.scorecard.name,
    { timeout: 30_000 },
  );
  await page.getByRole('button', { name: 'Open scouting' }).click();
  await expect(provenance(page)).toContainText('1 uploaded file', { timeout: 30_000 });
  await provenance(page).getByRole('button', { name: 'Show files (1)' }).click();
  await expect(provenance(page)).toContainText(pair.scorecard.name);
});

test('a flag set back to Default is unset on the server, and scouting follows the default', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await setScouting(request, DOLPHINS, false);
  await signIn(page);
  await page.goto(`/platform/tenants/${DOLPHINS}?tenant=${DOLPHINS}`);
  const flag = page.getByRole('radiogroup', { name: 'Scouting & Talent ID' });
  await expect(flag.getByRole('radio', { name: 'Off', exact: true })).toBeChecked({
    timeout: 30_000,
  });
  await flag.getByRole('radio', { name: 'Default (off)' }).check();
  await page.getByRole('button', { name: 'Save features' }).click();
  await expect(page.locator('.toast')).toContainText('Features saved');
  // The key is gone from the stored features (PUT replaces them wholesale), not set false.
  const cfg = await getTenant(request, DOLPHINS);
  expect(Object.keys(cfg.features ?? {})).not.toContain('scouting');
  // The default is off: no Scouting card, and the API refuses.
  await expect(flag.getByRole('radio', { name: 'Default (off)' })).toBeChecked();
  await expect(page.getByRole('button', { name: 'Open scouting' })).toHaveCount(0);
  const res = await request.get(`${scoutingApi(DOLPHINS)}/settings`, { headers: opHeaders() });
  expect(res.status()).toBe(403);
});

/* ─── f. A deleted file leaves the dashboards ─── */

test('a deleted file’s matches are gone from the dashboards when navigating back', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  await setScouting(request, DOLPHINS, true);
  await setFranchise(request, DOLPHINS, 'hawks');
  const pair = hawksPair();
  const extraDate = '2025-11-02';
  const extra = {
    name: cardName(extraDate, 'Inland Ibises'),
    text: hawksCard(extraDate, 'Inland Ibises'),
  };
  for (const f of [pair.scorecard, ...pair.more, extra])
    await apiUpload(request, DOLPHINS, f, 'pro', { matches: 1, withBalls: 0 });

  await signIn(page);
  await page.goto(`/platform/tenants/${DOLPHINS}/scouting?tenant=${DOLPHINS}`);
  await page.getByRole('tab', { name: 'Professional team' }).click();
  await expect(page.locator('.pro-note')).toContainText('Uploaded scorecards · 4 matches', {
    timeout: 30_000,
  });
  await provenance(page).getByRole('button', { name: 'Show files (4)' }).click();
  await expect(provenance(page)).toContainText(extra.name);
  await expect(page.locator('body')).toContainText('Ibis');

  // Delete it on the data page (same tab, same cache), then back to the dashboards.
  await page.getByRole('button', { name: 'Data & settings' }).click();
  await page.getByRole('button', { name: `Delete ${extra.name}` }).click();
  await page.getByRole('button', { name: 'Yes, delete' }).click();
  await expect(page.locator('.toast')).toContainText(`Deleted ${extra.name}`);
  await expect(page.getByRole('table', { name: 'Uploaded files' })).not.toContainText(extra.name);
  await page.getByRole('button', { name: 'Open scouting' }).click();
  await page.getByRole('tab', { name: 'Professional team' }).click();
  await expect(page.locator('.pro-note')).toContainText('Uploaded scorecards · 3 matches');
  await expect(provenance(page)).toContainText('3 uploaded files');
  await provenance(page).getByRole('button', { name: 'Show files (3)' }).click();
  await expect(provenance(page)).not.toContainText(extra.name);
  await expect(page.locator('body')).not.toContainText('Ibis');
  // And with the browser's Back, to the Professional team as it was before the delete
  // (history: scouting, its pro view, data, scouting, its pro view).
  await page.goBack();
  await page.goBack();
  await page.goBack();
  await expect(page).toHaveURL(/\/scouting\?.*view=pro/);
  await expect(page.locator('.pro-note')).toContainText('Uploaded scorecards · 3 matches');
  await expect(page.locator('body')).not.toContainText('Ibis');
});

/* ─── g. A tenant admin ─── */

test('a tenant admin is kept out of the scouting page and the scouting API', async ({
  page,
  request,
}) => {
  await setScouting(request, DOLPHINS, true);
  const admin: DevIdentity = {
    sub: 'dev-admin',
    email: `admin@${DOLPHINS}.local`,
    memberships: [{ tenantId: DOLPHINS, role: 'admin', clubIds: [] }],
  };
  await signIn(page, admin);
  for (const path of ['scouting', 'scouting/data']) {
    await page.goto(`/platform/tenants/${DOLPHINS}/${path}?tenant=${DOLPHINS}`);
    // The admin lands in their own console (or a refusal) — never on the operator page.
    await expect(page).not.toHaveURL(/\/platform\//, { timeout: 30_000 });
    await expect(page.getByText(/Platform \/ Clients/)).toHaveCount(0);
    await expect(provenance(page)).toHaveCount(0);
    await expect(page.getByLabel('Choose CSV files')).toHaveCount(0);
  }
  const h = adminHeaders(DOLPHINS);
  for (const path of ['settings', 'files', 'source?part=client', 'source?part=scorecards']) {
    const res = await request.get(`${scoutingApi(DOLPHINS)}/${path}`, { headers: h });
    expect(res.status(), `GET ${path} as tenant admin`).toBe(403);
  }
  expect(
    (
      await request.put(`${scoutingApi(DOLPHINS)}/settings`, { headers: h, data: { unions: [] } })
    ).status(),
  ).toBe(403);
  expect(
    (await request.delete(`${scoutingApi(DOLPHINS)}/files/anything`, { headers: h })).status(),
  ).toBe(403);
  expect(
    (
      await request.post(`${scoutingApi(DOLPHINS)}/files`, {
        headers: h,
        data: { fileId: 'x', kind: 'pro', name: 'x.csv', summary: {} },
      })
    ).status(),
  ).toBe(403);
});

/* ─── h. Setting up, sharing and exporting ─── */

/** Saves a full-page screenshot when SCOUTING_SHOTS names a folder (a review aid, not a check). */
async function shot(page: Page, name: string) {
  const dir = process.env.SCOUTING_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

const tabCount = (page: Page, area: string) =>
  page
    .getByRole('tablist', { name: 'Scouting area' })
    .getByRole('tab', { name: area })
    .locator('.sc-tab-count');

test('settings come first and suggest names from the uploads; each area’s tab counts its data', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const name = prior.get(FRESH)!.name;
  await setScouting(request, FRESH, true);
  await signIn(page);

  // Nothing yet: the empty card, and a muted 0 on every area.
  await page.goto(`/platform/tenants/${FRESH}/scouting?tenant=${FRESH}`);
  await expect(
    page.getByRole('heading', { name: `No scorecards or uploads for ${name} yet` }),
  ).toBeVisible({ timeout: 30_000 });
  for (const area of ['Player scouting', 'Schools', 'Professional team', 'Pathways']) {
    await expect(tabCount(page, area)).toHaveText('0');
    await expect(tabCount(page, area)).toHaveClass(/zero/);
  }
  await shot(page, '01-empty-card-tab-badges');

  // Uploads, no franchise yet.
  const pair = hawksPair();
  for (const f of [pair.scorecard, ...pair.more])
    await apiUpload(request, FRESH, f, 'pro', { matches: 1, withBalls: 0 });
  await apiUpload(request, FRESH, pair.ballByBall, 'pro', { matches: 1, withBalls: 1 });
  const results = resultsExport();
  await apiUpload(request, FRESH, results, 'results', { rows: 18 });

  // Professional team says to set the franchise, and takes you to it.
  await page.goto(`/platform/tenants/${FRESH}/scouting?tenant=${FRESH}&view=pro`);
  const cta = page.getByRole('region', { name: 'Set the franchise' });
  await expect(cta).toContainText(`Set ${possessive(name)} franchise first.`, { timeout: 30_000 });
  await cta.getByRole('button', { name: 'Set the franchise' }).click();
  await expect(page).toHaveURL(/\/scouting\/data#scouting-settings$/);

  // The data page: set up first, the settings above the uploads, names found in the data.
  await expect(page.getByRole('note')).toContainText(`Set up ${name} first.`);
  await expect(page.locator('.card-title').first()).toHaveText('Scouting settings');
  const franchise = page.getByLabel('Franchise', { exact: true });
  await expect(franchise).toBeFocused();
  const found = page.getByRole('group', {
    name: 'Found in your data: the professional scorecards',
  });
  await expect(found.getByRole('button', { name: 'Use Hawks' })).toBeVisible({ timeout: 30_000 });
  await expect(found.getByRole('button', { name: 'Use Kestrels' })).toBeVisible();
  const premier = page.locator('.field').filter({ has: page.getByLabel('Premier league words') });
  await expect(premier.getByRole('button', { name: 'Add Sunday One 25/26' })).toBeVisible();
  // Each stored file's kind.
  const stored = page.getByRole('table', { name: 'Uploaded files' });
  await expect(stored.getByRole('row').filter({ hasText: pair.ballByBall.name })).toContainText(
    'Professional · Ball by ball',
  );
  await expect(stored.getByRole('row').filter({ hasText: pair.scorecard.name })).toContainText(
    'Professional · Scorecard',
  );
  await expect(stored.getByRole('row').filter({ hasText: results.name })).toContainText('Results');
  await shot(page, '02-data-page-settings-first-suggestions-kinds');

  await found.getByRole('button', { name: 'Use Hawks' }).click();
  await expect(franchise).toHaveValue('Hawks');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Scouting settings saved' }),
  ).toBeVisible();

  // The dashboards: a count on each area, the files folded behind a toggle.
  await page.getByRole('button', { name: 'Open scouting' }).click();
  await expect(tabCount(page, 'Professional team')).toHaveText('3', { timeout: 30_000 });
  await expect(tabCount(page, 'Player scouting')).toHaveText('0');
  await expect(tabCount(page, 'Player scouting')).toHaveClass(/zero/);
  await expect(tabCount(page, 'Pathways')).not.toHaveText('0');
  const bar = provenance(page);
  await expect(bar).toContainText('5 uploaded files (1 with ball-by-ball)');
  await expect(bar).not.toContainText(pair.scorecard.name);
  await page.getByRole('tab', { name: 'Professional team' }).click();
  await expect(page.getByRole('tab', { name: /Hawks/ }).first()).toBeVisible();
  await shot(page, '03-provenance-collapsed-pro');
  await bar.getByRole('button', { name: 'Show files (5)' }).click();
  for (const f of [pair.scorecard, ...pair.more, pair.ballByBall, results])
    await expect(bar).toContainText(f.name);
  await shot(page, '04-provenance-expanded');
  await page.getByRole('tab', { name: 'Shortlist' }).click();
  await page.getByRole('tab', { name: 'Exits' }).click();
  await shot(page, '05-pro-exits');

  // Print: the page alone, with whose data it is at the top and the confidentiality line.
  await page.getByRole('tab', { name: 'Leaderboards' }).click();
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));
  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('.sc-print-head')).toBeVisible();
  await expect(page.locator('.sc-print-head')).toContainText(name);
  await expect(page.locator('.sc-print-foot')).toContainText('Confidential — selection use');
  await expect(page.getByRole('button', { name: 'Print / Save as PDF' })).toBeHidden();
  await shot(page, '06-print-media');
  if (process.env.SCOUTING_SHOTS)
    await page.pdf({
      path: path.join(process.env.SCOUTING_SHOTS, '07-print.pdf'),
      format: 'A4',
      printBackground: true,
    });
  await page.emulateMedia({ media: 'screen' });
});

test('a shortlist one operator makes is another’s after a reload, and exports with an About sheet', async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(120_000);
  const name = prior.get(DOLPHINS)!.name;
  await setScouting(request, DOLPHINS, true);
  const results = resultsExport();
  await apiUpload(request, DOLPHINS, results, 'results', { rows: 18 });
  const pyramid = `/platform/tenants/${DOLPHINS}/scouting?tenant=${DOLPHINS}&view=pathways&pw=pyramid`;

  // The first operator shortlists a side.
  await signIn(page);
  await page.goto(pyramid);
  await expect(provenance(page)).toContainText('1 uploaded file', { timeout: 30_000 });
  await page.getByRole('table', { name: 'Competitions' }).getByText('Sunday One 25/26').click();
  const firstSide = page
    .getByRole('table', { name: 'Sunday One 25/26 ladder' })
    .getByRole('row')
    .nth(1);
  const sideName = (await firstSide.locator('td').nth(1).innerText()).split('\n')[0].trim();
  const club = sideName.replace(/\s+SU1$/, '');
  await firstSide.getByRole('button', { name: '☆ Shortlist' }).click();
  await expect(page.getByRole('tab', { name: 'Shortlist (1)' })).toBeVisible();
  // Stored on the server (not just shown).
  await expect
    .poll(async () => {
      const res = await request.get(`${scoutingApi(DOLPHINS)}/lists`, { headers: opHeaders() });
      return ((await res.json()) as { entries: { list: string }[] }).entries.filter(
        (e) => e.list === 'shortlist',
      ).length;
    })
    .toBe(1);

  // A second operator, in a browser of their own: the same shortlist.
  const second: DevIdentity = {
    ...OPERATOR,
    sub: 'dev-operator-2',
    email: 'second-operator@platform.local',
  };
  const ctx = await browser.newContext();
  const page2 = await ctx.newPage();
  await signIn(page2, second);
  await page2.goto(pyramid);
  await expect(provenance(page2)).toContainText(name, { timeout: 30_000 });
  await page2.reload();
  await page2.getByRole('tab', { name: 'Shortlist (1)' }).click({ timeout: 30_000 });
  await expect(page2.getByRole('main')).toContainText(club);

  // Their export: an .xlsx whose About sheet names the client and them; the shortlist names
  // who added the side.
  const [download] = await Promise.all([
    page2.waitForEvent('download'),
    page2.getByRole('button', { name: 'Export to Excel: Pyramid & leagues – Shortlist' }).click(),
  ]);
  const fileName = download.suggestedFilename();
  expect(fileName.startsWith(`${name} – Pyramid & leagues – Shortlist – `)).toBe(true);
  expect(fileName).toMatch(/ – \d{4}-\d{2}-\d{2}\.xlsx$/);
  const file = test.info().outputPath('shortlist.xlsx');
  await download.saveAs(file);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  expect(wb.worksheets.map((w) => w.name)).toEqual(['About', 'Shortlist']);
  const about = wb.getWorksheet('About')!;
  const rows = new Map<string, string>();
  about.eachRow((r, i) => {
    if (i > 1) rows.set(String(r.getCell(1).value), String(r.getCell(2).value));
  });
  expect(rows.get('Client')).toBe(name);
  expect(rows.get('Exported by')).toBe('second-operator@platform.local');
  expect(rows.get('Confidentiality')).toBe('Confidential — selection use');
  expect(rows.get('Data sources')).toContain('1 uploaded file');
  const sheet = wb.getWorksheet('Shortlist')!;
  expect(sheet.getRow(2).getCell(1).value).toBe(club);
  expect(sheet.getRow(2).getCell(9).value).toBe(OPERATOR.email);
  if (process.env.SCOUTING_SHOTS) await shot(page2, '08-shared-shortlist-second-operator');
  await ctx.close();
});
