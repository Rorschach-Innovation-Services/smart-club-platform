/**
 * The operator's Scouting area for one client: everything from that client's own data, the
 * client named on every area, sources and load errors on show, and an honest empty state —
 * never sample data.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderWithProviders, testQueryClient } from '../test-utils';
import { ScoutingApp } from './index';
import { ScoutingDataProvider, scoutingKeys, useScoutingData } from './data';
import { hawksPair } from './__fixtures__/pro-csv-fixtures';
import { fakeLoaders, listStore, type FakeSource } from './__fixtures__/scouting-test-kit';
import { SYNCED_BALL_CARD, SYNCED_BALL_FIXTURE } from './__fixtures__/synced-ball-card';
import type { ScoutFileWithUrl, SourceFixture, SourceScorecardInnings } from './source-types';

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
    expect(
      await screen.findByRole('heading', { name: 'No scorecards or uploads for Test Club yet' }),
    ).toBeTruthy();
    // Each area's tab says it has nothing (a muted 0), so nobody has to guess where data is.
    const areas = within(screen.getByRole('tablist', { name: 'Scouting area' }));
    for (const area of ['Player scouting', 'Schools', 'Professional team', 'Pathways'])
      expect(
        areas.getByRole('tab', { name: area }).querySelector('.sc-tab-count.zero'),
      ).toHaveTextContent('0');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add data' }));
    expect(open).toHaveBeenCalledTimes(1);
    const text = document.body.textContent ?? '';
    for (const invented of ['Highveld', 'Hawks', 'Kestrel', 'Riverside', 'sample', 'Sample'])
      expect(text).not.toContain(invented);
    // What feeds the Professional team: uploads, and the franchise's synced scorecards.
    expect(text).toContain('synced scorecards of the client');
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
        within(screen.getByRole('region', { name: 'Data sources' })).getByText('Test Club'),
      ).toBeTruthy();
    }
  });
});

describe('a client’s synced scorecards', () => {
  it('says whose data it is and where it came from, on every area', async () => {
    renderApp(DERIVED);
    const bar = await screen.findByRole('region', { name: 'Data sources' });
    await within(bar).findByText(/2 synced scorecards \(Oct 2026–Nov 2026, scorecard detail\)/);
    expect(bar.textContent).toMatch(/Owls Union/);
    expect(bar.textContent).toMatch(/0 uploaded files/);
    expect(bar.textContent).toMatch(/loaded \d\d:\d\d/);
    const user = userEvent.setup();
    for (const area of ['Schools', 'Professional team', 'Pathways']) {
      await user.click(screen.getByRole('tab', { name: area }));
      expect(screen.getByRole('region', { name: 'Data sources' }).textContent).toMatch(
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
    renderApp(DERIVED, '?event=platform-s1&match=fx-s1-f1');
    expect(
      await screen.findByText(/Run progression, runs per over and phases: n\/a — scorecard only/),
    ).toBeTruthy();
    expect(screen.queryByRole('img', { name: 'Runs per over' })).toBeNull();
  });

  it('shows the overs allotted as n/a, and no phases, when the fixture doesn’t record them', async () => {
    const perOver: [number, number, number][] = Array.from({ length: 20 }, (_, k) => [k + 1, 7, 0]);
    const withOvers = (i: SourceScorecardInnings) => ({ ...i, perOver });
    const source: FakeSource = {
      ...DERIVED,
      fixtures: [{ ...fixture('f1', '2026-10-04'), maxOvers: null }],
      scorecards: [
        {
          ...DERIVED.scorecards![0],
          innings: DERIVED.scorecards![0].innings.map(withOvers),
        },
      ],
    };
    renderApp(source, '?event=platform-s1&match=fx-s1-f1');
    expect(await screen.findAllByText('20.0 overs (allotment n/a)')).toHaveLength(2);
    // The over-by-over record is there, but phases are cut from the allotment: not guessed.
    expect(
      screen.getByText('n/a — the overs allotted aren’t recorded for this match'),
    ).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: 'Phase' })).toBeNull();
    expect(screen.queryByText(/Powerplay first 30%/)).toBeNull();
  });

  it('lists a match with no recorded allotment as n/a overs', async () => {
    renderApp(
      { ...DERIVED, fixtures: [{ ...fixture('f1', '2026-10-04'), maxOvers: null }] },
      '?event=platform-s1',
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: 'Matches' }));
    const row = screen.getAllByRole('row')[1];
    expect(within(row).getByText('n/a')).toBeTruthy();
  });

  it('opens the first competition, with a note, when the link names one the data hasn’t', async () => {
    renderApp(DERIVED, '?event=platform-gone');
    expect(
      await screen.findByText(
        'The competition in this link isn’t in Owls Union’s data — showing Sunday League 2026 instead.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/No synced scorecards or WebSports uploads/)).toBeNull();
    expect((screen.getByLabelText('Competition') as HTMLSelectElement).value).toBe('platform-s1');
  });

  it('says a synced card with no innings has none — not that it had no fixture', async () => {
    renderApp({
      ...DERIVED,
      scorecards: [
        ...DERIVED.scorecards!,
        { seriesId: 's1', fixtureId: 'f3', fetchedAt: '2026-12-01T00:00:00Z', innings: [] },
      ],
      fixtures: [...DERIVED.fixtures!, fixture('f3', '2026-12-20')],
    });
    const bar = await screen.findByRole('region', { name: 'Data sources' });
    await within(bar).findByText('1 synced scorecard had no innings recorded and is left out.');
    // Its date isn't in the range.
    expect(bar.textContent).toMatch(/2 synced scorecards \(Oct 2026–Nov 2026/);
    expect(bar.textContent).not.toMatch(/no fixture to place/);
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

  it('saves the watch list to the client’s shared lists, not the browser', async () => {
    const lists = listStore();
    const loaders = renderApp({ ...DERIVED, lists }, '?event=platform-s1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: 'Player register' }));
    const watch = screen.getAllByRole('button', { name: /watch/i })[0];
    // Usable once the shared lists have loaded.
    await waitFor(() => expect(watch).toBeEnabled());
    await user.click(watch);
    await waitFor(() => expect(lists.entries).toHaveLength(1));
    expect(lists.entries[0]).toMatchObject({ list: 'watchlist', key: expect.stringMatching(/\|/) });
    expect(loaders.calls.filter((c) => c.startsWith('list:'))).toHaveLength(1);
    expect(Object.keys(localStorage)).toEqual([]);
  });
});

describe('uploaded files’ download URLs (presigned for 300 s)', () => {
  /**
   * The manifest was listed six minutes ago (the data page kept it in the cache) and the
   * dashboards open now: the file's text isn't cached, and the URL that manifest carried has
   * expired. The download must use a URL from a fresh listing, not the stale one.
   */
  it('lists the files again rather than use a URL older than its expiry', async () => {
    const pair = hawksPair();
    const file = (url: string): ScoutFileWithUrl => ({
      fileId: 'f1',
      kind: 'pro',
      name: pair.scorecard.name,
      bytes: pair.scorecard.text.length,
      sha256: 'sha-1',
      summary: { matches: 1 },
      uploadedAt: '2026-12-01T10:00:00Z',
      uploadedBy: 'operator@example.test',
      url,
    });
    const loaders = fakeLoaders({});
    const listFiles = vi.fn(async () => ({ files: [file('https://uploads.test/f1?sig=fresh')] }));
    const fetchFileText = vi.fn(async (url: string) => {
      if (!url.endsWith('sig=fresh')) throw new Error('download failed (403)');
      return pair.scorecard.text;
    });
    const client = testQueryClient();
    client.setQueryData(
      scoutingKeys.files('testclub'),
      { files: [file('https://uploads.test/f1?sig=old')] },
      { updatedAt: Date.now() - 6 * 60_000 },
    );
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/platform/tenants/testclub/scouting?view=pro']}>
          <ScoutingApp slug="testclub" loaders={{ ...loaders, listFiles, fetchFileText }} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const bar = await screen.findByRole('region', { name: 'Data sources' });
    await within(bar).findByText(/1 uploaded file/);
    expect(bar.textContent).not.toMatch(/couldn’t be downloaded/);
    expect(fetchFileText.mock.calls.map(([u]) => u)).toEqual(['https://uploads.test/f1?sig=fresh']);
    expect(listFiles).toHaveBeenCalled();
  });

  it('uses the listed URL while the listing is recent', async () => {
    const pair = hawksPair();
    const loaders = fakeLoaders({ files: [{ kind: 'pro', ...pair.scorecard }] });
    renderWithProviders(
      <MemoryRouter initialEntries={['/platform/tenants/testclub/scouting?view=pro']}>
        <ScoutingApp slug="testclub" loaders={loaders} />
      </MemoryRouter>,
    );
    const bar = await screen.findByRole('region', { name: 'Data sources' });
    await within(bar).findByText(/1 uploaded file/);
    expect(loaders.calls.filter((c) => c === 'files')).toHaveLength(1);
    expect(loaders.calls).toContain('file:mem://0');
  });
});

