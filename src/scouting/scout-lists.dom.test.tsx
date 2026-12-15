/**
 * The client's shared lists (watch list, shortlist, pro tracking): what one operator changes,
 * another sees once their lists are read again; a change the server refuses is undone and says
 * so; and what an older build kept in this browser is moved (or discarded) only when the
 * operator asks. Invented names throughout.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { renderWithProviders } from '../test-utils';
import { ScoutingDataProvider, scoutingKeys, useDetectedNames } from './data';
import { useTracked } from './results-scouting';
import { ScoutListsNotice, legacyKey } from './scout-lists';
import { useWatchlist } from './scouting-player';
import { hawksPair } from './__fixtures__/pro-csv-fixtures';
import {
  TEST_CLIENT,
  fakeLoaders,
  listStore,
  type FakeSource,
  type ListStore,
} from './__fixtures__/scouting-test-kit';
import type { ScoutingLoaders } from './data';

const ANN = { name: 'Ann Owl', hub: 'OWL' };

/** The watch list and the schools shortlist as plain buttons, plus the notice. */
function Probe() {
  const watch = useWatchlist();
  const tracked = useTracked();
  return (
    <div>
      <ScoutListsNotice />
      <ul aria-label="Watch list">
        {watch.keys.map((k) => (
          <li key={k}>{k}</li>
        ))}
      </ul>
      <ul aria-label="Shortlist">
        {tracked.keys.map((k) => (
          <li key={k}>{k}</li>
        ))}
      </ul>
      <button type="button" onClick={() => watch.toggle(ANN)}>
        {watch.has(ANN) ? 'Unwatch Ann' : 'Watch Ann'}
      </button>
    </div>
  );
}

function renderProbe(source: FakeSource, loaders: ScoutingLoaders = fakeLoaders(source)) {
  const r = renderWithProviders(
    <MemoryRouter>
      <ScoutingDataProvider slug={TEST_CLIENT.slug} loaders={loaders}>
        <Probe />
      </ScoutingDataProvider>
    </MemoryRouter>,
  );
  const scope = within(r.container);
  const items = (label: string) =>
    scope.getByRole('list', { name: label }).querySelectorAll('li').length === 0
      ? []
      : [...scope.getByRole('list', { name: label }).querySelectorAll('li')].map(
          (li) => li.textContent,
        );
  const refetch = () =>
    act(() => r.client.refetchQueries({ queryKey: scoutingKeys.lists(TEST_CLIENT.slug) }));
  return { ...r, scope, items, refetch };
}

beforeEach(() => localStorage.clear());

describe('shared lists', () => {
  it('two operators: a change by one shows for the other once the lists are read again', async () => {
    const lists = listStore();
    const user = userEvent.setup();
    const a = renderProbe({ lists });
    const b = renderProbe({ lists });
    await user.click(await a.scope.findByRole('button', { name: 'Watch Ann' }));
    // Shown at once for the operator who changed it, and stored for everyone.
    expect(a.items('Watch list')).toEqual(['Ann Owl|OWL']);
    await waitFor(() => expect(lists.entries.map((e) => e.key)).toEqual(['Ann Owl|OWL']));
    // The other operator sees it once their lists are read again.
    expect(b.items('Watch list')).toEqual([]);
    await b.refetch();
    await waitFor(() => expect(b.items('Watch list')).toEqual(['Ann Owl|OWL']));
    // And a removal travels back the same way.
    await user.click(b.scope.getByRole('button', { name: 'Unwatch Ann' }));
    await waitFor(() => expect(lists.entries).toEqual([]));
    await a.refetch();
    await waitFor(() => expect(a.items('Watch list')).toEqual([]));
  });

  it('undoes a change the server refuses, and says so', async () => {
    const lists = listStore();
    const loaders = fakeLoaders({ lists });
    let refuse!: () => void;
    const gate = new Promise<void>((res) => (refuse = res));
    const slow: ScoutingLoaders = {
      ...loaders,
      async changeList() {
        await gate;
        throw new Error('the server is unavailable');
      },
    };
    const user = userEvent.setup();
    const p = renderProbe({ lists }, slow);
    await user.click(await p.scope.findByRole('button', { name: 'Watch Ann' }));
    // Optimistic: on the list while the server answers.
    expect(p.items('Watch list')).toEqual(['Ann Owl|OWL']);
    await act(async () => refuse());
    await waitFor(() => expect(p.items('Watch list')).toEqual([]));
    const alert = await p.scope.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Couldn’t save “Ann Owl” to the shared watch list — the server is unavailable. The change was undone; try again.',
    );
    expect(lists.entries).toEqual([]);
    await user.click(within(alert).getByRole('button', { name: 'Dismiss' }));
    expect(p.scope.queryByRole('alert')).toBeNull();
  });

  it('says when the shared lists can’t be loaded', async () => {
    const lists: ListStore = { entries: [], failLoad: 'lists unavailable' };
    const p = renderProbe({ lists });
    expect(await p.scope.findByRole('alert')).toHaveTextContent(
      'Shared lists (watch list, shortlist, tracking) couldn’t be loaded: lists unavailable',
    );
  });
});

