/**
 * Sync contract v1: every shared example in docs/integrations/medicoach-sync-examples/
 * parses with this repo's zod schemas WITHOUT losing a field (an unknown field would be
 * stripped, so a deep-equal catches drift), and the signing helpers produce exactly the
 * CONTRACT.md string format.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { toSourceScorecard } from '../src/scouting-source.js';
import type { StoredFixtureScorecard } from '../src/types.js';
import {
  ChangesResponseSchema,
  FixtureSquadResponseSchema,
  type FixtureSquadPush,
  LiveResponseSchema,
  MEDICOACH_SYNC_VERSION,
  PLAYER_PUSH_MAX,
  PlayerPushRequestSchema,
  PlayerPushResponseSchema,
  SchedulePushRequestSchema,
  SchedulePushResponseSchema,
  ScorecardResponseSchema,
  VENUE_MAX_LENGTH,
  capVenue,
  changesPathAndQuery,
  parseFixtureRef,
  parseTeamRef,
  scorecardPathAndQuery,
  signRequest,
  signingString,
  UnsafePathSegmentError,
  verifySignature,
} from '../src/medicoach-sync-contract.js';

const EXAMPLES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../docs/integrations/medicoach-sync-examples',
);

/**
 * §8 has no runtime request schema here (smart club only BUILDS the push), so the examples are
 * checked against a strict mirror of `FixtureSquadPush`; the `satisfies` keeps it in step with
 * the interface.
 */
const FixtureSquadPushMirror = z
  .object({
    version: z.literal(1),
    tenant: z.string().min(1),
    op: z.enum(['upsert', 'void']).optional(),
    fixtureRef: z.string().min(1),
    side: z.enum(['home', 'away']),
    teamRef: z.string().min(1).optional(),
    players: z.array(z.object({ ref: z.string().min(1), name: z.string() }).strict()),
    guests: z.array(z.object({ name: z.string() }).strict()),
    captainRef: z.string().min(1).optional(),
    submittedAt: z.string().datetime({ offset: true }),
  })
  .strict() satisfies z.ZodType<FixtureSquadPush>;

const schemaFor = (file: string) =>
  file.startsWith('fixture-squad-response-')
    ? FixtureSquadResponseSchema.strict()
    : file.startsWith('fixture-squad-') && file.endsWith('-request.json')
      ? FixtureSquadPushMirror
      : file.startsWith('changes-')
        ? ChangesResponseSchema
        : file === 'schedule-push-request.json' ||
            file === 'schedule-push-create-delete-request.json'
          ? SchedulePushRequestSchema
          : file === 'schedule-push-response.json' ||
              file === 'schedule-push-create-delete-response.json'
            ? SchedulePushResponseSchema
            : file === 'player-push-request.json'
              ? PlayerPushRequestSchema
              : file === 'player-push-response.json'
                ? PlayerPushResponseSchema
                : file.startsWith('scorecard-')
                  ? ScorecardResponseSchema
                  : file.startsWith('live-')
                    ? LiveResponseSchema
                    : null;

