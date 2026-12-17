/**
 * The client's shared lists (watch list, shortlist, pro tracking): what one operator changes,
 * another sees once their lists are read again; a change the server refuses (or loses to another
 * operator's) is undone and says so; nothing changes while the lists haven't loaded; and changes
 * to one entry reach the server in order. Invented names throughout.
 */
import { describe, it, expect } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { renderWithProviders } from '../test-utils';
import { ScoutingDataProvider, scoutingKeys, useDetectedNames } from './data';
import { useTracked } from './results-scouting';
import { ScoutListsNotice } from './scout-lists';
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
      <button
        type="button"
        disabled={!!watch.blocked}
        title={watch.blocked ?? undefined}
        onClick={() => watch.toggle(ANN)}
      >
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
  /** The button, once the lists have loaded and it can be used. */
  const ready = async (name: string) => {
    const b = await scope.findByRole('button', { name });
    await waitFor(() => expect(b).toBeEnabled());
    return b;
  };
  return { ...r, scope, items, refetch, ready };
}

describe('shared lists', () => {
  it('two operators: a change by one shows for the other once the lists are read again', async () => {
    const lists = listStore();
    const user = userEvent.setup();
    const a = renderProbe({ lists });
    const b = renderProbe({ lists });
    await b.ready('Watch Ann');
    await user.click(await a.ready('Watch Ann'));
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
    await user.click(await p.ready('Watch Ann'));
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

  it('says when the shared lists can’t be loaded, and allows no change until they are', async () => {
    const lists: ListStore = { entries: [], failLoad: 'lists unavailable' };
    const loaders = fakeLoaders({ lists });
    const user = userEvent.setup();
    const p = renderProbe({ lists }, loaders);
    const alert = await p.scope.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Shared lists (watch list, shortlist, tracking) couldn’t be loaded: lists unavailable',
    );
    // A change now would replace the whole list with one entry: the button is off, and says why.
    const watch = p.scope.getByRole('button', { name: 'Watch Ann' });
    expect(watch).toBeDisabled();
    expect(watch).toHaveAttribute('title', expect.stringMatching(/couldn’t be loaded/));
    expect(loaders.calls.filter((c) => c.startsWith('list:'))).toEqual([]);
    // Retry, once the server answers again: the lists load and can be changed.
    delete lists.failLoad;
    lists.entries.push({
      list: 'watchlist',
      key: 'Bo Owl|OWL',
      at: '2026-12-01T00:00:00Z',
      by: 'other@example.test',
    });
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await user.click(await p.ready('Watch Ann'));
    await waitFor(() =>
      expect(lists.entries.map((e) => e.key)).toEqual(['Bo Owl|OWL', 'Ann Owl|OWL']),
    );
    expect(p.items('Watch list')).toEqual(['Bo Owl|OWL', 'Ann Owl|OWL']);
  });

  it('sends changes to one entry in order: add then remove ends removed', async () => {
    const lists = listStore();
    const loaders = fakeLoaders({ lists });
    const order: string[] = [];
    let releaseAdd!: () => void;
    const addHeld = new Promise<void>((res) => (releaseAdd = res));
    const slow: ScoutingLoaders = {
      ...loaders,
      async changeList(list, change) {
        order.push(`start:${change.op}`);
        if (change.op === 'add') await addHeld;
        const r = await loaders.changeList(list, change);
        order.push(`end:${change.op}`);
        return r;
      },
    };
    const user = userEvent.setup();
    const p = renderProbe({ lists }, slow);
    await user.click(await p.ready('Watch Ann'));
    await user.click(p.scope.getByRole('button', { name: 'Unwatch Ann' }));
    expect(p.items('Watch list')).toEqual([]);
    // The remove waits for the add to be answered.
    expect(order).toEqual(['start:add']);
    await act(async () => releaseAdd());
    await waitFor(() =>
      expect(order).toEqual(['start:add', 'end:add', 'start:remove', 'end:remove']),
    );
    expect(lists.entries).toEqual([]);
    // The add's answer never puts Ann back on show while her removal is pending, and the lists
    // are read again once both have settled.
    await waitFor(() => expect(loaders.calls.filter((c) => c === 'lists').length).toBe(2));
    expect(p.items('Watch list')).toEqual([]);
  });

  it('undoes a change that lost to another operator’s, and reads the lists again', async () => {
    const lists = listStore();
    const loaders = fakeLoaders({ lists });
    const racing: ScoutingLoaders = {
      ...loaders,
      async changeList(list, change) {
        // Another operator's change landed first.
        lists.entries.push({
          list: 'watchlist',
          key: 'Cy Owl|OWL',
          at: '2026-12-15T09:00:00Z',
          by: 'other@example.test',
        });
        loaders.calls.push(`list:${list}:${change.op}:${change.key}`);
        throw Object.assign(new Error('The list changed while saving'), {
          status: 409,
          code: 'list_conflict',
        });
      },
    };
    const user = userEvent.setup();
    const p = renderProbe({ lists }, racing);
    await user.click(await p.ready('Watch Ann'));
    expect(await p.scope.findByRole('alert')).toHaveTextContent(
      'Couldn’t save “Ann Owl” to the shared watch list — another operator changed it at the same time. The change was undone; try again.',
    );
    await waitFor(() => expect(p.items('Watch list')).toEqual(['Cy Owl|OWL']));
  });
});

describe('shared lists: rollback and refresh', () => {
  it('add then remove, both refused: ends at what the server holds, not the add’s optimistic entry', async () => {
    const lists = listStore();
    const loaders = fakeLoaders({ lists });
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    const refusing: ScoutingLoaders = {
      ...loaders,
      async changeList(list, change) {
        loaders.calls.push(`list:${list}:${change.op}:${change.key}`);
        if (change.op === 'add') await held;
        throw new Error('the server is unavailable');
      },
    };
    const user = userEvent.setup();
    const p = renderProbe({ lists }, refusing);
    await user.click(await p.ready('Watch Ann'));
    await user.click(p.scope.getByRole('button', { name: 'Unwatch Ann' }));
    // The reload after both settle fails too, so what's on show is the rollback itself.
    lists.failLoad = 'lists unavailable';
    await act(async () => release());
    await waitFor(() =>
      expect(loaders.calls.filter((c) => c.startsWith('list:'))).toEqual([
        'list:watchlist:add:Ann Owl|OWL',
        'list:watchlist:remove:Ann Owl|OWL',
      ]),
    );
    await waitFor(() => expect(loaders.calls.filter((c) => c === 'lists')).toHaveLength(2));
    expect(p.items('Watch list')).toEqual([]);
    expect(lists.entries).toEqual([]);
    // The refused remove leaves Ann off the list, as the server holds it: nothing was undone on
    // screen, so the message mustn't say so.
    const alert = p.scope.getByRole('alert');
    expect(alert).toHaveTextContent(
      'Couldn’t remove “Ann Owl” from the shared watch list — the server is unavailable. The list shows what was last saved.',
    );
    expect(alert.textContent).not.toMatch(/undone/);
  });

  it('an earlier change that fails while a later one is on show isn’t called undone', async () => {
    const lists = listStore();
    const loaders = fakeLoaders({ lists });
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    const addFails: ScoutingLoaders = {
      ...loaders,
      async changeList(list, change) {
        if (change.op === 'add') {
          await held;
          throw new Error('the server is unavailable');
        }
        return loaders.changeList(list, change);
      },
    };
    const user = userEvent.setup();
    const p = renderProbe({ lists }, addFails);
    await user.click(await p.ready('Watch Ann'));
    await user.click(p.scope.getByRole('button', { name: 'Unwatch Ann' }));
    await act(async () => release());
    const alert = await p.scope.findByRole('alert');
    expect(alert).toHaveTextContent(
      'A change to “Ann Owl” couldn’t be saved — the lists will reload.',
    );
    expect(alert.textContent).not.toMatch(/undone/);
    await waitFor(() => expect(loaders.calls.filter((c) => c === 'lists')).toHaveLength(2));
    expect(p.items('Watch list')).toEqual([]);
  });

  it('a failed background refresh keeps the lists usable, with a note and Retry', async () => {
    const lists = listStore([
      { list: 'watchlist', key: 'Bo Owl|OWL', at: '2026-12-01T00:00:00Z', by: 'o@example.test' },
    ]);
    const loaders = fakeLoaders({ lists });
    const user = userEvent.setup();
    const p = renderProbe({ lists }, loaders);
    await p.ready('Watch Ann');
    lists.failLoad = 'lists unavailable';
    await p.refetch();
    const note = await p.scope.findByText(/Couldn’t refresh the shared lists/);
    expect(note).toHaveTextContent('lists unavailable');
    // Still loaded, still changeable.
    expect(p.items('Watch list')).toEqual(['Bo Owl|OWL']);
    expect(p.scope.getByRole('button', { name: 'Watch Ann' })).toBeEnabled();
    expect(p.scope.queryByText(/can’t be changed/)).toBeNull();
    delete lists.failLoad;
    await user.click(within(note.closest('div')!).getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(p.scope.queryByText(/Couldn’t refresh the shared lists/)).toBeNull(),
    );
    await user.click(p.scope.getByRole('button', { name: 'Watch Ann' }));
    await waitFor(() =>
      expect(lists.entries.map((e) => e.key)).toEqual(['Bo Owl|OWL', 'Ann Owl|OWL']),
    );
  });

  it('a failed first load still blocks changes', async () => {
    const lists: ListStore = { entries: [], failLoad: 'lists unavailable' };
    const p = renderProbe({ lists });
    await p.scope.findByRole('alert');
    expect(p.scope.getByRole('button', { name: 'Watch Ann' })).toBeDisabled();
    expect(p.scope.queryByText(/Couldn’t refresh the shared lists/)).toBeNull();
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