describe('a files refetch with fresh URLs but the same files', () => {
  it('keeps the same events array (nothing parsed again)', async () => {
    const pair = hawksPair();
    const loaders = fakeLoaders({ files: [{ kind: 'pro', ...pair.scorecard }] });
    let n = 0;
    const listFiles = async () => {
      const { files } = await loaders.listFiles();
      n++;
      return { files: files.map((f) => ({ ...f, url: `${f.url}?sig=${n}` })) };
    };
    const fetchFileText = (url: string) => loaders.fetchFileText(url.split('?')[0]);
    const seen: { events: unknown; proMatches: unknown }[] = [];
    function Events() {
      const d = useScoutingData();
      if (!d.loading) seen.push({ events: d.events, proMatches: d.proMatches });
      return <p data-testid="events">{d.loading ? 'loading' : d.proMatches.length}</p>;
    }
    const r = renderWithProviders(
      <MemoryRouter>
        <ScoutingDataProvider slug="testclub" loaders={{ ...loaders, listFiles, fetchFileText }}>
          <Events />
        </ScoutingDataProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('events').textContent).not.toBe('loading'));
    expect(Number(screen.getByTestId('events').textContent)).toBeGreaterThan(0);
    const first = seen[seen.length - 1];
    const renders = seen.length;
    await act(() => r.client.refetchQueries({ queryKey: scoutingKeys.files('testclub') }));
    await waitFor(() => expect(n).toBe(2));
    await waitFor(() => expect(seen.length).toBeGreaterThan(renders));
    // The parse didn't run again (its matches are the same objects), and the events array
    // consumers memoise on is the same reference.
    expect(seen[seen.length - 1].proMatches).toBe(first.proMatches);
    expect(seen[seen.length - 1].events).toBe(first.events);
  });
});

describe('a franchise client’s synced scorecards', () => {
  it('counts a synced franchise game on Professional team, and once across the stages', async () => {
    renderApp({
      client: { slug: 'clares-pro', name: 'Clares Pro' },
      fixtures: [SYNCED_BALL_FIXTURE],
      scorecards: [SYNCED_BALL_CARD],
      settings: { franchise: 'Clares' },
    });
    const areas = within(await screen.findByRole('tablist', { name: 'Scouting area' }));
    const count = (area: string) =>
      areas.getByRole('tab', { name: area }).querySelector('.sc-tab-count')?.textContent;
    await waitFor(() => expect(count('Professional team')).toBe('1'));
    expect(count('Player scouting')).toBe('1');
    // Pathways: the scorecard (Player scouting) and the fixture's result (the pyramid), as
    // before; the professional team's copy of the same game is not counted again.
    expect(count('Pathways')).toBe('2');
  });
});