describe('contract examples', () => {
  const files = readdirSync(EXAMPLES).filter((f) => f.endsWith('.json'));

  test('all nineteen shared examples are present', () => {
    assert.deepEqual(files.sort(), [
      'changes-knockout-reschedule.json',
      'changes-live-result.json',
      'changes-manual-and-cleared.json',
      'changes-result-with-play.json',
      'fixture-squad-response-applied.json',
      'fixture-squad-response-fixture-unmapped.json',
      'fixture-squad-response-scoring-started.json',
      'fixture-squad-response-stale.json',
      'fixture-squad-upsert-request.json',
      'fixture-squad-void-request.json',
      'live-day.json',
      'player-push-request.json',
      'player-push-response.json',
      'schedule-push-create-delete-request.json',
      'schedule-push-create-delete-response.json',
      'schedule-push-request.json',
      'schedule-push-response.json',
      'scorecard-ball-detail.json',
      'scorecard-live-match.json',
    ]);
  });

  for (const file of files) {
    test(`${file} parses with no field lost`, () => {
      const raw = JSON.parse(readFileSync(path.join(EXAMPLES, file), 'utf8'));
      const schema = schemaFor(file);
      assert.ok(schema, `no schema mapped for ${file}`);
      const parsed = schema.parse(raw);
      assert.deepEqual(parsed, raw);
      // The scorecard (§3) and fixture-squad (§8) responses carry no `version` field.
      if (!file.startsWith('scorecard-') && !file.startsWith('fixture-squad-response-'))
        assert.equal(raw.version, MEDICOACH_SYNC_VERSION);
    });
  }

  test('a wrong version or a malformed instant is rejected', () => {
    const raw = JSON.parse(readFileSync(path.join(EXAMPLES, 'changes-live-result.json'), 'utf8'));
    assert.equal(ChangesResponseSchema.safeParse({ ...raw, version: 2 }).success, false);
    const bad = structuredClone(raw);
    bad.fixtures[0].result.recordedAt = '4 Oct 2026';
    assert.equal(ChangesResponseSchema.safeParse(bad).success, false);
  });

  test('a match link that is not http(s) is dropped, never passed on to a page', () => {
    const raw = JSON.parse(readFileSync(path.join(EXAMPLES, 'changes-live-result.json'), 'utf8'));
    for (const url of [
      "javascript:document.title='x'",
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
    ]) {
      const hostile = structuredClone(raw);
      hostile.fixtures[0].result.medicoachMatchUrl = url;
      const parsed = ChangesResponseSchema.parse(hostile);
      assert.equal(parsed.fixtures[0].result!.medicoachMatchUrl, null, url);
    }
    const ok = structuredClone(raw);
    ok.fixtures[0].result.medicoachMatchUrl = 'https://live.medicoach.co.za/m/1';
    assert.equal(
      ChangesResponseSchema.parse(ok).fixtures[0].result!.medicoachMatchUrl,
      'https://live.medicoach.co.za/m/1',
    );
  });

  test('a venue longer than 200 characters is accepted and truncated, never rejected', () => {
    const long = `Kingsmead ${'x'.repeat(300)}`;
    const raw = JSON.parse(readFileSync(path.join(EXAMPLES, 'changes-live-result.json'), 'utf8'));
    raw.fixtures[0].schedule.venue = long;
    const parsed = ChangesResponseSchema.parse(raw);
    assert.equal(parsed.fixtures[0].schedule.venue, long.slice(0, VENUE_MAX_LENGTH));
    assert.equal(VENUE_MAX_LENGTH, 200);

    const push = JSON.parse(
      readFileSync(path.join(EXAMPLES, 'schedule-push-request.json'), 'utf8'),
    );
    push.changes[0].schedule.venue = long;
    assert.equal(
      SchedulePushRequestSchema.parse(push).changes[0].schedule.venue!.length,
      VENUE_MAX_LENGTH,
    );
    // Exactly 200 and shorter pass through unchanged; null stays null.
    assert.equal(capVenue('a'.repeat(200)), 'a'.repeat(200));
    assert.equal(capVenue('Lahee Park'), 'Lahee Park');
    assert.equal(capVenue(null), null);
  });

  test('truncation never splits a surrogate pair', () => {
    const v = `${'a'.repeat(199)}🏏tail`;
    const capped = capVenue(v)!;
    assert.ok(capped.length <= VENUE_MAX_LENGTH);
    assert.equal(capped, 'a'.repeat(199));
  });
});

