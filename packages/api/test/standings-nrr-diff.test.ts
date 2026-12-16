/**
 * scripts/standings-nrr-diff.ts — the read-only before/after of the all-out NRR fix. Pure:
 * no table. Checks that "before" really is the old engine (the pre-fix score regex, frozen
 * here) and that a series whose all-out games now count is reported, reordered or not.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  asBeforeFix,
  diffSeries,
  hideAllOut,
  parseNrrDiffArgs,
} from '../scripts/standings-nrr-diff.js';
import { seriesTable } from '../src/competitions.js';
import type { Series, StoredFixtureResult } from '../src/types.js';

/** The score regex before the fix (packages/engine/src/standings.ts on main), verbatim. */
const OLD_SCORE =
  /^\s*(\d{1,4})\s*(?:[/-]\s*(\d{1,2}))?\s*(?:\(\s*(\d{1,3}(?:\.\d)?)\s*(?:ov(?:ers?)?)?\s*\))?\s*$/i;

describe('the "before" is the old engine', () => {
  test('a score is hidden exactly when the old regex could not read it but the new one can', () => {
    const samples = [
      '184/6 (20)',
      '184-6 (19.4 ov)',
      '120 (18.2)',
      '184/6',
      '120',
      '178/10 (19.2)',
      '178 all out (19.2)',
      '100 all out (15)',
      '178 all out',
      '178 ALL  OUT (20)',
    ];
    for (const s of samples) {
      const oldReads = OLD_SCORE.test(s);
      assert.equal(hideAllOut(s) === null, !oldReads, s);
    }
    assert.equal(hideAllOut(null), null);
    assert.equal(hideAllOut(undefined), null);
  });
});

const result = (
  fixtureId: string,
  homeScore: string,
  awayScore: string,
  winner: 'home' | 'away',
): StoredFixtureResult =>
  ({
    seriesId: 's1',
    fixtureId,
    ref: `r-${fixtureId}`,
    orderAt: '2026-11-01T10:00:00.000Z',
    homeScore,
    awayScore,
    summary: '',
    winner,
    method: 'normal',
    noResult: false,
    resultSource: 'live',
    recordedAt: '2026-11-01T10:00:00.000Z',
    storedAt: '2026-11-01T10:00:00.000Z',
  }) as StoredFixtureResult;

const series = {
  id: 's1',
  name: 'Premier',
  maxOvers: 20,
  teams: ['a', 'b', 'c'],
  participants: [
    { teamId: 'a', clubId: 'a', name: 'Alpha' },
    { teamId: 'b', clubId: 'b', name: 'Beta' },
    { teamId: 'c', clubId: 'c', name: 'Gamma' },
  ],
  fixtures: [
    { id: 'f1', round: 1, home: 'a', away: 'b' },
    { id: 'f2', round: 2, home: 'c', away: 'b' },
  ],
} as unknown as Series;

describe('diffSeries', () => {
  test('no all-out game: nothing to report', () => {
    const rs = [result('f1', '160/5 (20)', '150/8 (20)', 'home')];
    assert.equal(diffSeries(series, rs, seriesTable), null);
    assert.deepEqual(asBeforeFix(rs), rs);
  });

  test('an all-out game now counts: the NRR changes and the order can flip', () => {
    // Alpha and Gamma both beat Beta (4 points each). Before: Alpha's game (Beta all out) is
    // out of NRR, so Alpha has none and sits below Gamma. After: Alpha's big win counts.
    const rs = [
      result('f1', '200/2 (20)', '60 all out (10)', 'home'),
      result('f2', '150/5 (20)', '149/7 (20)', 'home'),
    ];
    const d = diffSeries(series, rs, seriesTable);
    assert.ok(d);
    assert.equal(d.allOutGames, 1);
    assert.equal(d.reordered, true);
    const alpha = d.teams.find((t) => t.team === 'Alpha')!;
    assert.equal(alpha.nrrBefore, null);
    assert.equal(alpha.nrrAfter, 7);
    assert.equal(alpha.posBefore, 2);
    assert.equal(alpha.posAfter, 1);
  });
});

describe('flags', () => {
  test('--stage is required; --tenant is optional; anything else is refused', () => {
    assert.deepEqual(parseNrrDiffArgs(['--stage=dev']), { stage: 'dev', tenant: null });
    assert.deepEqual(parseNrrDiffArgs(['--stage=dev', '--tenant=dolphins']), {
      stage: 'dev',
      tenant: 'dolphins',
    });
    assert.throws(() => parseNrrDiffArgs([]), /--stage is required/);
    assert.throws(() => parseNrrDiffArgs(['--stage=dev', '--confirm']), /unknown/);
  });
});
