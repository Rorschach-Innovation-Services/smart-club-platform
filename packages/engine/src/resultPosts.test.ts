import { describe, it, expect } from 'vitest';
import {
  buildWeekendPosts,
  matchFormatLabel,
  type ResultCard,
  type WeekendPostsInput,
} from './resultPosts';
import { KZN_WEEKEND, PREM_G1, RESULTS } from './__fixtures__/kzn-17-18-oct-2026';

const posts = buildWeekendPosts(KZN_WEEKEND);
const section = (key: string) => posts.leagues.find((l) => l.key === key)!;
const cardOf = (seriesId: string, fixtureId: string): ResultCard =>
  posts.leagues
    .flatMap((l) => l.groups)
    .flatMap((g) => g.cards)
    .find((c) => c.seriesId === seriesId && c.fixtureId === fixtureId)!;
const codesFor = (seriesId: string, fixtureId: string | null) =>
  posts.warnings
    .filter((w) => w.seriesId === seriesId && w.fixtureId === fixtureId)
    .map((w) => w.code);

describe('buildWeekendPosts: KZN Coastal, 17–18 Oct 2026', () => {
  it('Premier Group 1 log as at the weekend: Hillary/Malvern 5 from 5, with bonus points', () => {
    const g1 = section('premier').groups.find((g) => g.key === 'group-1')!;
    expect(g1.label).toBe('Group 1'); // from the season run
    expect(g1.log!.hasBonus).toBe(true);
    expect(
      g1.log!.rows.map((r) => [
        r.pos,
        r.name,
        r.played,
        r.won,
        r.lost,
        r.tied,
        r.bonusPoints,
        r.points,
      ]),
    ).toEqual([
      [1, 'Hillary/Malvern', 5, 5, 0, 0, 4, 24],
      [2, 'Delta', 4, 3, 1, 0, 3, 15],
      [3, 'UKZN', 3, 2, 1, 0, 2, 10],
      [4, 'African Warriors', 4, 1, 3, 0, 1, 5],
      // The published log shows 0 for the Umzinto v Chatsworth United tie; 4/2/2/0 gives 2.
      [5, 'Umzinto', 4, 0, 3, 1, 0, 2],
      [6, 'Chatsworth United', 4, 0, 3, 1, 0, 2],
    ]);
    // The 24 Oct fixture (after `to`) is not counted.
    expect(PREM_G1.fixtures).toHaveLength(13);
  });

  it('results cards: BAT/BOWL picks, margins from the summary, venue precedence', () => {
    const hm = cardOf('s-prem-g1', 'f10');
    expect(hm.status).toBe('result');
    expect(hm.margin).toBe('63 runs');
    expect(hm.venue).toBe('Kingsmead Oval');
    expect(hm.winnerName).toBe('Hillary/Malvern');
    expect(hm.bonus).toEqual({ awarded: true, ratio: 1.481 });
    expect(
      hm.sides.map((s) => [s.name, s.score, s.overs, s.isWinner, s.bat?.text, s.bowl?.text]),
    ).toEqual([
      ['Hillary/Malvern', '194/4', '20 ov', true, 'Arlo Testwell 78 (46)', 'Jasper Mockford 3/19'],
      // Notreal 1/16 beats Example 1/30 on runs.
      ['Umzinto', '131', 'all out · 16.1 ov', false, 'Fynn Dummett 42 (26)', 'Elias Notreal 1/16'],
    ]);
    // Mockford (3/19, plus two run-outs) beats Stubbs (3/25) on runs, not on the run-outs.
    expect(hm.sides[0].bowl).toMatchObject({ name: 'Jasper Mockford', wickets: 3, runs: 19 });

    const ukzn = cardOf('s-prem-g1', 'f11');
    expect(ukzn.venue).toBe('Amanzimtoti Oval 1'); // venueOverride beats venueName
    expect(ukzn.sides[0].bat?.text).toBe('Mika Nobody 47* (30)');
    expect(ukzn.sides[0].bat?.notOut).toBe(true);

    expect(cardOf('s-prem-g1', 'f12').venue).toBe('Chatsworth Oval'); // the venue registry
  });

  it('innings are mapped to teams by score when the scorecard names don’t match', () => {
    // The f10 card's innings are "HMCC 1st XI" and "Umzinto Cricket Club".
    const hm = cardOf('s-prem-g1', 'f10');
    expect(hm.sides[0].bat?.name).toBe('Arlo Testwell');
    expect(codesFor('s-prem-g1', 'f10')).toEqual([]); // confirmed, card in, all matched
  });

  it('lists the side that batted first first', () => {
    // From the summary: Delta won by 9 wickets, so Chatsworth United batted first.
    const cu = cardOf('s-prem-g1', 'f12');
    expect(cu.sides.map((s) => s.name)).toEqual(['Chatsworth United', 'Delta']);
    expect(cu.battingOrderKnown).toBe(true);
    // No summary, no card: Hillary/Malvern 131/4 (15) v Simplex A 130/8 (20) was a chase.
    const vp = cardOf('c-vp-g1', 'f2');
    expect(vp.sides.map((s) => [s.name, s.isWinner])).toEqual([
      ['Simplex Reservoir Hills Crimson A', false],
      ['Hillary/Malvern', true],
    ]);
    expect(vp.margin).toBe('6 wickets'); // computed
    // Forest Hills beat East Coast batting first: computed runs margin.
    expect(cardOf('c-vp-g1', 'f1').margin).toBe('45 runs');
    // From the scorecard: the home side batted first.
    const mr = cardOf('c-vp-g1', 'f3');
    expect(mr.sides.map((s) => s.name)).toEqual([
      'Hollywoodbets Chatsworth Sporting B',
      'Meadowridge Sporting A',
    ]);
    expect(mr.margin).toBe('5 wickets');
  });

  it('Meadowridge A: 1.246 earns no bonus, and its BAT shows TBC (the card disagrees)', () => {
    const mr = cardOf('c-vp-g1', 'f3');
    expect(mr.bonus).toEqual({ awarded: false, ratio: 1.246 });
    const [csb, mra] = mr.sides;
    expect(csb.bat?.text).toBe('Yuri Mockett 31* (22)');
    expect(mra.bat).toBeNull(); // TBC
    expect(csb.bowl).toBeNull(); // bowled in the disagreeing innings: TBC
    expect(codesFor('c-vp-g1', 'f3')).toEqual(['not-confirmed', 'totals-disagree']);
    const log = section('vets-promotion').groups[0].log!;
    expect(log.rows.find((r) => r.name === 'Meadowridge Sporting A')).toMatchObject({
      won: 1,
      bonusPoints: 0,
      points: 4,
    });
  });

  it('shows BAT/BOWL as TBC when there is no scorecard, or its innings can’t be matched', () => {
    for (const s of cardOf('s-prem-g1', 'f12').sides) {
      expect(s.bat).toBeNull();
      expect(s.bowl).toBeNull();
    }
    for (const s of cardOf('c-ko-ko', 'f1').sides) expect([s.bat, s.bowl]).toEqual([null, null]);
  });

  it('no result / abandoned cards carry no BAT/BOWL lines', () => {
    const ab = cardOf('s-prem-w', 'f3');
    expect(ab.status).toBe('abandoned');
    expect(ab.sides.every((s) => s.bat === null && s.bowl === null && s.score === null)).toBe(true);
    expect(cardOf('s-prem-w', 'f1').status).toBe('awaiting');
  });

  it('knockout series get results but never a log', () => {
    const ko = section('ko-cup');
    expect(ko.groups).toHaveLength(1);
    expect(ko.groups[0]).toMatchObject({ knockout: true, log: null });
    expect(ko.groups[0].cards).toHaveLength(2); // the slot fixture (win:f1 v win:f2) is not a card
    const ids = posts.slides.map((s) => s.id);
    expect(ids).toContain('results:ko-cup:ko-cup-knockout:1');
    expect(ids.some((id) => id.startsWith('logs:ko-cup:'))).toBe(false);
  });

  it('a series with no league goes into “Other”, last, with a warning', () => {
    const last = posts.leagues[posts.leagues.length - 1];
    expect(last).toMatchObject({ key: '_other', label: 'Other', isOther: true });
    expect(last.groups[0].seriesId).toBe('s-friendly');
    const w = posts.warnings.find((x) => x.code === 'unmapped-league')!;
    expect(w).toMatchObject({
      seriesId: 's-friendly',
      fixtureId: null,
      label: 'Union friendlies',
      action: 'set-league',
    });
  });

  it('leagues follow the tenant’s order; leagues with nothing that weekend are skipped', () => {
    expect(posts.leagues.map((l) => l.key)).toEqual([
      'premier',
      'premier-women',
      'vets-promotion',
      'ko-cup',
      '_other',
    ]);
  });

  it('slides: round-up, performances, then results and logs per league, with stable ids', () => {
    expect(posts.slides.map((s) => s.id)).toEqual([
      'roundup:all:all:1',
      'performances:all:all:1',
      'results:premier:group-1:1',
      'results:premier:group-2:1',
      'logs:premier:group-1:1', // both groups (6 + 6 rows) on one slide
      'results:premier-women:premier-women:1',
      'logs:premier-women:premier-women:1',
      'results:vets-promotion:group-1:1',
      'logs:vets-promotion:group-1:1',
      'results:ko-cup:ko-cup-knockout:1',
      'results:_other:union-friendlies:1',
      'logs:_other:union-friendlies:1',
    ]);
    expect(posts.slides.map((s) => s.index)).toEqual(posts.slides.map((_, i) => i + 1));
    const logs = posts.slides[4];
    expect(logs.kind === 'logs' && logs.groups.map((g) => g.groupLabel)).toEqual([
      'Group 1',
      'Group 2',
    ]);
  });

  it('paginates results (≤ N cards a slide, one group a slide) and logs (≤ groups, ≤ rows)', () => {
    const p = buildWeekendPosts({
      ...KZN_WEEKEND,
      options: { cardsPerSlide: 2, logRowsPerSlide: 4 },
    });
    const premier = p.slides.filter((s) => 'leagueKey' in s && s.leagueKey === 'premier');
    expect(premier.map((s) => s.id)).toEqual([
      'results:premier:group-1:1',
      'results:premier:group-1:2',
      'results:premier:group-2:1',
      'results:premier:group-2:2',
      'logs:premier:group-1:1',
      'logs:premier:group-1:2',
      'logs:premier:group-2:1',
      'logs:premier:group-2:2',
    ]);
    const r2 = premier[1];
    expect(r2.kind === 'results' && [r2.page, r2.pages, r2.cards.length]).toEqual([2, 2, 1]);
    const l1 = premier[4];
    const l2 = premier[5];
    expect(
      l1.kind === 'logs' && l1.groups.map((g) => [g.groupKey, g.rows.length, g.continued]),
    ).toEqual([['group-1', 4, false]]);
    expect(
      l2.kind === 'logs' && l2.groups.map((g) => [g.groupKey, g.rows.length, g.continued]),
    ).toEqual([['group-1', 2, true]]);
    // Slide ids don't move when another league's results change.
    const again = buildWeekendPosts({
      ...KZN_WEEKEND,
      options: { cardsPerSlide: 2, logRowsPerSlide: 4 },
      results: RESULTS.filter((r) => !(r.seriesId === 's-friendly')),
    });
    expect(
      again.slides.filter((s) => 'leagueKey' in s && s.leagueKey === 'premier').map((s) => s.id),
    ).toEqual(premier.map((s) => s.id));
  });

  it('packs two small log groups onto one slide, never three', () => {
    const p = buildWeekendPosts({
      ...KZN_WEEKEND,
      options: { logGroupsPerSlide: 1 },
    });
    expect(p.slides.filter((s) => s.id.startsWith('logs:premier:')).map((s) => s.id)).toEqual([
      'logs:premier:group-1:1',
      'logs:premier:group-2:1',
    ]);
  });

  it('round-up: log leaders and deterministic highlights', () => {
    expect(
      posts.roundUp.leaders.map((l) => [l.leagueLabel, l.groupLabel, l.name, l.points]),
    ).toEqual([
      ['Premier League', 'Group 1', 'Hillary/Malvern', 24],
      ['Premier League', 'Group 2', 'Hollywoodbets Chatsworth Sporting', 5],
      ['Premier Women’s League', 'Premier Women', 'Chatsworth Sporting', 6],
      ['Veterans Promotion', 'Group 1', 'Forest Hills', 5],
      ['Other', 'Union friendlies', 'Union XI', 4],
    ]);
    expect(posts.roundUp.highlights.map((h) => [h.kind, h.text])).toEqual([
      ['unbeaten-leader', 'Hillary/Malvern made it 5 from 5 in Premier League Group 1'],
      ['biggest-margin', 'Hollywoodbets Chatsworth Sporting beat Rhythm DHSOB by 117 runs'],
      ['fastest-chase', 'Delta chased 65 in 5.2 overs'],
      ['highest-score', 'Hillary/Malvern posted the weekend’s highest score, 194/4'],
      ['five-for', 'Xan Fauxman 6/8 for Hollywoodbets Chatsworth Sporting'],
    ]);
    expect(buildWeekendPosts(KZN_WEEKEND)).toEqual(posts); // deterministic
  });

  it('top performances: best batters and bowlers of the weekend', () => {
    expect(posts.performances).toHaveLength(1);
    const [men] = posts.performances;
    expect(men.category).toBe('men');
    expect(men.batting.map((e) => [e.name, e.figure, e.detail, e.teamName])).toEqual([
      ['Arlo Testwell', '78', '46 balls', 'Hillary/Malvern'],
      ['Benji Sample', '60*', '31 balls', 'Hillary/Malvern'],
      ['Mika Nobody', '47*', '30 balls', 'UKZN'],
    ]);
    expect(men.bowling.map((e) => [e.name, e.figure, e.teamName])).toEqual([
      ['Xan Fauxman', '6/8', 'Hollywoodbets Chatsworth Sporting'],
      ['Quinn Storybook', '3/14', 'UKZN'],
      ['Jasper Mockford', '3/19', 'Hillary/Malvern'],
    ]);
  });

  it('counts and data-as-at', () => {
    expect(posts.counts).toEqual({
      fixtures: 15,
      resultsIn: 14,
      confirmed: 1,
      withScorecards: 5,
      // 13 played (not the awaiting one, nor the abandoned one); the 4 leagues with a match
      // played, plus the one "Other" series.
      matches: 13,
      competitions: 5,
    });
    expect(posts.dataAsAt).toBe('2026-10-19T06:00:00.000Z');
    const empty = buildWeekendPosts({ ...KZN_WEEKEND, from: '2026-12-05', to: '2026-12-06' });
    expect(empty).toMatchObject({
      dataAsAt: KZN_WEEKEND.now,
      slides: [],
      leagues: [],
      warnings: [],
    });
  });
});

