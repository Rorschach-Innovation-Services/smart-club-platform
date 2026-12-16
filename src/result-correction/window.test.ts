import { describe, expect, it } from 'vitest';
import { correctionWindowBounds, correctionWindowOpen } from './window';

const at = (iso: string) => Date.parse(iso);

describe('correction window (fixture day 00:00 SAST → day + 8 00:00 SAST)', () => {
  it('opens at 00:00 SAST on the fixture day (22:00 UTC the day before)', () => {
    expect(correctionWindowOpen('2026-12-12', at('2026-12-11T21:59:59.999Z'))).toBe(false);
    expect(correctionWindowOpen('2026-12-12', at('2026-12-11T22:00:00.000Z'))).toBe(true);
  });

  it('is open through day + 7 and closes at 00:00 SAST on day + 8', () => {
    expect(correctionWindowOpen('2026-12-12', at('2026-12-19T21:59:59.999Z'))).toBe(true);
    expect(correctionWindowOpen('2026-12-12', at('2026-12-19T22:00:00.000Z'))).toBe(false);
  });

  it('an 8-day-old fixture is closed; a future one is not open yet', () => {
    const now = at('2026-12-15T10:00:00Z');
    expect(correctionWindowOpen('2026-12-07', now)).toBe(false);
    expect(correctionWindowOpen('2026-12-08', now)).toBe(true);
    expect(correctionWindowOpen('2026-12-16', now)).toBe(false);
  });

  it('an undated or malformed date is closed', () => {
    for (const d of [undefined, null, '', 'TBC', '2026-13-45', '15/12/2026'])
      expect(correctionWindowOpen(d, at('2026-12-15T10:00:00Z'))).toBe(false);
    expect(correctionWindowBounds(undefined)).toBeNull();
  });

  it('bounds are the same instants the API reports', () => {
    expect(correctionWindowBounds('2026-12-12')).toEqual({
      opensAt: at('2026-12-11T22:00:00.000Z'),
      closesAt: at('2026-12-19T22:00:00.000Z'),
    });
  });
});

describe('a date still to be confirmed (dateTbc)', () => {
  it('is closed whatever the placeholder date says', () => {
    const now = at('2026-12-13T10:00:00Z');
    expect(correctionWindowOpen('2026-12-12', now)).toBe(true);
    expect(correctionWindowOpen('2026-12-12', now, true)).toBe(false);
  });
});