describe('moving this browser’s old lists', () => {
  const slug = TEST_CLIENT.slug;
  const seed = () => {
    localStorage.setItem(
      legacyKey(slug, 'watchlist'),
      JSON.stringify(['Ann Owl|OWL', 'Bo Owl|OWL']),
    );
    localStorage.setItem(legacyKey(slug, 'shortlist'), JSON.stringify(['school:hilltop']));
    localStorage.setItem(
      legacyKey(slug, 'tracking'),
      JSON.stringify({ 'Cal Kestrel|POOL': { status: 'called-up', at: '2026-11-01T00:00:00Z' } }),
    );
  };

  it('offers, and moves only when asked; entries already shared are left alone', async () => {
    seed();
    // Another operator already watches Ann.
    const lists = listStore([
      {
        list: 'watchlist',
        key: 'Ann Owl|OWL',
        at: '2026-12-01T00:00:00Z',
        by: 'other@example.test',
      },
    ]);
    const loaders = fakeLoaders({ lists });
    const user = userEvent.setup();
    const p = renderProbe({ lists }, loaders);
    const offer = await p.scope.findByRole('region', { name: 'Saved entries from this browser' });
    expect(offer).toHaveTextContent('4 saved entries from this browser');
    // Nothing is uploaded until the operator asks.
    expect(loaders.calls.filter((c) => c.startsWith('list:'))).toEqual([]);
    await user.click(
      within(offer).getByRole('button', { name: "Move to Test Club's shared lists" }),
    );
    await waitFor(() =>
      expect(p.scope.queryByRole('region', { name: 'Saved entries from this browser' })).toBeNull(),
    );
    expect(loaders.calls.filter((c) => c.startsWith('list:'))).toEqual([
      'list:watchlist:add:Bo Owl|OWL',
      'list:shortlist:add:school:hilltop',
      'list:tracking:add:Cal Kestrel|POOL',
    ]);
    expect(lists.entries.map((e) => [e.list, e.key, e.status, e.by])).toEqual([
      ['watchlist', 'Ann Owl|OWL', undefined, 'other@example.test'],
      ['watchlist', 'Bo Owl|OWL', undefined, 'operator@example.test'],
      ['shortlist', 'school:hilltop', undefined, 'operator@example.test'],
      ['tracking', 'Cal Kestrel|POOL', 'called-up', 'operator@example.test'],
    ]);
    expect(p.items('Watch list')).toEqual(['Ann Owl|OWL', 'Bo Owl|OWL']);
    expect(p.items('Shortlist')).toEqual(['school:hilltop']);
    expect(localStorage.length).toBe(0);
  });

  it('keeps what didn’t move, and says why', async () => {
    seed();
    const lists: ListStore = { entries: [], failChanges: 'the server is unavailable' };
    const user = userEvent.setup();
    const p = renderProbe({ lists });
    const offer = await p.scope.findByRole('region', { name: 'Saved entries from this browser' });
    await user.click(within(offer).getByRole('button', { name: /^Move to/ }));
    expect(await p.scope.findByRole('alert')).toHaveTextContent('the server is unavailable');
    expect(
      p.scope.getByRole('region', { name: 'Saved entries from this browser' }),
    ).toHaveTextContent('4 saved entries');
    expect(JSON.parse(localStorage.getItem(legacyKey(slug, 'watchlist'))!)).toEqual([
      'Ann Owl|OWL',
      'Bo Owl|OWL',
    ]);
  });

  it('discards them without uploading anything', async () => {
    seed();
    const lists = listStore();
    const loaders = fakeLoaders({ lists });
    const user = userEvent.setup();
    const p = renderProbe({ lists }, loaders);
    const offer = await p.scope.findByRole('region', { name: 'Saved entries from this browser' });
    await user.click(within(offer).getByRole('button', { name: 'Discard' }));
    expect(p.scope.queryByRole('region', { name: 'Saved entries from this browser' })).toBeNull();
    expect(localStorage.length).toBe(0);
    expect(lists.entries).toEqual([]);
    expect(loaders.calls.filter((c) => c.startsWith('list:'))).toEqual([]);
  });

  it('offers nothing when this browser kept nothing for the client', async () => {
    localStorage.setItem(legacyKey('another', 'watchlist'), JSON.stringify(['Ann Owl|OWL']));
    const p = renderProbe({ lists: listStore() });
    await p.scope.findByRole('button', { name: 'Watch Ann' });
    await waitFor(() => expect(p.client.getQueryData(scoutingKeys.lists(slug))).toBeTruthy());
    expect(screen.queryByRole('region', { name: 'Saved entries from this browser' })).toBeNull();
  });
});

