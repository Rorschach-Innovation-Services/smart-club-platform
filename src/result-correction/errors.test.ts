/**
 * Refusals in the office's words: the window copy (smart club's code and medicoach's are one
 * message, with its own copy for an undated fixture) and a misconfigured medicoach connection.
 */
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api';
import { UNDATED, explainCorrectionError } from './errors';

const closedWindow = {
  opensAt: '2026-12-01T22:00:00.000Z',
  closesAt: '2026-12-09T22:00:00.000Z',
  open: false,
};
const undatedWindow = { opensAt: null, closesAt: null, open: false };

describe('explainCorrectionError', () => {
  it.each(['correction_window_closed', 'CORRECTION_WINDOW_CLOSED'])(
    '%s: the same copy from smart club or medicoach',
    (code) => {
      expect(
        explainCorrectionError(new ApiError(409, 'x', code, { window: closedWindow })).text,
      ).toBe(
        'Results can be corrected from the match day until 7 days after it. This fixture is outside that window.',
      );
      expect(
        explainCorrectionError(new ApiError(409, 'x', code, { window: undatedWindow })).text,
      ).toBe(UNDATED);
    },
  );

  it('the undated copy', () => {
    expect(UNDATED).toBe(
      "This fixture has no confirmed date, so its result can't be corrected here.",
    );
  });

  it('medicoach_auth_failed: nothing changed, contact support, and no retry (fatal)', () => {
    const v = explainCorrectionError(new ApiError(502, 'x', 'medicoach_auth_failed'));
    expect(v.text).toBe(
      "Smart Club's connection to Medicoach isn't set up correctly. Nothing was changed — please contact support.",
    );
    expect(v.fatal).toBe(true);
    expect(v.reload).toBeUndefined();
  });

  it('medicoach_unreachable can be retried (not fatal)', () => {
    expect(explainCorrectionError(new ApiError(502, 'x', 'medicoach_unreachable')).fatal).toBe(
      undefined,
    );
  });
});
