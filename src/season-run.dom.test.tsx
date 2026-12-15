/**
 * SeasonRunsPanel — the admin's stage-by-stage walk through a structured competition.
 *
 * This is the surface with the least prior coverage and the most at stake: relegation and
 * a points handover are decided here, and the platform has no results model, so a human
 * confirms every standings-dependent stage. The tests below drive the two multi-stage
 * shapes the source documents actually describe:
 *
 *   - the KZNCU mid-season SWAP — Top Six 6th ↔ Bottom Six 1st, points moving with the
 *     POSITION rather than the team
 *   - seeded pools → CROSS-POOL semis, where the order inside each pool is load-bearing
 *     because the bracket pairs A1 against B2
 *
 * Both are `manual` entrants carrying a DerivationNote: the rule is recorded, prefilled
 * and audited, but never executed. That is the honest design, and these assert it holds.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { currentSeasonLabel } from './data';
import { ApiError } from './api';
import { SeasonRunsPanel, StartSeasonModal } from './season-run';
import { networkErrorMessage } from './error-copy';
import { materialiseRun } from '../packages/engine/src/run';
import { leagueParticipants } from '../packages/engine/src/leagues';
import { addDays, formatIsoDate, todayIso } from '../packages/engine/src/calendar';
import type {
  Club,
  CompetitionStructure,
  League,
  SeasonCalendar,
  SeasonRun,
  Series,
  StageSpec,
  TenantConfig,
} from './types';

// Block 2 ends far enough ahead that "today" never ends the calendar.
const calendar: SeasonCalendar = {
  id: 'cal',
  label: '2026/27',
  blocks: [
    { id: 'b1', label: 'Block 1', start: '2026-09-12', end: '2026-12-12' },
    { id: 'b2', label: 'Block 2', start: '2027-01-16', end: '2099-03-27' },
  ],
  breaks: [{ label: 'Festive break', start: '2026-12-13', end: '2027-01-15' }],
  excludeDates: [],
};

/** Twelve single-side clubs, enough for a 6/6 split — all affiliated, so the gate passes. */
const clubs = Array.from({ length: 12 }, (_, i) => ({
  id: `c${i + 1}`,
  name: `Club ${i + 1}`,
  leagues: ['premier'],
  affiliation: 'complete',
  ground: { venue: `Ground ${i + 1}`, lat: -29.8 - i / 100, lon: 31 + i / 100 },
})) as unknown as Club[];

const stage = (over: Partial<StageSpec>): StageSpec =>
  ({
    id: 's1',
    name: 'Stage',
    format: { kind: 'round-robin', legs: 1 },
    entrants: { kind: 'all-registered' },
    schedule: { blockIndex: 0, cadence: { kind: 'weekly' } },
    ...over,
  }) as StageSpec;

/** Premier Men 50 Over: two groups of six, double round robin, then a swap + final round. */
const SPLIT_LEAGUE: CompetitionStructure = {
  id: 'split',
  name: 'Split league with mid-season swap',
  version: 1,
  stages: [
    stage({
      id: 'double-round',
      name: 'Double round',
      format: { kind: 'round-robin', legs: 2 },
      entrants: { kind: 'manual', groups: { kind: 'sizes', sizes: [6, 6] } },
      groupLabels: ['Top Six', 'Bottom Six'],
    }),
    stage({
      id: 'final-round',
      name: 'Final round',
      format: { kind: 'round-robin', legs: 1 },
      entrants: {
        kind: 'manual',
        groups: { kind: 'sizes', sizes: [6, 6] },
        derivedFrom: {
          rule: 'swap',
          fromStage: 'double-round',
          detail: 'Top Six 6th ↔ Bottom Six 1st, points carried',
          carryPoints: true,
        },
      },
      groupLabels: ['Top Six', 'Bottom Six'],
      schedule: { blockIndex: 1, cadence: { kind: 'weekly' } },
    }),
  ],
} as unknown as CompetitionStructure;

/** Premier Men T20: two seeded pools of six, then a cross-pool knockout. */
const POOLS_THEN_CROSS: CompetitionStructure = {
  id: 'pools',
  name: 'Seeded groups → cross-group semis → final',
  version: 1,
  stages: [
    stage({
      id: 'pools',
      name: 'Pools',
      entrants: { kind: 'seeded-split', method: 'snake', groups: { kind: 'even', count: 2 } },
      groupLabels: ['Pool A', 'Pool B'],
    }),
    stage({
      id: 'semis',
      name: 'Semi-finals',
      format: { kind: 'knockout', pairing: 'cross-pool' },
      entrants: {
        kind: 'manual',
        derivedFrom: {
          rule: 'from-standings',
          fromStage: 'pools',
          detail: 'Top two from each pool',
        },
      },
      schedule: { blockIndex: 1, cadence: { kind: 'weekly' } },
    }),
  ],
} as unknown as CompetitionStructure;

const league = (structureId: string): League =>
  ({
    key: 'premier',
    label: 'Premier League',
    group: 'Senior',
    district: 'All districts',
    setup: { structureId, calendarId: 'cal' },
  }) as unknown as League;

const run = (structure: CompetitionStructure, over: Partial<SeasonRun> = {}): SeasonRun =>
  ({
    id: 'run-1',
    leagueKey: 'premier',
    seasonLabel: '2026/27',
    structureSnapshot: structure,
    calendarSnapshot: calendar,
    stages: [],
    version: 1,
    ...over,
  }) as unknown as SeasonRun;

const setup = (
  structure: CompetitionStructure,
  runs: SeasonRun[],
  opts: {
    series?: Series[];
    /** The LIVE structures — a newer version than the run's snapshot shows the banner. */
    structures?: CompetitionStructure[];
    onRebaseRun?: ReturnType<typeof vi.fn>;
    onFetchRun?: ReturnType<typeof vi.fn>;
    /** The structure the league is set up on now; defaults to the run's own. */
    leagueStructureId?: string;
  } = {},
) => {
  const onPatchRun = vi.fn().mockResolvedValue(undefined);
  const onGenerate = vi.fn().mockResolvedValue(undefined);
  const onOpenLauncher = vi.fn();
  const onDeleteRun = vi.fn();
  const user = userEvent.setup();
  const panel = (r: SeasonRun[], series: Series[]) => (
    <SeasonRunsPanel
      clubs={clubs}
      allLeagues={[league(opts.leagueStructureId ?? structure.id)]}
      allSeries={series}
      runs={r}
      onOpenLauncher={onOpenLauncher}
      onPatchRun={onPatchRun}
      onGenerate={onGenerate}
      onDeleteRun={onDeleteRun}
      structures={opts.structures}
      onRebaseRun={opts.onRebaseRun}
      onFetchRun={opts.onFetchRun}
    />
  );
  let currentSeries = opts.series ?? [];
  const { rerender } = render(panel(runs, currentSeries));
  /** Re-render with a new `runs` array — same props otherwise — to see what the admin
   *  sees after a PATCH actually lands, rather than only inspecting the call args. Pass
   *  `series` to also swap the series list (e.g. after a generate). */
  const rerenderRuns = (r: SeasonRun[], series?: Series[]) => {
    if (series) currentSeries = series;
    rerender(panel(r, currentSeries));
  };
  return { user, onPatchRun, onGenerate, onOpenLauncher, onDeleteRun, rerenderRuns };
};

/** The open modal. Every confirm-form query scopes to it — the stage card behind it
 *  carries the same button labels. */
const dialog = () => screen.getByRole('dialog');

const openConfirm = async (user: ReturnType<typeof userEvent.setup>, stageName: RegExp) => {
  const card = screen.getByRole('heading', { name: stageName }).closest('div')!.parentElement!;
  await user.click(
    within(card).getByRole('button', { name: /confirm entrants|edit entrants|change entrants/i }),
  );
};

/** Every "Group" picker in the confirm table, one per side, in participant order. */
const groupPickers = () => within(dialog()).getAllByRole('combobox');
const confirmBtn = () => within(dialog()).getByRole('button', { name: /confirm entrants/i });

/** The stage timeline's current step (Awaiting entrants / Ready / Generated / Released). */
const currentStep = (scope?: HTMLElement) =>
  (scope ? within(scope) : screen).getByRole('listitem', { current: 'step' });

beforeEach(() => vi.clearAllMocks());

describe('a stage that needs a human — the rule is shown, never executed', () => {
  it('states the swap rule verbatim so the admin knows what to enter', async () => {
    const { user } = setup(SPLIT_LEAGUE, [
      run(SPLIT_LEAGUE, {
        stages: [
          {
            specId: 'double-round',
            status: 'generated',
            groups: [
              { id: 'g0', label: 'Top Six', entrants: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] },
              { id: 'g1', label: 'Bottom Six', entrants: ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'] },
            ],
            audit: [],
          },
        ],
      }),
    ]);

    await openConfirm(user, /^Final round · /);

    expect(
      within(dialog()).getByText(/Top Six 6th ↔ Bottom Six 1st, points carried/),
    ).toBeVisible();
    expect(
      within(dialog()).getByText(/points move with the position, not the team/i),
    ).toBeVisible();
  });

  it('asks for carried points per side, because nothing can compute them', async () => {
    const { user } = setup(SPLIT_LEAGUE, [
      run(SPLIT_LEAGUE, {
        stages: [
          {
            specId: 'double-round',
            status: 'generated',
            groups: [
              { id: 'g0', label: 'Top Six', entrants: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] },
              { id: 'g1', label: 'Bottom Six', entrants: ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'] },
            ],
            audit: [],
          },
        ],
      }),
    ]);

    await openConfirm(user, /^Final round · /);
    expect(within(dialog()).getByRole('columnheader', { name: /carried points/i })).toBeVisible();
  });

  it('records the confirmed groups and the points handover on the run', async () => {
    const { user, onPatchRun } = setup(SPLIT_LEAGUE, [
      run(SPLIT_LEAGUE, {
        stages: [
          {
            specId: 'double-round',
            status: 'generated',
            groups: [
              { id: 'g0', label: 'Top Six', entrants: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] },
              { id: 'g1', label: 'Bottom Six', entrants: ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'] },
            ],
            audit: [],
          },
        ],
      }),
    ]);

    await openConfirm(user, /^Final round · /);
    // Perform the swap by hand, exactly as the rule describes: club 6 down, club 7 up.
    await user.selectOptions(groupPickers()[5], '1');
    await user.selectOptions(groupPickers()[6], '0');
    // The relegated side takes on the promoted side's points, by POSITION.
    const pointsBoxes = within(dialog()).getAllByRole('spinbutton');
    await user.clear(pointsBoxes[5]);
    await user.type(pointsBoxes[5], '18');
    await user.click(confirmBtn());

    const patch = onPatchRun.mock.calls[0][1];
    const finalRound = patch.stages.find((s: { specId: string }) => s.specId === 'final-round');
    expect(finalRound.groups[0].entrants).toContain('c7');
    expect(finalRound.groups[0].entrants).not.toContain('c6');
    expect(finalRound.groups[1].entrants).toContain('c6');
    expect(finalRound.carriedPoints).toMatchObject({ c6: 18 });
  });
});

describe('the confirm form refuses a season that would generate nothing', () => {
  const readyRun = () =>
    run(SPLIT_LEAGUE, {
      stages: [
        {
          specId: 'double-round',
          status: 'generated',
          groups: [
            { id: 'g0', label: 'Top Six', entrants: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] },
            { id: 'g1', label: 'Bottom Six', entrants: ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'] },
          ],
          audit: [],
        },
      ],
    });

  it('blocks an empty group — the structure asked for it and nobody is in it', async () => {
    const { user, onPatchRun } = setup(SPLIT_LEAGUE, [readyRun()]);
    await openConfirm(user, /^Final round · /);

    // Empty the Bottom Six entirely.
    for (const i of [6, 7, 8, 9, 10, 11]) await user.selectOptions(groupPickers()[i], '');

    expect(within(dialog()).getByText(/Bottom Six has no sides/i)).toBeVisible();
    expect(confirmBtn()).toBeDisabled();
    expect(onPatchRun).not.toHaveBeenCalled();
  });

  it('blocks a group of one, which would play nobody', async () => {
    const { user } = setup(SPLIT_LEAGUE, [readyRun()]);
    await openConfirm(user, /^Final round · /);

    for (const i of [7, 8, 9, 10, 11]) await user.selectOptions(groupPickers()[i], '');

    expect(
      within(dialog()).getByText(/Bottom Six has one side — it would play nobody/i),
    ).toBeVisible();
    expect(confirmBtn()).toBeDisabled();
  });

  it('flags a group that does not match the size the structure asks for', async () => {
    const { user } = setup(SPLIT_LEAGUE, [readyRun()]);
    await openConfirm(user, /^Final round · /);

    await user.selectOptions(groupPickers()[11], '0'); // 7 in the Top Six, 5 in the Bottom

    expect(
      within(dialog()).getByText(/Top Six has 7 sides; the structure expects 6/i),
    ).toBeVisible();
  });

  it('lets a side sit the competition out without trapping the form', async () => {
    // "Not playing" is legitimate — a club entered in the league but not this competition.
    // Blocking on it made the option a trap with no way back.
    const { user, onPatchRun } = setup(SPLIT_LEAGUE, [
      run(SPLIT_LEAGUE, {
        stages: [
          {
            specId: 'double-round',
            status: 'generated',
            groups: [
              { id: 'g0', label: 'Top Six', entrants: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] },
              { id: 'g1', label: 'Bottom Six', entrants: ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'] },
            ],
            audit: [],
          },
        ],
      }),
    ]);
    await openConfirm(user, /^Final round · /);

    await user.selectOptions(groupPickers()[11], ''); // c12 sits out
    await user.selectOptions(groupPickers()[0], '1'); // rebalance to 5 / 6

    expect(within(dialog()).getByText(/1 not playing/i)).toBeVisible();
    // Size mismatch is a warning about the structure, not about "not playing" itself.
    await user.selectOptions(groupPickers()[0], '0');
    expect(
      within(dialog()).getByText(/Bottom Six has 5 sides; the structure expects 6/i),
    ).toBeVisible();
    expect(onPatchRun).not.toHaveBeenCalled();
  });
});

