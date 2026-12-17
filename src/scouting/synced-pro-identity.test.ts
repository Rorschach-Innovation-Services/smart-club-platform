/**
 * Which synced sides are the franchise, and when an upload and a synced card are one game.
 * A union's synced fixtures hold its clubs and age groups too: "Western Province Cricket Club"
 * (a club) and "Lions U19" (an age group) share the franchise's words but are not its senior
 * side. A side counts as the franchise only when the words left over are sponsor or gender
 * words; one game in two sources has the same date, gender, the same two sides by that rule,
 * and the same first innings (batting side, total within a few runs).
 */
import { describe, it, expect } from 'vitest';
import {
  eventsFromPlatform,
  mergeProMatches,
  proMatchFromSynced,
  sameProGame,
  syncedProMatches,
} from './from-platform';
import { SYNCED_BALL_CARD, SYNCED_BALL_FIXTURE } from './__fixtures__/synced-ball-card';
import { isFranchiseSide, shortTeam, type ProMatch } from './pro-scorecards';
import { detectSquads } from './pro-team';
import { allLines } from './milestones';
import type { ScoutInnings } from './scouting-matches';
import type { SourceClient, SourceFixture, SourceScorecard } from './source-types';

const CLIENT: SourceClient = { slug: 'union', name: 'Union' };

const derive = (fixtures: SourceFixture[], scorecards: SourceScorecard[]) =>
  eventsFromPlatform({ client: CLIENT, clubs: [], fixtures, scorecards });

/** The ball card under other team names (and the card's batting labels to match). */
const named = (
  homeName: string,
  awayName: string,
  more: Partial<SourceFixture> = {},
): [SourceFixture, SourceScorecard] => [
  { ...SYNCED_BALL_FIXTURE, homeName, awayName, homeClubId: '', awayClubId: '', ...more },
  {
    ...SYNCED_BALL_CARD,
    innings: SYNCED_BALL_CARD.innings.map((i, k) => ({
      ...i,
      battingTeamName: k ? awayName : homeName,
    })),
  },
];

const synced = (franchise: string, ...games: [SourceFixture, SourceScorecard][]) => {
  const fixtures = games.map(([f], k) => ({ ...f, fixtureId: `f${k + 1}` }));
  const cards = games.map(([, c], k) => ({ ...c, fixtureId: `f${k + 1}` }));
  const d = derive(fixtures, cards);
  return { derived: d, pro: syncedProMatches(d.matches, franchise) };
};

const inns = (bat: string, total: number) =>
  ({ bat, total, wkts: 3, overs: '20.0' }) as ScoutInnings;

/** A professional match with just what identity reads: date, gender, teams, first innings. */
const pm = (
  home: string,
  away: string,
  first: [string, number] | null,
  more: Partial<ProMatch> = {},
): ProMatch => ({
  id: `${home}-${away}-${more.date ?? '2026-01-10'}`,
  date: '2026-01-10',
  event: 'T20',
  stage: '',
  overs: 20,
  venue: '',
  home,
  away,
  winner: null,
  result: '',
  innings: first ? [inns(...first)] : null,
  format: 'T20',
  gender: 'men',
  season: '2025/26',
  resultKind: 'unknown',
  ...more,
});

