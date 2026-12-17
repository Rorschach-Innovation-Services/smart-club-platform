/**
 * seriesTable reads a series' overs per innings through the engine's maxOversOf, so a
 * numeric string ("20") counts like the number: an all-out side is charged its full overs.
 *
 * Run with the API package's test runner (tsx --test).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { seriesTable, type CompetitionSeries } from '../src/competitions.js';
import type { StoredFixtureResult } from '../src/types.js';

const series = (maxOvers: unknown): CompetitionSeries =>
  ({
    id: 's1',
    name: 'Series',
    teams: ['a', 'b'],
    participants: [
      { teamId: 'a', name: 'Alpha' },
      { teamId: 'b', name: 'Bravo' },
    ],
    maxOvers,
    fixtures: [{ id: 'f1', home: 'a', away: 'b' }],
  }) as unknown as CompetitionSeries;

const results: StoredFixtureResult[] = [
  {
    seriesId: 's1',
    fixtureId: 'f1',
    ref: 'f1',
    orderAt: '2026-10-17T00:00:00Z',
    homeScore: '160/5 (20)',
    awayScore: '90 all out',
    winner: 'home',
    recordedAt: '2026-10-17T18:00:00Z',
    storedAt: '2026-10-17T18:00:00Z',
  },
];

describe('seriesTable maxOvers', () => {
  test('a string "20" counts like 20: the all-out side is charged its full overs', () => {
    const alpha = seriesTable(series('20'), results).rows.find((r) => r.teamId === 'a')!;
    assert.equal(alpha.nrr, 3.5); // 160/20 − 90/20
    const asNumber = seriesTable(series(20), results).rows.find((r) => r.teamId === 'a')!;
    assert.equal(asNumber.nrr, 3.5);
  });
});
