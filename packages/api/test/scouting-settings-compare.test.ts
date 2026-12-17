/**
 * sameScoutSettings (scouting-source.ts): when a settings save changes nothing, the PUT is a
 * no-op (200, no audit row). So a change the comparison misses is silently dropped.
 *   - each field, changed on its own, is a change
 *   - the keyword lists are sets (order and repeats don't count); `unions` is ordered
 *   - a field the comparison was never told about still counts as a change
 * Pure: no AWS.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SCOUT_SETTINGS_COMPARISON,
  sameScoutSettings,
  type ScoutSettings,
} from '../src/scouting-source.js';

const settings = (): ScoutSettings => ({
  franchise: 'Lions',
  unions: ['Gauteng', 'Easterns'],
  tierKeywords: { highSchool: ['johnny waite', 'petrian'], premier: ['enza'] },
  schoolCompetitions: ['schools league', 'u19'],
  websportsMinLeagueGames: 10,
});

test('the same settings are the same; each field changed on its own is a change', () => {
  assert.ok(sameScoutSettings(settings(), settings()));
  const changes: Array<[string, (s: ScoutSettings) => void]> = [
    ['franchise', (s) => (s.franchise = 'Titans')],
    ['unions', (s) => s.unions.push('Limpopo')],
    ['tierKeywords.highSchool', (s) => s.tierKeywords.highSchool.push('gauteng cup high')],
    ['tierKeywords.premier', (s) => (s.tierKeywords.premier = [])],
    ['schoolCompetitions', (s) => (s.schoolCompetitions = ['u17'])],
    ['websportsMinLeagueGames', (s) => (s.websportsMinLeagueGames = 12)],
  ];
  for (const [field, change] of changes) {
    const b = settings();
    change(b);
    assert.equal(sameScoutSettings(settings(), b), false, field);
  }
});

test('keyword lists compare as sets; unions keep their order', () => {
  const b = settings();
  b.tierKeywords.highSchool = ['petrian', 'johnny waite', 'petrian'];
  b.schoolCompetitions = ['u19', 'schools league'];
  assert.ok(sameScoutSettings(settings(), b), 'reordered / repeated keywords are the same');
  const swapped = settings();
  swapped.unions = ['Easterns', 'Gauteng'];
  assert.equal(sameScoutSettings(settings(), swapped), false, 'the first union names the side');
});

test('no franchise and an empty franchise are the same', () => {
  const a = settings();
  delete a.franchise;
  const b = { ...settings(), franchise: '' };
  assert.ok(sameScoutSettings(a, b));
});

test('a field the comparison does not know about still counts as a change', () => {
  const b = { ...settings(), seasonStart: '2026-09-01' } as ScoutSettings;
  assert.equal(sameScoutSettings(settings(), b), false);
  assert.equal(sameScoutSettings(b, settings()), false);
});

test('every ScoutSettings field has a comparison rule', () => {
  // Typed as the full settings: a new ScoutSettings field fails the typecheck here until it is
  // added, and SCOUT_SETTINGS_COMPARISON's `satisfies` fails until it has a rule.
  const every: Required<ScoutSettings> = { ...settings(), franchise: 'Lions' };
  assert.deepEqual(Object.keys(SCOUT_SETTINGS_COMPARISON).sort(), Object.keys(every).sort());
});