describe('player push (contract §4)', () => {
  const read = (file: string) => JSON.parse(readFileSync(path.join(EXAMPLES, file), 'utf8'));

  test('remove/erase carry no details; upsert needs its core fields', () => {
    const raw = read('player-push-request.json');
    const remove = structuredClone(raw);
    remove.players[2].firstName = 'Leaked';
    assert.equal(PlayerPushRequestSchema.safeParse(remove).success, false);
    const upsert = structuredClone(raw);
    delete upsert.players[0].teamRefs;
    assert.equal(PlayerPushRequestSchema.safeParse(upsert).success, false);
  });

  test('a dob that is not YYYY-MM-DD, an unknown op or a 51-player batch is rejected', () => {
    const raw = read('player-push-request.json');
    const dob = structuredClone(raw);
    dob.players[0].dob = '14/03/2008';
    assert.equal(PlayerPushRequestSchema.safeParse(dob).success, false);
    const op = structuredClone(raw);
    op.players[2].op = 'delete';
    assert.equal(PlayerPushRequestSchema.safeParse(op).success, false);
    const big = structuredClone(raw);
    big.players = Array.from({ length: PLAYER_PUSH_MAX + 1 }, () => raw.players[2]);
    assert.equal(PlayerPushRequestSchema.safeParse(big).success, false);
  });

  test('an unknown result status fails the response contract', () => {
    const raw = read('player-push-response.json');
    raw.results[1].status = 'merged';
    assert.equal(PlayerPushResponseSchema.safeParse(raw).success, false);
  });
});

/**
 * The contract doc and ALL examples are copied byte-for-byte into the medicoach repo
 * (contract v1 + §3 scorecard + §4 player push). Pinning every file here means editing any
 * copy without the other fails CI; change both copies and both pins together.
 */
describe('shared contract checksum', () => {
  const DOCS = path.resolve(EXAMPLES, '..');
  const PINNED: Record<string, string> = {
    'medicoach-sync-contract.md':
      'f146ef6a1b774764f6dbfc152c93f3a70ba2e7cabdcf1d1785f7ba0f741ad805',
    'medicoach-sync-examples/changes-knockout-reschedule.json':
      '7040b5a70f49a4adcefe173659126e383c1d0813c5ab0581748fb6e4e8634aa4',
    'medicoach-sync-examples/changes-live-result.json':
      'b235212fcf773fd31f51668fc86466ff0f9246ba62c562b770addf50a219cc11',
    'medicoach-sync-examples/changes-manual-and-cleared.json':
      'ffcf0b6c4542402fc6a996328740828244b5fcf1ac6977d5aaedd30935e96ac4',
    'medicoach-sync-examples/changes-result-with-play.json':
      'ba73c381b800d6f62013551120b7e990726fbeee2078351fafdf6562e8103ed1',
    'medicoach-sync-examples/fixture-squad-response-applied.json':
      '02e3f565ecf307094c5b9358ab76019ed8069730cf6e5534be49daad12831cb1',
    'medicoach-sync-examples/fixture-squad-response-fixture-unmapped.json':
      '2dd05c32d8526e2498bb087ef72d06e2f7070b86eeda56f37dd42f93f3044437',
    'medicoach-sync-examples/fixture-squad-response-scoring-started.json':
      'ed90f34f277223f7f9c880136687570cf9f099f2f17ef2c45aa74ab3eee23d70',
    'medicoach-sync-examples/fixture-squad-response-stale.json':
      '83ef5299f2368d08f0ac90f297ebda7cd05fc76147d490a86d43bf5a5f7a40c4',
    'medicoach-sync-examples/fixture-squad-upsert-request.json':
      '558103069e213d345b7ceba27cd47d67df9cb707784517dc25218da16dcb66cc',
    'medicoach-sync-examples/fixture-squad-void-request.json':
      '21e96301f7fb7f84af3eefe0c68964c75addfe5ef684bfa711f8165feb08524d',
    'medicoach-sync-examples/live-day.json':
      '751b15452d9754ecfa2cb03a505664a9e32e5f6aed413008f9da1fc4bd8a7b8e',
    'medicoach-sync-examples/player-push-request.json':
      'b17c187fe78626690aa9cc7a99ce8578071f2f8861fcfb0d597f6730df717b9e',
    'medicoach-sync-examples/player-push-response.json':
      'b655644261bd34d537993ec2c821ba7cba1c1afe6889ca43631f235b7b540cfd',
    'medicoach-sync-examples/schedule-push-create-delete-request.json':
      '13f3f1d505746e8d23c49d558e34b2b6d89fd1149f03a08725310de8b04c700b',
    'medicoach-sync-examples/schedule-push-create-delete-response.json':
      '68311fe9f20734614238839f3d7cf1f0a7350caa5cfa501d4e18ba33687324ab',
    'medicoach-sync-examples/schedule-push-request.json':
      '449cb674ff66463c265628bedd98e7c8553a061d090950ab97db8e389e54d91f',
    'medicoach-sync-examples/schedule-push-response.json':
      '866e6f3d00ba1f2de54d7f0e56f201d53d62f1dd51d5ccf6892a3baf583713aa',
    'medicoach-sync-examples/scorecard-ball-detail.json':
      'e49c04793c070170b660815bdd1ad0343af5ba9d81d84150ad33890c3e06b053',
    'medicoach-sync-examples/scorecard-live-match.json':
      'a65e2ae06a10de53a59b33a441a297d568ceb51a00e81e98e00c6c2e93d311af',
  };
  for (const [file, sha] of Object.entries(PINNED)) {
    test(`${file} is byte-identical to the pinned shared copy`, () => {
      const actual = createHash('sha256')
        .update(readFileSync(path.join(DOCS, file)))
        .digest('hex');
      assert.equal(actual, sha);
    });
  }
});

