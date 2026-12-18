/**
 * Where "Correct result" is offered in the Fixtures hub: a fixture medicoach keeps the result of
 * (`syncMapped`), from its match day until 7 days after (SAST), for an admin (the hub was given
 * the correction handlers). Decided from the rows alone — nothing is fetched until it is opened.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AdminFixtures } from '../admin';
import { renderWithProviders } from '../test-utils';
import type { Club, ResultCorrectionResponse, Series, TenantConfig } from '../types';
import { balancedTestDraft, testPrefill } from './test-prefill';

vi.mock('../sentry', () => ({ Sentry: { captureMessage: vi.fn(), captureException: vi.fn() } }));

const clubs = [
  { id: 'spartan', name: 'Spartan Sporting CC' },
  { id: 'tongaat', name: 'Tongaat CC' },
  { id: 'ilembe', name: 'Ilembe CC' },
  { id: 'phoenix', name: 'Phoenix CC' },
] as unknown as Club[];

const result = (summary: string) => ({
  homeScore: '150/4 (20)',
  awayScore: '149/9 (20)',
  summary,
  winner: 'home',
  noResult: false,
  source: 'live',
  recordedAt: '2026-12-12T15:30:00.000Z',
  confirmation: null,
  changedSinceConfirmed: false,
});

const series = (): Series =>
  ({
    id: 's1',
    name: 'Premier T20',
    startDate: '2026-11-01',
    teams: ['spartan', 'tongaat', 'ilembe', 'phoenix'],
    maxOvers: 20,
    released: true,
    approved: true,
    version: 1,
    fixtures: [
      // Saturday just gone, synced, result in: correctable.
      {
        id: 'f1',
        round: 1,
        date: '2026-12-12',
        home: 'spartan',
        away: 'tongaat',
        syncMapped: true,
        result: result('Spartan Sporting CC won by 1 run'),
      },
      // 8 days ago: the window closed at 00:00 SAST today.
      {
        id: 'f2',
        round: 1,
        date: '2026-12-07',
        home: 'ilembe',
        away: 'phoenix',
        syncMapped: true,
        result: result('Ilembe CC won by 1 run'),
      },
      // Not synced: smart club doesn't hold medicoach's result for it.
      {
        id: 'f3',
        round: 2,
        date: '2026-12-13',
        home: 'phoenix',
        away: 'spartan',
        syncMapped: false,
        result: result('Phoenix CC won by 1 run'),
      },
      // Synced, played, no result yet: "Result missing" offers it.
      { id: 'f4', round: 2, date: '2026-12-13', home: 'tongaat', away: 'ilembe', syncMapped: true },
      // Synced with a result, but its date is a placeholder (TBC): no match day, no window.
      {
        id: 'f5',
        round: 3,
        date: '2026-12-13',
        dateTbc: true,
        home: 'spartan',
        away: 'ilembe',
        syncMapped: true,
        result: result('Spartan Sporting CC won by 2 runs'),
      },
    ],
  }) as unknown as Series;

function renderHub(admin = true, extra: Record<string, unknown> = {}) {
  const correction = {
    onLoadCorrection: vi.fn().mockResolvedValue(testPrefill({ draft: balancedTestDraft(0) })),
    onSubmitCorrection: vi.fn().mockResolvedValue({
      ok: true,
      corrected: {
        confirmed: {},
        rev: 4,
        resultText: 'Alpha CC won by 11 runs',
        previousResultText: null,
        result: null,
        replay: false,
        currentRev: null,
      },
      syncQueued: true,
    } satisfies ResultCorrectionResponse),
    // The signed-in admin's saved name (from /me), threaded down to the dialog.
    myDisplayName: 'Office Admin',
    ...extra,
  };
  const toast = vi.fn();
  renderWithProviders(
    <AdminFixtures
      defaultTab="results"
      clubs={clubs}
      allSeries={[series()]}
      onUpdateSeries={vi.fn()}
      onDeleteSeries={vi.fn()}
      onDuplicateSeries={vi.fn()}
      onSetReleased={vi.fn()}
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
      onConfirmResult={vi.fn()}
      onUnconfirmResult={vi.fn()}
      {...(admin ? correction : {})}
    />,
  );
  return { ...correction, toast };
}

async function menuOf(user: ReturnType<typeof userEvent.setup>, match: string) {
  await user.click(screen.getByRole('button', { name: `More for ${match}` }));
  return screen.getByRole('menu');
}

beforeEach(() => {
  // Tuesday 15 December 2026, 10:00 SAST.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T08:00:00Z'));
  window.history.replaceState(null, '', '/admin/fixtures?tab=results');
});
afterEach(() => vi.useRealTimers());

describe('"Correct result" in the Results tab', () => {
  it('is offered on a synced result inside the window, and opens the editor on demand', async () => {
    const user = userEvent.setup();
    const h = renderHub();
    expect(h.onLoadCorrection).not.toHaveBeenCalled(); // nothing fetched per card
    const menu = await menuOf(user, 'Spartan Sporting CC v Tongaat CC');
    await user.click(within(menu).getByRole('menuitem', { name: 'Correct result' }));
    expect(await screen.findByText(/Summary scorecard/)).toBeTruthy();
    expect(h.onLoadCorrection).toHaveBeenCalledWith('s1', 'f1');

    await user.click(screen.getByRole('button', { name: 'Review correction' }));
    expect(screen.getByLabelText('Your name (shown in Medicoach’s records)')).toHaveValue(
      'Office Admin',
    );
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await waitFor(() =>
      expect(h.toast).toHaveBeenCalledWith('Result corrected — Alpha CC won by 11 runs'),
    );
    expect(h.onSubmitCorrection.mock.calls[0].slice(0, 2)).toEqual(['s1', 'f1']);
    expect(h.onSubmitCorrection.mock.calls[0][2].actorName).toBe('Office Admin');
    await waitFor(() => expect(screen.queryByText(/Summary scorecard/)).toBeNull());
  });

  it('a replay whose card a scorer has since replaced (currentRev) says a newer version exists', async () => {
    const user = userEvent.setup();
    const h = renderHub(true, {
      onSubmitCorrection: vi.fn().mockResolvedValue({
        ok: true,
        corrected: {
          confirmed: {},
          rev: 4,
          resultText: 'Alpha CC won by 11 runs',
          previousResultText: null,
          result: null,
          replay: true,
          currentRev: 6,
        },
        syncQueued: true,
      } satisfies ResultCorrectionResponse),
    });
    const menu = await menuOf(user, 'Spartan Sporting CC v Tongaat CC');
    await user.click(within(menu).getByRole('menuitem', { name: 'Correct result' }));
    await screen.findByText(/Summary scorecard/);
    await user.click(screen.getByRole('button', { name: 'Review correction' }));
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await waitFor(() =>
      expect(h.toast).toHaveBeenCalledWith(
        'Result corrected — Alpha CC won by 11 runs. A newer version has since been saved in Medicoach',
      ),
    );
  });

  it('is not offered 8 days after the match, nor on a fixture medicoach does not keep', async () => {
    const user = userEvent.setup();
    renderHub();
    let menu = await menuOf(user, 'Ilembe CC v Phoenix CC');
    expect(within(menu).queryByRole('menuitem', { name: 'Correct result' })).toBeNull();
    await user.keyboard('{Escape}');
    menu = await menuOf(user, 'Phoenix CC v Spartan Sporting CC');
    expect(within(menu).queryByRole('menuitem', { name: 'Correct result' })).toBeNull();
  });

  it('"Result missing" offers "Enter result" for a synced game inside the window, titled "Enter result"', async () => {
    const user = userEvent.setup();
    const h = renderHub();
    const missing = screen.getByRole('region', { name: /without a result/i });
    const btn = within(missing).getByRole('button', {
      name: 'Enter the result of Tongaat CC v Ilembe CC',
    });
    expect(btn.textContent).toBe('Enter result');
    await user.click(btn);
    await screen.findByText(/Summary scorecard/);
    expect(h.onLoadCorrection).toHaveBeenCalledWith('s1', 'f4');
    expect(
      screen.getByRole('dialog', { name: /^Enter result · Tongaat CC v Ilembe CC/ }),
    ).toBeTruthy();
  });

  it('the ⋯ item on an existing result stays "Correct result", and so does its dialog title', async () => {
    const user = userEvent.setup();
    renderHub();
    const menu = await menuOf(user, 'Spartan Sporting CC v Tongaat CC');
    await user.click(within(menu).getByRole('menuitem', { name: 'Correct result' }));
    await screen.findByText(/Summary scorecard/);
    expect(
      screen.getByRole('dialog', { name: /^Correct result · Spartan Sporting CC v Tongaat CC/ }),
    ).toBeTruthy();
  });

  it('is not offered on a fixture whose date is still TBC', async () => {
    const user = userEvent.setup();
    renderHub();
    const menu = await menuOf(user, 'Spartan Sporting CC v Ilembe CC');
    expect(within(menu).queryByRole('menuitem', { name: 'Correct result' })).toBeNull();
  });

  it('labels a result scored in medicoach "Scored in Medicoach", not "Live scored"', () => {
    renderHub();
    expect(screen.getAllByText('Scored in Medicoach').length).toBeGreaterThan(0);
    expect(screen.queryByText('Live scored')).toBeNull();
  });

  it('a crash inside the editor shows an error in a dialog; the Results view stays up', async () => {
    const user = userEvent.setup();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A prefill with no fixture block: rendering it throws inside the dialog.
    renderHub(true, {
      onLoadCorrection: vi.fn().mockResolvedValue({ ...testPrefill(), fixture: null }),
    });
    const menu = await menuOf(user, 'Spartan Sporting CC v Tongaat CC');
    await user.click(within(menu).getByRole('menuitem', { name: 'Correct result' }));
    expect((await screen.findByTestId('rc-crashed')).textContent).toMatch(
      /^Something went wrong in the correction editor\. Nothing was sent to Medicoach/,
    );
    // The view behind it is intact.
    expect(
      screen.getByRole('button', { name: 'More for Spartan Sporting CC v Tongaat CC' }),
    ).toBeTruthy();
    const crashed = screen.getByRole('dialog');
    await user.click(within(crashed).getAllByRole('button', { name: 'Close' }).at(-1)!);
    await waitFor(() => expect(screen.queryByTestId('rc-crashed')).toBeNull());
    quiet.mockRestore();
  });

  it('a correction not yet synced back when the poll ended: "Saved in Medicoach" with Sync now', async () => {
    const user = userEvent.setup();
    const onSyncNow = vi.fn().mockResolvedValue({ status: 'ok' });
    renderHub(true, {
      // The stamp medicoach put on the correction; the card still holds the older result.
      correctionsAwaitingSync: { 's1:f1': '2026-12-15T07:59:00Z' },
      onSyncNow,
    });
    const notice = screen.getByTestId('rc-awaiting-sync');
    expect(notice.textContent).toContain(
      'Saved in Medicoach — Smart Club will show it within a few minutes.',
    );
    await user.click(within(notice).getByRole('button', { name: 'Sync now' }));
    expect(onSyncNow).toHaveBeenCalledTimes(1);
  });

  it('no notice once the card holds a result NEWER than the correction (a scorer saved since)', () => {
    renderHub(true, {
      // The card's result (15:30) is later than the correction's stamp (15:00).
      correctionsAwaitingSync: { 's1:f1': '2026-12-12T15:00:00Z' },
      onSyncNow: vi.fn(),
    });
    expect(screen.queryByTestId('rc-awaiting-sync')).toBeNull();
  });

  it('no notice once the card holds the corrected result (same instant, any spelling)', () => {
    renderHub(true, {
      correctionsAwaitingSync: { 's1:f1': '2026-12-12T15:30:00Z' },
      onSyncNow: vi.fn(),
    });
    expect(screen.queryByTestId('rc-awaiting-sync')).toBeNull();
  });

  describe('focus goes back to what opened the dialog when it closes', () => {
    const MORE = 'More for Spartan Sporting CC v Tongaat CC';
    async function openFromMenu(user: ReturnType<typeof userEvent.setup>) {
      const menu = await menuOf(user, 'Spartan Sporting CC v Tongaat CC');
      await user.click(within(menu).getByRole('menuitem', { name: 'Correct result' }));
      await screen.findByText(/Summary scorecard/);
    }
    const closed = () => waitFor(() => expect(screen.queryByText(/Summary scorecard/)).toBeNull());

    it('Escape: back to the row’s "More for …" button', async () => {
      const user = userEvent.setup();
      renderHub();
      await openFromMenu(user);
      await user.keyboard('{Escape}');
      await closed();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: MORE }));
    });

    it('Discard (after an edit): back to the "More for …" button', async () => {
      const user = userEvent.setup();
      renderHub();
      await openFromMenu(user);
      const runs = within(screen.getByTestId('rc-block-total-0')).getByLabelText('Runs');
      await user.clear(runs);
      await user.type(runs, '40');
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await user.click(screen.getByRole('button', { name: 'Discard' }));
      await closed();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: MORE }));
    });

    it('after a confirmed correction: back to the "More for …" button', async () => {
      const user = userEvent.setup();
      const h = renderHub();
      await openFromMenu(user);
      await user.click(screen.getByRole('button', { name: 'Review correction' }));
      await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
      await waitFor(() => expect(h.toast).toHaveBeenCalled());
      await closed();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: MORE }));
    });

    it('Edit: closing the fixture editor puts focus back on its Edit button', async () => {
      const user = userEvent.setup();
      renderHub();
      const name = 'Edit Spartan Sporting CC v Tongaat CC in Premier T20';
      await user.click(screen.getByRole('button', { name }));
      const dialog = await screen.findByRole('dialog', { name: /Edit fixture/ });
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(document.activeElement).toBe(screen.getByRole('button', { name }));
    });

    it('Umpires: closing the appointment dialog puts focus back on the button that opened it', async () => {
      const user = userEvent.setup();
      renderHub(true, { onSaveOfficials: vi.fn().mockResolvedValue({}), umpires: [] });
      // The "Result missing" line carries the officials.
      const name = 'Add umpire to Tongaat CC v Ilembe CC';
      await user.click(screen.getByRole('button', { name }));
      expect(await screen.findByRole('dialog', { name: /Appoint umpires/ })).toBeTruthy();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(document.activeElement).toBe(screen.getByRole('button', { name }));
    });

    it('Remove (a ⋯ item): "Keep it" puts focus back on the "More for …" button', async () => {
      const user = userEvent.setup();
      renderHub();
      const menu = await menuOf(user, 'Spartan Sporting CC v Tongaat CC');
      await user.click(
        within(menu).getByRole('menuitem', { name: 'Remove Spartan Sporting CC v Tongaat CC' }),
      );
      const dialog = await screen.findByRole('dialog', { name: /Remove this fixture/ });
      await user.click(within(dialog).getByRole('button', { name: 'Keep it' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(document.activeElement).toBe(screen.getByRole('button', { name: MORE }));
    });

    it('Close (the ×): back to the direct "Enter result" button', async () => {
      const user = userEvent.setup();
      renderHub();
      const name = 'Enter the result of Tongaat CC v Ilembe CC';
      const missing = screen.getByRole('region', { name: /without a result/i });
      await user.click(within(missing).getByRole('button', { name }));
      await screen.findByText(/Summary scorecard/);
      await user.click(screen.getByTitle('Close'));
      await closed();
      expect(document.activeElement).toBe(screen.getByRole('button', { name }));
    });
  });

  it('"Was" in the review is the result smart club holds, not medicoach’s current one', async () => {
    const user = userEvent.setup();
    renderHub();
    const menu = await menuOf(user, 'Spartan Sporting CC v Tongaat CC');
    await user.click(within(menu).getByRole('menuitem', { name: 'Correct result' }));
    await screen.findByText(/Summary scorecard/);
    await user.click(screen.getByRole('button', { name: 'Review correction' }));
    // The prefill's currentResult is "Alpha CC won by 20 runs"; smart club holds this one.
    expect(screen.getByTestId('rc-was').textContent).toBe('Was: Spartan Sporting CC won by 1 run');
  });

  it('is never offered to a non-admin (no correction handlers)', async () => {
    const user = userEvent.setup();
    renderHub(false);
    const menu = await menuOf(user, 'Spartan Sporting CC v Tongaat CC');
    expect(within(menu).queryByRole('menuitem', { name: 'Correct result' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Enter the result of/ })).toBeNull();
  });
});

describe('"Correct result" on the other tabs', () => {
  it.each([
    ['week', 'This week'],
    ['fixtures', 'All fixtures'],
  ])('?tab=%s (%s): the ⋯ menu offers it wherever the Results tab does', async (tab) => {
    window.history.replaceState(null, '', `/admin/fixtures?tab=${tab}`);
    const user = userEvent.setup();
    const h = renderHub();
    let menu = await menuOf(user, 'Spartan Sporting CC v Tongaat CC');
    expect(within(menu).getByRole('menuitem', { name: 'Correct result' })).toBeTruthy();
    await user.keyboard('{Escape}');
    // A synced game with its result missing: "Enter result".
    menu = await menuOf(user, 'Tongaat CC v Ilembe CC');
    expect(within(menu).queryByRole('menuitem', { name: 'Correct result' })).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: 'Enter result' })).toBeTruthy();
    await user.keyboard('{Escape}');
    // Not synced, or (All fixtures only: it is in no week) a placeholder date: never.
    const never = ['Phoenix CC v Spartan Sporting CC'];
    if (tab === 'fixtures') never.push('Spartan Sporting CC v Ilembe CC');
    for (const match of never) {
      menu = await menuOf(user, match);
      expect(
        within(menu).queryByRole('menuitem', { name: /Correct result|Enter result/ }),
      ).toBeNull();
      await user.keyboard('{Escape}');
    }
    menu = await menuOf(user, 'Spartan Sporting CC v Tongaat CC');
    await user.click(within(menu).getByRole('menuitem', { name: 'Correct result' }));
    await screen.findByText(/Summary scorecard/);
    expect(h.onLoadCorrection).toHaveBeenCalledWith('s1', 'f1');
    expect(
      screen.getByRole('dialog', { name: /^Correct result · Spartan Sporting CC v Tongaat CC/ }),
    ).toBeTruthy();
  });

  it('the Results tab’s "Result missing" line keeps its button and no duplicate menu item', async () => {
    const user = userEvent.setup();
    renderHub();
    const missing = screen.getByRole('region', { name: /without a result/i });
    await user.click(
      within(missing).getByRole('button', { name: 'More for Tongaat CC v Ilembe CC' }),
    );
    expect(
      within(screen.getByRole('menu')).queryByRole('menuitem', { name: 'Enter result' }),
    ).toBeNull();
  });
});

describe('a corrected result on its card', () => {
  const withConfirmation = (confirmation: Record<string, unknown>) => {
    const s = series();
    const f1 = (s.fixtures as unknown as Array<{ result: Record<string, unknown> }>)[0];
    f1.result = { ...f1.result, confirmation };
    return s;
  };
  async function cardText(s: Series) {
    const user = userEvent.setup();
    renderWithProviders(
      <AdminFixtures
        defaultTab="results"
        clubs={clubs}
        allSeries={[s]}
        onUpdateSeries={vi.fn()}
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
        onConfirmResult={vi.fn()}
        onUnconfirmResult={vi.fn()}
      />,
    );
    const confirmed = screen.getByRole('region', { name: 'Confirmed results' });
    await user.click(within(confirmed).getByRole('button', { name: 'Show' }));
    return confirmed.textContent ?? '';
  }

  it('reads "Corrected by …" at the time of the correction', async () => {
    const text = await cardText(
      withConfirmation({
        confirmedAt: '2026-12-14T08:00:00.000Z',
        confirmedBy: 'sub-1',
        confirmedByLabel: 'thandi@example.org',
        note: 'Corrected in Smart Club',
        corrected: { at: '2026-12-13T16:30:00.000Z' },
      }),
    );
    expect(text).toMatch(/✓ Corrected by thandi · /);
    expect(text).not.toMatch(/Confirmed by/);
  });

  it('a correction still syncing back (the pending stand-in) offers no "Undo"', async () => {
    const conf = {
      confirmedAt: '2026-12-14T08:00:00.000Z',
      confirmedBy: '',
      confirmedByLabel: 'thandi@example.org',
      note: 'Corrected in Smart Club',
      corrected: { at: '2026-12-14T08:00:00.000Z' },
    };
    const s = withConfirmation(conf);
    const f1 = (s.fixtures as unknown as Array<{ result: Record<string, unknown> }>)[0];
    f1.result = { ...f1.result, pending: true };
    expect(await cardText(s)).toMatch(/✓ Corrected by thandi/);
    expect(
      screen.queryByRole('button', { name: /Withdraw confirmation of Spartan Sporting CC/ }),
    ).toBeNull();
  });

  it('once synced (not pending) the corrected result can be withdrawn as before', async () => {
    await cardText(
      withConfirmation({
        confirmedAt: '2026-12-14T08:00:00.000Z',
        confirmedBy: 'sub-1',
        confirmedByLabel: 'thandi@example.org',
        corrected: { at: '2026-12-14T08:00:00.000Z' },
      }),
    );
    expect(
      screen.getByRole('button', { name: /Withdraw confirmation of Spartan Sporting CC/ }),
    ).toBeTruthy();
  });

  it('an ordinary confirmation (or an older API with no `corrected`) still reads "Confirmed by …"', async () => {
    const text = await cardText(
      withConfirmation({
        confirmedAt: '2026-12-14T08:00:00.000Z',
        confirmedBy: 'sub-1',
        confirmedByLabel: 'thandi@example.org',
      }),
    );
    expect(text).toMatch(/✓ Confirmed by thandi · /);
    expect(text).not.toMatch(/Corrected by/);
  });
});