describe('names found in the client’s data', () => {
  function Names() {
    const d = useDetectedNames();
    return <pre data-testid="names">{JSON.stringify(d)}</pre>;
  }

  it('lists pro teams, competitions and divisions, and clubs — sorted and once each', async () => {
    const pair = hawksPair();
    const results = [
      'Site,Competition,Division,Match Type,Date,Team 1,Team 1 Score,Team 1 Overs,Team 2,Team 2 Score,Team 2 Overs,Result,Venue,Status,Match ID',
      'Club,Invented Premier League,Division A,League,2026-10-04,Owls CC,150/6,20/20,Foxes CC,120/9,20/20,Owls CC won by 30 runs,Oval,Completed,u1',
      'Club,invented premier league,Division B,League,2026-10-11,Owls CC,150/6,20/20,Hills CC,151/3,19/20,Hills CC won by 7 wickets,Oval,Completed,u2',
    ].join('\n');
    const source: FakeSource = {
      clubs: [
        { id: 'c2', name: 'Zebra Cricket Club' },
        { id: 'c1', name: 'Owls Cricket Club' },
      ],
      fixtures: [
        {
          seriesId: 's1',
          seriesName: 'Sunday League 2026',
          leagueName: 'Invented Premier League',
          division: 'Division A',
          fixtureId: 'f1',
          date: '2026-10-04',
          homeName: 'Owls CC 1st XI',
          awayName: 'Foxes CC 1st XI',
          result: null,
        },
      ],
      files: [
        { kind: 'pro', ...pair.scorecard },
        { kind: 'results', name: 'results.csv', text: results },
      ],
    };
    renderWithProviders(
      <MemoryRouter>
        <ScoutingDataProvider slug={TEST_CLIENT.slug} loaders={fakeLoaders(source)}>
          <Names />
        </ScoutingDataProvider>
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId('names').textContent!).proTeams).toHaveLength(2),
    );
    expect(JSON.parse(screen.getByTestId('names').textContent!)).toEqual({
      proTeams: ['Coastal Kestrels', 'Highveld Hawks'],
      // Neither export format carries a union column.
      unions: [],
      competitions: ['Division A', 'Division B', 'Invented Premier League', 'Sunday League 2026'],
      clubs: ['Owls Cricket Club', 'Zebra Cricket Club'],
    });
  });
});