describe('request signing', () => {
  const secret = 'test-secret';
  const pathAndQuery = changesPathAndQuery('dolphins', '2026-10-04T14:32:10.123Z', 200);

  test('the path+query is built exactly once and in the documented shape', () => {
    assert.equal(
      pathAndQuery,
      '/integrations/smartclub/changes?tenant=dolphins&since=2026-10-04T14%3A32%3A10.123Z&limit=200',
    );
    assert.equal(
      changesPathAndQuery('dolphins'),
      '/integrations/smartclub/changes?tenant=dolphins',
    );
    assert.equal(
      changesPathAndQuery('dolphins', '0'),
      '/integrations/smartclub/changes?tenant=dolphins',
    );
  });

  test('signature = sha256=<hex HMAC(secret, `${ts}.${METHOD}.${pathAndQuery}.${body}`)>', () => {
    const headers = signRequest({
      secret,
      method: 'get',
      pathAndQuery,
      timestamp: 1_790_000_000_000,
    });
    assert.equal(headers['X-Sync-Timestamp'], '1790000000000');
    const expected = createHmac('sha256', secret)
      .update(`1790000000000.GET.${pathAndQuery}.`)
      .digest('hex');
    assert.equal(headers['X-Sync-Signature'], `sha256=${expected}`);
    assert.equal(signingString('1', 'post', '/x?a=1', '{"b":2}'), '1.POST./x?a=1.{"b":2}');
  });

  test('round-trip verifies; tamper, wrong secret, skew and junk are rejected', () => {
    const now = 1_790_000_000_000;
    const body = '{"version":1}';
    const h = signRequest({
      secret,
      method: 'POST',
      pathAndQuery: '/integrations/smartclub/schedule',
      body,
      timestamp: now,
    });
    const verify = (over: Partial<Parameters<typeof verifySignature>[0]> = {}) =>
      verifySignature({
        secret,
        method: 'POST',
        pathAndQuery: '/integrations/smartclub/schedule',
        body,
        timestampHeader: h['X-Sync-Timestamp'],
        signatureHeader: h['X-Sync-Signature'],
        now,
        ...over,
      });
    assert.deepEqual(verify(), { ok: true });
    assert.deepEqual(verify({ body: '{"version":2}' }), { ok: false, reason: 'mismatch' });
    assert.deepEqual(verify({ secret: 'other' }), { ok: false, reason: 'mismatch' });
    assert.deepEqual(verify({ now: now + 300_001 }), { ok: false, reason: 'skew' });
    assert.deepEqual(verify({ now: now - 300_000 }), { ok: true }, 'exactly 5 min is allowed');
    assert.deepEqual(verify({ signatureHeader: 'sha256=zz' }), { ok: false, reason: 'malformed' });
    assert.deepEqual(verify({ timestampHeader: undefined }), { ok: false, reason: 'malformed' });
  });
});

