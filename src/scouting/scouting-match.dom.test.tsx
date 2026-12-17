/**
 * A match's review: the extras the batting table and the Extras card show add up to the extras
 * total, penalty runs included. Invented sample data.
 */
import { describe, it, expect } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { renderWithProviders } from '../test-utils';
import { SAMPLE_TOURNAMENT } from './__fixtures__/scouting-sample';
import { MatchDashboard } from './scouting-match';
import type { ScoutMatch } from './scouting-matches';
import type { Watchlist } from './scouting-player';

const watch: Watchlist = { keys: [], has: () => false, toggle: () => {}, blocked: null };

describe('a match’s extras', () => {
  it('shows penalty runs in the Extras row and as a Penalty bar, so the parts add to the total', async () => {
    const base = SAMPLE_TOURNAMENT.matches.find((m) => m.innings?.length === 2)!;
    const match: ScoutMatch = {
      ...base,
      innings: base.innings!.map((inn) => ({
        ...inn,
        exb: { w: 1, nb: 1, b: 2, lb: 1, pen: 5 },
        extras: 10,
      })),
    };
    renderWithProviders(
      <MatchDashboard
        event={SAMPLE_TOURNAMENT}
        match={match}
        watch={watch}
        onBack={() => {}}
        openPlayer={() => {}}
      />,
    );

    await userEvent.click(screen.getByRole('tab', { name: `${match.home} batting` }));
    expect(screen.getByText('w 1, nb 1, b 2, lb 1, pen 5')).toBeTruthy();

    await userEvent.click(screen.getByRole('tab', { name: `${match.home} bowling` }));
    const penalty = screen.getByText('Penalty').closest('.mx-part')!;
    expect(penalty.textContent).toContain('5');
  });

  it('leaves the penalty out where there were none', async () => {
    const match = SAMPLE_TOURNAMENT.matches.find((m) => m.innings?.length === 2)!;
    renderWithProviders(
      <MatchDashboard
        event={SAMPLE_TOURNAMENT}
        match={match}
        watch={watch}
        onBack={() => {}}
        openPlayer={() => {}}
      />,
    );
    await userEvent.click(screen.getByRole('tab', { name: `${match.home} bowling` }));
    expect(screen.queryByText('Penalty')).toBeNull();
  });
});
