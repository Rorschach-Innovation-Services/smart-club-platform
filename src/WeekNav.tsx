/* ─── WeekNav: step through Mon–Sun weeks, or Sat–Sun weekends ───
 *
 * Shared by the Fixtures & Venues hub (week mode) and Results posts (weekend mode). Dates are
 * plain ISO calendar days (YYYY-MM-DD), compared as strings, as in fixture-index.ts.
 */
import { Btn } from './atoms';
import { addDays, weekStart } from './fixture-index';

const fmtDay = (d: string, opts: Intl.DateTimeFormatOptions) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { ...opts, timeZone: 'UTC' });

const weekLabel = (monday: string) => {
  const sun = addDays(monday, 6);
  return `${fmtDay(monday, { day: 'numeric', month: 'short' })} – ${fmtDay(sun, { day: 'numeric', month: 'short', year: 'numeric' })}`;
};

// "Sat 17 Oct – Sun 18 Oct 2026". Built from parts: en-GB puts a comma after the weekday
// once a year is in the same format ("Sun, 18 Oct 2026").
const weekendLabel = (saturday: string) => {
  const sun = addDays(saturday, 1);
  return `Sat ${fmtDay(saturday, { day: 'numeric', month: 'short' })} – Sun ${fmtDay(sun, { day: 'numeric', month: 'short', year: 'numeric' })}`;
};

/** The Saturday of the Mon–Sun week holding `date`. */
const weekendOf = (date: string) => addDays(weekStart(date), 5);

/**
 * The Fixtures hub's default weekend, as its Saturday. Monday and Tuesday are for confirming the
 * weekend just played; from Wednesday it's the weekend ahead (or the one under way).
 */
export function defaultWeekend(today: string): string {
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
  return dow === 1 || dow === 2 ? addDays(weekendOf(today), -7) : weekendOf(today);
}

/**
 * The most recent weekend that has started (its Saturday is today or earlier), as its Saturday:
 * Results posts' default, since a weekend not yet played has nothing to post.
 */
export function latestStartedWeekend(today: string): string {
  const sat = weekendOf(today);
  return sat <= today ? sat : addDays(sat, -7);
}

/* Drawn icons (not text glyphs), so they sit centred on the buttons beside them. */
const ChevronIcon = ({ dir }: { dir: 'left' | 'right' }) => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 14 14"
    aria-hidden="true"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    style={{ display: 'block' }}
  >
    <path d={dir === 'left' ? 'M8.5 3 4.5 7l4 4' : 'M5.5 3l4 4-4 4'} />
  </svg>
);

export interface WeekNavProps {
  /** Week mode: the Monday of the week shown. Weekend mode: the Saturday of the weekend. */
  start: string;
  /** Today, as an ISO calendar day. */
  today: string;
  /** Called with the new Monday (week mode) or Saturday (weekend mode). */
  onChange: (start: string) => void;
  /** `week` (default): Mon–Sun. `weekend`: Sat–Sun. */
  mode?: 'week' | 'weekend';
  /** Weekend mode: the weekend the jump button returns to. Default `defaultWeekend(today)`. */
  home?: string;
  /** Disable every button (e.g. while the page is busy with this weekend). */
  disabled?: boolean;
}

export function WeekNav({
  start,
  today,
  onChange,
  mode = 'week',
  home: homeProp,
  disabled,
}: WeekNavProps) {
  if (mode === 'weekend') {
    const thisWeekend = weekendOf(today);
    const relative = (sat: string) =>
      sat === thisWeekend
        ? 'This weekend'
        : sat === addDays(thisWeekend, -7)
          ? 'Last weekend'
          : sat === addDays(thisWeekend, 7)
            ? 'Next weekend'
            : null;
    const named = relative(start);
    const home = homeProp ?? defaultWeekend(today);
    return (
      <div className="fh-weeknav" role="group" aria-label="Weekend">
        <Btn
          tone="outline"
          size="sm"
          disabled={disabled}
          aria-label="Previous weekend"
          onClick={() => onChange(addDays(start, -7))}
        >
          <ChevronIcon dir="left" />
        </Btn>
        <div className="fh-weeklabel">
          <strong>{named ?? weekendLabel(start)}</strong>
          {named && <span>{weekendLabel(start)}</span>}
        </div>
        <Btn
          tone="outline"
          size="sm"
          disabled={disabled}
          aria-label="Next weekend"
          onClick={() => onChange(addDays(start, 7))}
        >
          <ChevronIcon dir="right" />
        </Btn>
        {start !== home && (
          <Btn tone="outline" size="sm" disabled={disabled} onClick={() => onChange(home)}>
            {relative(home)}
          </Btn>
        )}
      </div>
    );
  }
  const thisWeek = weekStart(today);
  return (
    <div className="fh-weeknav" role="group" aria-label="Week">
      <Btn
        tone="outline"
        size="sm"
        disabled={disabled}
        aria-label="Previous week"
        onClick={() => onChange(addDays(start, -7))}
      >
        <ChevronIcon dir="left" />
      </Btn>
      <div className="fh-weeklabel">
        <strong>
          {start === thisWeek
            ? 'This week'
            : start === addDays(thisWeek, -7)
              ? 'Last week'
              : start === addDays(thisWeek, 7)
                ? 'Next week'
                : 'Week of'}
        </strong>
        <span>{weekLabel(start)}</span>
      </div>
      <Btn
        tone="outline"
        size="sm"
        disabled={disabled}
        aria-label="Next week"
        onClick={() => onChange(addDays(start, 7))}
      >
        <ChevronIcon dir="right" />
      </Btn>
      {start !== thisWeek && (
        <Btn tone="outline" size="sm" disabled={disabled} onClick={() => onChange(thisWeek)}>
          This week
        </Btn>
      )}
    </div>
  );
}
