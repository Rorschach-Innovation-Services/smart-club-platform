/**
 * The operator's Scouting area for one client: everything from that client's own data, the
 * client named on every area, sources and load errors on show, and an honest empty state —
 * never sample data.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { renderWithProviders } from '../test-utils';
import { ScoutingApp } from './index';
import { fakeLoaders, type FakeSource } from './__fixtures__/scouting-test-kit';
import type { SourceFixture, SourceScorecardInnings } from './source-types';

const renderApp = (source: FakeSource, query = '', onOpenData?: () => void) => {
  const loaders = fakeLoaders(source);
  const slug = source.client?.slug ?? 'testclub';
  renderWithProviders(
    <MemoryRouter initialEntries={[`/platform/tenants/${slug}/scouting${query}`]}>
      <ScoutingApp slug={slug} loaders={loaders} onOpenData={onOpenData} />
    </MemoryRouter>,
  );
  return loaders;
};

const fixture = (id: string, date: string): SourceFixture => ({
  seriesId: 's1',
  seriesName: 'Sunday League 2026',
  fixtureId: id,
  date,
  homeClubId: 'c1',
  awayClubId: 'c9',
  homeName: 'Owls CC 1st XI',
  awayName: 'Foxes CC 1st XI',
  maxOvers: 20,
  result: {
    homeScore: '150/6',
    awayScore: '120/9',
    summary: 'Owls CC 1st XI won by 30 runs',
    winner: 'home',
    method: null,
    noResult: false,
  },
});
const inns = (team: string, total: number, a: string, b: string): SourceScorecardInnings => ({
  battingTeamName: team,
  totalRuns: total,
  wickets: 6,
  overs: '20.0',
  extras: { byes: 0, legByes: 0, wides: 3, noBalls: 0, penalties: 0, total: 3 },
  batters: [
    {
      order: 1,
      name: a,
      runs: 60,
      ballsFaced: 40,
      fours: 6,
      sixes: 1,
      strikeRate: 150,
      howOut: 'b ' + b,
    },
  ],
  bowlers: [
    {
      order: 1,
      name: b,
      overs: '4.0',
      maidens: 0,
      runsConceded: 20,
      wickets: 2,
      economy: 5,
      wides: 1,
      noBalls: 0,
    },
  ],
  fallOfWickets: [{ wicket: 1, runs: 60, overs: '9.1', batterName: a }],
});
const DERIVED: FakeSource = {
  client: { slug: 'owls', name: 'Owls Union' },
  clubs: [{ id: 'c1', name: 'Owls Cricket Club' }],
  fixtures: [fixture('f1', '2026-10-04'), fixture('f2', '2026-11-08')],
  scorecards: [
    {
      seriesId: 's1',
      fixtureId: 'f1',
      fetchedAt: '2026-10-05T00:00:00Z',
      innings: [inns('Owls', 150, 'Ann Owl', 'Dan Fox'), inns('Foxes', 120, 'Eve Fox', 'Bea Owl')],
    },
    {
      seriesId: 's1',
      fixtureId: 'f2',
      fetchedAt: '2026-11-09T00:00:00Z',
      innings: [inns('Owls', 150, 'Ann Owl', 'Dan Fox'), inns('Foxes', 120, 'Eve Fox', 'Bea Owl')],
    },
  ],
};

beforeEach(() => localStorage.clear());

describe('a client with no data yet', () => {
  it('names the client, offers to add data, and shows nothing invented', async () => {
    const open = vi.fn();
    const loaders = renderApp({}, '', open);
    expect(await screen.findByText('No scorecards or uploads for Test Club yet.')).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add data' }));
    expect(open).toHaveBeenCalledTimes(1);
    const text = document.body.textContent ?? '';
    for (const invented of ['Highveld', 'Hawks', 'Kestrel', 'Riverside', 'sample', 'Sample'])
      expect(text).not.toContain(invented);
    expect(loaders.calls).toEqual(
      expect.arrayContaining(['source:client:', 'source:scorecards:', 'files', 'settings']),
    );
  });

  it('shows the empty state on every area, each naming the client', async () => {
    renderApp({});
    await screen.findByText(/No scorecards or uploads for Test Club yet/);
    const user = userEvent.setup();
    for (const area of ['Schools', 'Professional team', 'Pathways', 'Player scouting']) {
      await user.click(screen.getByRole('tab', { name: area }));
      expect(screen.getByText(/No scorecards or uploads for Test Club yet/)).toBeTruthy();
      expect(
        within(screen.getByRole('status', { name: 'Data sources' })).getByText('Test Club'),
      ).toBeTruthy();
    }
  });
});

describe('a client’s synced scorecards', () => {
  it('says whose data it is and where it came from, on every area', async () => {
    renderApp(DERIVED);
    const bar = await screen.findByRole('status', { name: 'Data sources' });
    await within(bar).findByText(/2 synced scorecards \(Oct 2026–Nov 2026, scorecard detail\)/);
    expect(bar.textContent).toMatch(/Owls Union/);
    expect(bar.textContent).toMatch(/0 uploaded files/);
    expect(bar.textContent).toMatch(/loaded \d\d:\d\d/);
    const user = userEvent.setup();
    for (const area of ['Schools', 'Professional team', 'Pathways']) {
      await user.click(screen.getByRole('tab', { name: area }));
      expect(screen.getByRole('status', { name: 'Data sources' }).textContent).toMatch(
        /^Owls Union/,
      );
    }
  });

  it('offers the series as a competition, loading every page of every part', async () => {
    const loaders = renderApp({ ...DERIVED, pageSize: 1 });
    const select = (await screen.findByLabelText('Competition')) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Sunday League 2026']);
    expect(loaders.calls).toEqual(
      expect.arrayContaining(['source:fixtures:', 'source:fixtures:1', 'source:scorecards:1']),
    );
    // Dot balls aren't on a scorecard: shown as unknown, never 0%.
    expect(screen.getByText(/dot balls n\/a — scorecard only/)).toBeTruthy();
    expect(screen.queryByText(/0% dot balls/)).toBeNull();
  });

  it('opens a scorecard-only match without inventing its overs', async () => {
    renderApp(DERIVED, '?event=platform-s1&match=fx-f1');
    expect(
      await screen.findByText(/Run progression, runs per over and phases: n\/a — scorecard only/),
    ).toBeTruthy();
    expect(screen.queryByRole('img', { name: 'Runs per over' })).toBeNull();
  });

  it('lists what didn’t load, so partial data never reads as complete', async () => {
    renderApp({ ...DERIVED, fail: ['scorecards'] });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Incomplete/);
    expect(alert.textContent).toMatch(
      /Synced scorecards couldn’t be loaded: scorecards unavailable/,
    );
  });

  it('says so when the client has no franchise set', async () => {
    renderApp(DERIVED, '?view=pro');
    expect(
      await screen.findByText(/No professional-team scorecards for Owls Union yet/),
    ).toBeTruthy();
  });

  it('says what needs player-journey records and a scouting report', async () => {
    renderApp(DERIVED, '?view=pathways&pw=players');
    expect(
      await screen.findByText(
        /Players: needs player-journey records — not yet supported for Owls Union/,
      ),
    ).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: 'Route to professional' }));
    expect(screen.getByText(/Route to professional: needs player-journey records/)).toBeTruthy();
  });

  it('keeps each client’s watch list to itself', async () => {
    renderApp(DERIVED, '?event=platform-s1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: 'Player register' }));
    const watch = screen.getAllByRole('button', { name: /watch/i })[0];
    await user.click(watch);
    const keys = Object.keys(localStorage);
    expect(keys).toEqual(['smartclub.owls.scouting.watchlist.v1']);
  });
});
