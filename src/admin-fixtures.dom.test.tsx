/**
 * FixtureTable — the admin's schedule editor.
 *
 * Everything here was verified by hand and by nothing else until now, and three defects
 * in one week came out of exactly these paths:
 *
 *   - clearing an allocated ground left `venueId` behind, so the booking ledger kept the
 *     old venue reserved for a match that had moved and never booked the new one
 *   - "Add fixture" asked for `nextRound` dates ANCHORED AT the last fixture, compounding
 *     the two, so round 4 landed three weeks late
 *   - the picker had no way to put an allocated fixture back on its home ground at all
 *
 * The venue tests assert on what is SAVED, not on which option is selected: the precedence
 * is override → allocated → home, and every one of these bugs was a fixture displaying one
 * ground while the data said another.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AdminFixtures, AdminLeagues, FixtureTable, SCHEDULE_COLS } from './admin';
import { ApiError } from './api';
import { fixtureReviewHref } from './fixtureLink';
import { renderWithProviders } from './test-utils';
import type { Clash, Club, SeasonCalendar, SeasonRun, Series, TenantConfig } from './types';

const calendar: SeasonCalendar = {
  id: 'cal',
  label: '2026/27',
  blocks: [
    { id: 'b1', label: 'Block 1', start: '2026-09-12', end: '2026-12-12' },
    { id: 'b2', label: 'Block 2', start: '2027-01-16', end: '2027-03-27' },
  ],
  breaks: [{ label: 'Festive break', start: '2026-12-13', end: '2027-01-15' }],
  excludeDates: [],
};

const clubs = [
  {
    id: 'spartan',
    name: 'Spartan Sporting CC',
    ground: { venue: 'Spartan Park', suburb: 'Mount Edgecombe', secondaryVenue: 'Spartan Two' },
  },
  { id: 'tongaat', name: 'Tongaat CC', ground: { venue: 'Tongaat Oval', suburb: 'Tongaat' } },
  { id: 'ilembe', name: 'Ilembe CC', ground: { venue: 'KwaDukuza Stadium', suburb: 'KwaDukuza' } },
] as unknown as Club[];

const series = (over: Partial<Series> = {}): Series =>
  ({
    id: 's1',
    name: 'EMCU Division 2 · 2026/27',
    startDate: '2026-08-08',
    teams: ['spartan', 'tongaat', 'ilembe'],
    maxOvers: 50,
    seriesType: 'One-Day (40-50 overs)',
    released: false,
    approved: false,
    version: 1,
    fixtures: [
      { id: 'f1', round: 1, date: '2026-08-08', home: 'spartan', away: 'tongaat' },
      { id: 'f2', round: 2, date: '2026-08-15', home: 'ilembe', away: 'spartan' },
      { id: 'f3', round: 3, date: '2026-08-22', home: 'tongaat', away: 'ilembe' },
    ],
    ...over,
  }) as unknown as Series;

const setup = (
  s: Series = series(),
  extra: {
    onUpdateSeries?: ReturnType<typeof vi.fn>;
    onCheckClashes?: ReturnType<typeof vi.fn>;
    toast?: ReturnType<typeof vi.fn>;
    allSeasonRuns?: SeasonRun[];
  } = {},
) => {
  // Resolve by default: onSave now closes the row only once the write promise lands, so a
  // bare `vi.fn()` (returning undefined) would still close it — but tests that assert on a
  // REJECTED save pass their own rejecting mock via `extra`.
  const onUpdateSeries = extra.onUpdateSeries ?? vi.fn().mockResolvedValue(undefined);
  const onCheckClashes = extra.onCheckClashes ?? vi.fn().mockResolvedValue({ results: [] });
  const toast = extra.toast ?? vi.fn();
  const user = userEvent.setup();
  renderWithProviders(
    <FixtureTable
      series={s}
      clubs={clubs}
      allCalendars={[calendar]}
      allSeasonRuns={extra.allSeasonRuns}
      onUpdateSeries={onUpdateSeries}
      onDeleteSeries={vi.fn()}
      onDuplicateSeries={vi.fn()}
      onAskRelease={vi.fn()}
      onAskRecall={vi.fn()}
      onAskReveal={vi.fn()}
      onApprove={vi.fn()}
      onUnapprove={vi.fn()}
      onAllocateVenues={vi.fn()}
      onCheckClashes={onCheckClashes}
      toast={toast}
    />,
  );
  return { user, onUpdateSeries, onCheckClashes, toast };
};

/** Apply the updater `onUpdateSeries` was called with, and return the resulting fixtures. */
const resultingFixtures = (onUpdateSeries: ReturnType<typeof vi.fn>, from: Series) => {
  const updater = onUpdateSeries.mock.calls.at(-1)![1];
  return updater(from).fixtures as Array<Record<string, unknown>>;
};

const openEditor = async (user: ReturnType<typeof userEvent.setup>, rowText: RegExp) => {
  const row = screen.getByRole('row', { name: rowText });
  await user.click(within(row).getByTitle('Edit fixture'));
};

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/admin/fixtures');
});
// Leagues & tournaments opens on its table; `?series=` lands on one series' page (its
// fixtures, release bar and status), as a link from elsewhere does.
const openOn = (seriesId: string) =>
  window.history.replaceState(null, '', `/admin/fixtures?series=${seriesId}`);

describe('the venue picker', () => {
  const allocated = () =>
    series({
      fixtures: [
        {
          id: 'f1',
          round: 1,
          date: '2026-08-08',
          home: 'spartan',
          away: 'tongaat',
          venueId: 'v-kingsmead',
          venueName: 'Kingsmead Stadium',
          venueLat: -29.8493,
          venueLon: 31.0294,
        },
      ],
    } as Partial<Series>);

  it('opens on the allocated ground, matching what the row displays', async () => {
    const { user } = setup(allocated());
    await openEditor(user, /kingsmead/i);

    const picker = screen.getByRole('combobox', { name: 'Venue' }) as HTMLSelectElement;
    expect(picker.options[picker.selectedIndex].text).toMatch(/allocated · kingsmead/i);
  });

  it('clears EVERY denormalised field when moved back to the home ground', async () => {
    // `venueId` is the one that matters most: buildLedger counts a ground as booked from
    // it and travelPerTeam measures distance to it. A stale id keeps the old venue
    // reserved against a match that has moved, and never books the one it moved to.
    const s = allocated();
    const { user, onUpdateSeries } = setup(s);
    await openEditor(user, /kingsmead/i);

    await user.selectOptions(screen.getByRole('combobox', { name: 'Venue' }), 'primary');
    await user.click(screen.getByRole('button', { name: /save changes/i }));

    const [f] = resultingFixtures(onUpdateSeries, s);
    expect(f.venueId).toBeUndefined();
    expect(f.venueName).toBe('');
    expect(f.venueLat).toBeUndefined();
    expect(f.venueLon).toBeUndefined();
    expect(f.venueOverride).toBe('');
  });

  it('clears the allocation when moved to the club’s secondary ground', async () => {
    const s = allocated();
    const { user, onUpdateSeries } = setup(s);
    await openEditor(user, /kingsmead/i);

    await user.selectOptions(screen.getByRole('combobox', { name: 'Venue' }), 'secondary');
    await user.click(screen.getByRole('button', { name: /save changes/i }));

    const [f] = resultingFixtures(onUpdateSeries, s);
    expect(f.venueOverride).toBe('Spartan Two');
    expect(f.venueId).toBeUndefined();
    expect(f.venueName).toBe('');
  });

  it('restores the allocation when the admin changes their mind', async () => {
    // The option is built from the STORED fixture, so it keeps reading "Allocated ·
    // Kingsmead" after a detour through Primary. Selecting it has to put the ground
    // back — otherwise it offers a venue it doesn't save and the match reverts to home.
    const s = allocated();
    const { user, onUpdateSeries } = setup(s);
    await openEditor(user, /kingsmead/i);

    await user.selectOptions(screen.getByRole('combobox', { name: 'Venue' }), 'primary');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Venue' }), 'allocated');
    await user.click(screen.getByRole('button', { name: /save changes/i }));

    const [f] = resultingFixtures(onUpdateSeries, s);
    expect(f.venueName).toBe('Kingsmead Stadium');
    expect(f.venueId).toBe('v-kingsmead');
    expect(f.venueLat).toBe(-29.8493);
    expect(f.venueOverride).toBe('');
  });

  it('offers no allocated option on a fixture that was never allocated', async () => {
    const { user } = setup();
    await openEditor(user, /spartan park/i);

    expect(screen.queryByRole('option', { name: /^allocated/i })).toBeNull();
  });

  it('saves a hand-typed ground as the override', async () => {
    const s = series();
    const { user, onUpdateSeries } = setup(s);
    await openEditor(user, /spartan park/i);

    await user.selectOptions(screen.getByRole('combobox', { name: 'Venue' }), 'custom');
    await user.type(screen.getByLabelText(/custom venue/i), 'Kingsmead');
    await user.click(screen.getByRole('button', { name: /save changes/i }));

    expect(resultingFixtures(onUpdateSeries, s)[0].venueOverride).toBe('Kingsmead');
  });

  it('drops a secondary-ground pick when the home club changes', async () => {
    // The secondary is the PREVIOUS club's ground; carrying it over would host a match
    // at a ground belonging to a club that is no longer playing at home.
    const s = series();
    const { user, onUpdateSeries } = setup(s);
    await openEditor(user, /spartan park/i);

    await user.selectOptions(screen.getByRole('combobox', { name: 'Venue' }), 'secondary');
    await user.selectOptions(screen.getByLabelText(/home \(host\)/i), 'ilembe');
    await user.click(screen.getByRole('button', { name: /save changes/i }));

    const [f] = resultingFixtures(onUpdateSeries, s);
    expect(f.home).toBe('ilembe');
    expect(f.venueOverride).toBe('');
  });
});