describe('cross-pool — the order inside a pool is load-bearing', () => {
  const pooledRun = () =>
    run(POOLS_THEN_CROSS, {
      stages: [
        {
          specId: 'pools',
          status: 'generated',
          groups: [
            { id: 'g0', label: 'Pool A', entrants: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] },
            { id: 'g1', label: 'Pool B', entrants: ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'] },
          ],
          audit: [],
        },
      ],
    });

  it('asks for a finishing position, not just which pool a side was in', async () => {
    const { user } = setup(POOLS_THEN_CROSS, [pooledRun()]);
    await openConfirm(user, /^Pools · /);

    // The bracket pairs the winner of A against the runner-up of B, so registration
    // order is not a ranking of anything and must not decide the semi-finals.
    expect(within(dialog()).getByText(/order matters here/i)).toBeVisible();
    expect(within(dialog()).getByRole('columnheader', { name: /position/i })).toBeVisible();
  });

  it('refuses two sides in the same position', async () => {
    const { user } = setup(POOLS_THEN_CROSS, [pooledRun()]);
    await openConfirm(user, /^Pools · /);

    const positions = within(dialog()).getAllByRole('spinbutton');
    await user.clear(positions[1]);
    await user.type(positions[1], '1'); // now two sides claim 1st in Pool A

    expect(within(dialog()).getByText(/Pool A has two sides in the same position/i)).toBeVisible();
    expect(confirmBtn()).toBeDisabled();
  });

  it('stores each pool in the confirmed finishing order', async () => {
    const { user, onPatchRun } = setup(POOLS_THEN_CROSS, [pooledRun()]);
    await openConfirm(user, /^Pools · /);

    // Reverse Pool A: the side registered last finished first.
    const positions = within(dialog()).getAllByRole('spinbutton');
    await user.clear(positions[0]);
    await user.type(positions[0], '6');
    await user.clear(positions[5]);
    await user.type(positions[5], '1');
    await user.click(confirmBtn());

    const patch = onPatchRun.mock.calls[0][1];
    const pools = patch.stages.find((s: { specId: string }) => s.specId === 'pools');
    expect(pools.groups[0].entrants[0]).toBe('c6');
    expect(pools.groups[0].entrants[5]).toBe('c1');
  });
});

/* ─────────────────────────────────────────────────────────────────────────────
   Seeded knockouts and non-adjacent cross-pool derivation (the Kingsmead shape) also
   get the Position column and ranked ordering — `ranked` in season-run.tsx is set for
   BOTH a stage that feeds a cross-pool draw AND a seeded knockout in its own right, and
   `feedsPoolKnockout`/`crossPoolSourceStage` (structure.ts) resolve via
   `derivedFrom.fromStage` past an intervening stage, not just the adjacent one.
   ───────────────────────────────────────────────────────────────────────────── */

describe('the Position column also appears on a seeded knockout and a non-adjacent feeder', () => {
  const KNOCKOUT_SEEDED: CompetitionStructure = {
    id: 'cup',
    name: 'Seeded knockout',
    version: 1,
    stages: [
      stage({
        id: 'ko',
        name: 'Cup',
        format: { kind: 'knockout', pairing: 'seeded' },
        entrants: { kind: 'manual' },
      }),
    ],
  } as unknown as CompetitionStructure;

  const generatedKnockoutRun = () =>
    run(KNOCKOUT_SEEDED, {
      stages: [
        {
          specId: 'ko',
          status: 'generated',
          groups: [{ id: 'g0', label: 'Group A', entrants: ['c1', 'c2', 'c3', 'c4'] }],
          audit: [],
        },
      ],
    });

  it('asks a seeded knockout for the seed line, not just who is in the draw', async () => {
    const { user } = setup(KNOCKOUT_SEEDED, [generatedKnockoutRun()]);
    await openConfirm(user, /^Cup · /);

    expect(within(dialog()).getByText(/seeded knockout/i)).toBeVisible();
    expect(within(dialog()).getByRole('columnheader', { name: /position/i })).toBeVisible();
  });

  it('reordering a knockout’s positions before confirming reorders the resulting seed line', async () => {
    const { user, onPatchRun } = setup(KNOCKOUT_SEEDED, [generatedKnockoutRun()]);
    await openConfirm(user, /^Cup · /);

    const positions = within(dialog()).getAllByRole('spinbutton');
    // Swap seed 1 and seed 2 — c1 was first, c2 second.
    await user.clear(positions[0]);
    await user.type(positions[0], '2');
    await user.clear(positions[1]);
    await user.type(positions[1], '1');
    await user.click(confirmBtn());

    const ko = onPatchRun.mock.calls[0][1].stages.find(
      (s: { specId: string }) => s.specId === 'ko',
    );
    expect(ko.groups[0].entrants[0]).toBe('c2');
    expect(ko.groups[0].entrants[1]).toBe('c1');
  });

  /** The Kingsmead shape: Pools → an unrelated Streams stage → a cross-pool Cup that
   *  names Pools directly via `derivedFrom.fromStage`, two stages back. */
  const KINGSMEAD_SHAPE: CompetitionStructure = {
    id: 'kingsmead',
    name: 'Kingsmead shape',
    version: 1,
    stages: [
      stage({
        id: 'pools',
        name: 'Pools',
        entrants: { kind: 'seeded-split', method: 'snake', groups: { kind: 'even', count: 2 } },
        groupLabels: ['Pool A', 'Pool B'],
      }),
      stage({
        id: 'streams',
        name: 'Streams',
        entrants: { kind: 'all-registered' },
      }),
      stage({
        id: 'cup',
        name: 'Kingsmead Cup',
        format: { kind: 'knockout', pairing: 'cross-pool' },
        entrants: {
          kind: 'manual',
          derivedFrom: { rule: 'from-standings', fromStage: 'pools', detail: 'Top two per pool' },
        },
        schedule: { blockIndex: 1, cadence: { kind: 'weekly' } },
      }),
    ],
  } as unknown as CompetitionStructure;

  it('still asks Pools for finishing positions when the stage it feeds is two stages ahead', async () => {
    const { user } = setup(KINGSMEAD_SHAPE, [
      run(KINGSMEAD_SHAPE, {
        stages: [
          {
            specId: 'pools',
            status: 'generated',
            groups: [
              { id: 'g0', label: 'Pool A', entrants: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] },
              { id: 'g1', label: 'Pool B', entrants: ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'] },
            ],
            audit: [],
          },
        ],
      }),
    ]);
    await openConfirm(user, /^Pools · /);

    // Not adjacent — Streams sits between Pools and the Cup — but the derivation names
    // Pools directly, so it still gets ranked ordering.
    expect(within(dialog()).getByText(/order matters here/i)).toBeVisible();
    expect(within(dialog()).getByRole('columnheader', { name: /position/i })).toBeVisible();
  });

  it('does not ask the intervening Streams stage for a ranking — nothing draws from it', async () => {
    const { user } = setup(KINGSMEAD_SHAPE, [
      run(KINGSMEAD_SHAPE, {
        stages: [
          { specId: 'pools', status: 'ready', groups: [], audit: [] },
          {
            specId: 'streams',
            status: 'generated',
            groups: [{ id: 'g0', label: 'Group A', entrants: ['c1', 'c2'] }],
            audit: [],
          },
        ],
      }),
    ]);
    await openConfirm(user, /^Streams · /);
    expect(within(dialog()).queryByText(/order matters here/i)).toBeNull();
    expect(within(dialog()).queryByRole('columnheader', { name: /position/i })).toBeNull();
  });
});

/* ─────────────────────────────────────────────────────────────────────────────
   Order-sensitive staleness (season-run.tsx `confirmEntrants`): a knockout stage's own
   order IS the seed line, so a pure reorder must invalidate its already-generated
   fixtures. A round-robin FEEDER stage is the opposite — its own fixtures don't depend
   on the finishing-position order the admin is asked for (that order is only load-
   bearing for the LATER cross-pool stage reading it), so a pure reorder there must not
   flip a generated stage back to "needs regenerating".
   ───────────────────────────────────────────────────────────────────────────── */

describe('order-sensitive staleness — a pure reorder on a knockout invalidates it, a pool it does not', () => {
  const KNOCKOUT_SEEDED: CompetitionStructure = {
    id: 'cup',
    name: 'Seeded knockout',
    version: 1,
    stages: [
      stage({
        id: 'ko',
        name: 'Cup',
        format: { kind: 'knockout', pairing: 'seeded' },
        entrants: { kind: 'manual' },
      }),
    ],
  } as unknown as CompetitionStructure;

  const generatedKnockoutRun = () =>
    run(KNOCKOUT_SEEDED, {
      stages: [
        {
          specId: 'ko',
          status: 'generated',
          // A `seriesId` on the group is what turns a 'ready' status back into the
          // "Needs regenerating" signal (`staleEntrants` in season-run.tsx) — a
          // generated stage's fixtures live in a series, so there is something to
          // regenerate.
          groups: [
            { id: 'g0', label: 'Group A', entrants: ['c1', 'c2', 'c3', 'c4'], seriesId: 'ser-ko' },
          ],
          audit: [],
        },
      ],
    });

  it('reordering a knockout’s confirmed seed line marks it stale, and Regenerate reappears', async () => {
    const { user, onPatchRun, rerenderRuns } = setup(KNOCKOUT_SEEDED, [generatedKnockoutRun()]);
    // Starting state: generated, nothing to regenerate.
    expect(currentStep()).toHaveTextContent(/^Generated/);
    expect(screen.queryByText(/needs regenerating/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /regenerate \d+ fixtures/i })).toBeNull();

    await openConfirm(user, /^Cup · /);
    const positions = within(dialog()).getAllByRole('spinbutton');
    await user.clear(positions[0]);
    await user.type(positions[0], '2');
    await user.clear(positions[1]);
    await user.type(positions[1], '1');
    await user.click(confirmBtn());

    const patch = onPatchRun.mock.calls[0][1];
    const ko = patch.stages.find((s: { specId: string }) => s.specId === 'ko');
    // Order changed for a KNOCKOUT — a real change, so it drops out of 'generated'.
    expect(ko.status).toBe('ready');

    // Apply the patch the way a successful PATCH would, and see what the admin sees.
    rerenderRuns([run(KNOCKOUT_SEEDED, { stages: patch.stages })]);

    expect(screen.getByText(/needs regenerating/i)).toBeVisible();
    expect(screen.getByRole('button', { name: /regenerate \d+ fixtures/i })).toBeVisible();
  });

  const generatedPoolsRun = () =>
    run(POOLS_THEN_CROSS, {
      stages: [
        {
          specId: 'pools',
          status: 'generated',
          groups: [
            {
              id: 'g0',
              label: 'Pool A',
              entrants: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'],
              seriesId: 'ser-a',
            },
            {
              id: 'g1',
              label: 'Pool B',
              entrants: ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'],
              seriesId: 'ser-b',
            },
          ],
          audit: [],
        },
      ],
    });

  it('reordering a feeder pool’s finishing positions leaves it generated — set-compare preserved', async () => {
    const { user, onPatchRun, rerenderRuns } = setup(POOLS_THEN_CROSS, [generatedPoolsRun()]);
    expect(screen.queryByText(/needs regenerating/i)).toBeNull();

    await openConfirm(user, /^Pools · /);
    // Reverse the finishing order within Pool A — same six sides, different positions.
    const positions = within(dialog()).getAllByRole('spinbutton');
    await user.clear(positions[0]);
    await user.type(positions[0], '6');
    await user.clear(positions[5]);
    await user.type(positions[5], '1');
    await user.click(confirmBtn());

    const patch = onPatchRun.mock.calls[0][1];
    const pools = patch.stages.find((s: { specId: string }) => s.specId === 'pools');
    // MEMBERSHIP is unchanged — only the position within the group — so a round-robin
    // feeder's own generated fixtures are not considered stale by this.
    expect(pools.status).toBe('generated');

    rerenderRuns([run(POOLS_THEN_CROSS, { stages: patch.stages })]);
    expect(screen.queryByText(/needs regenerating/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /regenerate \d+ fixtures/i })).toBeNull();
  });
});