describe('warnings', () => {
  it('each warning type names its fixture and an action', () => {
    const byCode = (code: string) => posts.warnings.filter((w) => w.code === code);
    expect(byCode('no-result').map((w) => [w.label, w.action])).toEqual([
      ['KwaMashu v Delta', 'refresh'],
    ]);
    expect(byCode('changed-since-confirmed').map((w) => [w.label, w.action])).toEqual([
      ['UKZN v African Warriors', 'review-result'],
    ]);
    expect(byCode('not-confirmed').length).toBeGreaterThan(0);
    expect(byCode('not-confirmed').every((w) => w.action === 'review-result')).toBe(true);
    // Scorecard still coming (live result, no card yet) v none will come (imported / terminal).
    expect(codesFor('s-prem-g1', 'f12')).toContain('scorecard-pending');
    expect(codesFor('s-prem-g2', 'f2')).toContain('scorecard-none'); // CSA import, no card
    expect(codesFor('c-vp-g1', 'f1')).toContain('scorecard-none'); // terminal
    expect(codesFor('s-prem-w', 'f2')).toContain('missing-overs');
    expect(codesFor('c-ko-ko', 'f1')).toContain('innings-unmatched');
    expect(codesFor('c-vp-g1', 'f3')).toContain('totals-disagree');
    expect(byCode('unmapped-league')).toHaveLength(1);
    for (const w of posts.warnings) {
      expect(w.id).toBe(`${w.code}:${w.seriesId}:${w.fixtureId ?? '*'}`);
      expect(w.message).toBeTruthy();
      expect(w.effect).toBeTruthy();
      if (w.code !== 'unmapped-league') expect(w.label).toMatch(/ v /);
    }
    expect(byCode('innings-unmatched')[0].effect).toBe('BAT/BOWL will show TBC.');
  });

  it('a chase that passes its target by more than 6 runs is flagged', () => {
    // The raw site data for Chatsworth B v Meadowridge A: scoring carried on to 150/9.
    const input: WeekendPostsInput = {
      ...KZN_WEEKEND,
      results: [
        ...RESULTS.filter((r) => !(r.seriesId === 'c-vp-g1' && r.fixtureId === 'f3')),
        {
          seriesId: 'c-vp-g1',
          fixtureId: 'f3',
          homeScore: '136/4 (20)',
          awayScore: '150/9 (20)',
          winner: 'away',
          summary: 'Meadowridge Sporting A won by 1 wicket',
          resultSource: 'live',
          recordedAt: '2026-11-28T12:00:00.000Z',
        },
      ],
      scorecards: [],
    };
    const p = buildWeekendPosts(input);
    expect(
      p.warnings.filter((w) => w.seriesId === 'c-vp-g1' && w.fixtureId === 'f3').map((w) => w.code),
    ).toEqual(['not-confirmed', 'scorecard-pending', 'chase-overshoot']);
  });

  it('missing overs: no NRR, and the bonus can’t be judged', () => {
    const c = cardOf('s-prem-w', 'f2');
    expect(c.bonus).toBeNull();
    const row = section('premier-women').groups[0].log!.rows.find(
      (r) => r.name === 'Chatsworth Sporting',
    )!;
    expect(row).toMatchObject({ nrr: null, bonusPoints: 0 });
  });
});