describe('clash hints and the inline save 409 (ADR 0011 addendum)', () => {
  const clash = (over: Partial<Clash> = {}): Clash => ({
    fixtureId: 'f1',
    ground: 'Spartan Park',
    date: '2026-08-08',
    with: {
      seriesId: 'A',
      seriesName: 'Premier T20',
      fixtureId: 'x9',
      round: 3,
      home: 'Ilembe CC',
      away: 'Tongaat CC',
    },
    ...over,
  });

  it('marks the clashing option and names the conflict in a panel', async () => {
    // Released series: the first candidate is the selected "Primary" option, and the
    // mocked result gives it an introduced clash — so its label gains the marker and the
    // panel spells out the other fixture in human words.
    const c = clash();
    const onCheckClashes = vi.fn().mockResolvedValue({
      results: [
        { clashes: [c], introduced: [c] },
        { clashes: [], introduced: [] },
      ],
    });
    const { user } = setup(series({ released: true }), { onCheckClashes });
    await openEditor(user, /spartan park/i);

    await waitFor(() => expect(onCheckClashes).toHaveBeenCalled());
    await screen.findByText(/this fixture would clash/i);
    expect(
      screen.getByText(/is already booked by Premier T20 R3 · Ilembe CC v Tongaat CC/),
    ).toBeTruthy();
    const primaryOpt = screen.getByRole('option', { name: /primary/i });
    expect(primaryOpt.textContent).toMatch(/⚠ clash/);
    // A live series warns that the save will be refused.
    expect(
      screen.getByText(/this series is live — this change will be refused on save/i),
    ).toBeTruthy();
  });

  it('renders an importer-era non-strict time (\'9:00\') raw, not "null"', async () => {
    // formatTime returns null for a non-strict HH:mm; the panel must fall back to the raw
    // value rather than printing the literal "null".
    const c = clash({ time: '9:00' });
    const onCheckClashes = vi.fn().mockResolvedValue({
      results: [
        { clashes: [c], introduced: [c] },
        { clashes: [], introduced: [] },
      ],
    });
    const { user } = setup(series({ released: true }), { onCheckClashes });
    await openEditor(user, /spartan park/i);

    const panel = await screen.findByText(/is already booked by/i);
    expect(panel.textContent).toMatch(/9:00/);
    expect(panel.textContent).not.toMatch(/null/);
  });

  it('shows no panel and no marker when nothing clashes', async () => {
    const onCheckClashes = vi.fn().mockResolvedValue({
      results: [
        { clashes: [], introduced: [] },
        { clashes: [], introduced: [] },
      ],
    });
    const { user } = setup(series({ released: true }), { onCheckClashes });
    await openEditor(user, /spartan park/i);

    await waitFor(() => expect(onCheckClashes).toHaveBeenCalled());
    expect(screen.queryByText(/would clash|already clashes/i)).toBeNull();
    expect(screen.queryByText(/⚠ clash/)).toBeNull();
  });

  it('keeps the row open and shows "Change blocked" when the save is refused', async () => {
    const c = clash();
    const err = new ApiError(409, 'Change blocked — 1 venue clash', 'venue_clash', {
      clashes: [c],
    });
    const onUpdateSeries = vi.fn().mockRejectedValue(err);
    const { user } = setup(series({ released: true }), { onUpdateSeries });
    await openEditor(user, /spartan park/i);

    await user.click(screen.getByRole('button', { name: /save changes/i }));

    await screen.findByText(/change blocked — not saved/i);
    expect(
      screen.getByText(/is already booked by Premier T20 R3 · Ilembe CC v Tongaat CC/),
    ).toBeTruthy();
    // The row is still open (Save is back, not "Saving…").
    expect(screen.getByRole('button', { name: /save changes/i })).toBeTruthy();
  });

  it('closes the row when the save resolves', async () => {
    const { user } = setup(series());
    await openEditor(user, /spartan park/i);

    await user.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(screen.queryByRole('button', { name: /save changes/i })).toBeNull());
  });

  it('clears the "Change blocked" panel when the admin edits after a 409', async () => {
    // A landed save 409 names the OLD clash. Editing a booking-relevant field must dismiss
    // it (the debounce effect clears saveClashes/saveError off the mount-skip flag) so the
    // panel can't keep pointing at a conflict the new pick no longer has — the pre-check
    // then repaints from the new candidate (here: clean ⇒ nothing).
    const c = clash();
    const err = new ApiError(409, 'Change blocked — 1 venue clash', 'venue_clash', {
      clashes: [c],
    });
    const onUpdateSeries = vi.fn().mockRejectedValue(err);
    // A clean pre-check for every candidate, so re-picking shows no panel at all.
    const onCheckClashes = vi.fn().mockResolvedValue({
      results: [
        { clashes: [], introduced: [] },
        { clashes: [], introduced: [] },
        { clashes: [], introduced: [] },
      ],
    });
    const { user } = setup(series({ released: true }), { onUpdateSeries, onCheckClashes });
    await openEditor(user, /spartan park/i);

    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await screen.findByText(/change blocked — not saved/i);

    // Change the venue → the stale 409 panel goes away (and the clean pre-check shows none).
    await user.selectOptions(screen.getByRole('combobox', { name: 'Venue' }), 'secondary');
    await waitFor(() => expect(screen.queryByText(/change blocked — not saved/i)).toBeNull());
    expect(screen.queryByText(/would clash|already clashes/i)).toBeNull();
  });

  it('runs the pre-check once on mount and once per change (debounced)', async () => {
    // shouldAdvanceTime lets the fake clock tick with real time so user-event's internal
    // waits don't deadlock, while advanceTimersByTimeAsync still flushes the 300ms debounce
    // deterministically for the assertions.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const onCheckClashes = vi.fn().mockResolvedValue({ results: [] });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setup(series({ released: true }), { onCheckClashes });
      await openEditor(user, /spartan park/i);

      // Flush the mount-run debounce deterministically (no waitFor — its polling hangs
      // under fake timers; advancing the clock already resolves the pre-check promise).
      await vi.advanceTimersByTimeAsync(300);
      expect(onCheckClashes).toHaveBeenCalledTimes(1);

      // Changing the venue mode re-runs the check exactly once more.
      await user.selectOptions(screen.getByRole('combobox', { name: 'Venue' }), 'secondary');
      await vi.advanceTimersByTimeAsync(300);
      expect(onCheckClashes).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('degrades silently when the pre-check rejects — no panel, no toast', async () => {
    const onCheckClashes = vi.fn().mockRejectedValue(new Error('boom'));
    const toast = vi.fn();
    const { user } = setup(series({ released: true }), { onCheckClashes, toast });
    await openEditor(user, /spartan park/i);

    await waitFor(() => expect(onCheckClashes).toHaveBeenCalled());
    expect(screen.queryByText(/would clash|change blocked/i)).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it('does not open an editor row or toast when adding a fixture is refused', async () => {
    const err = new ApiError(409, 'Change blocked', 'venue_clash', { clashes: [clash()] });
    const onUpdateSeries = vi.fn().mockRejectedValue(err);
    const toast = vi.fn();
    const { user } = setup(series({ released: true }), { onUpdateSeries, toast });

    await user.click(screen.getByRole('button', { name: /add fixture/i }));

    await waitFor(() => expect(onUpdateSeries).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /save changes/i })).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('the lock indicator', () => {
  it('marks a hand-set ground so nobody expects allocation to move it', () => {
    setup(
      series({
        fixtures: [
          {
            id: 'f1',
            round: 1,
            date: '2026-08-08',
            home: 'spartan',
            away: 'tongaat',
            venueOverride: 'Kingsmead',
          },
        ],
      } as Partial<Series>),
    );

    expect(screen.getByTitle(/allocation won’t move it|allocation won't move it/i)).toBeVisible();
  });

  it('leaves an allocated fixture unlocked, because allocation may move it again', () => {
    setup(
      series({
        fixtures: [
          {
            id: 'f1',
            round: 1,
            date: '2026-08-08',
            home: 'spartan',
            away: 'tongaat',
            venueName: 'Kingsmead',
          },
        ],
      } as Partial<Series>),
    );

    expect(screen.queryByTitle(/allocation won’t move it|allocation won't move it/i)).toBeNull();
  });
});

describe('the officials column', () => {
  it('shows umpires and scorers on each fixture, each with its own assign button', () => {
    renderWithProviders(
      <FixtureTable
        series={series({
          fixtures: [
            {
              id: 'f1',
              round: 1,
              date: '2026-08-08',
              home: 'spartan',
              away: 'tongaat',
              officials: {
                umpires: [{ umpireId: 'u-gasa', name: 'S.Gasa' }],
                scorers: [{ scorerId: 'sc-dlamini', name: 'T.Dlamini' }],
              },
            },
          ],
        } as Partial<Series>)}
        clubs={clubs}
        allCalendars={[calendar]}
        onUpdateSeries={vi.fn()}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onAskRelease={vi.fn()}
        onAskRecall={vi.fn()}
        onAskReveal={vi.fn()}
        onApprove={vi.fn()}
        onUnapprove={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCheckClashes={vi.fn().mockResolvedValue({ results: [] })}
        toast={vi.fn()}
        onSaveOfficials={vi.fn()}
        scorers={[{ id: 'sc-dlamini', displayName: 'T.Dlamini', active: true }]}
        onSaveScorers={vi.fn()}
      />,
    );

    expect(screen.getByRole('columnheader', { name: 'Officials' })).toBeVisible();
    const row = screen.getByRole('row', { name: /S\.Gasa/ });
    expect(within(row).getByText(/Scorers:\s*T\.Dlamini/)).toBeVisible();
    expect(within(row).getByRole('button', { name: 'Assign umpires' })).toBeVisible();
    expect(within(row).getByRole('button', { name: 'Assign scorers' })).toBeVisible();
  });
});

describe('adding a fixture', () => {
  it('steps one week on from the last fixture on a legacy series', async () => {
    // Asking for `nextRound` dates ANCHORED AT the last fixture compounds the two:
    // round 4 from 22 Aug landed on 12 Sep instead of 29 Aug.
    const s = series();
    const { user, onUpdateSeries } = setup(s);
    await user.click(screen.getByRole('button', { name: /add fixture/i }));

    const added = resultingFixtures(onUpdateSeries, s).at(-1)!;
    expect(added.round).toBe(4);
    expect(added.date).toBe('2026-08-29');
  });

  it('dates through the calendar when the series is bound to one', async () => {
    const s = series({
      schedule: { calendarId: 'cal', blockId: 'b1', cadence: { kind: 'weekly' } },
    } as Partial<Series>);
    const { user, onUpdateSeries } = setup(s);
    await user.click(screen.getByRole('button', { name: /add fixture/i }));

    // Block 1 opens 12 Sep; round 4 weekly is 3 Oct. The legacy step would have said
    // 29 Aug, which is outside the playing block entirely.
    const added = resultingFixtures(onUpdateSeries, s).at(-1)!;
    expect(added.date).toBe('2026-10-03');
  });

  it('dates through the season run snapshot when the calendar exists only there', async () => {
    // A run's frozen calendar snapshot may exist nowhere in tenant config (a migrated flat
    // run's `cal-flat-<league>`), so looking only at `allCalendars` fell back to the
    // legacy +7-day step (29 Aug) instead of the snapshot block.
    const flatCalendar: SeasonCalendar = {
      id: 'cal-flat-friendlies',
      label: '2026/27',
      blocks: [{ id: 'b1', label: 'Season', start: '2026-10-03', end: '2027-03-27' }],
      breaks: [],
      excludeDates: [],
    };
    const run = { id: 'run-1', calendarSnapshot: flatCalendar } as unknown as SeasonRun;
    const s = series({
      seasonRunId: 'run-1',
      schedule: { calendarId: 'cal-flat-friendlies', blockId: 'b1', cadence: { kind: 'weekly' } },
    } as Partial<Series>);
    const { user, onUpdateSeries } = setup(s, { allSeasonRuns: [run] });
    await user.click(screen.getByRole('button', { name: /add fixture/i }));

    // Block opens 3 Oct; round 4 weekly is 24 Oct.
    const added = resultingFixtures(onUpdateSeries, s).at(-1)!;
    expect(added.date).toBe('2026-10-24');
  });

  // ADR 0014: a series is only ever rebuilt from its season stage. Adding, editing and
  // deleting fixtures by hand stays, including on an imported or stand-alone series.
  it('offers no series-level Regenerate, only the hand-editing tools', () => {
    setup(series());
    expect(screen.queryByRole('button', { name: /regenerate/i })).toBeNull();
    expect(screen.getByRole('button', { name: /add fixture/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /allocate venues/i })).toBeTruthy();
  });

  it('never proposes a side against itself', async () => {
    const s = series({ teams: ['spartan', 'tongaat'] } as Partial<Series>);
    const { user, onUpdateSeries } = setup(s);
    await user.click(screen.getByRole('button', { name: /add fixture/i }));

    const added = resultingFixtures(onUpdateSeries, s).at(-1)!;
    expect(added.home).not.toBe(added.away);
  });

  it('starts at round 1 on an empty series', async () => {
    const s = series({ fixtures: [] } as Partial<Series>);
    const { user, onUpdateSeries } = setup(s);
    await user.click(screen.getByRole('button', { name: /add fixture/i }));

    const added = resultingFixtures(onUpdateSeries, s).at(-1)!;
    expect(added.round).toBe(1);
    expect(added.date).toBe('2026-08-08');
  });
});

describe('a knockout side that is still a forward reference', () => {
  const bracket = () =>
    series({
      teams: ['spartan', 'tongaat', 'ilembe'],
      fixtures: [
        { id: 'f1', round: 1, date: '2026-09-12', home: 'spartan', away: 'tongaat' },
        { id: 'f2', round: 2, date: '2026-09-19', home: 'win:f1', away: 'ilembe' },
      ],
    } as Partial<Series>);

  it('shows the reference read-only instead of a blank club picker', async () => {
    // A `win:f1` side has no entry in `teams`, so a select renders blank and any touch
    // silently replaces the bracket link the rest of the round depends on.
    const { user } = setup(bracket());
    const row = screen.getAllByRole('row').find((r) => /winner/i.test(r.textContent ?? ''))!;
    await user.click(within(row).getByTitle('Edit fixture'));

    const home = screen.getByLabelText(/home \(host\)/i);
    expect(home).toBeDisabled();
    expect((home as HTMLInputElement).value).toMatch(/winner/i);
  });

  it('leaves the reference intact when the fixture is saved', async () => {
    const s = bracket();
    const { user, onUpdateSeries } = setup(s);
    const row = screen.getAllByRole('row').find((r) => /winner/i.test(r.textContent ?? ''))!;
    await user.click(within(row).getByTitle('Edit fixture'));
    await user.click(screen.getByRole('button', { name: /save changes/i }));

    expect(resultingFixtures(onUpdateSeries, s)[1].home).toBe('win:f1');
  });
});

describe('knockout Set team / revert (ADR 0018)', () => {
  const ko = (f2: Record<string, unknown>) =>
    series({
      teams: ['spartan', 'tongaat'],
      fixtures: [
        { id: 'f1', round: 1, date: '2026-09-12', home: 'spartan', away: 'tongaat' },
        { id: 'f2', round: 2, date: '2026-09-19', ...f2 },
      ],
    } as Partial<Series>);

  const renderKo = (s: Series, onSetSide: ReturnType<typeof vi.fn>) => {
    const user = userEvent.setup();
    renderWithProviders(
      <FixtureTable
        series={s}
        clubs={clubs}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onAskRelease={vi.fn()}
        onAskRecall={vi.fn()}
        onAskReveal={vi.fn()}
        onApprove={vi.fn()}
        onUnapprove={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCheckClashes={vi.fn().mockResolvedValue({ results: [] })}
        onSetSide={onSetSide}
        toast={vi.fn()}
      />,
    );
    return user;
  };
  const openKo = async (user: ReturnType<typeof userEvent.setup>, text: RegExp) => {
    const row = screen.getAllByRole('row').find((r) => text.test(r.textContent ?? ''))!;
    await user.click(within(row).getByTitle('Edit fixture'));
  };

  it('a tbd: side reads as its words and Set team sends the picked team to the server', async () => {
    const onSetSide = vi.fn().mockResolvedValue(undefined);
    const user = renderKo(ko({ home: 'win:f1', away: 'tbd:Best%203rd%20place' }), onSetSide);
    await openKo(user, /best 3rd place/i);

    const away = screen.getByLabelText(/away \(visitors\)/i) as HTMLInputElement;
    expect(away).toBeDisabled();
    expect(away.value).toBe('Best 3rd place');
    const picker = screen.getByRole('combobox', { name: /team to set as away/i });
    // Series teams first, then every other club side grouped by club.
    const groups = Array.from(picker.querySelectorAll('optgroup')).map((g) => g.label);
    expect(groups).toEqual(['In this series', 'Ilembe CC']);
    await user.selectOptions(picker, 'ilembe');
    await user.click(screen.getByRole('button', { name: /set away team/i }));
    expect(onSetSide).toHaveBeenCalledWith('s1', 'f2', 'away', 'ilembe');
    // No revert before anything is set.
    expect(screen.queryByRole('button', { name: /revert away/i })).toBeNull();
  });

  it('a side set from a placeholder shows the team, the placeholder, and reverts', async () => {
    const onSetSide = vi.fn().mockResolvedValue(undefined);
    const user = renderKo(
      ko({ home: 'win:f1', away: 'tongaat', slots: { away: 'tbd:Best%203rd%20place' } }),
      onSetSide,
    );
    await openKo(user, /winner/i);
    expect((screen.getByLabelText(/away \(visitors\)/i) as HTMLInputElement).value).toBe(
      'Tongaat CC',
    );
    expect(screen.getByText(/placeholder: best 3rd place/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /revert away to placeholder/i }));
    expect(onSetSide).toHaveBeenCalledWith('s1', 'f2', 'away', null);
  });

  it('a clash refusal from the server shows the clash panel inline', async () => {
    const clash: Clash = {
      fixtureId: 'f2',
      round: 2,
      ground: 'Spartan Park',
      date: '2026-09-19',
      home: 'Spartan Sporting CC',
      away: 'Winner of Round 1',
      with: { seriesId: 's9', seriesName: 'Other league', fixtureId: 'f4', round: 3 },
    };
    const onSetSide = vi.fn().mockRejectedValue(
      new ApiError(409, 'Change blocked — 1 venue clash(es)', 'venue_clash', {
        clashes: [clash],
      }),
    );
    const user = renderKo(ko({ home: 'pos:s-g-a:1', away: 'win:f1' }), onSetSide);
    await openKo(user, /group a/i);
    await user.selectOptions(
      screen.getByRole('combobox', { name: /team to set as home/i }),
      'spartan',
    );
    await user.click(screen.getByRole('button', { name: /set home team/i }));
    expect(await screen.findByText(/change blocked — not saved/i)).toBeInTheDocument();
  });

  // A club with two named sides, for the participant-series picker.
  const rosterClub = {
    id: 'ilembe',
    name: 'Ilembe CC',
    leagues: ['premier'],
    leagueTeams: { premier: 2 },
    teamRosters: {
      premier: [
        { id: 'tm_il_a', name: 'Ilembe A' },
        { id: 'tm_il_b', name: 'Ilembe B' },
      ],
    },
    ground: { venue: 'KwaDukuza Stadium' },
  } as unknown as Club;

  it('(13) a legacy series (no participants) offers one option per club — club ids only', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <FixtureTable
        series={ko({ home: 'win:f1', away: 'tbd:Best%203rd%20place' })}
        clubs={[...clubs.filter((c) => c.id !== 'ilembe'), rosterClub]}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onAskRelease={vi.fn()}
        onAskRecall={vi.fn()}
        onAskReveal={vi.fn()}
        onApprove={vi.fn()}
        onUnapprove={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCheckClashes={vi.fn().mockResolvedValue({ results: [] })}
        onSetSide={vi.fn().mockResolvedValue(undefined)}
        toast={vi.fn()}
      />,
    );
    await openKo(user, /best 3rd place/i);
    const picker = screen.getByRole('combobox', { name: /team to set as away/i });
    const values = Array.from(picker.querySelectorAll('option')).map((o) => o.value);
    expect(values).toEqual(['', 'spartan', 'tongaat', 'ilembe']);
  });

  it('(13) a participant series offers each named side of an outside club', async () => {
    const user = userEvent.setup();
    const s = {
      ...ko({ home: 'win:f1', away: 'tbd:Best%203rd%20place' }),
      participants: [
        { teamId: 'spartan', clubId: 'spartan', name: 'Spartan Sporting CC' },
        { teamId: 'tongaat', clubId: 'tongaat', name: 'Tongaat CC' },
      ],
    } as unknown as Series;
    renderWithProviders(
      <FixtureTable
        series={s}
        clubs={[...clubs.filter((c) => c.id !== 'ilembe'), rosterClub]}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onAskRelease={vi.fn()}
        onAskRecall={vi.fn()}
        onAskReveal={vi.fn()}
        onApprove={vi.fn()}
        onUnapprove={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCheckClashes={vi.fn().mockResolvedValue({ results: [] })}
        onSetSide={vi.fn().mockResolvedValue(undefined)}
        toast={vi.fn()}
      />,
    );
    await openKo(user, /best 3rd place/i);
    const picker = screen.getByRole('combobox', { name: /team to set as away/i });
    const values = Array.from(picker.querySelectorAll('option')).map((o) => o.value);
    expect(values).toEqual(['', 'spartan', 'tongaat', 'tm_il_a', 'tm_il_b']);
  });

  it('(14) on a medicoach-synced fixture a win: side keeps Set team, with override copy (ADR 0022 §7)', async () => {
    const onSetSide = vi.fn().mockResolvedValue(undefined);
    const user = renderKo(
      ko({ home: 'win:f1', away: 'tbd:Best%203rd%20place', syncMapped: true }),
      onSetSide,
    );
    await openKo(user, /best 3rd place/i);
    expect(screen.getByText(/filled by the medicoach sync/i)).toBeInTheDocument();
    await user.selectOptions(
      screen.getByRole('combobox', { name: /team to set as home/i }),
      'ilembe',
    );
    await user.click(screen.getByRole('button', { name: /set home team/i }));
    expect(onSetSide).toHaveBeenCalledWith('s1', 'f2', 'home', 'ilembe');
    expect(screen.getByRole('combobox', { name: /team to set as away/i })).toBeInTheDocument();
  });

  it('(14) a sync-resolved side warns that Set team overrides Match Centre', async () => {
    const user = renderKo(
      ko({
        home: 'spartan',
        away: 'tbd:Best%203rd%20place',
        slots: { home: 'win:f1' },
        syncMapped: true,
      }),
      vi.fn().mockResolvedValue(undefined),
    );
    await openKo(user, /best 3rd place/i);
    expect(
      screen.getAllByText(
        /match centre resolved this side as spartan sporting cc; your choice overrides it until you revert/i,
      ).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/manual override/i)).toBeNull();
  });

  it('(14) a manually overridden side on a synced series carries the divergence badge', async () => {
    const user = renderKo(
      ko({
        home: 'ilembe',
        away: 'tbd:x',
        slots: { home: 'win:f1' },
        slotsManual: { home: true },
        syncMapped: true,
      }),
      vi.fn().mockResolvedValue(undefined),
    );
    await openKo(user, /ilembe/i);
    expect(screen.getByText('Manual override')).toBeInTheDocument();
    expect(screen.getByText(/match centre may differ until you revert/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /revert home to placeholder/i })).toBeInTheDocument();
  });

  it('(6) a stale-version refusal shows the refresh message inline', async () => {
    const { SERIES_CONFLICT_MESSAGE, SERIES_CONFLICT_FRIENDLY } = await import('./api');
    const onSetSide = vi.fn().mockRejectedValue(new ApiError(409, SERIES_CONFLICT_MESSAGE));
    const user = renderKo(ko({ home: 'win:f1', away: 'tbd:Best%203rd%20place' }), onSetSide);
    await openKo(user, /best 3rd place/i);
    await user.selectOptions(
      screen.getByRole('combobox', { name: /team to set as away/i }),
      'ilembe',
    );
    await user.click(screen.getByRole('button', { name: /set away team/i }));
    expect(await screen.findByText(SERIES_CONFLICT_FRIENDLY)).toBeInTheDocument();
  });
});

describe('a tenant with no series still gets the season machinery', () => {
  // Generating a season stage is what CREATES the first series. Gating the whole page on
  // allSeries.length hid the only way in — the exact tenant state after clear-cohort or a
  // fresh onboarding — so the panels must render regardless of series count.
  const tenantConfig: Partial<TenantConfig> = { structures: [], calendars: [] };

  const renderPage = (over: Record<string, unknown> = {}) =>
    renderWithProviders(
      <AdminFixtures
        clubs={clubs}
        allSeries={[]}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onSetReleased={vi.fn()}
        onSetApproved={vi.fn()}
        toast={vi.fn()}
        allVenues={[]}
        allSeasonRuns={[]}
        allLeagues={[]}
        tenantConfig={tenantConfig as TenantConfig}
        onSaveVenue={vi.fn()}
        onDeleteVenue={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCreateSeasonRun={vi.fn()}
        onPatchSeasonRun={vi.fn()}
        onDeleteSeasonRun={vi.fn()}
        onGenerateStageSeries={vi.fn()}
        {...over}
      />,
    );

  it('renders the venues registry, the Start-a-season flow and the empty competitions table', () => {
    renderPage();
    expect(screen.getByRole('heading', { name: /venues/i })).toBeTruthy();
    expect(screen.getByText(/no season running/i)).toBeTruthy();
    // The header action and the Seasons card's CTA. The empty table offers Create instead.
    expect(screen.getAllByRole('button', { name: /^start a season$/i })).toHaveLength(2);
    expect(screen.getByText(/no leagues or tournaments yet/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: '+ Create league' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '+ Create tournament' })).toBeTruthy();
  });

  // The page header's button is always there; what must not appear is the Seasons card's
  // own Start CTA over a runs list that never loaded.
  it('holds the space while the season setup is loading instead of offering Start', () => {
    // An unloaded runs list rendered as "No season running" offers a Start CTA whose
    // duplicate guard is checking a list that never arrived.
    renderPage({ seasonSetupLoading: true });
    expect(screen.queryByText(/no season running/i)).toBeNull();
    expect(screen.getAllByRole('button', { name: /^start a season$/i })).toHaveLength(1);
    expect(screen.getByText(/loading the season setup/i)).toBeTruthy();
  });

  it('reports a failed season-setup fetch rather than rendering it as an empty season list', () => {
    renderPage({ structuresFailed: true });
    expect(screen.queryByText(/no season running/i)).toBeNull();
    // The header only; the Seasons card offers none, and the series empty state never does.
    expect(screen.getAllByRole('button', { name: /^start a season$/i })).toHaveLength(1);
    expect(screen.getByText(/couldn.t load the season setup/i)).toBeTruthy();
  });

  // ADR 0014: the header action is named for what it does, and nothing on the page opens
  // the retired create-series form.
  it('names the header action "Start a season" and has no create-series path', () => {
    renderPage();
    expect(screen.queryByRole('button', { name: /generate fixtures/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /create (a )?series/i })).toBeNull();
    expect(screen.queryByText(/one-off series/i)).toBeNull();
  });

  // ADR 0022: the union creates its own leagues and tournaments here; operator seasons still
  // run stage by stage. Quick start stays gone.
  it('says where leagues and tournaments are made and never mentions quick start', () => {
    renderPage();
    expect(
      screen.getByText(/create a league or tournament under leagues & tournaments/i),
    ).toBeTruthy();
    expect(
      screen.getByText(/seasons your platform operator set up run stage by stage/i),
    ).toBeTruthy();
    expect(screen.queryByText(/quick-start|quick start/i)).toBeNull();
  });
});

describe('the admin Leagues page', () => {
  // The Competition defaults card is gone from the admin console: formats, match days and
  // start times are built-ins now, and aliases/travel are config-only.
  it('lists the catalogue with no competition defaults card under it', () => {
    renderWithProviders(
      <AdminLeagues
        allLeagues={[{ key: 'premier', label: 'Premier League', group: 'Senior' }]}
        clubs={[]}
        onCreate={vi.fn()}
        onEdit={vi.fn()}
        onDeleteLeague={vi.fn()}
        toast={vi.fn()}
      />,
    );
    expect(screen.getByText('Premier League')).toBeTruthy();
    expect(screen.queryByText(/match formats|competition defaults|venue aliases/i)).toBeNull();
  });
});

describe('the "Start a season" launcher — one entry point, routed by league', () => {
  // Readiness reads today's date: a setup whose calendar has ended needs the operator, so
  // `premier` is only "ready" while its 2026/27 block below is still running. Pin the clock
  // inside that block (only Date, so userEvent's timers still run) — on the real clock these
  // tests flipped to "needs operator setup" the day after the block ended.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-05T08:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  // A minimal setup so `premier` is season-capable; `friendlies` has none, so it waits for
  // the operator. Both leagues share the same registered clubs.
  const structure = {
    id: 'struct-1',
    name: 'Straight round robin',
    version: 1,
    stages: [
      {
        id: 'only-stage',
        name: 'League',
        format: { kind: 'round-robin', legs: 1 },
        entrants: { kind: 'all-registered' },
        schedule: { blockIndex: 0, cadence: { kind: 'weekly' } },
      },
    ],
  } as unknown as import('./types').CompetitionStructure;

  const seasonCalendar = {
    id: 'cal-1',
    label: '2026/27',
    blocks: [{ id: 'b1', label: 'Block 1', start: '2026-09-12', end: '2026-12-12' }],
    breaks: [],
    excludeDates: [],
  } as unknown as SeasonCalendar;

  const leagues = [
    {
      key: 'premier',
      label: 'Premier League',
      group: 'Senior',
      district: 'All districts',
      setup: { structureId: 'struct-1', calendarId: 'cal-1' },
    },
    { key: 'friendlies', label: 'Friendlies', group: 'Senior', district: 'All districts' },
  ] as unknown as import('./types').League[];

  const registeredClubs = [
    { id: 'c1', name: 'Club 1', affiliation: 'complete', leagues: ['premier', 'friendlies'] },
    { id: 'c2', name: 'Club 2', affiliation: 'complete', leagues: ['premier', 'friendlies'] },
  ] as unknown as Club[];

  // Readiness is judged against today: once every block of `seasonCalendar` has ended, the
  // league needs the operator to renew its dates (league-readiness `calendar-ended`) and is no
  // longer startable. Pin today inside the calendar so these tests describe a live season and
  // don't expire with the wall clock. Only Date is faked; userEvent keeps its real timers.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-05T08:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  // What belongs to THIS boundary is the routing decision: a ready league can start in the
  // same modal, one without setup is listed disabled with the hand-off to the operator.
  const renderPage = () => ({
    ...renderWithProviders(
      <AdminFixtures
        clubs={registeredClubs}
        allSeries={[]}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onSetReleased={vi.fn()}
        onSetApproved={vi.fn()}
        toast={vi.fn()}
        allVenues={[]}
        allSeasonRuns={[]}
        allLeagues={leagues}
        tenantConfig={{ structures: [structure], calendars: [seasonCalendar] } as TenantConfig}
        onSaveVenue={vi.fn()}
        onDeleteVenue={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCreateSeasonRun={vi.fn().mockResolvedValue(undefined)}
        onPatchSeasonRun={vi.fn()}
        onDeleteSeasonRun={vi.fn()}
        onGenerateStageSeries={vi.fn()}
      />,
    ),
  });

  // Two buttons open the same modal with no series yet (the header action and the Seasons
  // card's empty-state CTA) — either proves the wiring, so the first one found is enough.
  const openLauncher = async (user: ReturnType<typeof userEvent.setup>) =>
    user.click(screen.getAllByRole('button', { name: /^start a season$/i })[0]);

  const launcher = () => screen.getByRole('dialog', { name: /^start a season$/i });

  // One step: the league, the season and Start season are in the modal that opens — the
  // old Continue → second form (which asked for the league again) is gone.
  it('offers a ready league, the season label and Start season in the one modal', async () => {
    const user = userEvent.setup();
    renderPage();
    await openLauncher(user);

    expect(within(launcher()).getByRole('combobox', { name: 'League' })).toHaveValue('premier');
    expect(within(launcher()).getByRole('textbox', { name: 'Season' })).toBeTruthy();
    expect(within(launcher()).getByRole('button', { name: /^start season$/i })).toBeEnabled();
    expect(within(launcher()).queryByRole('button', { name: /continue/i })).toBeNull();
  });

  it('lists a league with no setup disabled, with the hand-off to the operator', async () => {
    const user = userEvent.setup();
    renderPage();
    await openLauncher(user);

    const select = within(launcher()).getByRole('combobox', { name: 'League' });
    // Disabled, with its reason in the option itself.
    expect(
      within(select).getByRole('option', { name: 'Friendlies — not set up by your operator' }),
    ).toBeDisabled();
    expect(
      within(launcher()).getByText(
        'Friendlies has no season setup. Ask your operator to set this league up.',
      ),
    ).toBeTruthy();
    // No quick start in place of the season form.
    expect(
      within(launcher()).queryByRole('radiogroup', { name: /how the season is played/i }),
    ).toBeNull();
    expect(screen.queryByRole('dialog', { name: /create.*series/i })).toBeNull();
  });

  it('offers only leagues — the one-off option is gone and there is no template picker', async () => {
    const user = userEvent.setup();
    renderPage();
    await openLauncher(user);

    const options = within(within(launcher()).getByRole('combobox', { name: 'League' }))
      .getAllByRole('option')
      .map((o) => o.getAttribute('value'));
    expect(options).toEqual(['premier', 'friendlies']);
    expect(within(launcher()).queryByRole('radio', { name: /^one-off tournament/i })).toBeNull();
  });

  it('groups the league select by readiness', async () => {
    // `leagues` above has one ready league ('premier') and one without setup
    // ('friendlies'), so both optgroups should render.
    const user = userEvent.setup();
    renderPage();
    await openLauncher(user);

    const select = within(launcher()).getByRole('combobox', { name: 'League' });
    const groups = Array.from(select.querySelectorAll('optgroup')).map((g) =>
      g.getAttribute('label'),
    );
    expect(groups).toEqual(['Ready to start', 'Needs operator setup']);
  });
});

describe('the season viewer — every schedule on screen, downloads inside it', () => {
  // Two competitions with distinct statuses (Draft vs Released) and distinct rows, so the
  // summary, the tab swap and the status badges all have something to assert on.
  const div2 = () => series();
  const premier = () =>
    series({
      id: 's2',
      name: 'EMCU Premier · 2026/27',
      released: true,
      approved: true,
      fixtures: [{ id: 'g1', round: 1, date: '2026-09-05', home: 'ilembe', away: 'tongaat' }],
    } as Partial<Series>);

  const renderPage = (allSeries = [div2(), premier()]) =>
    renderWithProviders(
      <AdminFixtures
        clubs={clubs}
        allSeries={allSeries}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onSetReleased={vi.fn()}
        onSetApproved={vi.fn()}
        toast={vi.fn()}
        allVenues={[]}
        allSeasonRuns={[]}
        allLeagues={[]}
        tenantConfig={{ structures: [], calendars: [] } as unknown as TenantConfig}
        onSaveVenue={vi.fn()}
        onDeleteVenue={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCreateSeasonRun={vi.fn()}
        onPatchSeasonRun={vi.fn()}
        onDeleteSeasonRun={vi.fn()}
        onGenerateStageSeries={vi.fn()}
      />,
    );

  const openViewer = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: /view season/i }));
    return screen.getByRole('dialog', { name: /season summary/i });
  };

  it('swaps the export buttons for a single "View season" entry point', () => {
    renderPage();
    expect(screen.getByRole('button', { name: /view season/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /export schedule/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /export season/i })).toBeNull();
  });

  it('opens a summary listing every competition with its fixture count and status', async () => {
    const user = userEvent.setup();
    renderPage();
    const dialog = await openViewer(user);
    // Scope to the summary table — the competition names also appear in the tab pills.
    const summary = within(dialog).getAllByRole('table')[0];

    expect(within(summary).getByText('EMCU Division 2 · 2026/27')).toBeTruthy();
    expect(within(summary).getByText('EMCU Premier · 2026/27')).toBeTruthy();
    expect(within(summary).getByText('Draft')).toBeTruthy();
    expect(within(summary).getByText('Released')).toBeTruthy();
    // The active series' three fixtures show in the summary (Fixtures column).
    expect(within(summary).getAllByText('3').length).toBeGreaterThan(0);
    expect(within(summary).getByText('1')).toBeTruthy();
  });

  it('defaults to the active series and swaps rows when another tab is picked', async () => {
    const user = userEvent.setup();
    renderPage();
    const dialog = await openViewer(user);

    // Default tab = active series (Division 2): its first fixture is Spartan v Tongaat at
    // Spartan Park, with '—' for distance (the test clubs have no geo).
    const schedule = () => within(dialog).getAllByRole('table')[1];
    SCHEDULE_COLS.forEach((col) => {
      expect(within(schedule()).getAllByText(col).length).toBeGreaterThan(0);
    });
    const homeRow = within(schedule())
      .getAllByRole('row')
      .find((r) => /spartan sporting cc/i.test(r.textContent ?? ''))!;
    expect(homeRow).toBeTruthy();
    expect(within(homeRow).getByText('Spartan Park')).toBeTruthy();
    expect(within(homeRow).getByText('Tongaat CC')).toBeTruthy();
    expect(within(homeRow).getAllByText('—').length).toBe(1);

    // Switch to the Premier tab — Ilembe v Tongaat replaces the Division 2 rows.
    await user.click(within(dialog).getByRole('button', { name: /emcu premier/i }));
    expect(
      within(schedule())
        .getAllByRole('row')
        .some((r) => /ilembe cc/i.test(r.textContent ?? '')),
    ).toBe(true);
    expect(
      within(schedule())
        .getAllByRole('row')
        .some((r) => /spartan sporting cc/i.test(r.textContent ?? '')),
    ).toBe(false);
  });

  it('keeps both spreadsheet downloads inside the viewer', async () => {
    const user = userEvent.setup();
    renderPage();
    const dialog = await openViewer(user);
    expect(within(dialog).getByRole('button', { name: /download season/i })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: /download schedule/i })).toBeTruthy();
  });

  it('closes on Escape, backdrop click and the close button', async () => {
    const user = userEvent.setup();

    renderPage();
    await openViewer(user);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /season summary/i })).toBeNull();

    const closeVia = await openViewer(user);
    await user.click(within(closeVia).getByRole('button', { name: /^close$/i }));
    expect(screen.queryByRole('dialog', { name: /season summary/i })).toBeNull();

    const dialog = await openViewer(user);
    // The backdrop is the dialog's parent; clicking it (not the panel) closes.
    await user.click(dialog.parentElement as HTMLElement);
    expect(screen.queryByRole('dialog', { name: /season summary/i })).toBeNull();
  });

  it('shows an empty state when there are no series at all', async () => {
    const user = userEvent.setup();
    renderPage([]);
    const dialog = await openViewer(user);
    expect(within(dialog).getByText(/no series yet/i)).toBeTruthy();
  });

  it('tells the admin when the picked series has no fixtures', async () => {
    const user = userEvent.setup();
    renderPage([series({ fixtures: [] } as Partial<Series>)]);
    const dialog = await openViewer(user);
    expect(within(dialog).getByText(/no fixtures in this series yet/i)).toBeTruthy();
  });
});

describe('progressive release — withhold at release, reveal later (ADR 0011)', () => {
  const renderPage = (
    s: Series,
    spies: { onSetReleased?: ReturnType<typeof vi.fn>; onReveal?: ReturnType<typeof vi.fn> } = {},
  ) => {
    const onSetReleased = spies.onSetReleased ?? vi.fn();
    const onReveal = spies.onReveal ?? vi.fn();
    openOn(s.id);
    renderWithProviders(
      <AdminFixtures
        clubs={clubs}
        allSeries={[s]}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onSetReleased={onSetReleased}
        onReveal={onReveal}
        onSetApproved={vi.fn()}
        toast={vi.fn()}
        allVenues={[]}
        allSeasonRuns={[]}
        allLeagues={[]}
        tenantConfig={{ structures: [], calendars: [] } as unknown as TenantConfig}
        onSaveVenue={vi.fn()}
        onDeleteVenue={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCreateSeasonRun={vi.fn()}
        onPatchSeasonRun={vi.fn()}
        onDeleteSeasonRun={vi.fn()}
        onGenerateStageSeries={vi.fn()}
      />,
    );
    return { onSetReleased, onReveal };
  };

  it('withholds start times chosen in the release dialog', async () => {
    const user = userEvent.setup();
    const { onSetReleased } = renderPage(series({ approved: true } as Partial<Series>));

    // The release bar opens the ReleaseDialog (not an immediate release).
    await user.click(screen.getByRole('button', { name: /release to clubs/i }));
    const dialog = screen.getByRole('dialog', { name: /release .*to clubs/i });
    expect(onSetReleased).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('checkbox', { name: /withhold start times/i }));
    await user.click(within(dialog).getByRole('button', { name: /release to clubs/i }));

    expect(onSetReleased).toHaveBeenCalledWith('s1', true, { time: true });
  });

  it('shows a withheld badge and reveals venues through the confirm modal', async () => {
    const user = userEvent.setup();
    const { onReveal } = renderPage(
      series({ approved: true, released: true, withheld: { venue: true } } as Partial<Series>),
    );

    // The series card (and the header) carry the withheld pill.
    expect(screen.getAllByText(/withheld venues/i).length).toBeGreaterThan(0);

    // The release bar → confirm modal → dispatch reveal(['venue']). It is the only one.
    await user.click(screen.getByRole('button', { name: /reveal venues/i }));
    const confirmBox = screen
      .getByText(/reveal venues to all clubs\?/i)
      .closest('.fix-confirm-box') as HTMLElement;
    await user.click(within(confirmBox).getByRole('button', { name: /^reveal venues$/i }));

    expect(onReveal).toHaveBeenCalledWith('s1', ['venue']);
  });

  it('never claims WhatsApp notifications are sent on release', () => {
    renderPage(series({ approved: true, released: true } as Partial<Series>));
    expect(screen.queryByText(/whatsapp notifications sent/i)).toBeNull();
  });
});

describe('one release bar — the series page shows status only above it', () => {
  const renderPage = (all: Series[]) => (
    openOn(all[0].id),
    renderWithProviders(
      <AdminFixtures
        clubs={clubs}
        allSeries={all}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onSetReleased={vi.fn()}
        onReveal={vi.fn()}
        onSetApproved={vi.fn()}
        toast={vi.fn()}
        allVenues={[]}
        allSeasonRuns={[]}
        allLeagues={[]}
        tenantConfig={{ structures: [], calendars: [] } as unknown as TenantConfig}
        onSaveVenue={vi.fn()}
        onDeleteVenue={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCreateSeasonRun={vi.fn()}
        onPatchSeasonRun={vi.fn()}
        onDeleteSeasonRun={vi.fn()}
        onGenerateStageSeries={vi.fn()}
      />,
    )
  );

  // The status pills sit beside the series' name, above its fixtures and release bar.
  const header = () => document.querySelector('.cmp-title-row') as HTMLElement;
  const bar = () => document.querySelector('.fix-release-bar') as HTMLElement;

  it('offers Approve once, in the release bar, with the title showing a Draft pill', () => {
    renderPage([series(), series({ id: 's2', name: 'EMCU Premier · 2026/27' })]);

    expect(screen.getAllByRole('button', { name: /approve fixtures/i })).toHaveLength(1);
    expect(within(bar()).getByRole('button', { name: /approve fixtures/i })).toBeTruthy();
    expect(
      within(header()).queryByRole('button', { name: /approve|release|reveal|recall/i }),
    ).toBeNull();
    expect(within(header()).getByText('Draft')).toBeTruthy();
  });

  it('keeps every release action for a released, withheld series in the bar alone', () => {
    renderPage([
      series({
        approved: true,
        released: true,
        withheld: { venue: true, time: true },
      } as Partial<Series>),
    ]);

    for (const name of [/reveal venues/i, /reveal times/i, /recall release/i]) {
      expect(screen.getAllByRole('button', { name })).toHaveLength(1);
      expect(within(bar()).getByRole('button', { name })).toBeTruthy();
    }
    expect(within(header()).getByText('Released')).toBeTruthy();
    expect(within(header()).getByText('Withheld venues')).toBeTruthy();
    expect(within(header()).getByText('Withheld times')).toBeTruthy();
    // The competitions table carries no release actions of its own.
    expect(document.querySelector('.cmp-tbl')).toBeNull();
    // Released has no next lifecycle step, so no button on the bar is filled: the reveals
    // are outline actions, like Recall.
    expect(bar().querySelectorAll('.btn:not(.btn-outline)')).toHaveLength(0);
  });

  it('fills only the next lifecycle step on the bar', () => {
    renderPage([series({ approved: true } as Partial<Series>)]);
    const filled = bar().querySelectorAll('.btn:not(.btn-outline)');
    expect(filled).toHaveLength(1);
    expect(filled[0].textContent).toMatch(/release to clubs/i);
  });

  it('says when a released series activates for clubs', () => {
    renderPage([
      series({ approved: true, released: true, activateFrom: '2099-01-18' } as Partial<Series>),
    ]);
    expect(within(header()).getByText(/^Activates /)).toBeTruthy();
  });
});

describe('series outside every season stage are labelled for what they are', () => {
  const renderStrip = (all: Series[]) =>
    renderWithProviders(
      <AdminFixtures
        clubs={clubs}
        allSeries={all}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onSetReleased={vi.fn()}
        onSetApproved={vi.fn()}
        toast={vi.fn()}
        allSeasonRuns={[]}
        allLeagues={[]}
      />,
    );
  // One row per series in the Leagues & tournaments table.
  const cardNamed = (name: string) =>
    screen
      .getAllByText(name)
      .map((el) => el.closest('tr.cmp-row'))
      .find(Boolean) as HTMLElement;

  it('marks an imported schedule, a stand-alone series, and nothing on a season-stage series', () => {
    renderStrip([
      series({ id: 's-planb-premier', name: 'Plan B import' }),
      series({ id: 's-league', name: 'League import', leagueKey: 'premier' } as Partial<Series>),
      series({ id: 's-hand', name: 'Hand-made cup' }),
      series({ id: 's-run', name: 'Season stage', seasonRunId: 'run-1' } as Partial<Series>),
    ]);

    expect(within(cardNamed('Plan B import')).getByText('Imported schedule')).toBeTruthy();
    expect(within(cardNamed('League import')).getByText('Imported schedule')).toBeTruthy();
    expect(within(cardNamed('Hand-made cup')).getByText('Stand-alone series')).toBeTruthy();
    expect(
      within(cardNamed('Season stage')).queryByText(/imported schedule|stand-alone/i),
    ).toBeNull();
    expect(within(cardNamed('Season stage')).getByText('Season')).toBeTruthy();

    const pill = within(cardNamed('Hand-made cup')).getByText('Stand-alone series');
    expect(pill.closest('[title]')).toHaveAttribute(
      'title',
      'Not part of a season stage; cannot be regenerated. Its fixtures can still be added, edited and deleted.',
    );
    // Each pill carries its explainer (a plain guide link outside the help drawer).
    expect(
      within(cardNamed('Hand-made cup')).getByRole('link', { name: /what is this/i }),
    ).toBeTruthy();
  });
});

describe('release fires exactly one success toast', () => {
  const renderPage = (s: Series) => {
    const toast = vi.fn();
    const onSetReleased = vi.fn().mockResolvedValue(undefined);
    openOn(s.id);
    renderWithProviders(
      <AdminFixtures
        clubs={clubs}
        allSeries={[s]}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onSetReleased={onSetReleased}
        onReveal={vi.fn()}
        onSetApproved={vi.fn()}
        toast={toast}
        allVenues={[]}
        allSeasonRuns={[]}
        allLeagues={[]}
        tenantConfig={{ structures: [], calendars: [] } as unknown as TenantConfig}
        onSaveVenue={vi.fn()}
        onDeleteVenue={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCreateSeasonRun={vi.fn()}
        onPatchSeasonRun={vi.fn()}
        onDeleteSeasonRun={vi.fn()}
        onGenerateStageSeries={vi.fn()}
      />,
    );
    return { toast, onSetReleased };
  };

  it('toasts once, after the PATCH resolves, and not from the release bar too', async () => {
    const user = userEvent.setup();
    const { toast, onSetReleased } = renderPage(series({ approved: true } as Partial<Series>));

    // The release bar opens the dialog; the dialog's own "Release to clubs" fires the release.
    await user.click(screen.getByRole('button', { name: /release to clubs/i }));
    const dialog = screen.getByRole('dialog', { name: /release .*to clubs/i });
    await user.click(within(dialog).getByRole('button', { name: /release to clubs/i }));

    expect(onSetReleased).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/·\s*released to \d+ clubs/i));
  });
});

describe('recall fires no false success toast when the recall fails', () => {
  // setReleased (main.tsx) no longer swallows rejections, so askRecall must chain its
  // "recalled" toast off success only — a rejecting handler must NOT toast success, and
  // the swallowed rejection must not surface as an unhandled rejection.
  const renderPage = (s: Series) => {
    const toast = vi.fn();
    const onSetReleased = vi.fn().mockRejectedValue(new Error('series changed; refetch'));
    openOn(s.id);
    renderWithProviders(
      <AdminFixtures
        clubs={clubs}
        allSeries={[s]}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onSetReleased={onSetReleased}
        onReveal={vi.fn()}
        onSetApproved={vi.fn()}
        toast={toast}
        allVenues={[]}
        allSeasonRuns={[]}
        allLeagues={[]}
        tenantConfig={{ structures: [], calendars: [] } as unknown as TenantConfig}
        onSaveVenue={vi.fn()}
        onDeleteVenue={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCreateSeasonRun={vi.fn()}
        onPatchSeasonRun={vi.fn()}
        onDeleteSeasonRun={vi.fn()}
        onGenerateStageSeries={vi.fn()}
      />,
    );
    return { toast, onSetReleased };
  };

  it('does not toast "recalled" when onSetReleased rejects', async () => {
    const user = userEvent.setup();
    const { toast, onSetReleased } = renderPage(
      series({ approved: true, released: true } as Partial<Series>),
    );

    // The release bar opens the shared confirm modal (not an immediate recall).
    await user.click(screen.getByRole('button', { name: /recall release/i }));
    const confirmBox = screen
      .getByText(/recall this release\?/i)
      .closest('.fix-confirm-box') as HTMLElement;
    await user.click(within(confirmBox).getByRole('button', { name: /yes, recall/i }));

    expect(onSetReleased).toHaveBeenCalledWith('s1', false);
    // Let the rejected recall promise settle (its .catch swallows the rejection).
    await new Promise((r) => setTimeout(r, 0));
    expect(toast).not.toHaveBeenCalledWith(expect.stringMatching(/recalled/i));
  });
});

describe('the venue-reason marker in the fixture table', () => {
  const moved = (over: Record<string, unknown>) =>
    series({
      fixtures: [
        {
          id: 'f1',
          round: 1,
          date: '2026-08-08',
          home: 'spartan',
          away: 'tongaat',
          venueOverride: 'Kingsmead',
          venueStatus: 'neutral',
          ...over,
        },
      ],
    } as Partial<Series>);

  it('shows a "moved" pill with the full reason as its tooltip', () => {
    const reason = 'Moved to avoid ground clash — Kingsmead Stadium';
    setup(moved({ venueReason: reason }));
    const pill = screen.getByText('moved');
    expect(pill).toHaveAttribute('title', reason);
  });

  it('labels a union directive as "directive"', () => {
    const reason = 'Union directive — Kloof CC unavailable';
    setup(moved({ venueReason: reason }));
    expect(screen.getByText('directive')).toHaveAttribute('title', reason);
  });

  it('labels a groundless home club as "no ground"', () => {
    const reason = "home club has no ground — played at opponent's venue";
    setup(moved({ venueReason: reason }));
    expect(screen.getByText('no ground')).toHaveAttribute('title', reason);
  });

  it('shows no pill for a routine allocated/Union-T20 ground', () => {
    const reason = 'Union T20 schedule — exact venue';
    setup(moved({ venueReason: reason }));
    // The reason still reads as a note under the venue, but no compact pill (no titled marker).
    expect(screen.queryByTitle(reason)).toBeNull();
    expect(screen.queryByText('moved')).toBeNull();
    expect(screen.queryByText('directive')).toBeNull();
  });

  it('keeps the suburb line and shows the reason as a separate note, never in its place', () => {
    const reason = 'Union reminder fixtures upload';
    setup(moved({ venueReason: reason }));
    expect(document.querySelector('.fix-row-venue-suburb')).toHaveTextContent('Mount Edgecombe');
    expect(document.querySelector('.fix-row-venue-note')).toHaveTextContent(reason);
  });

  it('shows no pill when the fixture is on its home ground', () => {
    const reason = 'Moved to avoid ground clash — Kingsmead Stadium';
    setup(moved({ venueStatus: 'home', venueReason: reason }));
    expect(screen.queryByText('moved')).toBeNull();
  });
});

describe('approve, duplicate and delete toast success only after the write lands', () => {
  // main.tsx returns these writes unswallowed (withToast surfaces the error), so the page
  // must chain its success toast off a resolved write — never toast before or on failure.
  const renderPage = (s: Series, handlers: Record<string, ReturnType<typeof vi.fn>>) => {
    const toast = vi.fn();
    openOn(s.id);
    renderWithProviders(
      <AdminFixtures
        clubs={clubs}
        allSeries={[s]}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={handlers.onDeleteSeries ?? vi.fn().mockResolvedValue(undefined)}
        onDuplicateSeries={handlers.onDuplicateSeries ?? vi.fn().mockResolvedValue(undefined)}
        onSetReleased={vi.fn()}
        onReveal={vi.fn()}
        onSetApproved={handlers.onSetApproved ?? vi.fn().mockResolvedValue(undefined)}
        toast={toast}
        allVenues={[]}
        allSeasonRuns={[]}
        allLeagues={[]}
        tenantConfig={{ structures: [], calendars: [] } as unknown as TenantConfig}
        onSaveVenue={vi.fn()}
        onDeleteVenue={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCreateSeasonRun={vi.fn()}
        onPatchSeasonRun={vi.fn()}
        onDeleteSeasonRun={vi.fn()}
        onGenerateStageSeries={vi.fn()}
      />,
    );
    return toast;
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('a failed approval does not toast "approved"', async () => {
    const user = userEvent.setup();
    const onSetApproved = vi.fn().mockRejectedValue(new Error('series changed; refetch'));
    const toast = renderPage(series({ approved: false } as Partial<Series>), { onSetApproved });
    await user.click(screen.getByRole('button', { name: /approve fixtures/i }));
    expect(onSetApproved).toHaveBeenCalledWith('s1', true);
    await settle();
    expect(toast).not.toHaveBeenCalledWith(expect.stringMatching(/approved/i));
  });

  it('a successful approval toasts once it resolves', async () => {
    const user = userEvent.setup();
    const toast = renderPage(series({ approved: false } as Partial<Series>), {});
    await user.click(screen.getByRole('button', { name: /approve fixtures/i }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.stringMatching(/approved — ready to release/)),
    );
  });

  it('duplicate toasts only after the write resolves, and not on failure', async () => {
    const user = userEvent.setup();
    let resolve!: () => void;
    const onDuplicateSeries = vi.fn(() => new Promise<void>((r) => (resolve = r)));
    const toast = renderPage(series(), { onDuplicateSeries });
    await user.click(screen.getByRole('button', { name: /^duplicate$/i }));
    await settle();
    expect(toast).not.toHaveBeenCalledWith('Series duplicated');
    resolve();
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Series duplicated'));
  });

  it('a failed duplicate or delete fires no success toast', async () => {
    const user = userEvent.setup();
    const onDuplicateSeries = vi.fn().mockRejectedValue(new Error('boom'));
    const onDeleteSeries = vi.fn().mockRejectedValue(new Error('boom'));
    const toast = renderPage(series(), { onDuplicateSeries, onDeleteSeries });
    await user.click(screen.getByRole('button', { name: /^duplicate$/i }));
    await user.click(screen.getByRole('button', { name: /delete series/i }));
    // The confirm's yes button carries the same label (yesLabel); it renders last.
    await user.click(screen.getAllByRole('button', { name: /^delete series$/i }).at(-1)!);
    expect(onDeleteSeries).toHaveBeenCalledWith('s1');
    await settle();
    expect(toast).not.toHaveBeenCalledWith('Series duplicated');
    expect(toast).not.toHaveBeenCalledWith('Series deleted');
  });
});

describe('a "Review result" deep link (?fixture=)', () => {
  // Monday 5 October 2026: This week would open on the weekend just played (28 Sep week).
  const result = {
    homeScore: '150/9 (20)',
    awayScore: '151/2 (16.4)',
    summary: 'Tongaat CC won by 8 wickets',
    winner: 'away',
    noResult: false,
    source: 'live',
    recordedAt: '2026-10-17T16:00:00.000Z',
    play: null,
    confirmation: null,
    changedSinceConfirmed: false,
  };
  const played = () =>
    series({
      released: true,
      approved: true,
      fixtures: [
        { id: 'f1', round: 1, date: '2026-10-03', time: '10:00', home: 'spartan', away: 'ilembe' },
        {
          id: 'f9',
          round: 3,
          date: '2026-10-17',
          time: '13:00',
          home: 'spartan',
          away: 'tongaat',
          result,
        },
      ],
    } as Partial<Series>);

  const renderHub = () =>
    renderWithProviders(
      <AdminFixtures
        clubs={clubs}
        allSeries={[played()]}
        onUpdateSeries={vi.fn().mockResolvedValue(undefined)}
        onDeleteSeries={vi.fn()}
        onDuplicateSeries={vi.fn()}
        onSetReleased={vi.fn()}
        onSetApproved={vi.fn()}
        toast={vi.fn()}
        allVenues={[]}
        allSeasonRuns={[]}
        allLeagues={[]}
        tenantConfig={{ structures: [], calendars: [] } as unknown as TenantConfig}
        onSaveVenue={vi.fn()}
        onDeleteVenue={vi.fn()}
        onAllocateVenues={vi.fn()}
        onCreateSeasonRun={vi.fn()}
        onPatchSeasonRun={vi.fn()}
        onDeleteSeasonRun={vi.fn()}
        onGenerateStageSeries={vi.fn()}
        onConfirmResult={vi.fn().mockResolvedValue({})}
        onUnconfirmResult={vi.fn().mockResolvedValue({})}
      />,
    );

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-10-05T08:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('builds the link the results-posts checklist uses', () => {
    expect(fixtureReviewHref('s1', 'f9')).toBe('/admin/fixtures?fixture=s1%3Af9');
  });

  it("opens This week on the fixture's week, marks its row and focuses its confirm", () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    window.history.replaceState(null, '', fixtureReviewHref('s1', 'f9'));
    renderHub();
    expect(screen.getByRole('tab', { name: 'This week', selected: true })).toBeTruthy();
    expect(screen.getByText('Next week')).toBeTruthy();
    const day = screen.getByRole('region', { name: 'Saturday 17 October' });
    const row = within(day).getByRole('listitem');
    expect(row).toHaveClass('fh-focus');
    expect(scroll).toHaveBeenCalled();
    const confirm = within(row).getByRole('button', {
      name: 'Confirm the result of Spartan Sporting CC v Tongaat CC',
    });
    expect(confirm).toHaveFocus();
    // Marked briefly, not for good.
    act(() => vi.advanceTimersByTime(4000));
    expect(row).not.toHaveClass('fh-focus');
    expect(screen.queryByRole('status')).toBeNull();
    scroll.mockRestore();
  });

  it('says so gently when the fixture is not there, and opens the usual week', () => {
    window.history.replaceState(null, '', fixtureReviewHref('s1', 'gone'));
    renderHub();
    expect(screen.getByRole('status').textContent).toMatch(/couldn.t find that fixture/i);
    expect(screen.getByText('Last week')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Saturday 3 October' })).toBeTruthy();
    expect(document.querySelector('.fh-focus')).toBeNull();
  });
});