describe('a synced side is the franchise only when nothing but sponsor words are added', () => {
  it('reads the identity rule', () => {
    expect(isFranchiseSide('DP World Lions', 'Lions')).toBe(true);
    expect(isFranchiseSide('Central Gauteng Lions', 'Lions')).toBe(true);
    expect(isFranchiseSide('Lions Women', 'Lions')).toBe(true);
    expect(isFranchiseSide('WSB Western Province', 'Western Province')).toBe(true);
    expect(isFranchiseSide('Lions U19', 'Lions')).toBe(false);
    expect(isFranchiseSide('Lions Under 19', 'Lions')).toBe(false);
    expect(isFranchiseSide('Lions U23', 'Lions')).toBe(false);
    expect(isFranchiseSide('Western Province Cricket Club', 'Western Province')).toBe(false);
    expect(isFranchiseSide('Lions A', 'Lions')).toBe(false);
    expect(isFranchiseSide('Dolphins A', 'Dolphins')).toBe(false);
    expect(isFranchiseSide('Lions XI', 'Lions')).toBe(false);
    expect(isFranchiseSide('Hawks CC', 'Hawks')).toBe(false);
    expect(isFranchiseSide('Lionsgate', 'Lions')).toBe(false);
  });

  it('a club named like the franchise is not the franchise', () => {
    const { derived, pro } = synced(
      'Western Province',
      named('Western Province Cricket Club', 'Claremont'),
      named('WSB Western Province', 'Boland', { date: '2026-12-14' }),
    );
    expect(pro.map((m) => m.home)).toEqual(['WSB Western Province']);
    // Milestones keep the club game's players at club level, not on the professional stage.
    const liam = allLines(derived.events, [], pro).lines.filter(
      (l) => l.name === 'Liam Naidoo' && l.team !== 'Western Province',
    );
    expect(liam.length).toBeGreaterThan(0);
    expect(liam.every((l) => l.stage.key !== 'pro')).toBe(true);
  });

  it('an age-group side of the franchise is not the franchise', () => {
    const { pro } = synced(
      'Lions',
      named('Lions U19', 'Titans U19'),
      named('DP World Lions', 'Titans', { date: '2026-12-14' }),
    );
    expect(pro.map((m) => `${m.home} v ${m.away}`)).toEqual(['DP World Lions v Titans']);
  });

  it('a squad’s matches are its own senior side’s, and age groups make no squad', () => {
    const senior = ['Titans', 'Dolphins', 'Warriors', 'Knights'].map((o, k) =>
      pm('DP World Lions', o, null, { date: `2026-01-1${k}` }),
    );
    const u19 = ['Titans U19', 'Dolphins U19', 'Warriors U19'].map((o, k) =>
      pm('Lions U19', o, null, { date: `2026-02-1${k}` }),
    );
    const squads = detectSquads([...senior, ...u19]);
    expect(squads.map((s) => s.id)).toEqual(['lions-men']);
    expect(squads[0].matches).toHaveLength(4);
  });

  it('a club sharing the franchise’s name is not in its squad', () => {
    const pros = ['Boland', 'Titans', 'Lions', 'Warriors'].map((o, k) =>
      pm('WSB Western Province', o, null, { date: `2026-01-1${k}` }),
    );
    const club = ['Claremont', 'Durbanville', 'Primrose'].map((o, k) =>
      pm('Western Province Cricket Club', o, null, { date: `2026-02-1${k}` }),
    );
    const [wp] = detectSquads([...pros, ...club]);
    expect(wp.name).toBe('WSB Western Province');
    expect(wp.matches).toHaveLength(4);
  });
});

describe('a synced match’s gender', () => {
  it('reads the series and league, not just the division', () => {
    const [f, c] = named('Lions', 'Titans', {
      seriesName: 'Women’s Provincial T20 2026',
      leagueName: 'Provincial T20',
      division: 'Division 1',
    });
    expect(proMatchFromSynced(derive([f], [c]).matches[0]).gender).toBe('women');
    const [lf, lc] = named('Lions', 'Titans', {
      seriesName: '2026 season',
      leagueName: 'Women’s League',
      division: 'Division 1',
    });
    expect(proMatchFromSynced(derive([lf], [lc]).matches[0]).gender).toBe('women');
  });

  it('reads girls’ sides as women', () => {
    const [f, c] = named('Lions Girls U19', 'Titans Girls U19', {
      seriesName: 'U19 Week',
      leagueName: 'Youth',
      division: 'Pool A',
    });
    expect(proMatchFromSynced(derive([f], [c]).matches[0]).gender).toBe('women');
  });
});