describe('a write that loses a race says so in words, inline', () => {
  it('a confirm refused by a version race shows the refreshed-season line, not the boilerplate', async () => {
    const { user, onPatchRun } = setup(POOLS_THEN_CROSS, [run(POOLS_THEN_CROSS)]);
    onPatchRun.mockRejectedValueOnce(new ApiError(409, 'season run changed; refetch'));
    await openConfirm(user, /^Pools · /);
    await user.click(confirmBtn());

    expect(
      await within(dialog()).findByText(
        'Someone else changed this season at the same time. It has been refreshed — check it and try again.',
      ),
    ).toBeVisible();
    expect(screen.queryByText(/refetch/)).toBeNull();
  });
});

describe('the audit trail — who decided the relegation', () => {
  it('records an accepted suggestion as accepted', async () => {
    const { user, onPatchRun } = setup(POOLS_THEN_CROSS, [run(POOLS_THEN_CROSS)]);
    await openConfirm(user, /^Pools · /);
    await user.click(confirmBtn());

    const entry = onPatchRun.mock.calls[0][1].stages[0].audit.at(-1);
    expect(entry.accepted).toBe(true);
    expect(entry.at).toEqual(expect.any(String));
  });

  it('records an overridden suggestion as overridden', async () => {
    const { user, onPatchRun } = setup(POOLS_THEN_CROSS, [run(POOLS_THEN_CROSS)]);
    await openConfirm(user, /^Pools · /);

    // Reordering inside a pool IS an override: for a cross-pool bracket the order is
    // the decision, so A1-v-B2 changing is exactly what the trail has to record.
    // A snake split of 12 into two puts clubs 1 and 4 both in Pool A, 1st and 2nd —
    // swapping THOSE avoids colliding with a position held in the other pool.
    const positions = within(dialog()).getAllByRole('spinbutton');
    await user.clear(positions[3]);
    await user.type(positions[3], '1');
    await user.clear(positions[0]);
    await user.type(positions[0], '2');
    await user.click(confirmBtn());

    expect(onPatchRun.mock.calls[0][1].stages[0].audit.at(-1).accepted).toBe(false);
  });

  it('keeps earlier audit entries exactly as they were stored', async () => {
    // Re-confirming replays the whole array to the server. Restamping the prefix with the
    // current actor and time would rewrite history — which is the one thing an audit
    // trail must never do, and is what this records relegation decisions for.
    const prior = {
      by: 'first@union',
      at: '2026-07-01T09:00:00.000Z',
      prefill: [],
      accepted: true,
    };
    const { user, onPatchRun } = setup(POOLS_THEN_CROSS, [
      run(POOLS_THEN_CROSS, {
        stages: [
          {
            specId: 'pools',
            status: 'generated',
            groups: [
              { id: 'g0', label: 'Pool A', entrants: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] },
              { id: 'g1', label: 'Pool B', entrants: ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'] },
            ],
            audit: [prior],
          },
        ],
      }),
    ]);

    await openConfirm(user, /^Pools · /);
    await user.click(confirmBtn());

    const audit = onPatchRun.mock.calls[0][1].stages[0].audit;
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject(prior);
  });
});

/* ─────────────────────────────────────────────────────────────────────────────
   Semi-final pairing, chosen per season. The structure names a default (cross- or
   within-group); the union may decide the other way when the qualifiers are confirmed.
   The choice is stored on the StageRun as `pairingOverride` (omitted when it matches
   the structure), recorded on the audit entry, and — because the stage's materialised
   bracket now differs from the generated series — flips a generated stage to
   "Needs regenerating".
   ───────────────────────────────────────────────────────────────────────────── */

/** Two pools of six, top two from each into cross-group semis in the next block. */
const POOLS_TOP_TWO: CompetitionStructure = {
  id: 'pools-q2',
  name: 'Pools → semis → final',
  version: 1,
  stages: [
    stage({
      id: 'pools',
      name: 'Pools',
      entrants: { kind: 'seeded-split', method: 'snake', groups: { kind: 'even', count: 2 } },
      groupLabels: ['Pool A', 'Pool B'],
    }),
    stage({
      id: 'semis',
      name: 'Semi-finals',
      format: { kind: 'knockout', pairing: 'cross-pool' },
      entrants: {
        kind: 'manual',
        derivedFrom: {
          rule: 'from-standings',
          fromStage: 'pools',
          detail: 'Top two from each pool',
          qualifiersPerGroup: 2,
        },
      },
      schedule: { blockIndex: 1, cadence: { kind: 'weekly' } },
    }),
  ],
} as unknown as CompetitionStructure;

const poolsConfirmed = {
  specId: 'pools',
  status: 'generated' as const,
  groups: [
    { id: 'g0', label: 'Pool A', entrants: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] },
    { id: 'g1', label: 'Pool B', entrants: ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'] },
  ],
  audit: [],
};

/** The card for one stage, found by its heading. */
const cardFor = (name: RegExp) =>
  screen.getByRole('heading', { name }).closest('div')!.parentElement!;

/**
 * The series a generate call would have written. `onGenerate` is handed only the run and
 * the stage (the server materialises it, ADR 0014), so this materialises the same way with
 * the shared engine over the test's clubs.
 */
const seriesFromGenerate = (
  call: unknown[],
  over: Partial<Series> = {},
): { series: Series[]; groups: Array<{ id: string; seriesId: string }> } => {
  const [genRun, stageSpec] = call as [SeasonRun, StageSpec];
  const index = genRun.structureSnapshot.stages.findIndex((x) => x.id === stageSpec.id);
  const m = materialiseRun(genRun, leagueParticipants(clubs, genRun.leagueKey)).materialisations[
    index
  ];
  if (m.status !== 'ready') throw new Error(`stage ${stageSpec.id} is not ready to generate`);
  const series = m.groups.map(
    (g) =>
      ({
        id: `s-${genRun.id}-${stageSpec.id}-${g.id}`,
        name: stageSpec.name,
        fixtures: g.fixtures,
        teams: g.entrants,
        released: false,
        seasonRunId: genRun.id,
        stageSpecId: stageSpec.id,
        groupId: g.id,
        version: 1,
        ...over,
      }) as unknown as Series,
  );
  return {
    series,
    groups: m.groups.map((g) => ({
      id: g.id,
      seriesId: `s-${genRun.id}-${stageSpec.id}-${g.id}`,
    })),
  };
};

describe('semi-final pairing — the union decides within- or cross-group per season', () => {
  it('previews the first round live and stores the choice as a pairing override', async () => {
    const { user, onPatchRun } = setup(POOLS_TOP_TWO, [
      run(POOLS_TOP_TWO, { stages: [poolsConfirmed] }),
    ]);
    await openConfirm(user, /^Semi-finals · /);

    // The structure's default is pre-selected, and its bracket is previewed: A1 v B2.
    expect(within(dialog()).getByRole('radio', { name: /structure default/i })).toBeChecked();
    expect(within(dialog()).getByText(/first round:/i).parentElement).toHaveTextContent(
      /Club 1 v Club 8/,
    );

    await user.click(within(dialog()).getByRole('radio', { name: /^within-group/i }));
    // Now each pool's qualifiers meet each other first: A1 v A2, B1 v B2.
    const preview = within(dialog()).getByText(/first round:/i).parentElement!;
    expect(preview).toHaveTextContent(/Club 1 v Club 2/);
    expect(preview).toHaveTextContent(/Club 7 v Club 8/);

    await user.click(confirmBtn());
    const semis = onPatchRun.mock.calls[0][1].stages.find(
      (s: { specId: string }) => s.specId === 'semis',
    );
    expect(semis.pairingOverride).toBe('within-pool');
    expect(semis.audit.at(-1).pairing).toBe('within-pool');
  });

  it('stores no override when the admin keeps the structure default', async () => {
    const { user, onPatchRun } = setup(POOLS_TOP_TWO, [
      run(POOLS_TOP_TWO, { stages: [poolsConfirmed] }),
    ]);
    await openConfirm(user, /^Semi-finals · /);
    await user.click(confirmBtn());

    const semis = onPatchRun.mock.calls[0][1].stages.find(
      (s: { specId: string }) => s.specId === 'semis',
    );
    expect(semis).not.toHaveProperty('pairingOverride');
    // Still recorded: the union was asked, and chose the default.
    expect(semis.audit.at(-1).pairing).toBe('cross-pool');
  });

  it('flipping the pairing after generation marks the stage "Needs regenerating"', async () => {
    const semisReady = {
      specId: 'semis',
      status: 'ready' as const,
      groups: [{ id: 'g1', label: 'Group A', entrants: ['c1', 'c2', 'c7', 'c8'] }],
      audit: [],
    };
    const { user, onGenerate, onPatchRun, rerenderRuns } = setup(POOLS_TOP_TWO, [
      run(POOLS_TOP_TWO, { stages: [poolsConfirmed, semisReady] }),
    ]);

    // Generate the cross-group semis, then land them the way a real generate would.
    await user.click(
      within(cardFor(/^Semi-finals · /)).getByRole('button', { name: /generate \d+ fixtures/i }),
    );
    const { series, groups } = seriesFromGenerate(onGenerate.mock.calls[0]);
    const generated = {
      ...semisReady,
      status: 'generated' as const,
      groups: semisReady.groups.map((g) => ({
        ...g,
        seriesId: groups.find((x) => x.id === g.id)?.seriesId ?? groups[0].seriesId,
      })),
    };
    rerenderRuns([run(POOLS_TOP_TWO, { stages: [poolsConfirmed, generated] })], series);
    expect(currentStep(cardFor(/^Semi-finals · /))).toHaveTextContent(/^Generated/);
    expect(within(cardFor(/^Semi-finals · /)).queryByText(/needs regenerating/i)).toBeNull();

    // Same qualifiers, different pairing — no entrant changed, so only the bracket moved.
    await openConfirm(user, /^Semi-finals · /);
    await user.click(within(dialog()).getByRole('radio', { name: /^within-group/i }));
    await user.click(confirmBtn());
    const patch = onPatchRun.mock.calls[0][1];
    expect(patch.stages.find((s: { specId: string }) => s.specId === 'semis').status).toBe(
      'generated',
    );

    rerenderRuns([run(POOLS_TOP_TWO, { stages: patch.stages })]);
    const card = cardFor(/^Semi-finals · /);
    expect(within(card).getByText(/needs regenerating/i)).toBeVisible();
    expect(within(card).getByRole('button', { name: /regenerate \d+ fixtures/i })).toBeVisible();
  });

  it('disables Within-group when the pools on screen cannot be drawn that way', async () => {
    // Three pools: within-group needs a power-of-two number of them.
    const THREE_POOLS = {
      ...POOLS_TOP_TWO,
      id: 'pools-3',
      stages: [
        {
          ...POOLS_TOP_TWO.stages[0],
          entrants: { kind: 'seeded-split', method: 'snake', groups: { kind: 'even', count: 3 } },
          groupLabels: ['Pool A', 'Pool B', 'Pool C'],
        },
        POOLS_TOP_TWO.stages[1],
      ],
    } as unknown as CompetitionStructure;
    const threeConfirmed = {
      specId: 'pools',
      status: 'generated' as const,
      groups: [
        { id: 'g0', label: 'Pool A', entrants: ['c1', 'c2', 'c3', 'c4'] },
        { id: 'g1', label: 'Pool B', entrants: ['c5', 'c6', 'c7', 'c8'] },
        { id: 'g2', label: 'Pool C', entrants: ['c9', 'c10', 'c11', 'c12'] },
      ],
      audit: [],
    };
    const semisReady = {
      specId: 'semis',
      status: 'ready' as const,
      groups: [{ id: 'g1', label: 'Group A', entrants: ['c1', 'c2', 'c5', 'c6', 'c9', 'c10'] }],
      audit: [],
    };
    const { user } = setup(THREE_POOLS, [
      run(THREE_POOLS, { stages: [threeConfirmed, semisReady] }),
    ]);
    await openConfirm(user, /^Semi-finals · /);

    expect(within(dialog()).getByRole('radio', { name: /^within-group/i })).toBeDisabled();
    expect(within(dialog()).getByRole('radio', { name: /^cross-group/i })).toBeEnabled();
    expect(within(dialog()).getByText(/within-group is unavailable/i)).toBeVisible();
  });
});

