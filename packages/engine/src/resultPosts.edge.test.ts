/**
 * Edge cases of the weekend posts the KZN fixture doesn't cover: forfeits, results with no
 * winner, all-out detection, group-key collisions, ties with BAT/BOWL, empty weekends, the
 * round-up's leader limit and the shared results-slide highlight rule. Small synthetic
 * weekends; every player name is invented.
 */
import { describe, it, expect } from 'vitest';
import {
  buildWeekendPosts,
  resultsSlideHighlights,
  ROUNDUP_MAX_LEADERS,
  type PostsResultInput,
  type PostsScorecardInput,
  type PostSlide,
  type WeekendPostsInput,
} from './resultPosts';
import type { PerformerInnings } from './performers';
import { computeStandings, type PointsRules } from './standings';
import type { Series } from './types';

const BONUS: PointsRules = {
  win: 4,
  tie: 2,
  noResult: 2,
  loss: 0,
  bonus: { minRunRateRatio: 1.25, points: 1 },
};
const D1 = '2026-10-17';

type Fx = { id: string; home: string; away: string; date?: string };
const series = (
  id: string,
  teams: Array<[string, string]>,
  fixtures: Fx[],
  extra: Record<string, unknown> = {},
): Series =>
  ({
    id,
    name: id,
    startDate: '2026-09-01',
    teams: teams.map(([t]) => t),
    participants: teams.map(([teamId, name]) => ({ teamId, clubId: teamId, name })),
    fixtures: fixtures.map((f) => ({ status: 'scheduled', date: D1, ...f })),
    leagueKey: 'lg',
    maxOvers: 20,
    released: true,
    releasedAt: null,
    version: 1,
    ...extra,
  }) as unknown as Series;

const result = (
  seriesId: string,
  fixtureId: string,
  over: Partial<PostsResultInput>,
): PostsResultInput => ({
  seriesId,
  fixtureId,
  resultSource: 'live',
  recordedAt: '2026-10-17T15:00:00.000Z',
  ...over,
});

const inns = (
  battingTeamName: string,
  totalRuns: number,
  wickets: number,
  overs: string,
  batter: [string, number, number],
  bowler: [string, number, number],
): PerformerInnings => ({
  battingTeamName,
  totalRuns,
  wickets,
  overs,
  batters: [{ order: 1, name: batter[0], runs: batter[1], ballsFaced: batter[2], howOut: 'b X' }],
  bowlers: [{ order: 1, name: bowler[0], overs: '4', runsConceded: bowler[1], wickets: bowler[2] }],
});
const card = (seriesId: string, fixtureId: string, innings: PerformerInnings[]) =>
  ({ seriesId, fixtureId, available: true, innings }) as PostsScorecardInput;

const AB: Array<[string, string]> = [
  ['a', 'Ashwood'],
  ['b', 'Birchfield'],
];
const base = (over: Partial<WeekendPostsInput>): WeekendPostsInput => ({
  from: D1,
  to: '2026-10-18',
  leagues: [{ key: 'lg', label: 'Test League', points: BONUS }],
  series: [],
  results: [],
  ...over,
});
const only = (p: ReturnType<typeof buildWeekendPosts>) => p.leagues[0].groups[0].cards[0];
const codes = (p: ReturnType<typeof buildWeekendPosts>) => p.warnings.map((w) => w.code);