describe('refs', () => {
  test('series and recipe fixture refs parse; others do not', () => {
    assert.deepEqual(parseFixtureRef('smartclub:dolphins:fixture:s-planb-premier-men-t20-g1:f3'), {
      tenant: 'dolphins',
      kind: 'series',
      seriesId: 's-planb-premier-men-t20-g1',
      fixtureId: 'f3',
    });
    assert.deepEqual(
      parseFixtureRef('smartclub:dolphins:fixture:recipe:veterans-premier:t20:sf1'),
      {
        tenant: 'dolphins',
        kind: 'recipe',
        leagueKey: 'veterans-premier',
        stream: 't20',
        slotId: 'sf1',
      },
    );
    assert.equal(parseFixtureRef('smartclub:dolphins:team:premier:crusaders'), null);
    assert.equal(parseFixtureRef('smartclub:dolphins:fixture:s-x'), null);
  });

  test('team refs parse', () => {
    assert.deepEqual(parseTeamRef('smartclub:dolphins:team:premier:crusaders'), {
      tenant: 'dolphins',
      leagueKey: 'premier',
      teamId: 'crusaders',
    });
    assert.equal(parseTeamRef('smartclub:dolphins:fixture:a:b'), null);
  });
});

describe('stored result view', () => {
  test('a stored match link that is not http(s) is served as null (rows stored before the contract filter)', async () => {
    const { toResultView } = await import('../src/medicoach-sync/series-results.js');
    const base = {
      seriesId: 's1',
      fixtureId: 'f1',
      ref: 'smartclub:t:fixture:s1:f1',
      orderAt: '2026-10-03T00:00:00.000Z',
      recordedAt: '2026-10-03T00:00:00.000Z',
      storedAt: '2026-10-03T00:00:00.000Z',
      summary: 'A won',
    };
    assert.equal(
      toResultView({ ...base, medicoachMatchUrl: 'javascript:alert(1)' })!.medicoachMatchUrl,
      null,
    );
    assert.equal(
      toResultView({ ...base, medicoachMatchUrl: 'https://live.medicoach.co.za/m/1' })!
        .medicoachMatchUrl,
      'https://live.medicoach.co.za/m/1',
    );
  });

  const stored = {
    seriesId: 's1',
    fixtureId: 'f1',
    ref: 'smartclub:t:fixture:s1:f1',
    orderAt: '2026-10-03T00:00:00.000Z',
    recordedAt: '2026-10-03T00:00:00.000Z',
    storedAt: '2026-10-03T00:00:00.000Z',
    summary: 'Match abandoned',
  };

  test('a no-result keeps the innings scores medicoach sent, for display; it still reads as a no-result', async () => {
    const { toResultView } = await import('../src/medicoach-sync/series-results.js');
    const view = toResultView({
      ...stored,
      homeScore: '6/0 (1)',
      awayScore: null,
      winner: 'none',
      method: 'abandoned',
      noResult: true,
    })!;
    assert.equal(view.homeScore, '6/0 (1)');
    assert.equal(view.awayScore, null);
    assert.equal(view.noResult, true);
    assert.equal(view.winner, 'none');
  });

  // A confirmation names the stamp it checked, so a newer version reads changed since
  // confirmed. For scores arriving on a no-result the puller carries the confirmation to the
  // new stamp (repo.putNoResultScoresCarryingConfirmation), so it stays current; any other
  // newer version (an outcome or summary change) is not carried and still flips.
  test('a no-result confirmation carried to the new stamp stays current; one left behind flips', async () => {
    const { toResultView } = await import('../src/medicoach-sync/series-results.js');
    const noResult = {
      ...stored,
      homeScore: null,
      awayScore: null,
      winner: 'none' as const,
      method: 'abandoned',
      noResult: true,
    };
    const conf = {
      seriesId: 's1',
      fixtureId: 'f1',
      recordedAt: stored.recordedAt,
      confirmedAt: '2026-10-03T10:05:00.000Z',
      confirmedBy: 'sub-1',
      note: 'Corrected in Smart Club',
      correctedAt: '2026-10-03T10:00:00.000Z',
    };
    const NEW = '2026-10-05T08:00:00.000Z';
    const withScores = { ...noResult, homeScore: '6/0 (1)', recordedAt: NEW };
    const carried = toResultView(withScores, { ...conf, recordedAt: NEW })!;
    assert.equal(carried.changedSinceConfirmed, false);
    assert.equal(carried.homeScore, '6/0 (1)');
    assert.deepEqual(carried.confirmation?.corrected, { at: '2026-10-03T10:00:00.000Z' });
    assert.equal(carried.confirmation?.note, 'Corrected in Smart Club');
    const leftBehind = toResultView(withScores, conf)!;
    assert.equal(leftBehind.changedSinceConfirmed, true);
    assert.equal(leftBehind.confirmation, null);
  });

  test('a confirmation made by a correction reads as one (corrected.at); an ordinary one does not', async () => {
    const { toResultView } = await import('../src/medicoach-sync/series-results.js');
    const conf = {
      seriesId: 's1',
      fixtureId: 'f1',
      recordedAt: stored.recordedAt,
      confirmedAt: '2026-10-03T10:05:00.000Z',
      confirmedBy: 'sub-1',
    };
    const users = new Map([['sub-1', { email: 'thandi@example.org' }]]);
    // Written by correction-confirm.ts now: when the correction was made.
    const corrected = toResultView(
      stored,
      { ...conf, note: 'Corrected in Smart Club', correctedAt: '2026-10-03T10:00:00.000Z' },
      users,
    )!.confirmation!;
    assert.deepEqual(corrected.corrected, { at: '2026-10-03T10:00:00.000Z' });
    assert.equal(corrected.confirmedByLabel, 'thandi@example.org');
    // A row written before `correctedAt` existed: the note says so; the confirmation's time.
    const legacy = toResultView(stored, { ...conf, note: 'Corrected in Smart Club' }, users)!;
    assert.deepEqual(legacy.confirmation!.corrected, { at: '2026-10-03T10:05:00.000Z' });
    // The office's own check: no `corrected` key at all (additive).
    const plain = toResultView(stored, { ...conf, note: 'checked the book' }, users)!;
    assert.equal('corrected' in plain.confirmation!, false);
    // A correction of an EARLIER result is not this result's confirmation.
    const changed = toResultView(
      { ...stored, recordedAt: '2026-10-04T00:00:00.000Z' },
      { ...conf, correctedAt: '2026-10-03T10:00:00.000Z' },
      users,
    )!;
    assert.equal(changed.confirmation, null);
    assert.equal(changed.changedSinceConfirmed, true);
  });
});

