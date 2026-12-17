/**
 * One rule for who a side is (team-identity.ts), read the same way by the squads, the page
 * notes, the synced franchise games and the merge of uploaded and synced copies of a game.
 *
 * The franchise is its phrase as whole words: sponsor or region words may come before it; only
 * gender words or "Cricket" may come after. A sides, academies, age groups and clubs are not the
 * franchise. Any other side is its whole name (gender and trailing club words aside), never one
 * word of it.
 */
import { describe, it, expect } from 'vitest';
import {
  eventsFromPlatform,
  mergeProMatches,
  proMatchFromSynced,
  sameProGame,
} from './from-platform';
import { SYNCED_BALL_CARD, SYNCED_BALL_FIXTURE } from './__fixtures__/synced-ball-card';
import type { ProMatch } from './pro-scorecards';
import { detectSquads, isUs, opponentOf } from './pro-team';
import { ageOf } from './pathways';
import { focusOf, isOurFranchise } from './scouting-focus';
import {
  candidatePhrase,
  genderOfTeamOrCompetition,
  isFranchiseSide,
  opponentIdentity,
  shortTeam,
  sideIdentity,
} from './team-identity';
import type { ScoutInnings } from './scouting-matches';
import type { SourceClient, SourceFixture } from './source-types';

const inns = (bat: string, total: number) =>
  ({ bat, total, wkts: 3, overs: '20.0' }) as ScoutInnings;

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

/** `n` games between two sides on consecutive days. */
const games = (home: string, aways: string[], gender: ProMatch['gender'] = 'men') =>
  aways.map((a, k) =>
    pm(home, a, null, { date: `2026-01-${String(k + 10).padStart(2, '0')}`, gender }),
  );

describe('the franchise: its phrase, sponsor or region words before, gender words after', () => {
  it.each([
    ['Hollywoodbets Dolphins', 'Dolphins'],
    ['DP World Lions', 'Lions'],
    ['D.P. World Lions', 'Lions'],
    ['Vitamin D Lions', 'Lions'],
    ['Momentum Proteas', 'Proteas'],
    ['Six Gun Grill Titans', 'Titans'],
    ['North West Dragons', 'Dragons'],
    ['Imperial Lions', 'Lions'],
    ['Central Gauteng Lions', 'Lions'],
    ['Titans Cricket', 'Titans'],
    ['Lions Women', 'Lions'],
    ['Lions Womens', 'Lions'],
    ["Lions Women's", 'Lions'],
    ['Lions Women’s', 'Lions'],
    ['Lions (W)', 'Lions'],
    ['Central Gauteng Lions Women', 'Lions'],
    ['WSB Western Province', 'Western Province'],
  ])('%s is the %s', (name, phrase) => {
    expect(isFranchiseSide(name, phrase)).toBe(true);
  });

  it.each([
    ['Lions Cubs', 'Lions'],
    ['Lions U-19', 'Lions'],
    ['Lions U/19', 'Lions'],
    ['Lions U 23', 'Lions'],
    ['Lions Under-19', 'Lions'],
    ['U19 Lions', 'Lions'],
    ['Lions 2', 'Lions'],
    ['Lions II', 'Lions'],
    ['Lions A', 'Lions'],
    ['Lions Academy', 'Lions'],
    ['Lions Emerging', 'Lions'],
    ['Lions Veterans', 'Lions'],
    ['Lions Masters', 'Lions'],
    ['Lions Invitation', 'Lions'],
    ['Lions Invitational XI', 'Lions'],
    ['Lions Girls', 'Lions'],
    ['Boland Landbou', 'Boland'],
    ['Northerns Goodwood', 'Northerns'],
    ['Western Province Preparatory', 'Western Province'],
    ['Western Province Cricket Club', 'Western Province'],
    ['Hawks CC', 'Hawks'],
    ['Lionsgate', 'Lions'],
  ])('%s is not the %s', (name, phrase) => {
    expect(isFranchiseSide(name, phrase)).toBe(false);
  });

  it('reads age markers however they are written', () => {
    expect(ageOf('Lions U-19')).toBe('U19');
    expect(ageOf('Lions U/15')).toBe('U15');
    expect(ageOf('Under-13 Cup')).toBe('U13');
    expect(ageOf('U 17 Week')).toBe('U17');
  });

  it('the page notes and the squads agree: A and age-group sides are not the client’s', () => {
    const lions = focusOf('lions', 'Lions', { franchise: 'Lions', unions: [] });
    expect(isOurFranchise(lions, 'DP World Lions')).toBe(true);
    expect(isOurFranchise(lions, 'Lions A')).toBe(false);
    expect(isOurFranchise(lions, 'Lions U-19')).toBe(false);
    expect(isOurFranchise(lions, 'Lions Academy')).toBe(false);
  });
});

