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
    ],
  }) as unknown as Series;

function renderHub(admin = true) {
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
      },
      syncQueued: true,
    } satisfies ResultCorrectionResponse),
    // The signed-in admin's saved name (from /me), threaded down to the dialog.
    myDisplayName: 'Office Admin',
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

  it('is not offered 8 days after the match, nor on a fixture medicoach does not keep', async () => {
    const user = userEvent.setup();
    renderHub();
    let menu = await menuOf(user, 'Ilembe CC v Phoenix CC');
    expect(within(menu).queryByRole('menuitem', { name: 'Correct result' })).toBeNull();
    await user.keyboard('{Escape}');
    menu = await menuOf(user, 'Phoenix CC v Spartan Sporting CC');
    expect(within(menu).queryByRole('menuitem', { name: 'Correct result' })).toBeNull();
  });

  it('"Result missing" offers it for a synced game inside the window', async () => {
    const user = userEvent.setup();
    const h = renderHub();
    const missing = screen.getByRole('region', { name: /without a result/i });
    await user.click(
      within(missing).getByRole('button', { name: 'Correct the result of Tongaat CC v Ilembe CC' }),
    );
    await screen.findByText(/Summary scorecard/);
    expect(h.onLoadCorrection).toHaveBeenCalledWith('s1', 'f4');
  });

  it('is never offered to a non-admin (no correction handlers)', async () => {
    const user = userEvent.setup();
    renderHub(false);
    const menu = await menuOf(user, 'Spartan Sporting CC v Tongaat CC');
    expect(within(menu).queryByRole('menuitem', { name: 'Correct result' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Correct the result of/ })).toBeNull();
  });
});
