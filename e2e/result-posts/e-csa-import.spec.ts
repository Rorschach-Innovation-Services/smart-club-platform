import { test, expect, type APIRequestContext } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeCsaWorkbook, type CsaMatch } from '../support/csa-workbook';
import { DDB_PORT, REPO_ROOT, SCRATCH_DIR } from './harness-env';
import {
  addDays,
  captured,
  cronRun,
  download,
  G2,
  getPosts,
  NOTICE_LABEL,
  openPosts,
  publishResult,
  resetAll,
  sast,
  setClock,
  syncNow,
  tile,
  watchOf,
  zipButton,
  type Demo,
} from './harness';

/**
 * E. The CSA Premier import, the real script (packages/api/scripts/import-csa-scorecards.ts)
 * run as the operator runs it, against the local DB and a small workbook: Premier Group 2's
 * three demo-weekend matches start un-imported (reset ?premier=pending).
 *
 * The script reads the real clock (it holds a result with no captain's report until the
 * Monday 18:00 SAST after the weekend), so it runs under a test-only preload
 * (../support/clock-offset.mjs) that puts its clock at the API's pinned results-posts clock:
 * the Tuesday after the weekend, 10:00 SAST. The spec then behaves the same on any day.
 */
test.describe.configure({ mode: 'serial' });

const CLOCK_PRELOAD = pathToFileURL(path.join(REPO_ROOT, 'e2e/support/clock-offset.mjs')).href;
let demo: Demo;
/** How far the import script's clock is moved: from the real now to the API's pinned clock. */
let clockOffsetMs = 0;

/** The demo weekend's Group 2 matches as CSA has them (`f6Home` lets a test correct one). */
function premierBook(sat: string, f6Home = { runs: 194, top: 102 }): CsaMatch[] {
  const sun = addDays(sat, 1);
  return [
    {
      matchId: '13660',
      date: sat,
      venue: 'Crusaders 1',
      home: 'Amanzimtoti CC 1st XI',
      away: 'Crusaders 1st XI',
      result: 'Crusaders 1st XI Won By 5 Wickets',
      innings: [
        {
          team: 'Amanzimtoti CC 1st XI',
          opponent: 'Crusaders 1st XI',
          runs: 142,
          wickets: 7,
          overs: '20.0',
          batting: [
            ['Nathan Pillay', 64, 49, 'c Muller b Mkhize'],
            ['Kyle Botha', 28, 22, 'b Naidoo'],
          ],
          bowling: [
            ['Siya Mkhize', '4.0', 24, 3],
            ['Jaden Naidoo', '4.0', 29, 2],
          ],
        },
        {
          team: 'Crusaders 1st XI',
          opponent: 'Amanzimtoti CC 1st XI',
          runs: 143,
          wickets: 5,
          overs: '16.3',
          target: 143,
          batting: [
            ['Jaden Naidoo', 71, 44, 'not out'],
            ['Ross Muller', 35, 30, 'b Botha'],
          ],
          bowling: [
            ['Kyle Botha', '4.0', 27, 2],
            ['Nathan Pillay', '3.3', 30, 1],
          ],
        },
      ],
    },
    {
      matchId: '13661',
      date: sat,
      venue: 'Harlequins 1',
      home: 'Southern Natal CC 1st XI',
      away: 'Harlequins CC 1st XI',
      result: 'Harlequins CC 1st XI Won By 8 Wickets',
      innings: [
        {
          team: 'Southern Natal CC 1st XI',
          opponent: 'Harlequins CC 1st XI',
          runs: 112,
          wickets: 8,
          overs: '20.0',
          batting: [
            ['Andile Shezi', 40, 37, 'b Erasmus'],
            ['Marc du Toit', 22, 25, 'b Khan'],
          ],
          bowling: [
            ['Tim Erasmus', '4.0', 18, 3],
            ['Raees Khan', '4.0', 21, 2],
          ],
        },
        {
          team: 'Harlequins CC 1st XI',
          opponent: 'Southern Natal CC 1st XI',
          runs: 114,
          wickets: 2,
          overs: '12.2',
          target: 113,
          batting: [
            ['Raees Khan', 58, 33, 'not out'],
            ['Tim Erasmus', 39, 31, 'b Shezi'],
          ],
          bowling: [['Andile Shezi', '3.0', 25, 1]],
        },
      ],
    },
    {
      matchId: '13662',
      date: sun,
      venue: 'Chatsworth Oval',
      home: 'Hollywoodbets Chatsworth Sporting 1st XI',
      away: 'Rhythm DHSOB 1st XI',
      result: `Hollywoodbets Chatsworth Sporting 1st XI Won By ${f6Home.runs - 77} Runs`,
      innings: [
        {
          team: 'Hollywoodbets Chatsworth Sporting 1st XI',
          opponent: 'Rhythm DHSOB 1st XI',
          runs: f6Home.runs,
          wickets: 4,
          overs: '20.0',
          batting: [
            ['Kevin Moodley', f6Home.top, 58, 'c Hughes b Jacobs'],
            ['Shaun Naicker', 44, 30, 'not out'],
          ],
          bowling: [['Luke Jacobs', '4.0', 33, 2]],
        },
        {
          team: 'Rhythm DHSOB 1st XI',
          opponent: 'Hollywoodbets Chatsworth Sporting 1st XI',
          runs: 77,
          wickets: 10,
          overs: '15.1',
          target: f6Home.runs + 1,
          batting: [
            ['Luke Jacobs', 25, 21, 'b Rampersad'],
            ['Ben Hughes', 14, 17, 'b Naicker'],
          ],
          bowling: [
            ['Vishen Rampersad', '3.1', 11, 5],
            ['Shaun Naicker', '4.0', 20, 3],
          ],
        },
      ],
    },
  ];
}