describe('squads are never made of marker words', () => {
  it('A sides alone make no squad', () => {
    const ms = [
      ...games('Lions A', ['Titans A', 'Dolphins A', 'Warriors A', 'Knights A']),
      ...games('Titans A', ['Dolphins A', 'Warriors A']),
    ];
    expect(detectSquads(ms)).toEqual([]);
  });

  it('academies alone make no squad', () => {
    expect(
      detectSquads(
        games('Lions Academy', ['Titans Academy', 'Dolphins Academy', 'Knights Academy']),
      ),
    ).toEqual([]);
  });

  it('age groups written with a hyphen or slash make no squad', () => {
    expect(
      detectSquads(games('Lions U-19', ['Titans U/19', 'Dolphins U-19', 'Knights U 19'])),
    ).toEqual([]);
  });

  it('with a franchise set, the squad is the franchise, one per gender, whatever its share', () => {
    const ms = [
      ...games('DP World Lions', ['Titans', 'Dolphins', 'Knights']),
      ...games('Lions A', ['Titans A', 'Dolphins A', 'Warriors A']),
      ...games('Titans', ['Knights', 'Warriors', 'Dolphins', 'Boland', 'Rocks', 'Tuskers']),
      ...games('Lions Women', ['Titans Women', 'Dolphins Women', 'Knights Women'], 'women'),
    ];
    const squads = detectSquads(ms, 'Lions');
    expect(squads.map((s) => [s.id, s.name, s.matches.length])).toEqual([
      ['lions-men', 'DP World Lions', 3],
      ['lions-women', 'Lions Women', 3],
    ]);
  });

  it('a provincial squad is not its neighbour', () => {
    const [wp] = detectSquads(
      games('WSB Western Province', ['Boland', 'Eastern Province', 'Titans', 'Lions']),
    );
    expect(wp.name).toBe('WSB Western Province');
    expect(isUs(wp, 'Eastern Province')).toBe(false);
    expect(isUs(wp, 'Western Province')).toBe(true);
    const vsEp = wp.matches.find((m) => m.away === 'Eastern Province')!;
    expect(opponentOf(wp, vsEp)).toBe('Eastern Province');
  });

  it('an A-side opponent keeps its whole name', () => {
    expect(shortTeam('Lions A')).toBe('Lions A');
    expect(shortTeam('Titans U19')).toBe('Titans U19');
    expect(shortTeam('DP World Lions')).toBe('Lions');
    const [hawks] = detectSquads(games('Highveld Hawks', ['Lions A', 'Titans A', 'Knights']));
    expect(hawks.matches.map((m) => opponentOf(hawks, m))).toEqual([
      'Lions A',
      'Titans A',
      'Knights',
    ]);
  });
});

describe('who a side is, across sources', () => {
  it('the franchise by its phrase; anyone else by the whole name, club words aside', () => {
    expect(sideIdentity('DP World Lions Women', 'Lions')).toBe(
      sideIdentity('Lions Women’s', 'Lions'),
    );
    expect(sideIdentity('Titans', 'Lions')).toBe(sideIdentity('Titans Cricket Club', 'Lions'));
    expect(sideIdentity('Kestrels')).toBe(sideIdentity('Kestrels CC'));
    expect(sideIdentity('Lions A')).not.toBe(sideIdentity('Titans A'));
    expect(sideIdentity('Lions A')).not.toBe('a');
    expect(sideIdentity('Titans A', 'Lions')).not.toBe('a');
  });

  it('two A-side games on one day are two games', () => {
    const a = pm('Lions A', 'Titans A', ['Lions A', 150]);
    const b = pm('Dolphins A', 'Warriors A', ['Dolphins A', 150], { id: 'b' });
    expect(sameProGame(a, b)).toBe(false);
    expect(sameProGame(a, b, 'Lions')).toBe(false);
    expect(mergeProMatches([a], [{ ...b, synced: true }], 'Lions')).toHaveLength(2);
  });

  it('a sponsor-named women’s upload and its synced copy are one game', () => {
    const up = pm('DP World Lions Women', 'Titans Women', ['DP World Lions Women', 120], {
      gender: 'women',
    });
    const s = pm('Titans Women', 'Lions Women’s', ['Lions Women’s', 118], {
      id: 's',
      gender: 'women',
      synced: true,
    });
    expect(sameProGame(up, s, 'Lions')).toBe(true);
    expect(mergeProMatches([up], [s], 'Lions')).toHaveLength(1);
  });

  it('an opponent written with its club words is the same opponent', () => {
    const up = pm('Lions', 'Titans', ['Lions', 160]);
    const s = pm('Lions', 'Titans Cricket Club', ['Lions', 160], { id: 's', synced: true });
    expect(sameProGame(up, s, 'Lions')).toBe(true);
    expect(mergeProMatches([up], [s], 'Lions')).toHaveLength(1);
  });
});