describe('the confirm form explains why it asks, and draws the pairing choice', () => {
  it('quotes the rule, says why a human types the order, and notes the trimmed prefill', async () => {
    const { user } = setup(POOLS_TOP_TWO, [run(POOLS_TOP_TWO, { stages: [poolsConfirmed] })]);
    await openConfirm(user, /^Semi-finals · /);

    expect(within(dialog()).getByText(/^The rule:/).parentElement).toHaveTextContent(
      /Top two from each pool/,
    );
    expect(within(dialog()).getByText(/^Why you.re asked:/).parentElement).toHaveTextContent(
      /does not record results, so the finishing order is typed by you and recorded against your name/,
    );
    expect(
      within(dialog()).getByText(
        /Prefilled with the top 2 of each group; sides that did not qualify are not re-added\./,
      ),
    ).toBeVisible();
  });

  it('offers the semi-final pairing as cards, each with its first round drawn in miniature', async () => {
    const { user } = setup(POOLS_TOP_TWO, [run(POOLS_TOP_TWO, { stages: [poolsConfirmed] })]);
    await openConfirm(user, /^Semi-finals · /);

    const group = within(dialog()).getByRole('radiogroup', { name: /semi-final pairing/i });
    expect(within(group).getAllByRole('radio')).toHaveLength(4);
    expect(
      within(group)
        .getByRole('radio', { name: /^within-group/i })
        .closest('label'),
    ).toHaveTextContent('A1 v A2 · B1 v B2');
    expect(
      within(group)
        .getByRole('radio', { name: /^cross-group/i })
        .closest('label'),
    ).toHaveTextContent('A1 v B2 · B1 v A2');
    expect(
      within(dialog()).getByText(/Whether the semi-finals are within each group or across groups/),
    ).toBeVisible();
  });

  it('explains the Position column once, above the table, not per row', async () => {
    const { user } = setup(POOLS_TOP_TWO, [run(POOLS_TOP_TWO, { stages: [poolsConfirmed] })]);
    await openConfirm(user, /^Pools · /);

    expect(within(dialog()).getAllByText(/Where each side finished in its group/)).toHaveLength(1);
    expect(within(dialog()).getAllByText(/^Why you.re asked:/)).toHaveLength(1);
  });
});

describe('stage cards say where each stage is, where it plays and what it needs', () => {
  it('walks the timeline and names the block, the narrative and what is asked', () => {
    setup(SPLIT_LEAGUE, [
      run(SPLIT_LEAGUE, {
        stages: [
          {
            specId: 'double-round',
            status: 'generated',
            groups: [
              { id: 'g0', label: 'Top Six', entrants: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'] },
              { id: 'g1', label: 'Bottom Six', entrants: ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'] },
            ],
            audit: [],
          },
        ],
      }),
    ]);

    const first = cardFor(/^Double round · /);
    expect(currentStep(first)).toHaveTextContent(
      /^GeneratedApprove and release from the Fixtures list$/,
    );
    expect(within(first).getByText(/^Plays in Block 1 · /)).toBeVisible();
    expect(within(first).getByText(/^Stage 1 · Round-robin stage · /)).toBeVisible();
    // A generated stage no longer shows it as a hint; the card still says it.
    expect(
      within(first).getByText(/What the platform needs from you:/).parentElement,
    ).toHaveTextContent(/Which sides play in each group/);

    // The final round waits on the admin: its sides are chosen from the first stage.
    const second = cardFor(/^Final round · /);
    expect(currentStep(second)).toHaveTextContent(/^Awaiting entrants/);
    expect(currentStep(second)).toHaveTextContent(/Which sides play in each group/);
    expect(within(second).getByText(/^Plays in Block 2 · /)).toBeVisible();
    expect(within(second).getByRole('button', { name: /confirm entrants/i })).toBeVisible();
  });

  it('reads Ready before generation and Released once every group is out', async () => {
    const readyStage = { specId: 'league', status: 'ready' as const, groups: [], audit: [] };
    const { user, onGenerate, rerenderRuns } = setup(ONE_STAGE_FOR_CARDS, [
      run(ONE_STAGE_FOR_CARDS, { stages: [readyStage] }),
    ]);
    expect(currentStep()).toHaveTextContent(/^ReadyGenerate to create the fixtures$/);

    await user.click(screen.getByRole('button', { name: /generate \d+ fixtures/i }));
    const { series, groups } = seriesFromGenerate(onGenerate.mock.calls[0], { released: true });
    rerenderRuns(
      [
        run(ONE_STAGE_FOR_CARDS, {
          stages: [
            {
              specId: 'league',
              status: 'generated',
              groups: groups.map((g) => ({
                id: g.id,
                label: 'Group A',
                entrants: [],
                seriesId: g.seriesId,
              })),
              audit: [],
            },
          ],
        }),
      ],
      series,
    );
    expect(currentStep()).toHaveTextContent(/^Released$/);
  });

  // The page header owns Start a season; with a season on screen the panel's own copy of
  // it was a fourth entry point competing with the stage cards' buttons.
  it('leaves Start a season to the page header once a season is on screen', () => {
    setup(SPLIT_LEAGUE, [run(SPLIT_LEAGUE)]);
    expect(screen.queryByRole('button', { name: /start a season/i })).toBeNull();
  });

  it('keeps the empty-state Start a season while no season exists', async () => {
    const { user, onOpenLauncher } = setup(SPLIT_LEAGUE, []);
    await user.click(screen.getByRole('button', { name: /^start a season$/i }));
    expect(onOpenLauncher).toHaveBeenCalledTimes(1);
  });

  it('opens on the season it was asked for ("Open season" on the Leagues page)', () => {
    const other = run(POOLS_THEN_CROSS, { id: 'run-2', seasonLabel: '2027/28' });
    render(
      <SeasonRunsPanel
        clubs={clubs}
        allLeagues={[league(SPLIT_LEAGUE.id)]}
        allSeries={[]}
        runs={[run(SPLIT_LEAGUE), other]}
        initialRunId="run-2"
        onOpenLauncher={vi.fn()}
        onPatchRun={vi.fn()}
        onGenerate={vi.fn()}
        onDeleteRun={vi.fn()}
      />,
    );
    expect(screen.getByText(/Seeded groups → cross-group semis → final/)).toBeVisible();
  });
});

describe('a season that has not generated follows the live calendar', () => {
  const FOLLOW_LINE =
    /^Dates follow the season calendar until you generate — after that they’re frozen for this season\./;

  it('says the dates follow the calendar only while the server flags them live', () => {
    const { rerenderRuns } = setup(ONE_STAGE_FOR_CARDS, [
      run(ONE_STAGE_FOR_CARDS, { calendarLive: true }),
    ]);
    const card = cardFor(/^League · /);
    expect(within(card).getByText(/^Plays in Block 1 · /)).toBeVisible();
    const line = within(card).getByText(FOLLOW_LINE);
    expect(line).toBeVisible();
    expect(within(line).getByRole('link', { name: /how does this work/i })).toBeVisible();

    // Generated (the server drops the flag): the dates are frozen, nothing to explain.
    rerenderRuns([run(ONE_STAGE_FOR_CARDS)]);
    expect(within(cardFor(/^League · /)).queryByText(FOLLOW_LINE)).toBeNull();
  });

  it('shows the server’s warnings in gold', () => {
    const warning =
      "This season's competition or calendar was removed; showing the dates it started with.";
    setup(ONE_STAGE_FOR_CARDS, [
      run(ONE_STAGE_FOR_CARDS, { calendarLive: false, warnings: [warning] }),
    ]);
    const line = screen.getByText(warning);
    expect(line).toBeVisible();
    expect(line.style.color).toMatch(/--gold/);
    expect(screen.queryByText(FOLLOW_LINE)).toBeNull();
  });
});

describe('a structure whose name or overs changed on rebase', () => {
  const FORMAT_LINE =
    'The structure’s name or overs changed — the next regenerate applies it to this stage’s series.';

  it('shows the gold line only while the stage carries formatChanged', () => {
    const { rerenderRuns } = setup(ONE_STAGE_FOR_CARDS, [
      run(ONE_STAGE_FOR_CARDS, {
        stages: [{ specId: 'league', status: 'generated', groups: [], formatChanged: true }],
      } as Partial<SeasonRun>),
    ]);
    const line = within(cardFor(/^League · /)).getByText(FORMAT_LINE);
    expect(line).toBeVisible();
    expect(line.style.color).toMatch(/--gold/);

    // The server clears the marker on the generate that applies it.
    rerenderRuns([
      run(ONE_STAGE_FOR_CARDS, {
        stages: [{ specId: 'league', status: 'generated', groups: [] }],
      } as Partial<SeasonRun>),
    ]);
    expect(screen.queryByText(FORMAT_LINE)).toBeNull();
  });
});

describe('the season header names the structure, not a competition', () => {
  it('reads league · structure · overs, then the season and version', () => {
    setup(ONE_STAGE_FOR_CARDS, [run({ ...ONE_STAGE_FOR_CARDS, overs: 20 })]);
    const strong = screen.getByText('Premier League · One round robin · 20 overs');
    expect(strong.parentElement).toHaveTextContent(
      /^Premier League · One round robin · 20 overs · 2026\/27 · v1 · 12 sides registered$/,
    );
  });

  it('leaves overs out when the structure sets none', () => {
    setup(ONE_STAGE_FOR_CARDS, [run(ONE_STAGE_FOR_CARDS)]);
    expect(screen.getByText('Premier League · One round robin')).toBeVisible();
  });
});

const ONE_STAGE_FOR_CARDS: CompetitionStructure = {
  id: 'flat-cards',
  name: 'One round robin',
  version: 1,
  stages: [stage({ id: 'league', name: 'League' })],
} as unknown as CompetitionStructure;

/* ─────────────────────────────────────────────────────────────────────────────
   Schedule staleness from a structure rebase. The server marks `staleSchedule` on any
   stage whose schedule spec changed — even one with nothing generated yet — so the card
   only surfaces it once there are series to rebuild.
   ───────────────────────────────────────────────────────────────────────────── */

const ONE_STAGE: CompetitionStructure = {
  id: 'flat',
  name: 'One round robin',
  version: 1,
  stages: [stage({ id: 'league', name: 'League' })],
} as unknown as CompetitionStructure;

describe('a rebase-changed schedule — "Needs regenerating" only once there are fixtures', () => {
  it('ignores the marker before generation, then shows it over generated series', async () => {
    const readyStage = { specId: 'league', status: 'ready' as const, groups: [], audit: [] };
    const { user, onGenerate, rerenderRuns } = setup(ONE_STAGE, [
      run(ONE_STAGE, { stages: [{ ...readyStage, staleSchedule: true }] }),
    ]);

    // Nothing generated: generating simply uses the new schedule, nothing is stale.
    expect(screen.queryByText(/needs regenerating/i)).toBeNull();
    expect(currentStep()).toHaveTextContent(/^Ready/);

    await user.click(screen.getByRole('button', { name: /generate \d+ fixtures/i }));
    const { series, groups } = seriesFromGenerate(onGenerate.mock.calls[0]);
    const generated = {
      specId: 'league',
      status: 'generated' as const,
      groups: groups.map((g) => ({
        id: g.id,
        label: 'Group A',
        entrants: [],
        seriesId: g.seriesId,
      })),
      audit: [],
    };

    // Generated, same pairings, no marker: plain "Generated".
    rerenderRuns([run(ONE_STAGE, { stages: [generated] })], series);
    expect(currentStep()).toHaveTextContent(/^Generated/);
    expect(screen.queryByText(/needs regenerating/i)).toBeNull();

    // Generated AND marked: the pairings still match, so only the marker can say so.
    rerenderRuns([run(ONE_STAGE, { stages: [{ ...generated, staleSchedule: true }] })]);
    expect(screen.getByText(/needs regenerating/i)).toBeVisible();
    expect(screen.getByText(/schedule for this stage changed/i)).toBeVisible();
    expect(screen.getByRole('button', { name: /regenerate \d+ fixtures/i })).toBeVisible();
  });

  it('offers Regenerate over generated series once a rebase changed the name or overs', async () => {
    const readyStage = { specId: 'league', status: 'ready' as const, groups: [], audit: [] };
    const { user, onGenerate, rerenderRuns } = setup(ONE_STAGE, [
      run(ONE_STAGE, { stages: [{ ...readyStage, formatChanged: true }] }),
    ]);
    // Nothing generated: the first generate adopts the new name/overs anyway.
    expect(screen.queryByText(/needs regenerating/i)).toBeNull();

    await user.click(screen.getByRole('button', { name: /generate \d+ fixtures/i }));
    const { series, groups } = seriesFromGenerate(onGenerate.mock.calls[0]);
    const generated = {
      specId: 'league',
      status: 'generated' as const,
      groups: groups.map((g) => ({
        id: g.id,
        label: 'Group A',
        entrants: [],
        seriesId: g.seriesId,
      })),
      audit: [],
    };
    rerenderRuns([run(ONE_STAGE, { stages: [generated] })], series);
    expect(screen.queryByText(/needs regenerating/i)).toBeNull();

    rerenderRuns([run(ONE_STAGE, { stages: [{ ...generated, formatChanged: true }] })]);
    expect(screen.getByText(/needs regenerating/i)).toBeVisible();
    expect(
      screen.getByText(
        'The structure’s name or overs changed when you reviewed its changes — regenerating adopts them for these series.',
      ),
    ).toBeVisible();
    // The gold line stays alongside the Regenerate offer.
    expect(
      screen.getByText(
        'The structure’s name or overs changed — the next regenerate applies it to this stage’s series.',
      ),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: /regenerate \d+ fixtures/i })).toBeVisible();
  });
});