describe('hundreds and EMCU points', () => {
  it('a hundred is a highlight; a league without a bonus has no BP column', () => {
    const input: WeekendPostsInput = {
      from: '2026-10-17',
      to: '2026-10-17',
      leagues: [{ key: 'emcu', label: 'EMCU', points: { win: 2, tie: 1, noResult: 1, loss: 0 } }],
      series: [
        {
          id: 's-emcu',
          name: 'EMCU Division 1',
          startDate: '2026-10-17',
          teams: ['a', 'b'],
          participants: [
            { teamId: 'a', clubId: 'a', name: 'Amanzimtoti' },
            { teamId: 'b', clubId: 'b', name: 'Crusaders' },
          ],
          fixtures: [{ id: 'f1', date: '2026-10-17', home: 'a', away: 'b' }],
          leagueKey: 'emcu',
          maxOvers: 20,
          released: true,
          releasedAt: null,
          version: 1,
        },
      ],
      results: [
        {
          seriesId: 's-emcu',
          fixtureId: 'f1',
          homeScore: '210/3 (20)',
          awayScore: '90/10 (14)',
          winner: 'home',
          recordedAt: '2026-10-17T15:00:00.000Z',
        },
      ],
      scorecards: [
        {
          seriesId: 's-emcu',
          fixtureId: 'f1',
          available: true,
          innings: [
            {
              battingTeamName: 'Amanzimtoti',
              totalRuns: 210,
              wickets: 3,
              overs: '20',
              batters: [
                { order: 1, name: 'Dale Testrun', runs: 111, ballsFaced: 58, howOut: 'not out' },
              ],
              bowlers: [{ order: 1, name: 'X', overs: '4', runsConceded: 40, wickets: 1 }],
            },
            {
              battingTeamName: 'Crusaders',
              totalRuns: 90,
              wickets: 10,
              overs: '14',
              batters: [{ order: 1, name: 'Y', runs: 30, ballsFaced: 20, howOut: 'b Z' }],
              bowlers: [{ order: 1, name: 'Z', overs: '4', runsConceded: 12, wickets: 5 }],
            },
          ],
        },
      ],
    };
    const p = buildWeekendPosts(input);
    expect(
      p.roundUp.highlights
        .filter((h) => h.kind === 'hundred' || h.kind === 'five-for')
        .map((h) => h.text),
    ).toEqual(['Dale Testrun 111* for Amanzimtoti', 'Z 5/12 for Amanzimtoti']);
    const log = p.leagues[0].groups[0].log!;
    expect(log.hasBonus).toBe(false);
    expect(log.rows[0]).toMatchObject({ name: 'Amanzimtoti', points: 2, bonusPoints: null });
    expect(p.leagues[0].groups[0].cards[0].bonus).toBeNull();
  });
});

