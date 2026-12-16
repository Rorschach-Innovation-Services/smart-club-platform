/**
 * Refusals in the office's words: the window copy (smart club's code and medicoach's are one
 * message, with its own copy for an undated fixture) and a misconfigured medicoach connection.
 */
import { DISPLAY_NAME_REFUSED } from '../../packages/api/src/display-name';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { GENERIC_FAILURE, UNDATED, UNKNOWN_OUTCOME, explainCorrectionError } from './errors';

vi.mock('../sentry', () => ({ Sentry: { captureMessage: vi.fn(), captureException: vi.fn() } }));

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

  it('loading the prefill: unreachable means nothing changed, try again', () => {
    const v = explainCorrectionError(new ApiError(502, 'x', 'medicoach_unreachable'));
    expect(v.text).toBe(
      "Medicoach couldn't be reached. Nothing was changed — try again in a minute.",
    );
    expect(v.retrySame).toBeUndefined();
  });

  it('submitting: unreachable, no answer or a server failure is an UNKNOWN outcome, retried as sent', () => {
    for (const e of [
      new ApiError(502, 'x', 'medicoach_unreachable'),
      new TypeError('Failed to fetch'),
      new ApiError(500, 'boom'),
    ]) {
      const v = explainCorrectionError(e, null, 'submit');
      expect(v).toEqual({ text: UNKNOWN_OUTCOME, retrySame: true });
    }
  });

  it('IDEMPOTENCY_KEY_REUSED: an earlier version was saved; offer "Load the latest"', () => {
    const v = explainCorrectionError(
      new ApiError(409, 'x', 'IDEMPOTENCY_KEY_REUSED'),
      null,
      'submit',
    );
    expect(v.text).toMatch(/^An earlier version of this correction was already saved in Medicoach/);
    expect(v.loadLatest).toBe(true);
  });

  it("invalid_actor_name (an older tab sent an identity-like name): the shared rule's words", () => {
    const v = explainCorrectionError(new ApiError(400, 'x', 'invalid_actor_name'), null, 'submit');
    expect(v.text).toBe(DISPLAY_NAME_REFUSED);
    expect(v.retrySame).toBeUndefined();
  });

  it('BAD_REQUEST and unknown codes: generic words, never the raw detail', () => {
    for (const code of ['BAD_REQUEST', 'SOMETHING_NEW', undefined])
      expect(explainCorrectionError(new ApiError(400, 'raw detail', code)).text).toBe(
        GENERIC_FAILURE,
      );
  });
});