/* ─────────────────────────────────────────────────────────────────────────────
   A chained stage (`startAfter: 'previous-stage'`) must start after its feeder, so a
   feeder regenerate that pushes the feeder later can run into it while every pairing
   stays put. The check is an ACTUAL overlap — the chained stage's earliest fixture on or
   before the feeder's latest — so a hand-rescheduled fixture never flags on its own.
   ───────────────────────────────────────────────────────────────────────────── */

describe('a chained stage notices when its feeder now runs into its fixtures', () => {
  const chainedStructure = (startAfter: boolean): CompetitionStructure =>
    ({
      id: 'chain',
      name: 'League then play-off',
      version: 1,
      stages: [
        stage({ id: 'league', name: 'League' }),
        stage({
          id: 'playoff',
          name: 'Play-off',
          entrants: { kind: 'manual' },
          schedule: {
            blockIndex: 0,
            cadence: { kind: 'weekly' },
            ...(startAfter ? { startAfter: 'previous-stage' } : {}),
          },
        }),
      ],
    }) as unknown as CompetitionStructure;

  const playoffReady = {
    specId: 'playoff',
    status: 'ready' as const,
    groups: [{ id: 'g1', label: 'Group A', entrants: ['c1', 'c2'] }],
    audit: [],
  };

  /**
   * Generate the play-off, then land its series — every fixture moved to `playoffDate`
   * when given — alongside a feeder (league) series whose last round is `feederLast`
   * (`'playoff-start'` puts it on the play-off's own opening date).
   */
  const generateThenLand = async (
    startAfter: boolean,
    { playoffDate, feederLast }: { playoffDate?: string; feederLast: string | 'playoff-start' },
  ) => {
    const structure = chainedStructure(startAfter);
    const { user, onGenerate, rerenderRuns } = setup(structure, [
      run(structure, { stages: [playoffReady] }),
    ]);
    await user.click(
      within(cardFor(/^Play-off · /)).getByRole('button', { name: /generate \d+ fixtures/i }),
    );
    const { series, groups } = seriesFromGenerate(onGenerate.mock.calls[0]);
    const playoff = series.map(
      (s) =>
        ({
          ...s,
          fixtures: (s.fixtures as Array<Record<string, unknown>>).map((f) =>
            playoffDate ? { ...f, date: playoffDate } : f,
          ),
        }) as unknown as Series,
    );
    const playoffStart = playoff
      .flatMap((s) => (s.fixtures as Array<{ date?: string }>).map((f) => f.date!))
      .sort()[0];
    const feeder = {
      id: 's-run-1-league-g-league',
      name: 'League',
      teams: ['c1', 'c2', 'c3', 'c4'],
      fixtures: [
        { round: 1, home: 'c1', away: 'c2', date: '2026-09-12' },
        {
          round: 2,
          home: 'c3',
          away: 'c4',
          date: feederLast === 'playoff-start' ? playoffStart : feederLast,
        },
      ],
      released: false,
      seasonRunId: 'run-1',
      stageSpecId: 'league',
      groupId: 'g-league',
      version: 1,
    } as unknown as Series;
    rerenderRuns(
      [
        run(structure, {
          stages: [
            {
              ...playoffReady,
              status: 'generated',
              groups: playoffReady.groups.map((g) => ({ ...g, seriesId: groups[0].seriesId })),
            },
          ],
        }),
      ],
      [feeder, ...playoff],
    );
  };

  it('flags a chained stage once its regenerated feeder runs into its fixtures', async () => {
    // The feeder's last round now lands on the play-off's opening date.
    await generateThenLand(true, { feederLast: 'playoff-start' });
    const card = cardFor(/^Play-off · /);
    expect(within(card).getByText(/needs regenerating/i)).toBeVisible();
    expect(
      within(card).getByText(/the stage this one follows now runs into these fixtures/i),
    ).toBeVisible();
  });

  it('leaves a chained stage alone when its own opener is merely rescheduled later', async () => {
    // A rained-off play-off pushed into December, well clear of the feeder's last round.
    await generateThenLand(true, { playoffDate: '2026-12-05', feederLast: '2026-09-19' });
    const card = cardFor(/^Play-off · /);
    expect(within(card).queryByText(/needs regenerating/i)).toBeNull();
    expect(currentStep(card)).toHaveTextContent(/^Generated/);
  });

  it('never flags an unchained stage, even when it overlaps the stage before it', async () => {
    await generateThenLand(false, { feederLast: 'playoff-start' });
    const card = cardFor(/^Play-off · /);
    expect(within(card).queryByText(/needs regenerating/i)).toBeNull();
    expect(currentStep(card)).toHaveTextContent(/^Generated/);
  });
});

/* ─────────────────────────────────────────────────────────────────────────────
   Rebase — adopting a newer structure version. The run keeps its snapshot until an admin
   reviews the diff and applies it; drafts regenerate one stage at a time, with a fresh
   read of the run between stages (each generate patches the run with the version it was
   handed, so a loop over one snapshot would 409 on the second stage).
   ───────────────────────────────────────────────────────────────────────────── */

describe('rebase — review and apply a newer structure version', () => {
  const TWO_STAGES_V1: CompetitionStructure = {
    id: 'two',
    name: 'League and cup',
    version: 1,
    stages: [
      stage({ id: 'league', name: 'League' }),
      stage({ id: 'cup', name: 'Cup', schedule: { blockIndex: 1, cadence: { kind: 'weekly' } } }),
    ],
  } as unknown as CompetitionStructure;
  /** v2: both stages move to Saturday + Sunday — a schedule change, fixtures must move. */
  const TWO_STAGES_V2: CompetitionStructure = {
    ...TWO_STAGES_V1,
    version: 2,
    stages: TWO_STAGES_V1.stages.map((s) => ({
      ...s,
      schedule: { ...s.schedule, cadence: { kind: 'weekdays', days: [0, 6] } },
    })),
  } as unknown as CompetitionStructure;

  const generatedStage = (specId: string) => ({
    specId,
    status: 'generated' as const,
    groups: [{ id: 'g1', label: 'Group A', entrants: [], seriesId: `ser-${specId}` }],
    audit: [],
  });
  const draft = (specId: string, over: Partial<Series> = {}) =>
    ({
      id: `ser-${specId}`,
      name: specId,
      fixtures: [],
      released: false,
      seasonRunId: 'run-1',
      stageSpecId: specId,
      groupId: 'g1',
      version: 1,
      ...over,
    }) as unknown as Series;
  const v1Run = () =>
    run(TWO_STAGES_V1, { stages: [generatedStage('league'), generatedStage('cup')] });
  const rebased = (version: number) =>
    run(TWO_STAGES_V2, {
      version,
      stages: [
        { ...generatedStage('league'), staleSchedule: true },
        { ...generatedStage('cup'), staleSchedule: true },
      ],
    });

  it('shows no banner while the run is on the live version', () => {
    setup(TWO_STAGES_V1, [v1Run()], { structures: [TWO_STAGES_V1] });
    expect(screen.queryByText(/the template is now/i)).toBeNull();
  });

  it('applies v2 and regenerates each draft stage against a freshly read run', async () => {
    const onRebaseRun = vi.fn().mockResolvedValue(rebased(2));
    const onFetchRun = vi.fn().mockResolvedValue(rebased(3));
    const { user, onGenerate } = setup(TWO_STAGES_V1, [v1Run()], {
      series: [draft('league'), draft('cup')],
      structures: [TWO_STAGES_V2],
      onRebaseRun,
      onFetchRun,
    });

    expect(screen.getByText(/runs structure v1; the template is now v2/i)).toBeVisible();
    await user.click(screen.getByRole('button', { name: /review changes/i }));

    // Both stages changed their schedule, and every series is a draft: offered, ticked.
    expect(within(dialog()).getAllByText(/changed · schedule/i)).toHaveLength(2);
    expect(within(dialog()).getAllByText(/drafts will be regenerated/i)).toHaveLength(2);
    expect(within(dialog()).getByRole('checkbox', { name: /league/i })).toBeChecked();
    expect(within(dialog()).getByText(/venues and any dates you changed by hand are lost/i));
    expect(within(dialog()).getByText(/keep occupying their grounds/i)).toBeVisible();

    await user.click(within(dialog()).getByRole('button', { name: /apply structure v2/i }));

    expect(onRebaseRun).toHaveBeenCalledWith('run-1', {
      structureId: TWO_STAGES_V2.id,
      structureVersion: 2,
      version: 1,
    });
    expect(onGenerate).toHaveBeenCalledTimes(2);
    // Stage one generates against the run the rebase returned…
    const [firstRun, firstStage] = onGenerate.mock.calls[0];
    expect(firstRun.version).toBe(2);
    expect(firstStage.id).toBe('league');
    expect(firstStage.schedule.cadence.kind).toBe('weekdays');
    // …stage two against a FRESH read, not the snapshot stage one already moved on.
    expect(onFetchRun).toHaveBeenCalledTimes(1);
    const [secondRun, secondStage] = onGenerate.mock.calls[1];
    expect(secondRun.version).toBe(3);
    expect(secondStage.id).toBe('cup');

    expect(within(dialog()).getByRole('status')).toHaveTextContent(/regenerated: league, cup/i);
  });

  it('names a match-format change even when no stage changed', async () => {
    const v2 = { ...TWO_STAGES_V1, version: 2, overs: 30 };
    const { user } = setup(TWO_STAGES_V1, [v1Run()], {
      series: [draft('league'), draft('cup')],
      structures: [v2],
    });

    await user.click(screen.getByRole('button', { name: /review changes/i }));

    const note = within(dialog()).getByRole('note');
    expect(note).toHaveTextContent('Match format');
    expect(note).toHaveTextContent(`Was: ${TWO_STAGES_V1.name} · 50 overs`);
    expect(note).toHaveTextContent(`Now: ${TWO_STAGES_V1.name} · 30 overs`);
    expect(note).toHaveTextContent(/needs regenerating/i);
    expect(within(dialog()).getAllByText('No change.')).toHaveLength(2);
  });

  it('takes the Was overs from the generated series, not a guess', async () => {
    const v2 = { ...TWO_STAGES_V1, version: 2, overs: 30 };
    const { user } = setup(TWO_STAGES_V1, [v1Run()], {
      series: [draft('league', { maxOvers: 45 }), draft('cup', { maxOvers: 45 })],
      structures: [v2],
    });
    await user.click(screen.getByRole('button', { name: /review changes/i }));
    expect(within(dialog()).getByRole('note')).toHaveTextContent(
      `Was: ${TWO_STAGES_V1.name} · 45 overs`,
    );
  });

  it('says the overs are mixed when the generated series disagree', async () => {
    const v2 = { ...TWO_STAGES_V1, version: 2, overs: 30 };
    const { user } = setup(TWO_STAGES_V1, [v1Run()], {
      series: [draft('league', { maxOvers: 50 }), draft('cup', { maxOvers: 20 })],
      structures: [v2],
    });
    await user.click(screen.getByRole('button', { name: /review changes/i }));
    expect(within(dialog()).getByRole('note')).toHaveTextContent(
      `Was: ${TWO_STAGES_V1.name} · mixed (20/50) overs`,
    );
  });

  it('asks the admin to acknowledge dropping a stage whose fixtures are released', async () => {
    const onRebaseRun = vi.fn().mockResolvedValue(rebased(2));
    const leagueOnly = {
      ...TWO_STAGES_V1,
      version: 2,
      stages: TWO_STAGES_V1.stages.slice(0, 1),
    } as CompetitionStructure;
    const { user } = setup(TWO_STAGES_V1, [v1Run()], {
      series: [draft('league'), draft('cup', { released: true })],
      structures: [leagueOnly],
      onRebaseRun,
    });

    await user.click(screen.getByRole('button', { name: /review changes/i }));
    const apply = within(dialog()).getByRole('button', { name: /apply structure v2/i });
    expect(apply).toBeDisabled();
    const ack = within(dialog()).getByRole('checkbox', { name: /released fixtures that stop/i });
    await user.click(ack);
    expect(apply).toBeEnabled();
    await user.click(apply);
    expect(onRebaseRun).toHaveBeenCalled();
  });

  describe('the league moved onto another structure (a clone or a per-season fork)', () => {
    const CLONE = {
      ...TWO_STAGES_V2,
      id: 'st-clone',
      name: 'Club Cup (Premier)',
      version: 1,
    } as CompetitionStructure;

    it('offers the league’s structure — not edits made to the original', async () => {
      const onRebaseRun = vi.fn().mockResolvedValue({ ...rebased(2), structureSnapshot: CLONE });
      const { user } = setup(TWO_STAGES_V1, [v1Run()], {
        series: [draft('league'), draft('cup')],
        // The original has since moved on too; the run must not be offered it.
        structures: [{ ...TWO_STAGES_V1, version: 5, overs: 20 }, CLONE],
        leagueStructureId: CLONE.id,
        onRebaseRun,
        onFetchRun: vi.fn().mockResolvedValue(rebased(3)),
      });

      const moved = `This league is now set up on ${CLONE.name} (v1); this season still runs ${TWO_STAGES_V1.name} (v1). Applying moves the season onto it`;
      expect(screen.getByText(`${moved}.`, { exact: false })).toBeVisible();
      expect(screen.queryByText(/the template is now/i)).toBeNull();

      await user.click(screen.getByRole('button', { name: /review changes/i }));
      expect(dialog()).toHaveAccessibleName(
        `Review changes · ${TWO_STAGES_V1.name} → ${CLONE.name}`,
      );
      expect(dialog()).toHaveTextContent(moved);

      await user.click(within(dialog()).getByRole('button', { name: `Apply ${CLONE.name} v1` }));
      expect(onRebaseRun).toHaveBeenCalledWith('run-1', {
        structureId: CLONE.id,
        structureVersion: 1,
        version: 1,
      });
    });

    it('shows no banner once the season already runs the league’s structure', () => {
      setup(CLONE, [run(CLONE)], {
        structures: [{ ...TWO_STAGES_V1, version: 5 }, CLONE],
      });
      expect(screen.queryByRole('button', { name: /review changes/i })).toBeNull();
    });
  });

  it('shows no match-format line when name and overs are unchanged', async () => {
    const { user } = setup(TWO_STAGES_V1, [v1Run()], {
      series: [draft('league'), draft('cup')],
      structures: [TWO_STAGES_V2],
    });

    await user.click(screen.getByRole('button', { name: /review changes/i }));

    expect(within(dialog()).queryByRole('note')).toBeNull();
  });

  it('a rebase refused because the structure moved again says to reopen Review changes', async () => {
    const onRebaseRun = vi
      .fn()
      .mockRejectedValue(
        new ApiError(
          409,
          'the structure changed since you reviewed it; refetch',
          'structure_changed',
        ),
      );
    const { user, onGenerate } = setup(TWO_STAGES_V1, [v1Run()], {
      series: [draft('league'), draft('cup')],
      structures: [TWO_STAGES_V2],
      onRebaseRun,
    });

    await user.click(screen.getByRole('button', { name: /review changes/i }));
    await user.click(within(dialog()).getByRole('button', { name: /apply structure v2/i }));

    expect(
      await within(dialog()).findByText(
        'The operator changed this structure again while you were reviewing it. Close this and open Review changes again to see the latest version.',
      ),
    ).toBeVisible();
    expect(onGenerate).not.toHaveBeenCalled();
  });

  it('leaves an unticked stage’s drafts alone and shows the server’s warnings', async () => {
    const onRebaseRun = vi.fn().mockResolvedValue({
      ...rebased(2),
      warnings: ['"Cup" derives from a stage that no longer exists'],
    });
    const { user, onGenerate } = setup(TWO_STAGES_V1, [v1Run()], {
      series: [draft('league'), draft('cup')],
      structures: [TWO_STAGES_V2],
      onRebaseRun,
      onFetchRun: vi.fn(),
    });
    await user.click(screen.getByRole('button', { name: /review changes/i }));
    await user.click(within(dialog()).getByRole('checkbox', { name: /cup/i }));
    await user.click(within(dialog()).getByRole('button', { name: /apply structure v2/i }));

    expect(onGenerate).toHaveBeenCalledTimes(1);
    expect(onGenerate.mock.calls[0][1].id).toBe('league');
    expect(within(dialog()).getByText(/derives from a stage that no longer exists/i)).toBeVisible();
  });

  it('says why a stage was not regenerated when the fresh read fails', async () => {
    const onRebaseRun = vi.fn().mockResolvedValue(rebased(2));
    const onFetchRun = vi.fn().mockRejectedValue(new Error('Network request failed'));
    const { user, onGenerate } = setup(TWO_STAGES_V1, [v1Run()], {
      series: [draft('league'), draft('cup')],
      structures: [TWO_STAGES_V2],
      onRebaseRun,
      onFetchRun,
    });
    await user.click(screen.getByRole('button', { name: /review changes/i }));
    await user.click(within(dialog()).getByRole('button', { name: /apply structure v2/i }));

    expect(onGenerate).toHaveBeenCalledTimes(1);
    const status = within(dialog()).getByRole('status');
    expect(status).toHaveTextContent(/regenerated: league/i);
    expect(status).toHaveTextContent(/couldn.t regenerate cup/i);
    expect(status).toHaveTextContent(/cup: network request failed/i);
  });

  it('stops at a 401 and lists the stages it never tried', async () => {
    const THREE_V1 = {
      ...TWO_STAGES_V1,
      stages: [...TWO_STAGES_V1.stages, { ...TWO_STAGES_V1.stages[1], id: 'plate', name: 'Plate' }],
    } as CompetitionStructure;
    const THREE_V2 = {
      ...TWO_STAGES_V2,
      stages: [...TWO_STAGES_V2.stages, { ...TWO_STAGES_V2.stages[1], id: 'plate', name: 'Plate' }],
    } as CompetitionStructure;
    const r2 = rebased(2);
    const onRebaseRun = vi.fn().mockResolvedValue({
      ...r2,
      structureSnapshot: THREE_V2,
      stages: [...r2.stages, { ...generatedStage('plate'), staleSchedule: true }],
    });
    const onFetchRun = vi.fn().mockRejectedValue(new ApiError(401, 'Your session has expired'));
    const threeRun = run(THREE_V1, {
      stages: [generatedStage('league'), generatedStage('cup'), generatedStage('plate')],
    });
    const { user, onGenerate } = setup(THREE_V1, [threeRun], {
      series: [draft('league'), draft('cup'), draft('plate')],
      structures: [THREE_V2],
      onRebaseRun,
      onFetchRun,
    });
    await user.click(screen.getByRole('button', { name: /review changes/i }));
    await user.click(within(dialog()).getByRole('button', { name: /apply structure v2/i }));

    // One fetch, then the loop stops — no second attempt against a lost session.
    expect(onFetchRun).toHaveBeenCalledTimes(1);
    expect(onGenerate).toHaveBeenCalledTimes(1);
    const status = within(dialog()).getByRole('status');
    expect(status).toHaveTextContent(/cup: your session has expired/i);
    expect(status).toHaveTextContent(/plate: not attempted/i);
  });

  it('reports a regenerate that came back with a warning apart from the clean ones', async () => {
    const onRebaseRun = vi.fn().mockResolvedValue(rebased(2));
    const { user, onGenerate } = setup(TWO_STAGES_V1, [v1Run()], {
      series: [draft('league'), draft('cup')],
      structures: [TWO_STAGES_V2],
      onRebaseRun,
      onFetchRun: vi.fn().mockResolvedValue(rebased(3)),
    });
    onGenerate.mockResolvedValueOnce({}).mockResolvedValueOnce({
      warnings: [
        'Paired as a seeded bracket, not cross-group; fix the confirmed positions and regenerate',
      ],
    });
    await user.click(screen.getByRole('button', { name: /review changes/i }));
    await user.click(within(dialog()).getByRole('button', { name: /apply structure v2/i }));

    const status = within(dialog()).getByRole('status');
    expect(status).toHaveTextContent(/regenerated: league\./i);
    expect(status).toHaveTextContent(
      /regenerated cup, with a warning: paired as a seeded bracket, not cross-group/i,
    );
  });

  it('never offers to auto-regenerate a released stage — it keeps the confirm path', async () => {
    const onRebaseRun = vi.fn();
    const { user } = setup(TWO_STAGES_V1, [v1Run()], {
      // The released series is found by its own run/stage back-reference.
      series: [draft('league', { released: true }), draft('cup')],
      structures: [TWO_STAGES_V2],
      onRebaseRun,
    });
    await user.click(screen.getByRole('button', { name: /review changes/i }));
    expect(
      within(dialog()).getByText(/released — you’ll confirm before fixtures are replaced/i),
    ).toBeVisible();
    expect(within(dialog()).queryByRole('checkbox', { name: /league/i })).toBeNull();
    expect(within(dialog()).getByRole('checkbox', { name: /cup/i })).toBeChecked();
  });
});