describe('forfeits', () => {
  const p = buildWeekendPosts(
    base({
      series: [series('s1', AB, [{ id: 'f1', home: 'a', away: 'b' }])],
      results: [result('s1', 'f1', { winner: 'home', method: 'forfeit', summary: 'Forfeit' })],
    }),
  );

  it('the card names the winner but claims nothing from the field', () => {
    const c = only(p);
    expect(c).toMatchObject({
      status: 'result',
      forfeit: true,
      winnerName: 'Ashwood',
      margin: null,
      bonus: null,
    });
    expect(c.sides.map((s) => [s.bat, s.bowl])).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it('raises no scorecard or overs warnings, which nothing could clear', () => {
    expect(codes(p)).toEqual(['not-confirmed']);
  });

  it('counts in the log as a win without a bonus, but not as a match played', () => {
    const rows = p.leagues[0].groups[0].log!.rows;
    expect(rows[0]).toMatchObject({ name: 'Ashwood', won: 1, points: 4, bonusPoints: 0 });
    expect(p.counts).toMatchObject({ matches: 0, competitions: 0 });
    expect(p.roundUp.highlights.filter((h) => h.cardKey)).toEqual([]);
  });
});

describe('a result with no winner', () => {
  const p = buildWeekendPosts(
    base({
      series: [series('s1', AB, [{ id: 'f1', home: 'a', away: 'b' }])],
      results: [result('s1', 'f1', { homeScore: '250/3 (20)', awayScore: '90 (12)' })],
      scorecards: [
        card('s1', 'f1', [
          inns('Ashwood', 250, 3, '20', ['Ari Inventa', 120, 60], ['Bo Madeup', 40, 1]),
          inns('Birchfield', 90, 10, '12', ['Cy Notreal', 30, 20], ['Di Fictio', 10, 5]),
        ]),
      ],
    }),
  );

  it('is no decision: a warning, no BAT/BOWL, no scorecard warnings, no highlights', () => {
    const c = only(p);
    expect(c.status).toBe('result');
    expect(c.winnerName).toBeNull();
    expect(c.sides.every((s) => !s.bat && !s.bowl)).toBe(true);
    expect(codes(p)).toEqual(['not-confirmed', 'no-winner']);
    expect(p.roundUp.highlights).toEqual([]);
    expect(p.leagues[0].groups[0].log!.rows[0].played).toBe(0);
  });
});

describe('all out', () => {
  // 120 in 18.2 overs with no wickets in the score: all out or not?
  const fx = [{ id: 'f1', home: 'a', away: 'b' }];
  const res = result('s1', 'f1', {
    homeScore: '150/6 (20)',
    awayScore: '120 (18.2)',
    winner: 'home',
  });

  it('shows "all out" from the scorecard, but the log counts only what the score says', () => {
    // The match (17 Oct) plus a later one (24 Oct), so the same match is in two weekends' logs.
    const fx2 = [...fx, { id: 'f2', home: 'b', away: 'a', date: '2026-10-24' }];
    const res2 = result('s1', 'f2', {
      homeScore: '100/9 (20)',
      awayScore: '101/2 (15)',
      winner: 'away',
    });
    const sc = [
      card('s1', 'f1', [
        inns('Ashwood', 150, 6, '20', ['Ari Inventa', 70, 50], ['Bo Madeup', 20, 3]),
        inns('Birchfield', 120, 10, '18.2', ['Cy Notreal', 50, 40], ['Di Fictio', 25, 4]),
      ]),
    ];
    const weekend = (from: string, to: string) =>
      buildWeekendPosts(
        base({ from, to, series: [series('s1', AB, fx2)], results: [res, res2], scorecards: sc }),
      );
    const p = weekend(D1, '2026-10-18');
    const c = only(p);
    const birch = c.sides.find((s) => s.name === 'Birchfield')!;
    // The card may still say so: display only.
    expect(birch).toMatchObject({ allOut: true, score: '120', overs: 'all out · 18.2 ov' });
    expect(codes(p)).not.toContain('all-out-unknown');
    // The log agrees with the in-app table, whichever weekend it is posted for.
    const logOf = (q: ReturnType<typeof buildWeekendPosts>) =>
      q.leagues[0].groups[0].log!.rows.map((r) => [r.name, r.nrr, r.bonusPoints, r.points]);
    const later = weekend('2026-10-24', '2026-10-25');
    const inApp = computeStandings({
      teams: AB.map(([teamId, name]) => ({ teamId, name })),
      fixtures: fx2.map((f) => ({
        ...f,
        result: f.id === 'f1' ? res : res2,
      })),
      points: BONUS,
      maxOvers: 20,
    }).map((r) => [r.name, r.nrr, r.bonusPoints, r.points]);
    const firstWeekend = computeStandings({
      teams: AB.map(([teamId, name]) => ({ teamId, name })),
      fixtures: [{ ...fx[0], result: res }],
      points: BONUS,
      maxOvers: 20,
    }).map((r) => [r.name, r.nrr, r.bonusPoints, r.points]);
    expect(logOf(p)).toEqual(firstWeekend);
    expect(firstWeekend).toEqual([
      ['Ashwood', 0.955, 0, 4],
      ['Birchfield', -0.955, 0, 0],
    ]);
    expect(logOf(later)).toEqual(inApp);

    const w = p.warnings.find((x) => x.code === 'all-out-not-in-score')!;
    expect(w.message).toBe(
      'Birchfield’s scorecard shows them bowled out, but the result score doesn’t — fix the score in Medicoach so logs and NRR count it.',
    );
    expect(w.action).toBe('fix-in-medicoach');
    // 150/20 v 120 in 18.2 = 1.146: no bonus, as in the log.
    expect(c.bonus).toEqual({ awarded: false, ratio: 1.146 });
  });

  it('flags missing overs on a bare score even when the scorecard shows the side all out', () => {
    // "120": no overs, no wickets. The scorecard's 10 down is display-only, so it can't
    // stand in for the overs the log needs.
    const bare = result('s1', 'f1', {
      homeScore: '150/6 (20)',
      awayScore: '120',
      winner: 'home',
    });
    const sc = [
      card('s1', 'f1', [
        inns('Ashwood', 150, 6, '20', ['Ari Inventa', 70, 50], ['Bo Madeup', 20, 3]),
        inns('Birchfield', 120, 10, '18.2', ['Cy Notreal', 50, 40], ['Di Fictio', 25, 4]),
      ]),
    ];
    const p = buildWeekendPosts(
      base({ series: [series('s1', AB, fx)], results: [bare], scorecards: sc }),
    );
    expect(codes(p)).toContain('missing-overs');
    const w = p.warnings.find((x) => x.code === 'all-out-not-in-score')!;
    expect(w.effect).toBe(
      'The score has no overs either, so net run rate and the bonus point can’t be judged until it is fixed.',
    );
    // As the log judges it: no NRR, bonus undecided.
    expect(only(p).bonus).toBeNull();
    expect(p.leagues[0].groups[0].log!.rows[0].nrr).toBeNull();
  });

  it('without a scorecard, keeps it not out but says it can’t tell', () => {
    const p = buildWeekendPosts(base({ series: [series('s1', AB, fx)], results: [res] }));
    expect(only(p).sides[1]).toMatchObject({ allOut: false, overs: '18.2 ov' });
    const w = p.warnings.find((x) => x.code === 'all-out-unknown')!;
    expect(w.message).toBe('Can’t tell whether Birchfield was bowled out.');
    expect(w.effect).toBe('Net run rate and the bonus point may be off.');
  });

  it('reads "131 all out (16.1)" as 10 down', () => {
    const p = buildWeekendPosts(
      base({
        series: [series('s1', AB, fx)],
        results: [
          result('s1', 'f1', {
            homeScore: '194/4 (20)',
            awayScore: '131 all out (16.1)',
            winner: 'home',
          }),
        ],
      }),
    );
    expect(only(p).sides[1]).toMatchObject({
      allOut: true,
      wickets: 10,
      overs: 'all out · 16.1 ov',
    });
    expect(codes(p)).not.toContain('all-out-unknown');
    expect(p.leagues[0].groups[0].log!.rows[0].nrr).toBe(3.15); // 194/20 − 131/20
  });
});

describe('missing overs', () => {
  it('is checked for a tie too', () => {
    const p = buildWeekendPosts(
      base({
        series: [series('s1', AB, [{ id: 'f1', home: 'a', away: 'b' }])],
        results: [
          result('s1', 'f1', {
            homeScore: '140/7',
            awayScore: '140/9 (20)',
            winner: 'tie',
            resultSource: 'import',
          }),
        ],
      }),
    );
    expect(codes(p)).toContain('missing-overs');
  });
});

describe('tie cards', () => {
  it('carry BAT/BOWL lines for both teams', () => {
    const p = buildWeekendPosts(
      base({
        series: [series('s1', AB, [{ id: 'f1', home: 'a', away: 'b' }])],
        results: [
          result('s1', 'f1', { homeScore: '140/7 (20)', awayScore: '140/9 (20)', winner: 'tie' }),
        ],
        scorecards: [
          card('s1', 'f1', [
            inns('Ashwood', 140, 7, '20', ['Ari Inventa', 61, 44], ['Bo Madeup', 22, 3]),
            inns('Birchfield', 140, 9, '20', ['Cy Notreal', 55, 39], ['Di Fictio', 27, 2]),
          ]),
        ],
      }),
    );
    const c = only(p);
    expect(c.status).toBe('tie');
    expect(c.sides.map((s) => [s.name, s.bat?.text, s.bowl?.text])).toEqual([
      // BOWL is the team's own best bowler: from the other side's innings.
      ['Ashwood', 'Ari Inventa 61 (44)', 'Di Fictio 2/27'],
      ['Birchfield', 'Cy Notreal 55 (39)', 'Bo Madeup 3/22'],
    ]);
    expect(p.counts).toMatchObject({ matches: 1, competitions: 1 });
  });
});

describe('empty windows', () => {
  it('an empty weekend has no sections, slides, warnings or counts', () => {
    const p = buildWeekendPosts(
      base({
        series: [series('s1', AB, [{ id: 'f1', home: 'a', away: 'b', date: '2026-11-07' }])],
      }),
    );
    expect(p).toMatchObject({ leagues: [], slides: [], warnings: [] });
    expect(p.counts).toEqual({
      fixtures: 0,
      resultsIn: 0,
      confirmed: 0,
      withScorecards: 0,
      matches: 0,
      competitions: 0,
    });
  });

  it('a series with no fixture that weekend gets no group, slide or warning', () => {
    const p = buildWeekendPosts(
      base({
        series: [
          series('s1', AB, [{ id: 'f1', home: 'a', away: 'b' }], { name: 'Div 1' }),
          series('s2', AB, [], { name: 'Div 2', leagueKey: undefined }),
        ],
      }),
    );
    expect(p.leagues.map((l) => l.groups.map((g) => g.seriesId))).toEqual([['s1']]);
    expect(p.warnings.map((w) => w.seriesId)).toEqual(['s1']); // no `unmapped-league` for s2
  });
});

describe('group labels shared by two series of a league', () => {
  const g1 = { competition: { groupLabel: 'Group 1' } };
  const withB = (bFixtures: Fx[]) =>
    buildWeekendPosts(
      base({
        series: [
          series('s-a', AB, [{ id: 'f1', home: 'a', away: 'b' }], g1),
          series('s-b', AB, bFixtures, g1),
        ],
      }),
    );
  const idsOf = (slides: PostSlide[], seriesKey: string) =>
    slides.map((s) => s.id).filter((id) => id.includes(seriesKey));

  it('suffixes every colliding series, so one series’ ids never depend on the other’s fixtures', () => {
    const before = withB([{ id: 'f9', home: 'a', away: 'b', date: '2026-11-07' }]);
    const after = withB([
      { id: 'f9', home: 'a', away: 'b', date: '2026-11-07' },
      { id: 'f2', home: 'b', away: 'a' },
    ]);
    expect(idsOf(before.slides, 'group-1-s-a')).toEqual([
      'results:lg:group-1-s-a:1',
      'logs:lg:group-1-s-a:1',
    ]);
    expect(idsOf(after.slides, 'group-1-s-a')).toEqual(idsOf(before.slides, 'group-1-s-a'));
    expect(after.leagues[0].groups.map((g) => [g.key, g.label])).toEqual([
      ['group-1-s-a', 'Group 1'],
      ['group-1-s-b', 'Group 1'],
    ]);
  });
});

describe('results-slide highlights', () => {
  it('an unbeaten leader shows on its own group’s slide only, not one whose leader shares a name prefix', () => {
    const teams: Array<[string, string]> = [
      ['c1', 'Clares'],
      ['x', 'Xavier'],
    ];
    const teams2: Array<[string, string]> = [
      ['c2', 'Clares 2nd XI'],
      ['y', 'Yonder'],
    ];
    const p = buildWeekendPosts(
      base({
        series: [
          series(
            's-a',
            teams,
            [
              { id: 'f1', home: 'c1', away: 'x', date: '2026-10-10' },
              { id: 'f2', home: 'x', away: 'c1' },
            ],
            { competition: { groupLabel: 'A' } },
          ),
          series(
            's-b',
            teams2,
            [
              { id: 'f1', home: 'c2', away: 'y', date: '2026-10-10' },
              { id: 'f2', home: 'y', away: 'c2' },
            ],
            { competition: { groupLabel: 'B' } },
          ),
        ],
        results: [
          // Group A: Clares won one, lost one — top on NRR, but not unbeaten.
          result('s-a', 'f1', { homeScore: '150/5 (20)', awayScore: '100 (20)', winner: 'home' }),
          result('s-a', 'f2', { homeScore: '160/5 (20)', awayScore: '159/8 (20)', winner: 'home' }),
          // Group B: Clares 2nd XI won both.
          result('s-b', 'f1', { homeScore: '150/5 (20)', awayScore: '100 (20)', winner: 'home' }),
          result('s-b', 'f2', { homeScore: '100/9 (20)', awayScore: '101/2 (12)', winner: 'away' }),
        ],
      }),
    );
    const unbeaten = p.roundUp.highlights.find((h) => h.kind === 'unbeaten-leader')!;
    expect(unbeaten).toMatchObject({ groupKey: 'b', leagueKey: 'lg' });
    expect(unbeaten.text).toMatch(/^Clares 2nd XI made it 2 from 2/);
    const slide = (g: string) =>
      p.slides.find(
        (s): s is Extract<PostSlide, { kind: 'results' }> =>
          s.kind === 'results' && s.groupKey === g,
      )!;
    // The old rule matched by name: "Clares 2nd XI …".startsWith("Clares") put B's on A's slide.
    expect(p.roundUp.leaders.find((l) => l.groupKey === 'a')?.name).toBe('Clares');
    expect(resultsSlideHighlights(p, slide('a')).map((h) => h.kind)).not.toContain(
      'unbeaten-leader',
    );
    expect(resultsSlideHighlights(p, slide('b')).map((h) => h.kind)).toContain('unbeaten-leader');
  });
});

describe('round-up leader limit', () => {
  it(`warns when more than ${ROUNDUP_MAX_LEADERS} log leaders don’t fit`, () => {
    const n = ROUNDUP_MAX_LEADERS + 2;
    const all = Array.from({ length: n }, (_, i) =>
      series(`s${String(i).padStart(2, '0')}`, AB, [{ id: 'f1', home: 'a', away: 'b' }], {
        competition: { groupLabel: `Group ${i + 1}` },
      }),
    );
    const p = buildWeekendPosts(
      base({
        series: all,
        results: all.map((s) =>
          result(s.id, 'f1', { homeScore: '150/5 (20)', awayScore: '100/9 (20)', winner: 'home' }),
        ),
      }),
    );
    expect(p.roundUp.leaders).toHaveLength(n);
    const w = p.warnings.filter((x) => x.code === 'roundup-truncated');
    expect(w).toEqual([
      expect.objectContaining({
        id: 'roundup-truncated:*:*',
        fixtureId: null,
        message: `Only ${ROUNDUP_MAX_LEADERS} of ${n} log leaders fit on the round-up.`,
        action: 'none',
      }),
    ]);
  });
});