describe('result play block (ground time and balls)', () => {
  const base = () =>
    JSON.parse(readFileSync(path.join(EXAMPLES, 'changes-result-with-play.json'), 'utf8'));

  test('is optional: a medicoach that does not send it still parses', () => {
    const raw = JSON.parse(readFileSync(path.join(EXAMPLES, 'changes-live-result.json'), 'utf8'));
    const parsed = ChangesResponseSchema.parse(raw);
    assert.equal(parsed.fixtures[0].result?.play, undefined);
  });

  test('a malformed block becomes null; the result and the page still parse', () => {
    for (const bad of [
      { startedAt: 'yesterday', endedAt: null, legalBalls: 1, deliveries: 1 },
      { startedAt: null, endedAt: null, legalBalls: -4, deliveries: 1 },
      {
        startedAt: '2026-10-04T12:00:00.000Z',
        endedAt: '2026-10-04T08:00:00.000Z',
        legalBalls: 1,
        deliveries: 1,
      },
      { startedAt: null, endedAt: null, legalBalls: 240, deliveries: 100 },
      'two hundred balls',
    ]) {
      const raw = base();
      raw.fixtures[0].result.play = bad;
      const parsed = ChangesResponseSchema.parse(raw);
      assert.equal(parsed.fixtures[0].result?.play, null, JSON.stringify(bad));
      assert.equal(parsed.fixtures[0].result?.homeScore, '184/6 (20)');
    }
  });
});

