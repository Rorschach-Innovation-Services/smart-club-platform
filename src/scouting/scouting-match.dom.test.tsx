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

describe('the run-progression chart', () => {
  it('keeps the end labels of two lines that finish level a label height apart', () => {
    const base = SAMPLE_TOURNAMENT.matches.find(
      (m) => m.innings?.length === 2 && m.innings.every((i) => i.perOver.length >= 2),
    )!;
    // Both sides 90 after their overs: the lines end on the same point.
    const level = (inn: (typeof base.innings)[number]) => {
      const perOver = inn!.perOver.map(([o, , w], k, all) => [
        o,
        k === all.length - 1 ? 90 - 2 * (all.length - 1) : 2,
        w,
      ]) as [number, number, number][];
      return { ...inn!, perOver, total: 90 };
    };
    const match: ScoutMatch = { ...base, innings: base.innings!.map(level) };
    const { container } = renderWithProviders(
      <MatchDashboard
        event={SAMPLE_TOURNAMENT}
        match={match}
        watch={watch}
        onBack={() => {}}
        openPlayer={() => {}}
      />,
    );
    const ends = [...container.querySelectorAll('text.mx-end')].map((t) =>
      Number(t.getAttribute('y')),
    );
    expect(ends).toHaveLength(2);
    expect(Math.abs(ends[0] - ends[1])).toBeGreaterThanOrEqual(13);
  });
});
