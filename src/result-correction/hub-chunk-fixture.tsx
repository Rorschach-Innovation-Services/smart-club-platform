/**
 * Test data only: the admin Results tab with a correctable fixture (Spartan Sporting CC v
 * Tongaat CC, played Sat 12 Dec 2026), for the lazy-chunk tests of the correction editor.
 */
import { screen, within } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { AdminFixtures } from '../admin';
import { renderWithProviders } from '../test-utils';
import type { Club, ResultCorrectionResponse, Series, TenantConfig } from '../types';
import { balancedTestDraft, testPrefill } from './test-prefill';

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

export function renderHub(admin = true, extra: Record<string, unknown> = {}) {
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

export async function openFromMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    screen.getByRole('button', { name: 'More for Spartan Sporting CC v Tongaat CC' }),
  );
  await user.click(
    within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Correct result' }),
  );
}