describe('scorecard contract', () => {
  /** The pinned wire example for GET /integrations/smartclub/matches/:matchId/scorecard. */
  const pinned = {
    available: true,
    matchId: 'pma-123',
    matchState: 'Umzinto won by 23 runs',
    innings: [
      {
        battingTeamName: 'Umzinto',
        totalRuns: 184,
        wickets: 6,
        overs: '20.0',
        extras: { byes: 1, legByes: 2, wides: 5, noBalls: 1, penalties: 0, total: 9 },
        batters: [
          {
            order: 1,
            name: 'A Batter',
            runs: 64,
            ballsFaced: 41,
            fours: 6,
            sixes: 3,
            strikeRate: 156.1,
            howOut: 'c Fielder b Bowler',
            dismissal: 'caught',
          },
          {
            order: 2,
            name: 'B Batter',
            runs: 12,
            ballsFaced: 10,
            fours: 1,
            sixes: 0,
            strikeRate: 120,
            howOut: 'not out',
          },
        ],
        bowlers: [
          {
            order: 1,
            name: 'C Bowler',
            overs: '4.0',
            maidens: 0,
            runsConceded: 31,
            wickets: 2,
            economy: 7.75,
            wides: 2,
            noBalls: 0,
          },
        ],
        fallOfWickets: [{ wicket: 1, runs: 22, overs: '2.6', batterName: 'A Batter' }],
      },
    ],
  };

  test('the pinned example round-trips with no field lost', () => {
    assert.deepEqual(ScorecardResponseSchema.parse(pinned), pinned);
  });

  test('available:false needs no innings or match state', () => {
    const bare = { available: false, matchId: 'pma-123' };
    assert.deepEqual(ScorecardResponseSchema.parse(bare), bare);
  });

  test('a batter missing a required field fails the schema', () => {
    const bad = structuredClone(pinned) as Record<string, any>;
    delete bad.innings[0].batters[0].ballsFaced;
    assert.equal(ScorecardResponseSchema.safeParse(bad).success, false);
    assert.equal(ScorecardResponseSchema.safeParse({ available: true }).success, false);
  });

  test('a result carries the optional medicoach match + tournament ids through the schema', () => {
    const raw = JSON.parse(readFileSync(path.join(EXAMPLES, 'changes-live-result.json'), 'utf8'));
    raw.fixtures[0].result.medicoachMatchId = 'pma-123';
    raw.fixtures[0].result.medicoachTournamentId = 'tour-9';
    const parsed = ChangesResponseSchema.parse(raw);
    assert.equal(parsed.fixtures[0].result!.medicoachMatchId, 'pma-123');
    assert.equal(parsed.fixtures[0].result!.medicoachTournamentId, 'tour-9');
  });

  test('a malformed medicoach match or tournament id fails the contract', () => {
    const raw = JSON.parse(readFileSync(path.join(EXAMPLES, 'changes-live-result.json'), 'utf8'));
    for (const [field, bad] of [
      ['medicoachMatchId', 'pma 1/2'],
      ['medicoachTournamentId', 'x'.repeat(129)],
      ['medicoachTournamentId', 'tour?9'],
    ] as const) {
      const copy = structuredClone(raw);
      copy.fixtures[0].result.medicoachMatchId = 'pma-123';
      copy.fixtures[0].result.medicoachTournamentId = 'tour-9';
      copy.fixtures[0].result[field] = bad;
      assert.equal(ChangesResponseSchema.safeParse(copy).success, false, `${field}=${bad}`);
    }
    // An empty id is another spelling of "absent" (the puller drops it), not malformed.
    const empty = structuredClone(raw);
    empty.fixtures[0].result.medicoachMatchId = '';
    empty.fixtures[0].result.medicoachTournamentId = 'x'.repeat(128);
    assert.equal(ChangesResponseSchema.safeParse(empty).success, true);
  });

  test('scorecard path: match id literal, tournamentId then tenant always in the query', () => {
    // A match id is a literal path segment (`:` stays `:`); one outside [A-Za-z0-9._:~-] is
    // refused before anything is sent.
    assert.equal(
      scorecardPathAndQuery('csa:pma-1', 'tour-9', 'dolphins'),
      '/integrations/smartclub/matches/csa:pma-1/scorecard?tournamentId=tour-9&tenant=dolphins',
    );
    assert.throws(
      () => scorecardPathAndQuery('pma 1/2', 'tour-9', 'dolphins'),
      UnsafePathSegmentError,
    );
    // Values are URL-encoded; the order never changes (it is part of the signed string).
    assert.equal(
      scorecardPathAndQuery('pma-1', 'tour 9&x', 'a b'),
      '/integrations/smartclub/matches/pma-1/scorecard?tournamentId=tour+9%26x&tenant=a+b',
    );
  });

  test('scorecard path signs and verifies with the tenant in the signed query', () => {
    const pathAndQuery = scorecardPathAndQuery('pma-1', 'tour-9', 'dolphins');
    const headers = signRequest({ secret: 's3cret', method: 'GET', pathAndQuery });
    const verify = (pq: string) =>
      verifySignature({
        secret: 's3cret',
        method: 'GET',
        pathAndQuery: pq,
        body: '',
        timestampHeader: headers['X-Sync-Timestamp'],
        signatureHeader: headers['X-Sync-Signature'],
      }).ok;
    assert.equal(verify(pathAndQuery), true);
    // Swapping the tenant breaks the signature.
    assert.equal(verify(pathAndQuery.replace('tenant=dolphins', 'tenant=titans')), false);
  });
});

