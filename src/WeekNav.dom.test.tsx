/**
 * WeekNav: Mon–Sun weeks for the Fixtures hub, Sat–Sun weekends for Results posts, and the
 * default weekend (the one just played on Monday and Tuesday, the one ahead from Wednesday).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WeekNav, defaultWeekend, latestStartedWeekend } from './WeekNav';

describe('defaultWeekend', () => {
  // Mon 19 – Sun 25 October 2026. The weekend just played is 17–18 Oct; the next is 24–25.
  it.each([
    ['2026-10-19', 'Monday', '2026-10-17'],
    ['2026-10-20', 'Tuesday', '2026-10-17'],
    ['2026-10-21', 'Wednesday', '2026-10-24'],
    ['2026-10-22', 'Thursday', '2026-10-24'],
    ['2026-10-23', 'Friday', '2026-10-24'],
    ['2026-10-24', 'Saturday', '2026-10-24'],
    ['2026-10-25', 'Sunday', '2026-10-24'],
  ])('on %s (%s) is the weekend of %s', (today, _day, saturday) => {
    expect(defaultWeekend(today)).toBe(saturday);
  });
});

describe('latestStartedWeekend (the Results posts default)', () => {
  // Mon 19 – Sun 25 October 2026. Until Saturday 24 Oct starts, 17–18 Oct is the latest played.
  it.each([
    ['2026-10-19', 'Monday', '2026-10-17'],
    ['2026-10-21', 'Wednesday', '2026-10-17'],
    ['2026-10-22', 'Thursday', '2026-10-17'],
    ['2026-10-23', 'Friday', '2026-10-17'],
    ['2026-10-24', 'Saturday', '2026-10-24'],
    ['2026-10-25', 'Sunday', '2026-10-24'],
  ])('on %s (%s) is the weekend of %s', (today, _day, saturday) => {
    expect(latestStartedWeekend(today)).toBe(saturday);
  });

  it('on a Thursday, the jump button returns to the weekend just played', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const today = '2026-10-22';
    render(
      <WeekNav
        mode="weekend"
        start="2026-10-10"
        today={today}
        home={latestStartedWeekend(today)}
        onChange={onChange}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Last weekend' }));
    expect(onChange).toHaveBeenCalledWith('2026-10-17');
  });
});

describe('WeekNav in weekend mode', () => {
  const today = '2026-10-19'; // Monday: "This weekend" is the one ahead, 24–25 Oct.
  const show = (start: string) => {
    const onChange = vi.fn();
    render(<WeekNav mode="weekend" start={start} today={today} onChange={onChange} />);
    return onChange;
  };

  it.each([
    ['2026-10-17', 'Last weekend'],
    ['2026-10-24', 'This weekend'],
    ['2026-10-31', 'Next weekend'],
  ])('labels the weekend of %s "%s" with its dates', (start, label) => {
    show(start);
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Weekend' }).textContent).toMatch(
      /Sat \d+ \w+ – Sun \d+ \w+ 2026/,
    );
  });

  it('labels any other weekend by its date range alone', () => {
    show('2026-10-10');
    const label = screen.getByText('Sat 10 Oct – Sun 11 Oct 2026');
    expect(label.tagName).toBe('STRONG');
    expect(label.parentElement!.textContent).toBe('Sat 10 Oct – Sun 11 Oct 2026');
  });

  it('steps a week at a time and jumps back to the default weekend', async () => {
    const user = userEvent.setup();
    const onChange = show('2026-10-10');
    await user.click(screen.getByRole('button', { name: 'Previous weekend' }));
    await user.click(screen.getByRole('button', { name: 'Next weekend' }));
    // Monday: the default is the weekend just played.
    await user.click(screen.getByRole('button', { name: 'Last weekend' }));
    expect(onChange.mock.calls.map((c) => c[0])).toEqual([
      '2026-10-03',
      '2026-10-17',
      '2026-10-17',
    ]);
  });

  it('disables every button while disabled', () => {
    render(<WeekNav mode="weekend" start="2026-10-10" today={today} onChange={vi.fn()} disabled />);
    for (const b of screen.getAllByRole('button')) expect(b).toHaveProperty('disabled', true);
  });

  it('offers no jump when already on the default weekend', () => {
    show('2026-10-17');
    expect(screen.getAllByRole('button')).toHaveLength(2);
  });
});

describe('WeekNav in week mode (the Fixtures hub)', () => {
  it('keeps the week labels and the This week jump', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<WeekNav start="2026-10-12" today="2026-10-19" onChange={onChange} />);
    expect(screen.getByText('Last week')).toBeTruthy();
    expect(screen.getByText('12 Oct – 18 Oct 2026')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'This week' }));
    expect(onChange).toHaveBeenCalledWith('2026-10-19');
  });
});