/* ─────────────────────────────────────────────────────────────────────────────
   A rebase that changes a stage's entrant spec clears its groups — and the seriesId
   back-pointers with them. The series survive under deterministic ids, so the next
   generate rewrites them in place. The released-schedule prompt must still fire: the
   card finds the series by their own `seasonRunId` / `stageSpecId`.
   ───────────────────────────────────────────────────────────────────────────── */

describe('a rebase-cleared stage re-confirms from where the season actually was', () => {
  const entrantRebase = {
    at: '2026-09-20T09:00:00.000Z',
    by: 'admin@union',
    // Deliberately not registration order — the registered list would put
    // Club 1 in the Top Six.
    prefill: [
      ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'],
      ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'],
    ],
    accepted: false,
    event: 'rebase' as const,
  };
  // A later schedule- or wording-only rebase appends an entry with nothing to prefill.
  const scheduleRebase = {
    at: '2026-09-22T09:00:00.000Z',
    by: 'admin@union',
    prefill: [],
    accepted: false,
    event: 'rebase' as const,
  };

  it.each([
    ['a single rebase entry', [entrantRebase]],
    ['a later rebase with an empty prefill', [entrantRebase, scheduleRebase]],
  ])('pre-fills the confirm form from the grouping the rebase cleared (%s)', async (_, audit) => {
    const { user } = setup(SPLIT_LEAGUE, [
      run(SPLIT_LEAGUE, {
        stages: [
          {
            specId: 'double-round',
            status: 'awaiting-entrants',
            groups: [],
            audit,
          },
        ],
      }),
    ]);
    await openConfirm(user, /^Double round · /);

    const pickerFor = (side: string) => {
      const row = within(dialog())
        .getAllByRole('row')
        .find((r) => r.textContent?.startsWith(side));
      const sel = within(row!).getByRole('combobox') as HTMLSelectElement;
      return sel.options[sel.selectedIndex].text;
    };
    expect(pickerFor('Club 7')).toBe('Top Six');
    expect(pickerFor('Club 1')).toBe('Bottom Six');
    // The rebase entry is not a confirmation, and must not read as one.
    expect(screen.queryByText(/entrants confirmed by admin@union/i)).toBeNull();
  });
});

describe('a rebase-cleared stage still protects its released series', () => {
  const POOLS_ONLY: CompetitionStructure = {
    id: 'pools-only',
    name: 'Two pools',
    version: 2,
    stages: [
      stage({
        id: 'pools',
        name: 'Pools',
        entrants: { kind: 'seeded-split', method: 'snake', groups: { kind: 'even', count: 2 } },
        groupLabels: ['Pool A', 'Pool B'],
      }),
    ],
  } as unknown as CompetitionStructure;

  it('asks before regenerating over a released series it has no back-pointer to', async () => {
    const released = {
      id: 's-run-1-pools-g1',
      name: 'Premier League · Pools · Pool A',
      fixtures: [],
      released: true,
      seasonRunId: 'run-1',
      stageSpecId: 'pools',
      groupId: 'g1',
      version: 4,
    } as unknown as Series;
    const { user, onGenerate } = setup(
      POOLS_ONLY,
      [
        run(POOLS_ONLY, {
          stages: [
            {
              specId: 'pools',
              status: 'awaiting-entrants',
              groups: [],
              audit: [
                {
                  at: '2026-09-20T09:00:00.000Z',
                  by: 'admin@union',
                  prefill: [
                    ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'],
                    ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'],
                  ],
                  accepted: false,
                  event: 'rebase',
                },
              ],
            },
          ],
        }),
      ],
      { series: [released] },
    );

    // The series exist, so this is a REgenerate, and it says so.
    expect(screen.getByText(/needs regenerating/i)).toBeVisible();
    await user.click(screen.getByRole('button', { name: /regenerate \d+ fixtures/i }));

    expect(screen.getByRole('dialog', { name: /regenerate a released schedule/i })).toBeVisible();
    expect(onGenerate).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /replace the fixtures/i }));
    expect(onGenerate).toHaveBeenCalledTimes(1);
  });
});

describe('failure states', () => {
  it('does not offer to start a season when the config could not be loaded', () => {
    render(
      <SeasonRunsPanel
        clubs={clubs}
        allLeagues={[]}
        allSeries={[]}
        runs={[]}
        configFailed
        onOpenLauncher={vi.fn()}
        onPatchRun={vi.fn()}
        onGenerate={vi.fn()}
        onDeleteRun={vi.fn()}
      />,
    );

    // Otherwise a loading failure reads as "no season running" beside a Start button
    // whose duplicate guard is checking an empty list.
    expect(screen.queryByRole('button', { name: /start a season/i })).toBeNull();
  });
});