async function book(name: string, matches: CsaMatch[]): Promise<string> {
  mkdirSync(SCRATCH_DIR, { recursive: true });
  return writeCsaWorkbook(path.join(SCRATCH_DIR, `${name}.xlsx`), matches);
}

/** Run the real import script against the local stack's DB; its output and exit code. */
function runImport(file: string, ...flags: string[]): { status: number; out: string } {
  const r = spawnSync(
    'npx',
    [
      'tsx',
      'packages/api/scripts/import-csa-scorecards.ts',
      '--stage=local',
      `--file=${file}`,
      `--series=${G2}`,
      `--backup-dir=${path.join(SCRATCH_DIR, 'csa-backups')}`,
      ...flags,
    ],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        SST_STAGE: 'local',
        TABLE_NAME: 'SmartClubLocal',
        // This suite's own dynalite: never the default :4567, which may be another stack's.
        DYNAMO_ENDPOINT: `http://localhost:${DDB_PORT}`,
        AWS_REGION: 'localhost',
        AWS_ACCESS_KEY_ID: 'local',
        AWS_SECRET_ACCESS_KEY: 'local',
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${CLOCK_PRELOAD}`.trim(),
        E2E_CLOCK_OFFSET_MS: String(clockOffsetMs),
      },
    },
  );
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

/** Group 2's fixture `id` as the posts API sees it: its results card text. */
async function g2Card(request: APIRequestContext, home: string): Promise<string> {
  const posts = await getPosts(request, demo.from, demo.to);
  const cards = JSON.stringify(posts.slides.filter((s) => s.id.includes('group-2')));
  return cards.includes(home) ? cards : '';
}

test.beforeEach(async ({ request }) => {
  demo = await resetAll(request, { premierPending: true });
  const clock = sast(addDays(demo.to, 2), '10:00');
  await setClock(request, clock);
  // Once per test, so the script's clock still moves forward between its runs in one test.
  clockOffsetMs = Date.parse(clock) - Date.now();
});

test.afterEach(async ({ request }) => {
  await setClock(request, null);
});

test('dry run writes nothing; --confirm makes Premier played, with BAT and BOWL lines', async ({
  page,
  request,
}) => {
  const before = await getPosts(request, demo.from, demo.to);
  const file = await book('premier', premierBook(demo.from));

  const dry = runImport(file);
  expect(dry.status, dry.out).toBe(0);
  expect(dry.out).toMatch(/match 13660 → c-demo-rp-premier-g2\/f4 Amanzimtoti v Crusaders/);
  expect(dry.out).toMatch(
    /match 13662 → c-demo-rp-premier-g2\/f6 Hollywoodbets Chatsworth Sporting v Rhythm DHSOB/,
  );
  expect(dry.out).toMatch(/DRY RUN done: 3 card\(s\) and 3 result\(s\) would be stored/);
  expect(await getPosts(request, demo.from, demo.to)).toEqual(before);

  const run = runImport(file, '--confirm');
  expect(run.status, run.out).toBe(0);
  expect(run.out).toMatch(/done: stored=3 \(unchanged=0\) results=3/);
  const after = await getPosts(request, demo.from, demo.to);
  expect(after.counts.resultsIn).toBe(before.counts.resultsIn + 3);
  expect(after.counts.withScorecards).toBe(before.counts.withScorecards + 3);

  await openPosts(page, demo.from);
  const g2 = tile(page, 'Results · Group 2');
  // (f6's venue is "Amanzimtoti Oval 2": pin the card by both sides.)
  const f4 = g2
    .getByTestId('rp-card')
    .filter({ hasText: 'Amanzimtoti' })
    .filter({ hasText: 'Crusaders' });
  await expect(f4).toContainText('142/7');
  await expect(f4).toContainText('143/5');
  await expect(f4).toContainText('Crusaders won by5 wickets'); // two spans, no space between
  await expect(f4.getByTestId('rp-side').filter({ hasText: 'Crusaders' })).toContainText(
    'Jaden Naidoo 71* (44)',
  );
  await expect(f4.getByTestId('rp-side').filter({ hasText: 'Crusaders' })).toContainText(
    'Siya Mkhize 3/24',
  );
  await expect(f4.getByText('TBC', { exact: true })).toHaveCount(0);
  const f6 = g2.getByTestId('rp-card').filter({ hasText: 'Rhythm DHSOB' });
  await expect(f6).toContainText('Kevin Moodley 102 (58)');
  await expect(f6).toContainText('Vishen Rampersad 5/11');
  await expect(f6).toContainText('Chatsworth won by117 runs');
});

test('re-running the import changes nothing and sends no alert', async ({ page, request }) => {
  const file = await book('premier', premierBook(demo.from));
  expect(runImport(file, '--confirm').status).toBe(0);
  await openPosts(page, demo.from);
  await download(page, await zipButton(page, 6));
  await expect(page.getByText(/Watching for changes until/)).toBeVisible(); // recorded
  const watch = await watchOf(request, demo.from);
  expect(watch).not.toBeNull();

  const again = runImport(file, '--confirm');
  expect(again.status, again.out).toBe(0);
  expect(again.out).toMatch(/done: stored=3 \(unchanged=3\) results=0/);
  expect(again.out).not.toMatch(/flagged/);
  expect((await watchOf(request, demo.from))?.checkDue).toBeFalsy();
  await cronRun(request);
  expect(await captured(NOTICE_LABEL)).toEqual([]);
  expect((await watchOf(request, demo.from))?.pendingChanges ?? null).toBeNull();
});

test('a corrected CSA result after a download is alerted by the next cron run', async ({
  page,
  request,
}) => {
  expect(runImport(await book('premier', premierBook(demo.from)), '--confirm').status).toBe(0);
  await openPosts(page, demo.from);
  await download(page, await zipButton(page, 6));
  await expect(page.getByText(/Watching for changes until/)).toBeVisible(); // recorded

  // CSA corrects Chatsworth Sporting's total (and Moodley's score): 194 → 198.
  const fixed = await book('premier-fixed', premierBook(demo.from, { runs: 198, top: 106 }));
  const run = runImport(fixed, '--confirm');
  expect(run.status, run.out).toBe(0);
  expect(run.out).toMatch(/results=1/);
  expect(run.out).toMatch(
    new RegExp(
      `results posts for the weekend of ${demo.from}: flagged for the next sync's change check`,
    ),
  );
  expect((await watchOf(request, demo.from))?.checkDue).toBeTruthy();
  expect(await captured(NOTICE_LABEL)).toEqual([]);

  const cron = await cronRun(request);
  expect(JSON.stringify(cron)).toMatch(/"notified":1/);
  const mails = (await captured(NOTICE_LABEL)).filter((n) => n.channel === 'email');
  expect(mails).toHaveLength(1);
  expect(mails[0].text).toMatch(
    /Hollywoodbets Chatsworth Sporting v Rhythm DHSOB: score 194\/4 → 198\/4/,
  );
  expect((await watchOf(request, demo.from))?.checkDue).toBeFalsy();
});

