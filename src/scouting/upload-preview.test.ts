/**
 * The data page's preview of a franchise Scorecard CSV: a scorecard that may be incomplete is
 * flagged (and can still be uploaded); a short game that genuinely finished is not. Invented
 * teams and players.
 */
import { describe, it, expect } from 'vitest';
import { bat, card } from './__fixtures__/pro-csv-fixtures';
import { classify } from './upload-preview';

const NO_KEYWORDS = { highSchool: [], premier: [] };

/** An innings with `wkts` batters out and two not out. */
const innings = (team: string, label: string, total: number, wkts: number, overs: string) => ({
  bat: team,
  label,
  total,
  extras: ['0w, 0nb, 0b, 0lb, 0p', 0] as [string, number],
  batting: bat([
    ...Array.from(
      { length: wkts },
      (_, i) =>
        [`${team} Out${i + 1}`, '(b) Bowler One', 5, 6, 0, 0, 3] as [
          string,
          string,
          number,
          number,
          number,
          number,
          number,
        ],
    ),
    [`${team} Stay1`, 'not out', 20, 15, 1, 0, 5],
    [`${team} Stay2`, 'not out', 10, 9, 1, 0, 3],
  ]),
  bowling: `"Bowler One","${overs}","0","${total}","${wkts}","7.0","10","0","0"`,
  overs,
  fow: '',
});

const preview = (inns: ReturnType<typeof innings>[]) =>
  classify(
    'Scorecard CSV (Highveld Hawks vs Coastal Kestrels).csv',
    card({ date: '2025-10-12', home: 'Highveld Hawks', away: 'Coastal Kestrels', innings: inns }),
    NO_KEYWORDS,
  );

const warningsOf = (r: ReturnType<typeof classify>) => {
  if (r.ok === false) throw new Error(`refused: ${r.reason}`);
  return r.warnings ?? [];
};

describe('a scorecard that may be incomplete', () => {
  it('warns (and still lets it upload) when the first innings stops short with wickets in hand', () => {
    const r = preview([innings('Highveld Hawks', '1st innings', 85, 3, '11')]);
    expect(r.ok).toBe(true);
    expect(warningsOf(r)).toEqual([
      expect.stringMatching(
        /^This scorecard may be incomplete: the first innings \(Hawks\) stops at 85\/3 in 11 of 20 overs/,
      ),
    ]);
  });

  it('warns when the chase stops short of the target with wickets and overs in hand', () => {
    const r = preview([
      innings('Highveld Hawks', '1st innings', 160, 6, '20'),
      innings('Coastal Kestrels', '2nd innings', 70, 2, '9'),
    ]);
    expect(warningsOf(r)).toEqual([
      expect.stringMatching(/the chase \(Kestrels\) stops at 70\/2 in 9 of 20 overs, short of 161/),
    ]);
  });

  it('says nothing about a short game that genuinely finished', () => {
    // The chase got there early.
    expect(
      warningsOf(
        preview([
          innings('Highveld Hawks', '1st innings', 160, 6, '20'),
          innings('Coastal Kestrels', '2nd innings', 161, 4, '18.2'),
        ]),
      ),
    ).toEqual([]);
    // Bowled out early, then chased down quickly.
    expect(
      warningsOf(
        preview([
          innings('Highveld Hawks', '1st innings', 98, 10, '14.3'),
          innings('Coastal Kestrels', '2nd innings', 99, 2, '10'),
        ]),
      ),
    ).toEqual([]);
    // The chase was bowled out short of the target.
    expect(
      warningsOf(
        preview([
          innings('Highveld Hawks', '1st innings', 160, 6, '20'),
          innings('Coastal Kestrels', '2nd innings', 120, 10, '17.4'),
        ]),
      ),
    ).toEqual([]);
    // The chase used all its overs.
    expect(
      warningsOf(
        preview([
          innings('Highveld Hawks', '1st innings', 160, 6, '20'),
          innings('Coastal Kestrels', '2nd innings', 140, 7, '20'),
        ]),
      ),
    ).toEqual([]);
  });
});