describe('one gender rule for uploaded and synced games', () => {
  it('team names decide first, then a competition that says women and not men', () => {
    expect(genderOfTeamOrCompetition(['Lions Women', 'Titans'])).toBe('women');
    expect(genderOfTeamOrCompetition(['Lions (W)', 'Titans (W)'])).toBe('women');
    expect(genderOfTeamOrCompetition(['Lions Girls U19', 'Titans'])).toBe('women');
    expect(genderOfTeamOrCompetition(['Lions', 'Titans'], ['Women’s T20'])).toBe('women');
    expect(genderOfTeamOrCompetition(['Lions', 'Titans'], ['Men & Women Premier League'])).toBe(
      'men',
    );
    expect(genderOfTeamOrCompetition(['Lions', 'Titans'], ['Mixed Ladies Cup'])).toBe('men');
    expect(genderOfTeamOrCompetition(['Fernhill Old Boys', 'Titans'])).toBe('men');
  });

  it('a synced game in a men-and-women league is not a women’s game', () => {
    const client: SourceClient = { slug: 'union', name: 'Union' };
    const f: SourceFixture = {
      ...SYNCED_BALL_FIXTURE,
      seriesName: 'Men & Women Premier League',
      leagueName: 'Men & Women Premier League',
      division: 'Division 1',
    };
    const d = eventsFromPlatform({
      client,
      clubs: [],
      fixtures: [f],
      scorecards: [SYNCED_BALL_CARD],
    });
    expect(proMatchFromSynced(d.matches[0]).gender).toBe('men');
  });
});

describe('men’s words: a franchise’s men’s side is the franchise', () => {
  it.each([
    ['Lions Men', 'Lions'],
    ['DP World Lions Men', 'Lions'],
    ["Lions Men's", 'Lions'],
    ['Lions Men’s', 'Lions'],
    ['Lions Mens', 'Lions'],
    ['Lions Male', 'Lions'],
    ['Proteas Men', 'Proteas'],
  ])('%s is the %s', (name, phrase) => {
    expect(isFranchiseSide(name, phrase)).toBe(true);
  });

  it('a men’s side is known by its own word, never by "men"', () => {
    expect(candidatePhrase('Lions Men')).toBe('Lions');
    expect(candidatePhrase("Titans Men's")).toBe('Titans');
    expect(shortTeam('Lions Men')).toBe('Lions');
    expect(shortTeam('Titans Men')).toBe('Titans');
    expect(opponentIdentity('Lions Men')).toBe('lions');
    expect(opponentIdentity('Titans Men')).toBe('titans');
    expect(sideIdentity('Titans Men')).toBe('titans');
    expect(sideIdentity('Titans Men', 'Lions')).toBe(sideIdentity('Titans', 'Lions'));
  });

  it('an upload and its synced copy named with "Men" are one game', () => {
    const up = pm('Lions', 'Titans', ['Lions', 160]);
    const s = pm('Lions Men', 'Titans Men', ['Lions Men', 158], { id: 's', synced: true });
    expect(sameProGame(up, s, 'Lions')).toBe(true);
    expect(mergeProMatches([up], [s], 'Lions')).toHaveLength(1);
  });

  it('two different men’s games on one day stay two games, with or without innings', () => {
    const a = pm('Lions Men', 'Titans Men', ['Lions Men', 160]);
    const b = pm('Lions Men', 'Dolphins Men', ['Lions Men', 160], { id: 'b', synced: true });
    expect(sameProGame(a, b, 'Lions')).toBe(false);
    const bare = pm('Lions Men', 'Dolphins Men', null, { id: 'c', synced: true });
    expect(sameProGame(a, bare, 'Lions')).toBe(false);
    expect(mergeProMatches([a], [bare], 'Lions')).toHaveLength(2);
  });

  it('a copy without innings merges only on the opponent’s exact identity, never a loose one', () => {
    const up = pm('Lions', 'Titans', ['Lions', 160]);
    expect(sameProGame(up, pm('DP World Lions', 'Titans CC', null, { id: 's' }), 'Lions')).toBe(
      true,
    );
    expect(sameProGame(up, pm('Lions', 'Six Gun Grill Titans', null, { id: 's' }), 'Lions')).toBe(
      false,
    );
    const storm = pm('Lions', 'Western Storm', ['Lions', 160]);
    expect(sameProGame(storm, pm('Lions', 'Eastern Storm', null, { id: 's' }), 'Lions')).toBe(
      false,
    );
  });

  it('settings suggest the franchise, not "Men"; unconfigured squads are never "men-men"', () => {
    expect(candidatePhrase('Lions Men')).not.toBe('Men');
    const squads = detectSquads(games('Lions Men', ['Titans Men', 'Dolphins Men', 'Knights Men']));
    expect(squads.map((s) => s.id)).not.toContain('men-men');
    expect(squads[0].id).toBe('lions-men');
  });
});

