/**
 * Test fixtures: invented teams and players written in the exports' exact layouts (the
 * "Scorecard CSV" and the "Ball by Ball" CSV), for the scorecard reader and the importer.
 */

export const bat = (rows: [string, string, number, number, number, number, number][]) =>
  rows
    .map(
      ([n, how, r, b, f4, f6, dots]) =>
        `"${n}","${how}","${r}","${b}","${f4}","${f6}","${(b ? (r / b) * 100 : 0).toFixed(1)}","${dots}"`,
    )
    .join('\n');

export function card(opts: {
  date: string;
  home: string;
  away: string;
  innings: {
    bat: string;
    label: string;
    total: number;
    extras: [string, number];
    batting: string;
    bowling: string;
    overs: string;
    fow: string;
  }[];
}) {
  const parts = [
    `"MATCH INFO","Date:","${opts.date}"`,
    `"${opts.home}"`,
    `"vs"`,
    `"${opts.away}"`,
    '',
  ];
  for (const i of opts.innings) {
    const fld = i.bat.toLowerCase() === opts.home.toLowerCase() ? opts.away : opts.home;
    parts.push(
      `"${i.bat}","${i.label}"`,
      `"BATTING STATS",""`,
      `"Batter","How Out","R","B","4s","6s","SR","Dots"`,
      i.batting,
      `"TOTAL","","${i.total}","0","0","0","","0"`,
      `"Extras","${i.extras[0]}","${i.extras[1]}"`,
      '',
      `"${fld}",""`,
      `"BOWLING STATS",""`,
      `"Bowler","O","M","R","W","ECON","Dots","WD","NB"`,
      i.bowling,
      `"Total:","${i.overs}","0","0","0","0","0","0","0"`,
      '',
      '',
      `"FALL OF WICKETS"`,
      `"Batter","Score","Over"`,
      i.fow,
      '',
      '',
    );
  }
  return parts.join('\n');
}

/** One delivery: [innings, over.ball (0-based over), outcome, batter, bowler, commentary?]. */
export type Ball = [number, string, string, string, string, string?];

/** A "Ball by Ball" export: header row, then one quoted row per delivery. */
export function ballByBall(opts: {
  id: string;
  competition: string;
  date: string;
  teams: [string, string];
  balls: Ball[];
}) {
  const head =
    'match_id,competition,date,innings_no,innings,batting_team,over_ball,outcome,runs,extra_type,wicket,bowler,batter,commentary';
  const rows = opts.balls.map(([inn, ob, outcome, batter, bowler, comm]) => {
    const runs = /^(\d+)/.exec(outcome)?.[1] ?? '0';
    const wicket = /W/.test(outcome) ? '1' : '0';
    const cells = [
      opts.id,
      opts.competition,
      opts.date,
      String(inn),
      inn === 1 ? '1st' : '2nd',
      opts.teams[inn % 2 === 1 ? 0 : 1],
      ob,
      outcome,
      runs,
      '',
      wicket,
      bowler,
      batter,
      comm ?? `${runs} run`,
    ];
    return cells.map((c) => `"${c}"`).join(',');
  });
  return [head, ...rows].join('\n');
}

/**
 * One invented two-over game as a matching pair of exports — the franchise "Scorecard CSV" and
 * its "Ball by Ball" CSV (the same game match-import.test.ts reads) — for the data page's DOM
 * test and the operator-scouting e2e. Hawks 20/2, Kestrels 11/1, 12 Oct 2025. `more` adds the
 * same card on two later Sundays: a professional squad needs three matches to be detected.
 */
