/**
 * Test data only (dom tests and the e2e stub medicoach): a §9 prefill around a small card that
 * medicoach's validator accepts — Alpha CC 31/1 (2 ov) beat Beta CC 20/2 (2 ov) by 11 runs — the
 * same card medicoach's validator probe uses, with names. `unbalancedBy` adds runs to the first
 * innings total so the card no longer adds up (one blocker, "runs don't add up").
 */
import type { ResultCorrectionPrefill } from '../types';
import { VALIDATOR_SHA } from '../vendor/medicoach-cricket-summary';

const ref = (playerId: string, name: string) => ({ playerId, name });

export const TEST_ROSTER = [
  { id: 'u1', name: 'Sipho Ndlovu' },
  { id: 'u2', name: 'Thabo Mokoena' },
  { id: 'u3', name: 'Kyle Naidoo' },
  { id: 'u4', name: 'Ravi Pillay' },
];

export function balancedTestDraft(unbalancedBy = 0) {
  const [sipho, thabo, kyle] = TEST_ROSTER.map((p) => ref(p.id, p.name));
  const arjun = ref('opponent-t1', 'Arjun Singh');
  const ben = ref('opponent-t2', 'Ben Zulu');
  const chris = ref('opponent-t3', 'Chris Dlamini');
  return {
    schemaVersion: 1 as const,
    tier: 'full' as const,
    format: { matchType: 'limited' as const, ballsPerOver: 6, oversPerSide: 2, maxWickets: 10 },
    battedFirst: 'us' as const,
    teamSheet: [sipho, thabo, kyle],
    opponentSheet: [arjun, ben, chris],
    source: { kind: 'named-source' as const, note: 'test' },
    result: { method: 'normal' as const },
    innings: [
      {
        battingSide: 'us' as const,
        total: {
          runs: 31 + unbalancedBy,
          wickets: 1,
          legalBalls: 12,
          endReason: 'overs-complete' as const,
        },
        extras: { total: 1, byes: 0, legByes: 0, wideRuns: 1, noBallRuns: 0 },
        batting: [
          { ...sipho, howOut: 'bowled' as const, runs: 10, balls: 6, bowlerId: arjun.playerId },
          { ...thabo, howOut: 'not out' as const, runs: 20, balls: 6 },
        ],
        bowling: [{ ...arjun, legalBalls: 12, runs: 31, wickets: 1, wides: 1 }],
      },
      {
        battingSide: 'them' as const,
        total: { runs: 20, wickets: 2, legalBalls: 12, endReason: 'overs-complete' as const },
        extras: { total: 0, byes: 0, legByes: 0, wideRuns: 0, noBallRuns: 0 },
        batting: [
          {
            ...arjun,
            howOut: 'caught' as const,
            runs: 5,
            balls: 4,
            fielderIds: [kyle.playerId],
            bowlerId: sipho.playerId,
          },
          { ...ben, howOut: 'run out' as const, runs: 5, balls: 4, fielderIds: [thabo.playerId] },
          { ...chris, howOut: 'not out' as const, runs: 10, balls: 4 },
        ],
        bowling: [{ ...sipho, legalBalls: 12, runs: 20, wickets: 1 }],
      },
    ],
  };
}

export function testPrefill(over: Partial<ResultCorrectionPrefill> = {}): ResultCorrectionPrefill {
  return {
    externalRef: 'smartclub:t:fixture:s1:f1',
    fixture: {
      date: '2026-12-12',
      homeName: 'Alpha CC',
      awayName: 'Beta CC',
      competitionName: 'Premier T20',
    },
    window: {
      opensAt: '2026-12-11T22:00:00.000Z',
      closesAt: '2026-12-19T22:00:00.000Z',
      open: true,
    },
    scoringSide: 'home',
    sides: { us: 'Alpha CC', them: 'Beta CC' },
    competitionOversPerSide: null,
    roster: TEST_ROSTER,
    draft: balancedTestDraft(9),
    rev: 3,
    liveRev: null,
    origin: 'summary',
    openScorerDraft: false,
    overridden: false,
    override: null,
    staleLock: false,
    liveInProgress: false,
    lastBallAt: null,
    liveUnfinished: false,
    currentResult: { summary: 'Alpha CC won by 20 runs', winner: 'home', method: 'normal' },
    validatorSha: VALIDATOR_SHA,
    ...over,
  };
}