describe('club words and a trailing W, read the same everywhere', () => {
  it('an opponent with or without its club words is one opponent (M-1)', () => {
    expect(opponentIdentity('Old Edwardians')).toBe(opponentIdentity('Old Edwardians CC'));
    const up = pm('Lions', 'Old Edwardians', ['Lions', 160]);
    const s = pm('DP World Lions', 'Old Edwardians CC', ['DP World Lions', 160], {
      id: 's',
      synced: true,
    });
    expect(sameProGame(up, s, 'Lions')).toBe(true);
    // Without a franchise, every side by its whole name: club words still aside.
    const plain = pm('Lions', 'Old Edwardians CC', ['Lions', 160], { id: 's', synced: true });
    expect(sameProGame(up, plain)).toBe(true);
  });

  it('a trailing "W" or "(W)" is a women’s side for the gender rule too (M-4)', () => {
    expect(genderOfTeamOrCompetition(['Lions W', 'Titans W'])).toBe('women');
    expect(genderOfTeamOrCompetition(['Lions (W)', 'Titans'])).toBe('women');
    expect(genderOfTeamOrCompetition(['West Wanderers', 'Titans'])).toBe('men');
    expect(genderOfTeamOrCompetition(['Lions Men', 'Titans Men'], ['Women’s T20'])).toBe('men');
  });

  it.each(['Lions W.', 'Lions-W', 'Titans W CC'])(
    '"%s" is a women’s side to the gender rule as to who the side is',
    (name) => {
      expect(genderOfTeamOrCompetition([name, 'Knights'])).toBe('women');
      expect(sideIdentity(name)).toBe(name.startsWith('Lions') ? 'lions' : 'titans');
    },
  );

  it('"Titans W CC" is the Titans however it is read', () => {
    expect(sideIdentity('Titans W CC')).toBe('titans');
    expect(opponentIdentity('Titans W CC')).toBe('titans');
    expect(shortTeam('Titans W CC')).toBe('Titans');
  });

  it('a boys’ side is men’s, as a girls’ side is women’s, whatever the competition', () => {
    expect(genderOfTeamOrCompetition(['Lions Boys U19', 'Titans'], ['Women’s T20'])).toBe('men');
    expect(genderOfTeamOrCompetition(['Lions Boy', 'Titans'], ['Women’s T20'])).toBe('men');
    expect(genderOfTeamOrCompetition(['Lions Girls U19', 'Titans Boys U19'])).toBe('women');
  });

  it('a club’s short name is the same with or without its club words', () => {
    expect(shortTeam('Old Edwardians CC')).toBe(shortTeam('Old Edwardians'));
    expect(shortTeam('Old Edwardians')).toBe('Edwardians');
    expect(shortTeam('Six Gun Grill Titans Cricket Club')).toBe('Titans');
    expect(shortTeam('Western Province Cricket Club')).toBe('Western Province');
    expect(shortTeam('Clares CC')).toBe('Clares');
    expect(shortTeam('Lions A CC')).toBe('Lions A');
    expect(shortTeam('Cricket Club')).toBe('Cricket Club');
  });
});