describe('the swap prefill starts from where the previous stage ended', () => {
  /*
   * Found by running the app, not by any gate. Stage 1 was confirmed as
   * Top Six = [Club 7, 8, 9] and stage 2 proposed Top Six = [Club 1, 2, 3] — the exact
   * inverse — because the prefill blocked the REGISTERED list into the right sizes and
   * called that a suggestion. A swap moves one side; this moved all six.
   *
   * It passed an earlier manual walkthrough only because that season's clubs happened to
   * sit in alphabetical order, so the wrong answer and the right one coincided.
   */
  const stage1Confirmed = (top: string[], bottom: string[]) =>
    run(SPLIT_LEAGUE, {
      stages: [
        {
          specId: 'double-round',
          status: 'generated',
          groups: [
            { id: 'g0', label: 'Top Six', entrants: top },
            { id: 'g1', label: 'Bottom Six', entrants: bottom },
          ],
          audit: [],
        },
      ],
    });

  const groupOf = (side: string) => {
    const row = within(dialog())
      .getAllByRole('row')
      .find((r) => r.textContent?.startsWith(side));
    const sel = within(row!).getByRole('combobox') as HTMLSelectElement;
    return sel.options[sel.selectedIndex].text;
  };

  it('proposes the previous stage’s groups, not the registration order', async () => {
    const { user } = setup(SPLIT_LEAGUE, [
      // Deliberately NOT alphabetical — the case the earlier walkthrough couldn't see.
      stage1Confirmed(
        ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'],
        ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'],
      ),
    ]);
    await openConfirm(user, /^Final round · /);

    expect(groupOf('Club 7')).toBe('Top Six');
    expect(groupOf('Club 12')).toBe('Top Six');
    // Blocking the registered list would have put Club 1 top. It finished bottom.
    expect(groupOf('Club 1')).toBe('Bottom Six');
    expect(groupOf('Club 6')).toBe('Bottom Six');
  });

  it('leaves every other side where it was, so accepting it swaps nobody', async () => {
    const top = ['c7', 'c8', 'c9', 'c10', 'c11', 'c12'];
    const bottom = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
    const { user, onPatchRun } = setup(SPLIT_LEAGUE, [stage1Confirmed(top, bottom)]);
    await openConfirm(user, /^Final round · /);
    await user.click(confirmBtn());

    const finalRound = onPatchRun.mock.calls[0][1].stages.find(
      (s: { specId: string }) => s.specId === 'final-round',
    );
    expect(finalRound.groups[0].entrants).toEqual(top);
    expect(finalRound.groups[1].entrants).toEqual(bottom);
  });
});

/* ─────────────────────────────────────────────────────────────────────────────
   Group labels. There were three spellings of one fallback — `labelFor` in the
   engine ("Group A"), `String.fromCharCode(65 + i)` in this form (identical
   until index 26, where it emits "Group ["), and `Group ${i + 1}` on the save
   path. So an unnamed stage DISPLAYED "Group A" and PERSISTED "Group 1", which
   is visible in the live dev data: a human-reconfirmed stage reads "Group 1"
   beside CLI-written ones reading "Group A".
   ───────────────────────────────────────────────────────────────────────────── */

describe('a group is called the same thing wherever it is written', () => {
  /** Two groups, deliberately unnamed, so the fallback is what gets stored. */
  const UNNAMED: CompetitionStructure = {
    id: 'unnamed',
    name: 'Two pools',
    version: 1,
    stages: [
      stage({
        id: 'pools',
        name: 'Pools',
        entrants: { kind: 'seeded-split', method: 'blocks', groups: { kind: 'even', count: 2 } },
      }),
    ],
  } as unknown as CompetitionStructure;

  it('stores Group A and Group B, not Group 1 and Group 2', async () => {
    const { user, onPatchRun } = setup(UNNAMED, [run(UNNAMED)]);
    await openConfirm(user, /^Pools · /);
    await user.click(confirmBtn());

    const stored = onPatchRun.mock.calls[0][1].stages[0].groups.map(
      (g: { label: string }) => g.label,
    );
    expect(stored).toEqual(['Group A', 'Group B']);
  });

  it('shows the admin the same names it is about to store', async () => {
    const { user } = setup(UNNAMED, [run(UNNAMED)]);
    await openConfirm(user, /^Pools · /);
    const shown = Array.from((groupPickers()[0] as HTMLSelectElement).options).map((o) => o.text);
    expect(shown).toEqual(['Not playing', 'Group A', 'Group B']);
  });
});

describe('two groups may share a name', () => {
  // `groupLabels` is free text from a comma box and nothing — client or server —
  // checks it for uniqueness. Keying the option list by label made a duplicate a
  // React key collision with unstable reconciliation, on the control that decides
  // who gets relegated.
  const SAME_NAME: CompetitionStructure = {
    id: 'same',
    name: 'Two pools, one name',
    version: 1,
    stages: [
      stage({
        id: 'pools',
        name: 'Pools',
        entrants: { kind: 'seeded-split', method: 'blocks', groups: { kind: 'even', count: 2 } },
        groupLabels: ['Pool A', 'Pool A'],
      }),
    ],
  } as unknown as CompetitionStructure;

  it('renders both without a duplicate-key warning, and keeps them distinct', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { user, onPatchRun } = setup(SAME_NAME, [run(SAME_NAME)]);
    await openConfirm(user, /^Pools · /);

    expect(spy.mock.calls.some((c) => String(c[0]).includes('same key'))).toBe(false);

    // Both groups are offered, and picking the SECOND puts the side in the second
    // group — not the first one that happens to share its name.
    const options = Array.from((groupPickers()[0] as HTMLSelectElement).options);
    expect(options.map((o) => o.text)).toEqual(['Not playing', 'Pool A', 'Pool A']);
    await user.selectOptions(groupPickers()[0], '1');
    await user.click(confirmBtn());

    const groups = onPatchRun.mock.calls[0][1].stages[0].groups;
    expect(groups[1].entrants).toContain('c1');
    expect(groups[0].entrants).not.toContain('c1');
    spy.mockRestore();
  });
});

/* ─────────────────────────────────────────────────────────────────────────────
   Dropping a side from an all-registered stage — what the retired create-series form's
   team opt-out chips did, re-homed as Edit entrants (ADR 0014).
   ───────────────────────────────────────────────────────────────────────────── */

describe('Edit entrants on an all-registered stage', () => {
  const FLAT: CompetitionStructure = {
    id: 'flat',
    name: 'Flat round robin',
    version: 1,
    stages: [stage({ id: 'season', name: 'League season' })],
  } as unknown as CompetitionStructure;

  it('opens with every registered side in, and confirming without one writes the groups', async () => {
    const { user, onPatchRun } = setup(FLAT, [run(FLAT)]);

    await openConfirm(user, /^League season · /);
    expect(
      within(dialog()).getByText(
        'Every registered side is in by default. Remove a side here if it is not playing this season.',
      ),
    ).toBeVisible();
    // Every side starts in the one group.
    expect(groupPickers()).toHaveLength(12);
    for (const picker of groupPickers()) expect(picker).toHaveValue('0');

    // Club 3 is not playing this season.
    await user.selectOptions(groupPickers()[2], 'Not playing');
    expect(within(dialog()).getByText('1 not playing')).toBeVisible();
    await user.click(confirmBtn());

    expect(onPatchRun).toHaveBeenCalledTimes(1);
    const [, patch] = onPatchRun.mock.calls[0];
    const [stageRun] = patch.stages;
    expect(stageRun.specId).toBe('season');
    expect(stageRun.status).toBe('ready');
    expect(stageRun.groups).toHaveLength(1);
    expect(stageRun.groups[0].entrants).toHaveLength(11);
    expect(stageRun.groups[0].entrants).not.toContain('c3');
    // Recorded like any other confirmation: the suggestion, and that it was overridden.
    expect(stageRun.audit).toEqual([
      expect.objectContaining({ accepted: false, prefill: [clubs.map((c) => c.id)] }),
    ]);
  });

  it('marks the generated stage stale once a side is dropped', () => {
    const all = clubs.map((c) => c.id);
    // What confirmEntrants writes after a drop on a generated stage: back to 'ready',
    // the series back-pointer kept.
    const dropped = run(FLAT, {
      stages: [
        {
          specId: 'season',
          status: 'ready',
          groups: [
            { id: 'g1', label: 'Group A', entrants: all.filter((t) => t !== 'c3'), seriesId: 's1' },
          ],
        },
      ],
    } as Partial<SeasonRun>);
    const series = [
      { id: 's1', name: 'Premier · League season', released: false, fixtures: [] },
    ] as unknown as Series[];
    setup(FLAT, [dropped], { series });
    expect(screen.getByText(/needs regenerating/i)).toBeVisible();
    expect(screen.getByRole('button', { name: /regenerate \d+ fixtures/i })).toBeVisible();
  });
});

describe('the affiliation gate on Confirm entrants', () => {
  const FLAT: CompetitionStructure = {
    id: 'flat',
    name: 'Flat round robin',
    version: 1,
    stages: [stage({ id: 'season', name: 'League season' })],
  } as unknown as CompetitionStructure;
  // Club 1 and Club 2 have not submitted their affiliation form.
  const mixed = clubs.map((c, i) =>
    i < 2 ? { ...c, affiliation: 'in_progress' } : c,
  ) as unknown as Club[];

  const renderMixed = () => {
    const onPatchRun = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <SeasonRunsPanel
        clubs={mixed}
        allLeagues={[league(FLAT.id)]}
        allSeries={[]}
        runs={[run(FLAT)]}
        onOpenLauncher={vi.fn()}
        onPatchRun={onPatchRun}
        onGenerate={vi.fn().mockResolvedValue(undefined)}
        onDeleteRun={vi.fn()}
      />,
    );
    return { user, onPatchRun };
  };

  it('keeps unaffiliated sides out of the pool and says how many there are', () => {
    renderMixed();
    expect(screen.getByText(/12 sides \(2 not yet affiliated\) registered/)).toBeVisible();
    // The group line's <strong> is the label; its parent reads "Group A · 10 sides · …".
    expect(screen.getByText('Group A', { selector: 'strong' }).parentElement).toHaveTextContent(
      /^Group A · 10 sides/,
    );
  });

  it('lists them greyed with a one-click "Include anyway"', async () => {
    const { user, onPatchRun } = renderMixed();
    await openConfirm(user, /^League season · /);

    expect(groupPickers()).toHaveLength(10);
    const held = within(dialog())
      .getAllByText('Not yet affiliated')
      .map((el) => el.closest('tr')!);
    expect(held).toHaveLength(2);
    for (const row of held) expect(row).toHaveClass('sr-held-back');

    await user.click(within(dialog()).getByRole('button', { name: 'Include Club 1 anyway' }));
    // Included straight into the only group; the other stays held back.
    expect(groupPickers()).toHaveLength(11);
    expect(within(dialog()).getAllByText('Not yet affiliated')).toHaveLength(1);
    await user.click(confirmBtn());

    const [, patch] = onPatchRun.mock.calls[0];
    expect(patch.stages[0].groups[0].entrants).toHaveLength(11);
    expect(patch.stages[0].groups[0].entrants).toContain('c1');
    expect(patch.stages[0].groups[0].entrants).not.toContain('c2');
  });
});

/* ─────────────────────────────────────────────────────────────────────────────
   StartSeasonModal — one step: league → season label → summary → Start season.

   It replaced a two-modal flow (a league picker, then a form that asked for the league
   again). Only a league that can start is selectable; the rest are listed disabled with
   the reason and who has to act. The league's setup decides the structure and calendar;
   the modal only summarises them, and the POST body is unchanged.
   ───────────────────────────────────────────────────────────────────────────── */

const modalProps = (over: Partial<Parameters<typeof StartSeasonModal>[0]> = {}) => ({
  clubs,
  allLeagues: [league(SPLIT_LEAGUE.id)],
  config: { structures: [SPLIT_LEAGUE], calendars: [calendar] } as unknown as TenantConfig,
  existingRuns: [] as SeasonRun[],
  onCreateRun: vi.fn().mockResolvedValue(undefined),
  onClose: vi.fn(),
  toast: vi.fn(),
  ...over,
});

/** A league in the catalogue the operator has not set up. */
const unsetLeague = {
  key: 'friendlies',
  label: 'Friendlies',
  group: 'Senior',
  district: 'All districts',
} as unknown as League;

const openModal = (over: Partial<Parameters<typeof StartSeasonModal>[0]> = {}) => {
  const props = modalProps(over);
  const user = userEvent.setup();
  const view = render(<StartSeasonModal {...props} />);
  return { user, props, ...view };
};
const leaguePicker = () => screen.getByRole('combobox', { name: 'League' });
const startBtn = () => screen.getByRole('button', { name: /^start season$/i });