describe('one game in two sources', () => {
  it('a franchise’s sponsor and union names are the same side', () => {
    const up = pm('DP World Lions', 'Titans', ['DP World Lions', 160]);
    for (const other of ['Central Gauteng Lions', 'Imperial Lions', 'Lions'])
      expect(sameProGame(up, pm('Titans', other, [other, 158]), 'Lions')).toBe(true);
    expect(
      mergeProMatches(
        [up],
        [
          pm('Central Gauteng Lions', 'Titans', ['Central Gauteng Lions', 160], {
            id: 's',
            synced: true,
          }),
        ],
        'Lions',
      ),
    ).toHaveLength(1);
  });

  it('an age-group, A or club side is not the franchise', () => {
    const pairs: [string, string][] = [
      ['Lions', 'Lions U19'],
      ['Dolphins', 'Dolphins A'],
      ['Highveld Hawks', 'Hawks CC'],
    ];
    for (const [a, b] of pairs) {
      const up = pm(a, 'Kestrels', [a, 150]);
      const s = pm(b, 'Kestrels', [b, 150], { id: 's', synced: true });
      const franchise = a.split(' ').pop()!;
      for (const f of [undefined, franchise]) {
        expect(sameProGame(up, s, f), `${a} / ${b} (${f})`).toBe(false);
        expect(mergeProMatches([up], [s], f)).toHaveLength(2);
      }
    }
  });

  it('an opponent is known by its own word, once date, gender, franchise and first innings agree', () => {
    const up = pm('DP World Lions', 'Six Gun Grill Titans', ['DP World Lions', 160]);
    const s = pm('Lions', 'Titans', ['Lions', 158], { id: 's', synced: true });
    expect(sameProGame(up, s, 'Lions')).toBe(true);
    expect(mergeProMatches([up], [s], 'Lions')).toHaveLength(1);
    // The opponent batting first is the same side under both names.
    const upT = pm('DP World Lions', 'Six Gun Grill Titans', ['Six Gun Grill Titans', 160]);
    expect(sameProGame(upT, pm('Titans', 'Lions', ['Titans', 163]), 'Lions')).toBe(true);
    // Club words are dropped: "Titans Cricket Club" is "Titans", "Kestrels CC" is "Kestrels",
    // and "Highveld Hawks" is "Hawks CC" when the Hawks are the opponent.
    for (const [a, b] of [
      ['Titans Cricket Club', 'Titans'],
      ['Kestrels', 'Kestrels CC'],
      ['Coastal Kestrels', 'Kestrels CC'],
      ['Highveld Hawks', 'Hawks CC'],
    ])
      expect(
        sameProGame(pm('Lions', a, ['Lions', 150]), pm('Lions', b, ['Lions', 150]), 'Lions'),
        `${a} / ${b}`,
      ).toBe(true);
    // A marker still makes another side: "Titans A" is not the Titans, nor the Warriors A.
    for (const [a, b] of [
      ['Titans', 'Titans A'],
      ['Titans A', 'Warriors A'],
      ['Titans', 'Titans U19'],
      ['Titans', 'Warriors'],
    ])
      expect(
        sameProGame(pm('Lions', a, ['Lions', 150]), pm('Lions', b, ['Lions', 150]), 'Lions'),
        `${a} / ${b}`,
      ).toBe(false);
    expect(
      sameProGame(pm('Lions A', 'Titans A', null), pm('Dolphins A', 'Warriors A', null), 'Lions'),
    ).toBe(false);
    // The first innings still decides: beyond six runs, or the other side batting first, splits.
    expect(sameProGame(up, pm('Lions', 'Titans', ['Lions', 167]), 'Lions')).toBe(false);
    expect(sameProGame(up, pm('Lions', 'Titans', ['Titans', 160]), 'Lions')).toBe(false);
    // As the franchise side, "Hawks CC" is never the franchise.
    expect(
      sameProGame(
        pm('Highveld Hawks', 'Kestrels', ['Highveld Hawks', 150]),
        pm('Hawks CC', 'Kestrels', ['Hawks CC', 150]),
        'Hawks',
      ),
    ).toBe(false);
  });

  it('needs the same first innings: batting side, and the total within six runs', () => {
    const up = pm('Lions', 'Titans', ['Lions', 160]);
    expect(sameProGame(up, pm('Lions', 'Titans', ['Lions', 166]))).toBe(true);
    expect(sameProGame(up, pm('Lions', 'Titans', ['Lions', 120]))).toBe(false);
    expect(sameProGame(up, pm('Lions', 'Titans', ['Titans', 160]))).toBe(false);
    // A side without innings can't disagree.
    expect(sameProGame(up, pm('Lions', 'Titans', null))).toBe(true);
  });

  it('a double-header day: the synced women’s game with balls leaves the men’s upload alone', () => {
    const { pro } = synced(
      'Lions',
      named('Lions', 'Titans', {
        seriesName: 'Women’s T20 2026',
        leagueName: 'Provincial T20',
        division: 'Division 1',
      }),
    );
    expect(pro).toHaveLength(1);
    expect(pro[0].detail).toBe('balls');
    const men = pm('Lions', 'Titans', ['Lions', 34], { id: 'upload-men', date: pro[0].date });
    const out = mergeProMatches([men], pro);
    expect(out.map((m) => [m.id, m.gender]).sort()).toEqual([
      [pro[0].id, 'women'],
      ['upload-men', 'men'],
    ]);
  });
});

describe('short team names', () => {
  it('a name made only of club words stays as it was', () => {
    expect(shortTeam('Cricket Club')).toBe('Cricket Club');
    expect(shortTeam('CC')).toBe('CC');
    expect(shortTeam('Clares Cricket Club')).toBe('Clares');
  });
});
