/**
 * The dev:local:demo results-posts weekend (src/seed-demo-result-posts.ts): its dates follow
 * today, and run through the real engine it shows every case the page has to explain. Pure (no
 * DB): the rows go straight into buildWeekendPosts, as loadWeekendPosts would pass them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildWeekendPosts } from '../../engine/src/resultPosts.js';
import { paginationForTemplate } from '../../engine/src/resultPostTemplates.js';
import {
  DEMO_RESULT_POSTS_TEMPLATE,
  buildDemoResultPosts,
  demoWeekendSaturday,
  todayInSast,
  withDemoLeaguePoints,
} from '../src/seed-demo-result-posts.js';
import type { League } from '../src/types.js';

const snapshotLeagues = (
  JSON.parse(readFileSync(new URL('../seed-data/dolphins.json', import.meta.url), 'utf8')) as {
    leagues: League[];
  }
).leagues;

test('the demo weekend is the last one fully played', () => {
  // Tue 15 Dec 2026 → Sat 12 – Sun 13 Dec.
  assert.equal(demoWeekendSaturday('2026-12-15'), '2026-12-12');
  assert.equal(demoWeekendSaturday('2026-12-14'), '2026-12-12'); // Monday
  assert.equal(demoWeekendSaturday('2026-12-18'), '2026-12-12'); // Friday
  assert.equal(demoWeekendSaturday('2026-12-19'), '2026-12-12'); // Saturday: still playing
  assert.equal(demoWeekendSaturday('2026-12-20'), '2026-12-12'); // Sunday: still playing
  assert.equal(demoWeekendSaturday('2026-12-21'), '2026-12-19');
  // SAST, not UTC: 23:30 UTC on Sunday is already Monday in Durban.
  assert.equal(todayInSast(new Date('2026-12-13T23:30:00Z')), '2026-12-14');
});

test('the demo league points: KZN Coastal with the bonus, EMCU without', () => {
  const leagues = withDemoLeaguePoints(snapshotLeagues);
  const by = (k: string) => leagues.find((l) => l.key === k)?.points;
  assert.deepEqual(by('premier')?.bonus, { minRunRateRatio: 1.25, points: 1 });
  assert.equal(by('premierWomen')?.win, 4);
  assert.deepEqual(by('emcuD1'), { win: 2, tie: 1, noResult: 1, loss: 0 });
  assert.equal(by('kcSat'), undefined, 'district leagues are left alone');
});

test('built by the engine, the demo weekend covers every case the page explains', () => {
  const data = buildDemoResultPosts('dolphins', '2026-12-15');
  assert.equal(data.from, '2026-12-12');
  assert.equal(data.to, '2026-12-13');

  const posts = buildWeekendPosts({
    from: data.from,
    to: data.to,
    series: data.series,
    results: data.results,
    confirmations: data.confirmations,
    scorecards: data.scorecards,
    leagues: withDemoLeaguePoints(snapshotLeagues),
    now: '2026-12-15T08:00:00.000Z',
    options: paginationForTemplate(DEMO_RESULT_POSTS_TEMPLATE),
  });

  const premier = posts.leagues.find((l) => l.key === 'premier');
  assert.ok(premier, 'a Premier League section');
  const group = (label: string) => premier.groups.find((g) => g.label === label)!;
  const card = (seriesId: string, fixtureId: string) =>
    premier.groups.flatMap((g) => g.cards).find((c) => c.key === `${seriesId}:${fixtureId}`)!;

  // A CSA-imported Premier result with its scorecard's BAT/BOWL lines.
  const imported = card('c-demo-rp-premier-g2', 'f6');
  assert.equal(imported.source, 'import');
  assert.equal(imported.margin, '117 runs');
  assert.match(imported.sides[0].bat?.text ?? '', /Kevin Moodley 102/);

  // A bonus-point win, matched to its sides by score though the card names them differently.
  const bonus = card('c-demo-rp-premier-g1', 'f10');
  assert.equal(bonus.bonus?.awarded, true);
  assert.equal(bonus.confirmed, true);
  assert.match(bonus.sides[0].bat?.text ?? '', /Liam Carver 78/);
  assert.match(bonus.sides[0].bowl?.text ?? '', /Daniel Fourie 3\/19/); // bowled at Umzinto
  assert.match(bonus.sides[1].bowl?.text ?? '', /Pip Fabler 1\/16/);
  const g1 = group('Group 1');
  assert.ok(g1.log?.hasBonus, 'the Group 1 log has a BP column');

  // A knockout: results only, no log.
  const ko = premier.groups.find((g) => g.knockout);
  assert.ok(ko, 'a knockout group');
  assert.equal(ko.log, null);
  assert.equal(ko.cards.length, 2, 'the semi-final next weekend is not in this weekend');

  const warned = (code: string, key: string) =>
    posts.warnings.some((w) => w.code === code && `${w.seriesId}:${w.fixtureId}` === key);
  assert.ok(warned('not-confirmed', 'c-demo-rp-premier-g1:f11'), 'an unconfirmed result');
  assert.ok(warned('scorecard-pending', 'c-demo-rp-premier-g1:f12'), 'a match with no scorecard');
  assert.ok(!warned('innings-unmatched', 'c-demo-rp-premier-g1:f10'), 'names matched by score');
  assert.ok(
    !posts.warnings.some((w) => w.code === 'totals-disagree' || w.code === 'unmapped-league'),
    'no data faults beyond the intended ones',
  );

  assert.deepEqual(posts.counts, {
    fixtures: 8,
    resultsIn: 8,
    confirmed: 3,
    withScorecards: 6,
    matches: 8,
    competitions: 1,
  });
  assert.ok(
    posts.slides.some((s) => s.kind === 'logs'),
    'a logs slide',
  );
});