describe('match format', () => {
  it('labels overs per innings: 20 ⇒ T20, 50 ⇒ 50 overs, other N ⇒ N overs, unknown ⇒ none', () => {
    expect(matchFormatLabel(20)).toBe('T20');
    expect(matchFormatLabel(50)).toBe('50 overs');
    expect(matchFormatLabel(35)).toBe('35 overs');
    for (const unknown of [undefined, null, 0, -5, 12.5, Number.NaN])
      expect(matchFormatLabel(unknown)).toBeUndefined();
  });

  it('every group, league and slide of a T20 weekend says T20', () => {
    expect(section('premier').format).toBe('T20');
    expect(section('premier').groups.map((g) => g.format)).toEqual(['T20', 'T20']);
    const results = posts.slides.find((s) => s.id === 'results:premier:group-1:1');
    expect(results?.kind === 'results' && results.format).toBe('T20');
    const logs = posts.slides.find((s) => s.id === 'logs:premier:group-1:1');
    expect(logs?.kind === 'logs' && logs.groups.map((g) => g.format)).toEqual(['T20', 'T20']);
  });

  it('per group: a 50-over group and a group with no overs set; slide ids never change', () => {
    const p = buildWeekendPosts({
      ...KZN_WEEKEND,
      series: KZN_WEEKEND.series.map((s) =>
        s.id === 's-prem-g1'
          ? { ...s, maxOvers: 50 }
          : s.id === 's-prem-g2'
            ? { ...s, maxOvers: undefined as unknown as number }
            : s,
      ),
    });
    const premier = p.leagues.find((l) => l.key === 'premier')!;
    expect(premier.groups[0].format).toBe('50 overs');
    expect('format' in premier.groups[1]).toBe(false);
    // The groups differ, so the league has no single format.
    expect('format' in premier).toBe(false);
    const g2 = p.slides.find((s) => s.id === 'results:premier:group-2:1')!;
    expect('format' in g2).toBe(false);
    expect(p.slides.map((s) => s.id)).toEqual(posts.slides.map((s) => s.id));
  });
});