test('--overwrite-results replaces a live result pulled from medicoach; without it the live one stays @api', async ({
  request,
}) => {
  // Medicoach's mislinked duplicate lands on Group 2 f6 through the sync.
  await publishResult(request, G2, 'f6', {
    homeScore: '90/2 (12)',
    awayScore: '87/10 (19)',
    winner: 'home',
    summary: 'Hollywoodbets Chatsworth Sporting won by 8 wickets',
  });
  expect((await syncNow(request)).counts.resultsStored).toBe(1);
  expect(await g2Card(request, 'Rhythm DHSOB')).toContain('90/2');

  const file = await book('premier', premierBook(demo.from));
  const kept = runImport(file, '--confirm');
  expect(kept.status, kept.out).toBe(0);
  expect(kept.out).toMatch(/FIXRESULT: KEPT stored live result 90\/2 \(12\) v 87\/10 \(19\)/);
  expect(kept.out).toMatch(/results=2/);
  const stillLive = await g2Card(request, 'Rhythm DHSOB');
  expect(stillLive).toContain('90/2');
  expect(stillLive).not.toContain('194/4');

  const over = runImport(file, '--confirm', '--overwrite-results=13662');
  expect(over.status, over.out).toBe(0);
  expect(over.out).toMatch(/OVERWRITE live result with 194\/4 \(20\) v 77\/10 \(15\.1\)/);
  expect(over.out).toMatch(/results=1/);
  const replaced = await g2Card(request, 'Rhythm DHSOB');
  expect(replaced).toContain('194/4');
  expect(replaced).not.toContain('90/2');
});
