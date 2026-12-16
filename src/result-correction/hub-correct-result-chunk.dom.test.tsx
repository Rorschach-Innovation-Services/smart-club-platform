/**
 * The correction editor is a lazy chunk. While it loads, the dialog's shell says "Loading…"
 * (never a blank screen); if it fails to load (a dropped connection, or a deploy removed the
 * old chunk) the crash dialog says so, Sentry gets it tagged `chunk-load` (not a code crash),
 * and "Try again" imports it afresh.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AdminFixtures } from '../admin';
import { Sentry } from '../sentry';
import { renderWithProviders } from '../test-utils';
import type { Club, ResultCorrectionResponse, Series, TenantConfig } from '../types';
import { balancedTestDraft, testPrefill } from './test-prefill';

vi.mock('../sentry', () => ({ Sentry: { captureMessage: vi.fn(), captureException: vi.fn() } }));

/** How the next import of the editor's chunk goes: held, failing, or through. */
const chunk = vi.hoisted(() => {
  let release: () => void = () => {};
  return {
    fail: false,
    gate: Promise.resolve() as Promise<void>,
    hold() {
      this.gate = new Promise<void>((r) => (release = r));
    },
    release: () => release(),
  };
});
vi.mock('./CorrectResultDialog', async (importOriginal) => {
  await chunk.gate;
  if (chunk.fail)
    throw new TypeError(
      'Failed to fetch dynamically imported module: /assets/CorrectResultDialog-abc.js',
    );
  return importOriginal();
});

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

async function openFromMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    screen.getByRole('button', { name: 'More for Spartan Sporting CC v Tongaat CC' }),
  );
  await user.click(
    within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Correct result' }),
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T08:00:00Z'));
  window.history.replaceState(null, '', '/admin/fixtures?tab=results');
});
afterEach(() => vi.useRealTimers());

// One scenario: the lazy component lives in FixturesHub's module scope, so the first load that
// succeeds is cached for the rest of the file.
describe('the correction editor as a lazy chunk', () => {
  it('fails to load: its own copy, tagged chunk-load in Sentry; Try again shows the "Loading…" shell, then the editor', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    chunk.fail = true;
    const user = userEvent.setup();
    renderHub();
    await openFromMenu(user);
    const crashed = await screen.findByTestId('rc-crashed');
    expect(crashed.textContent).toMatch(/^The correction editor couldn’t be loaded/);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { feature: 'result-correction', crash: 'chunk-load' },
      }),
    );
    // The network is back, but slow: the retry's import is held.
    chunk.fail = false;
    chunk.hold();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Try again' }));
    const shell = await screen.findByTestId('rc-chunk-loading');
    expect(shell.textContent).toBe('Loading…');
    expect(
      screen.getByRole('dialog', { name: /^Correct result · Spartan Sporting CC v Tongaat CC/ }),
    ).toBeTruthy();
    chunk.release();
    expect(await screen.findByText(/Summary scorecard/)).toBeTruthy();
    expect(screen.queryByTestId('rc-chunk-loading')).toBeNull();
    quiet.mockRestore();
  });
});