describe('StartSeasonModal — one step: league, season, summary, start', () => {
  it('asks for the league and the season in the same modal, with no Continue step', () => {
    openModal();

    expect(screen.getByRole('dialog', { name: /^start a season$/i })).toBeInTheDocument();
    expect(leaguePicker()).toHaveValue('premier');
    expect(screen.getByRole('textbox', { name: 'Season' })).toHaveValue(currentSeasonLabel());
    expect(startBtn()).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^continue$/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull();
    // No competition picker and no quick start: the league's setup decides both.
    expect(screen.queryByRole('combobox', { name: 'Competition' })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: /how the season is played/i })).toBeNull();
    // Under the primary button: what the admin will do after starting, in order.
    expect(screen.getByText('What happens next').nextElementSibling).toHaveTextContent(
      /Confirm entrants.*finishing order.*Generate fixtures.*Approve.*Release/,
    );
  });

  it('summarises the setup: structure, overs, calendar, its span, the sides and the stages', () => {
    openModal({
      config: {
        structures: [{ ...SPLIT_LEAGUE, overs: 50 }],
        calendars: [calendar],
      } as unknown as TenantConfig,
    });

    const line = screen.getByText('Split league with mid-season swap · 50 overs').parentElement!;
    expect(line).toHaveTextContent(
      `Split league with mid-season swap · 50 overs (v1) · 2026/27 · ${formatIsoDate('2026-09-12')} → ${formatIsoDate('2099-03-27')}`,
    );
    const summary = line.closest('.sr-callout')!;
    expect(summary).toHaveTextContent(/12 sides registered for Premier League/);
    expect(summary).toHaveTextContent(/Double round · 2 groups of 6, 6/);
    // Outside a HelpProvider the help link falls back to the guide page.
    expect(
      within(summary as HTMLElement).getByRole('link', { name: /how does this work/i }),
    ).toHaveAttribute('href', expect.stringContaining('league-structures-tutorial'));
  });

  it('leaves overs out of the summary when the structure sets none', () => {
    openModal();
    expect(screen.getByText('Split league with mid-season swap')).toBeVisible();
    expect(screen.queryByText(/overs/)).toBeNull();
  });

  it('counts the registered sides and says how many are not yet affiliated', () => {
    const mixed = clubs.map((c, i) =>
      i < 2 ? { ...c, affiliation: 'in_progress' } : c,
    ) as unknown as Club[];
    openModal({ clubs: mixed });
    expect(
      screen.getByText(/12 sides \(2 not yet affiliated\) registered for Premier League/),
    ).toBeVisible();
  });

  it('preselects the league it was opened from', () => {
    const second = { ...league(SPLIT_LEAGUE.id), key: 'second', label: 'Second League' };
    const both = clubs.map((c) => ({ ...c, leagues: ['premier', 'second'] })) as unknown as Club[];
    openModal({
      clubs: both,
      allLeagues: [league(SPLIT_LEAGUE.id), second as League],
      initialLeagueKey: 'second',
    });
    expect(leaguePicker()).toHaveValue('second');
    expect(screen.getByText(/registered for Second League/)).toBeVisible();
  });

  // A one-off event is an operator-created structure, not a third, league-less option.
  it('offers only leagues — no one-off series option', () => {
    openModal();
    const options = within(leaguePicker())
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(options).toEqual(['Premier League']);
    expect(screen.queryByRole('option', { name: /one-off/i })).toBeNull();
  });

  it('falls back to "Pick a league" if the chosen league vanishes mid-flow', () => {
    const props = modalProps();
    const { rerender } = render(<StartSeasonModal {...props} />);
    expect(startBtn()).toBeEnabled();

    // The league lost its setup — changed in another tab, picked up by this console's
    // own refetch — while the admin is looking at it.
    rerender(<StartSeasonModal {...props} allLeagues={[unsetLeague]} />);

    expect(leaguePicker()).toHaveValue('');
    expect(screen.getByText('Pick a league.')).toBeVisible();
    expect(startBtn()).toBeDisabled();
    expect(props.onClose).not.toHaveBeenCalled();
  });
});

describe('StartSeasonModal — leagues that cannot start are listed with their reason', () => {
  it('lists a league with no setup disabled, with the hand-off to the operator', () => {
    openModal({ allLeagues: [league(SPLIT_LEAGUE.id), unsetLeague] });

    expect(within(leaguePicker()).getByRole('option', { name: 'Premier League' })).toBeEnabled();
    expect(
      within(leaguePicker()).getByRole('option', {
        name: 'Friendlies — not set up by your operator',
      }),
    ).toBeDisabled();
    expect(
      within(leaguePicker()).getByRole('group', { name: 'Needs operator setup' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Friendlies has no season setup. Ask your operator to set this league up.'),
    ).toBeVisible();
    // The ready league is preselected and can start.
    expect(leaguePicker()).toHaveValue('premier');
    expect(startBtn()).toBeEnabled();
  });

  it('cannot start when no league is set up', () => {
    openModal({ allLeagues: [unsetLeague] });

    expect(within(leaguePicker()).getByRole('option', { name: /^Friendlies/ })).toBeDisabled();
    expect(leaguePicker()).toHaveValue('');
    expect(screen.getByText(/No league has been set up for a season yet/)).toBeVisible();
    expect(startBtn()).toBeDisabled();
  });

  it('lists a league with fewer than two affiliated sides under Needs sides, with the counts', () => {
    const mostlyUnaffiliated = clubs.map((c, i) =>
      i > 0 ? { ...c, affiliation: 'in_progress' } : c,
    ) as unknown as Club[];
    openModal({ clubs: mostlyUnaffiliated });

    const option = within(leaguePicker()).getByRole('option', {
      name: 'Premier League — needs sides — 12 registered, 1 affiliated',
    });
    expect(option).toBeDisabled();
    expect(within(leaguePicker()).getByRole('group', { name: 'Needs sides' })).toBeInTheDocument();
  });

  it('shows the blocking problem inline when opened on a league that cannot start', () => {
    openModal({ clubs: [], initialLeagueKey: 'premier' });
    expect(leaguePicker()).toHaveValue('premier');
    expect(
      screen.getByText(
        'At least two affiliated sides must be registered for this league (0 registered, 0 affiliated).',
      ),
    ).toBeVisible();
    expect(startBtn()).toBeDisabled();
  });

  it('names a missing structure or calendar as the operator’s to fix', () => {
    openModal({
      allLeagues: [
        { ...league('gone'), setup: { structureId: 'gone', calendarId: 'gone-too' } } as League,
      ],
      initialLeagueKey: 'premier',
    });
    expect(
      within(leaguePicker()).getByRole('option', {
        name: 'Premier League — structure and season calendar missing — ask your operator',
      }),
    ).toBeDisabled();
    expect(
      screen.getByText(
        "This league's setup points at a structure that no longer exists — ask your operator.",
      ),
    ).toBeVisible();
    expect(
      screen.getByText(
        "This league's setup points at a calendar that no longer exists — ask your operator.",
      ),
    ).toBeVisible();
    expect(startBtn()).toBeDisabled();
  });

  describe('a set-up league whose season dates have ended', () => {
    const endingOn = (end: string): SeasonCalendar => ({
      id: 'cal-old',
      label: '2025/26',
      blocks: [{ id: 'b1', label: 'Block 1', start: addDays(end, -60), end }],
    });
    const endedProps = (cal: SeasonCalendar) => ({
      allLeagues: [
        { ...league(SPLIT_LEAGUE.id), setup: { structureId: SPLIT_LEAGUE.id, calendarId: cal.id } },
      ],
      config: {
        structures: [SPLIT_LEAGUE],
        calendars: [cal, calendar],
      } as unknown as TenantConfig,
    });

    it('is listed as needing the operator to renew the dates, and cannot start', () => {
      const yesterday = addDays(todayIso(), -1);
      openModal({ ...endedProps(endingOn(yesterday)), initialLeagueKey: 'premier' });

      expect(
        within(leaguePicker()).getByRole('option', {
          name: 'Premier League — season dates have ended — ask your operator',
        }),
      ).toBeDisabled();
      expect(
        screen.getByText(
          `This league's season dates have ended — ask your operator to renew them. (2025/26, ended ${formatIsoDate(yesterday)}.)`,
        ),
      ).toBeVisible();
      expect(startBtn()).toBeDisabled();
    });

    it('can start while the calendar is still running', () => {
      openModal(endedProps(endingOn(addDays(todayIso(), 1))));

      expect(screen.queryByText(/season dates have ended/)).toBeNull();
      expect(startBtn()).toBeEnabled();
    });
  });

  it('keeps a league with a season running selectable, and says the label is taken', async () => {
    const { user } = openModal({
      existingRuns: [run(SPLIT_LEAGUE, { seasonLabel: currentSeasonLabel() })],
    });

    expect(
      within(leaguePicker()).getByRole('group', { name: 'Season running — start another season' }),
    ).toBeInTheDocument();
    expect(leaguePicker()).toHaveValue('premier');
    expect(
      screen.getByText(
        'That season label is already running for this league — pick a different label or continue the existing season.',
      ),
    ).toBeVisible();
    expect(startBtn()).toBeDisabled();

    const season = screen.getByRole('textbox', { name: 'Season' });
    await user.clear(season);
    await user.type(season, 'Winter league');
    expect(startBtn()).toBeEnabled();
  });
});

describe('StartSeasonModal — starting the season', () => {
  it('sends only the league and label — the server resolves the setup and snapshots', async () => {
    const { user, props } = openModal();
    await user.click(startBtn());

    expect(props.onCreateRun).toHaveBeenCalledTimes(1);
    const body = vi.mocked(props.onCreateRun).mock.calls[0]![0] as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['id', 'leagueKey', 'seasonLabel', 'version']);
    expect(body).toMatchObject({
      leagueKey: 'premier',
      seasonLabel: currentSeasonLabel(),
      version: 1,
    });
    expect(props.toast).toHaveBeenCalledWith(`Premier League · ${currentSeasonLabel()} started`);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('refuses a label this league is already running, before asking the server', () => {
    const { props } = openModal({
      existingRuns: [run(SPLIT_LEAGUE, { seasonLabel: currentSeasonLabel() })],
    });
    expect(startBtn()).toBeDisabled();
    expect(props.onCreateRun).not.toHaveBeenCalled();
  });

  it.each([
    [
      400,
      'setup_missing',
      'This league has no season setup yet — ask your operator to set it up in the operator console.',
      true,
    ],
    [
      400,
      'structure_missing',
      "This league's season setup points at a structure that no longer exists — ask your operator to choose a structure for it.",
      true,
    ],
    [
      400,
      'calendar_missing',
      "This league's season setup points at a season calendar that no longer exists — ask your operator to choose a calendar for it.",
      true,
    ],
    [
      409,
      'season_exists',
      'That season label is already running for this league — pick a different label or continue the existing season.',
      false,
    ],
  ])(
    'a %i %s refusal shows what to do and keeps the modal open',
    async (status, code, message, refetches) => {
      const onRefreshConfig = vi.fn().mockResolvedValue(undefined);
      const { user, props } = openModal({
        onRefreshConfig,
        onCreateRun: vi.fn().mockRejectedValue(new ApiError(status, 'server words', code)),
      });
      await user.click(startBtn());

      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.queryByText(code)).toBeNull();
      expect(screen.getByRole('dialog', { name: /^start a season$/i })).toBeInTheDocument();
      expect(props.onClose).not.toHaveBeenCalled();
      expect(props.toast).not.toHaveBeenCalled();
      // A setup the server could not resolve means this tab's copy is stale: refetch it.
      expect(onRefreshConfig).toHaveBeenCalledTimes(refetches ? 2 : 1);
    },
  );

  it('keeps the modal open and says so when the network fails', async () => {
    const { user, props } = openModal({
      onCreateRun: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
    });
    await user.click(startBtn());

    expect(await screen.findByText(networkErrorMessage())).toBeVisible();
    expect(props.onClose).not.toHaveBeenCalled();
    // The admin can try again once it failed.
    expect(startBtn()).toBeEnabled();
  });

  it('sends one request for a double click', async () => {
    let finish: (v?: unknown) => void = () => {};
    const onCreateRun = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve as (v?: unknown) => void;
        }),
    );
    openModal({ onCreateRun });
    const btn = startBtn();
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(onCreateRun).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /starting/i })).toBeDisabled();
    await act(async () => finish());
  });
});

describe('StartSeasonModal — refetches the season setup on open', () => {
  it('asks the host to refresh once when it opens, not on every render', async () => {
    const onRefreshConfig = vi.fn().mockResolvedValue(undefined);
    const props = modalProps({ onRefreshConfig });
    const { rerender } = render(<StartSeasonModal {...props} />);
    expect(onRefreshConfig).toHaveBeenCalledTimes(1);

    // The refetched config arriving re-renders the modal — that must not refetch again.
    rerender(<StartSeasonModal {...props} config={{ ...props.config }} />);
    await userEvent.setup().type(screen.getByRole('textbox', { name: 'Season' }), 'x');
    expect(onRefreshConfig).toHaveBeenCalledTimes(1);
  });

  // The stale-setup bug: the operator set the league up after this tab loaded. Once the
  // refetch lands, the league is offered and picked without closing the modal.
  it('picks up a setup the refetch brings in while the modal is open', () => {
    const props = modalProps({ allLeagues: [{ ...league(SPLIT_LEAGUE.id), setup: undefined }] });
    const { rerender } = render(<StartSeasonModal {...props} />);
    expect(leaguePicker()).toHaveValue('');
    expect(startBtn()).toBeDisabled();

    rerender(<StartSeasonModal {...props} allLeagues={[league(SPLIT_LEAGUE.id)]} />);
    expect(leaguePicker()).toHaveValue('premier');
    expect(startBtn()).toBeEnabled();
  });

  it('a failed refresh leaves the modal usable', () => {
    const onRefreshConfig = vi.fn().mockRejectedValue(new Error('offline'));
    openModal({ onRefreshConfig });
    expect(startBtn()).toBeEnabled();
  });
});
