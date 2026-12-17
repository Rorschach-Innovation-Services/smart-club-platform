import ExcelJS from 'exceljs';

/**
 * A small CSA (cricketpvcms) scorecard workbook in the format
 * packages/api/scripts/import-csa-scorecards.ts reads, the same sheets and columns as the
 * fixture in packages/api/test/import-csa-scorecards.test.ts, built from plain data so an e2e
 * spec can describe just the matches it needs.
 */
export interface CsaInnings {
  team: string;
  opponent: string;
  runs: number;
  wickets: number;
  overs: string;
  target?: number;
  /** [name, runs, balls, how out]. */
  batting: Array<[string, number, number, string]>;
  /** [name, overs, runs, wickets]. */
  bowling: Array<[string, string, number, number]>;
}

export interface CsaMatch {
  matchId: string;
  date: string;
  venue: string;
  home: string;
  away: string;
  /** As CSA writes it: "Crusaders 1st XI Won By 5 Wickets". */
  result: string;
  innings: CsaInnings[];
  competition?: string;
}

export const CSA_PREMIER_MEN = 'KZNCU T20 Premier Men 2026';

export async function writeCsaWorkbook(path: string, matches: CsaMatch[]): Promise<string> {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Scorecards').addRow(['ignored']);
  const sheet = (name: string, header: string[], rows: unknown[][]) => {
    const ws = wb.addWorksheet(name);
    ws.addRow(header);
    for (const r of rows) ws.addRow(r);
  };
  const comp = (m: CsaMatch) => m.competition ?? CSA_PREMIER_MEN;
  const link = (m: CsaMatch) => `https://cricketpvcms.co.za/tournaments/completed/613/${m.matchId}`;

  sheet(
    'Matches',
    [
      'Competition',
      'Season',
      'Format',
      'Match ID',
      'Date',
      'Venue',
      'Home',
      'Away',
      'Toss',
      'Result',
      '1st innings',
      '2nd innings',
      'Link',
    ],
    matches.map((m) => [
      comp(m),
      '2026-27',
      't-20',
      m.matchId,
      m.date,
      m.venue,
      m.home,
      m.away,
      `${m.home} chose to bat`,
      m.result,
      'a',
      'b',
      link(m),
    ]),
  );
  sheet(
    'Innings',
    [
      'Competition',
      'Match ID',
      'Date',
      'Innings',
      'Batting team',
      'Bowling team',
      'Total',
      'Runs',
      'Wickets',
      'Overs',
      'Extras',
      'Byes',
      'Leg byes',
      'Wides',
      'No balls',
      'Penalty',
      'Run rate',
      'Target',
      'Fall of wickets',
    ],
    matches.flatMap((m) =>
      m.innings.map((i, n) => [
        comp(m),
        m.matchId,
        m.date,
        n + 1,
        i.team,
        i.opponent,
        i.wickets >= 10 ? `${i.runs}` : `${i.runs}/${i.wickets}`,
        i.runs,
        i.wickets,
        i.overs,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        i.target ?? null,
        null,
      ]),
    ),
  );
  sheet(
    'Batting',
    [
      'Competition',
      'Match ID',
      'Date',
      'Innings',
      'Team',
      'Pos',
      'Batter',
      'Player ID',
      'How out',
      'R',
      'B',
      '4s',
      '6s',
      'SR',
      'Dots',
    ],
    matches.flatMap((m) =>
      m.innings.flatMap((i, n) =>
        i.batting.map(([name, r, b, how], pos) => [
          comp(m),
          m.matchId,
          m.date,
          n + 1,
          i.team,
          pos + 1,
          name,
          `${m.matchId}-${n}-${pos}`,
          how,
          r,
          b,
          0,
          0,
          b ? Math.round((r / b) * 1000) / 10 : 0,
          0,
        ]),
      ),
    ),
  );
  sheet(
    'Bowling',
    [
      'Competition',
      'Match ID',
      'Date',
      'Innings',
      'Team',
      'Bowler',
      'Player ID',
      'O',
      'M',
      'R',
      'W',
      'Econ',
      'Dots',
      'Wd',
      'Nb',
    ],
    matches.flatMap((m) =>
      m.innings.flatMap((i, n) =>
        i.bowling.map(([name, o, r, w], k) => [
          comp(m),
          m.matchId,
          m.date,
          n + 1,
          i.opponent,
          name,
          `${m.matchId}-${n}-b${k}`,
          o,
          0,
          r,
          w,
          0,
          0,
          0,
          0,
        ]),
      ),
    ),
  );
  wb.addWorksheet('About').addRow(['Matches', matches.length]);
  await wb.xlsx.writeFile(path);
  return path;
}