export function hawksPair() {
  const balls: Ball[] = [
    [1, '0.1', '1', 'Ann Hawk (WK)', 'Ben Kestrel'],
    [1, '0.2', '4', 'Bea Hawk', 'Ben Kestrel'],
    [1, '0.3', '●', 'Bea Hawk', 'Ben Kestrel'],
    [1, '0.4', '1wd', 'Bea Hawk', 'Ben Kestrel'],
    [1, '0.4', 'W', 'Bea Hawk', 'Ben Kestrel', 'OUT! Caught, Cal Kestrel (C) (4 - 3b, 1x4, 0x6)'],
    [1, '0.5', 'nb+2', 'Cara Hawk', 'Ben Kestrel'],
    [1, '0.5', '1lb', 'Cara Hawk', 'Ben Kestrel'],
    [1, '0.6', '●', 'Ann Hawk (WK)', 'Ben Kestrel'],
    [1, '1.1', '6', 'Ann Hawk (WK)', 'Cal Kestrel (C)'],
    [1, '1.2', '1', 'Ann Hawk (WK)', 'Cal Kestrel (C)'],
    [1, '1.3', 'W', 'Cara Hawk', 'Cal Kestrel (C)', 'OUT! Run Out, Ben Kestrel'],
    [1, '1.4', '2', 'Cara Hawk', 'Cal Kestrel (C)'],
    [1, '1.5', '1', 'Cara Hawk', 'Cal Kestrel (C)'],
    [1, '1.6', '●', 'Dee Hawk', 'Cal Kestrel (C)'],
    [2, '0.1', '4', 'Ben Kestrel', 'Ann Hawk (WK)'],
    [2, '0.2', '6', 'Ben Kestrel', 'Ann Hawk (WK)'],
    [2, '0.3', 'W', 'Ben Kestrel', 'Ann Hawk (WK)', 'OUT! Bowled (10 - 3b, 1x4, 1x6)'],
    [2, '0.4', '1', 'Cal Kestrel (C)', 'Ann Hawk (WK)'],
  ];
  const scorecardOn = (date: string) =>
    card({
      date,
      home: 'Highveld Hawks',
      away: 'Coastal Kestrels',
      innings: [
        {
          bat: 'Highveld Hawks',
          label: '1st innings',
          total: 20,
          extras: ['1w, 1nb, 0b, 1lb, 0p', 3],
          batting: bat([
            ['Ann Hawk', '(run out) Ben Kestrel', 8, 4, 0, 1, 1],
            ['Bea Hawk', '(c) Cal Kestrel, (b) Ben Kestrel', 4, 3, 1, 0, 2],
            ['Cara Hawk', 'not out', 5, 5, 0, 0, 2],
            ['Dee Hawk', 'not out', 0, 1, 0, 0, 1],
          ]),
          bowling: `"Ben Kestrel","1","0","9","1","9.0","2","1","1"\n"Cal Kestrel","1","0","10","0","10.0","1","0","0"`,
          overs: '2',
          fow: `"Bea Hawk","6/1","0.4"\n"Ann Hawk","17/2","1.3"`,
        },
        {
          bat: 'Coastal Kestrels',
          label: '2nd innings',
          total: 11,
          extras: ['0w, 0nb, 0b, 0lb, 0p', 0],
          batting: bat([
            ['Ben Kestrel', '(b) Ann Hawk', 10, 3, 1, 1, 1],
            ['Cal Kestrel', 'not out', 1, 1, 0, 0, 0],
          ]),
          bowling: `"Ann Hawk","0.4","0","11","1","16.5","1","0","0"`,
          overs: '0.4',
          fow: `"Ben Kestrel","10/1","0.3"`,
        },
      ],
    });
  const named = (date: string) => ({
    name: `Scorecard CSV (Highveld Hawks vs Coastal Kestrels) ${date}.csv`,
    text: scorecardOn(date),
  });
  return {
    scorecard: named('2025-10-12'),
    more: [named('2025-10-19'), named('2025-10-26')],
    ballByBall: {
      name: 'Ball by Ball (Highveld Hawks vs Coastal Kestrels) 12 Oct 2025.csv',
      text: ballByBall({
        id: '900/1',
        competition: 'Invented Pro20 2025/26',
        date: '12 Oct 2025',
        teams: ['Highveld Hawks', 'Coastal Kestrels'],
        balls,
      }),
    },
  };
}