describe('ball-level detail → scouting source (orders resolved to names)', () => {
  const raw = JSON.parse(
    readFileSync(path.join(EXAMPLES, 'scorecard-ball-detail.json'), 'utf8'),
  ) as { innings: NonNullable<StoredFixtureScorecard['innings']> };
  const stored = (innings: unknown): StoredFixtureScorecard => ({
    seriesId: 's1',
    fixtureId: 'f1',
    medicoachMatchId: 'pma-1',
    medicoachTournamentId: 't1',
    schemaVersion: 1,
    fetchedAt: '2026-12-15T10:00:00.000Z',
    available: true,
    innings: innings as StoredFixtureScorecard['innings'],
  });

  /** Index of the example's non-delivery entry (bowlerOrder 0) of that kind. */
  const k = (inn: (typeof raw.innings)[number], kind: 'pen' | 'offBall') =>
    inn.balls!.findIndex((b) => b[3] === 0 && (kind === 'pen' ? b[5] === 'pen' : b[7] === 1));

  test('every entry of the shared example resolves; non-delivery entries keep bowler empty', () => {
    const inn = raw.innings[0];
    const got = toSourceScorecard(stored(raw.innings))!.innings[0];
    assert.equal(got.balls!.length, inn.balls!.length);
    const bat = new Map(inn.batters.map((b) => [b.order, b.name]));
    const bowl = new Map(inn.bowlers.map((b) => [b.order, b.name]));
    got.balls!.forEach((b, k) => {
      const w = inn.balls![k];
      assert.deepEqual(b, [
        w[0],
        w[1],
        w[2] ? bat.get(w[2]) : '',
        w[3] ? bowl.get(w[3]) : '',
        ...w.slice(4),
      ]);
    });
    // The example's batting-side penalty and off-ball wicket (contract §3).
    assert.deepEqual(got.balls![k(inn, 'pen')], [1, 2, '', '', 0, 'pen', 5, 0, -1]);
    assert.deepEqual(got.balls![k(inn, 'offBall')], [1, 4, 'B. Jones', '', 0, '', 0, 1, -1]);
  });

  test("an order not in batters[] / bowlers[] drops that innings' balls (perOver kept)", () => {
    for (const slot of [2, 3] as const) {
      const copy = structuredClone(raw.innings);
      copy[0].balls![0][slot] = 99;
      const got = toSourceScorecard(stored(copy))!.innings[0];
      assert.equal(got.balls, undefined, `slot ${slot}`);
      assert.deepEqual(got.perOver, raw.innings[0].perOver);
    }
  });
});