describe('performance categories', () => {
  const withLeagues = (leagues: WeekendPostsInput['leagues']) =>
    buildWeekendPosts({ ...KZN_WEEKEND, leagues });

  it('without a category, the label decides (“Premier Women’s League” ⇒ women)', () => {
    expect(section('premier').category).toBe('men');
    expect(section('premier-women').category).toBe('women');
  });

  it('a configured category wins over the label', () => {
    const p = withLeagues(
      KZN_WEEKEND.leagues!.map((l) =>
        l.key === 'premier'
          ? { ...l, category: 'women' as const }
          : l.key === 'premier-women'
            ? { ...l, category: 'men' as const }
            : l,
      ),
    );
    expect(p.leagues.find((l) => l.key === 'premier')!.category).toBe('women');
    expect(p.leagues.find((l) => l.key === 'premier-women')!.category).toBe('men');
    const women = p.performances.find((l) => l.category === 'women')!;
    expect(women.batting[0]).toMatchObject({ name: 'Arlo Testwell', leagueKey: 'premier' });
    const men = p.performances.find((l) => l.category === 'men')!;
    expect(men.batting.every((e) => e.leagueKey !== 'premier')).toBe(true);
  });

  it('a mixed league gets its own list, after men and women', () => {
    const p = withLeagues(
      KZN_WEEKEND.leagues!.map((l) =>
        l.key === 'premier' ? { ...l, category: 'mixed' as const } : l,
      ),
    );
    expect(p.performances.map((l) => l.category)).toEqual(['men', 'mixed']);
    expect(p.performances[1].batting[0].leagueKey).toBe('premier');
  });
});
