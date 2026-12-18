/**
 * Refusals in the office's words: the window copy (smart club's code and medicoach's are one
 * message, with its own copy for an undated fixture) and a misconfigured medicoach connection.
 */
import { DISPLAY_NAME_REFUSED } from '../../packages/api/src/display-name';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { Sentry } from '../sentry';
import {
  GENERIC_FAILURE,
  UNDATED,
  UNKNOWN_OUTCOME,
  blocksConfirm,
  explainCorrectionError,
  LIVE_UNFINISHED_TEXT,
  liveInProgressText,
} from './errors';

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

  it.each(['load', 'submit'] as const)(
    'fixture_ref_unsendable (%s): nothing changed, contact support, fatal, no retry, not reported again',
    (phase) => {
      vi.mocked(Sentry.captureMessage).mockClear();
      const v = explainCorrectionError(
        new ApiError(500, 'x', 'fixture_ref_unsendable'),
        null,
        phase,
      );
      expect(v.text).toBe(
        "This fixture can't be corrected from Smart Club — nothing was changed. Contact support.",
      );
      expect(v.fatal).toBe(true);
      expect(v.retrySame).toBeUndefined();
      expect(v.reload).toBeUndefined();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    },
  );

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

  it('LIVE_BOOK_IN_PROGRESS: when it was last saved and when it can be corrected (SAST), and a hold', () => {
    const v = explainCorrectionError(
      new ApiError(409, 'x', 'LIVE_BOOK_IN_PROGRESS', { lastBallAt: '2026-12-14T21:15:00.000Z' }),
      null,
      'submit',
    );
    // 21:15 UTC = 23:15 SAST; two hours idle crosses midnight.
    expect(v.text).toBe(
      'Being scored live in Medicoach — last update 23:15 on Mon 14 Dec. You can correct it once scoring has been idle for 2 hours, from 01:15 on Tue 15 Dec.',
    );
    expect(v.liveHold).toEqual({ lastBallAt: '2026-12-14T21:15:00.000Z' });
    expect(liveInProgressText(null)).toBe(
      'Being scored live in Medicoach. You can correct it once scoring has been idle for 2 hours.',
    );
  });

  it('LIVE_BOOK_UNFINISHED: the unfinished-book banner (with its checkbox), not an error or a lock', () => {
    const v = explainCorrectionError(
      new ApiError(409, 'x', 'LIVE_BOOK_UNFINISHED', { lastBallAt: '2026-12-13T15:30:00.000Z' }),
      null,
      'submit',
    );
    expect(v.text).toBe(LIVE_UNFINISHED_TEXT);
    expect(v.liveUnfinished).toEqual({ lastBallAt: '2026-12-13T15:30:00.000Z' });
    expect(v.retrySame).toBeUndefined();
    expect(v.fatal).toBeUndefined();
  });

  it.each([
    ['PLAYOFF_NO_SUPER_OVER', /decided on sixes, then fours/, false],
    ['FIXTURE_RESULT_OVERRIDDEN', /ruling on this result stands/, true],
    ['FIXTURE_SCORED_BY_OTHER_TEAM', /scored by the other team/, true],
    ['CRICKET_SCORING_MODE_CONFLICT', /scored ball by ball/, true],
    ['CANNOT_LINK_SHADOW_MATCH', /unofficial copy/, true],
  ])('%s: plain words (only Close when nothing here can fix it)', (code, text, fatal) => {
    const v = explainCorrectionError(new ApiError(409, 'raw', code), null, 'submit');
    expect(v.text).toMatch(text);
    expect(v.text).not.toContain('raw');
    expect(!!v.fatal).toBe(fatal);
    expect(v.retrySame).toBeUndefined();
  });

  it('503 CRICKET_SUMMARY_SHEET_CHECK_FAILED: nothing saved, retry the same body (same key)', () => {
    const v = explainCorrectionError(
      new ApiError(503, 'x', 'CRICKET_SUMMARY_SHEET_CHECK_FAILED'),
      null,
      'submit',
    );
    expect(v.text).toBe(
      "Medicoach couldn't check the team sheet just now, so nothing was saved. Try again in a moment.",
    );
    expect(v.retrySame).toBe(true);
  });

  it('FIXTURE_RESULT_STALE (not expected here): offers Load the latest', () => {
    const v = explainCorrectionError(
      new ApiError(409, 'x', 'FIXTURE_RESULT_STALE'),
      null,
      'submit',
    );
    expect(v.loadLatest).toBe(true);
  });

  it('400 BAD_REQUEST for a missing liveRev (a smart club bug): generic words, detail to Sentry', () => {
    vi.mocked(Sentry.captureMessage).mockClear();
    const v = explainCorrectionError(
      new ApiError(400, 'liveRev is required when superseding a live book', 'BAD_REQUEST'),
      null,
      'submit',
    );
    expect(v.text).toBe(GENERIC_FAILURE);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'result-correction: an error with no explanation',
      expect.objectContaining({
        tags: expect.objectContaining({ code: 'BAD_REQUEST', status: '400' }),
        extra: { message: 'liveRev is required when superseding a live book' },
      }),
    );
  });
});

describe('blocksConfirm: refusals a resend cannot fix hold Confirm', () => {
  const view = (code: string, status = 409, details: Record<string, unknown> = {}) =>
    explainCorrectionError(new ApiError(status, 'x', code, details), null, 'submit');
  it.each([
    ['CRICKET_SUMMARY_REV_CONFLICT', 409],
    ['IDEMPOTENCY_KEY_REUSED', 409],
    ['FIXTURE_RESULT_STALE', 409],
    ['CORRECTION_WINDOW_CLOSED', 409],
    ['correction_window_closed', 409],
    ['NO_MC_TEAM', 409],
    ['FIXTURE_NOT_FOUND', 404],
    ['medicoach_sync_off', 409],
    ['fixture_not_synced', 409],
    ['medicoach_not_configured', 409],
    // Fatal: only Close is offered, and an edit must not bring Confirm back either.
    ['medicoach_auth_failed', 502],
    ['fixture_ref_unsendable', 409],
    ['FIXTURE_RESULT_OVERRIDDEN', 409],
    ['FIXTURE_SCORED_BY_OTHER_TEAM', 409],
    ['CRICKET_SCORING_MODE_CONFLICT', 409],
    ['CANNOT_LINK_SHADOW_MATCH', 409],
  ])('%s holds it', (code, status) => {
    expect(blocksConfirm(view(code, status))).toBe(true);
  });
  it.each([
    ['SCORER_DRAFT_OPEN', 409],
    ['CRICKET_SUMMARY_DOWNSTREAM_PLAYED', 409],
    ['CRICKET_SUMMARY_UNBALANCED', 422],
    ['CRICKET_SUMMARY_INVALID', 422],
    ['PLAYOFF_NO_SUPER_OVER', 409],
    ['CRICKET_SUMMARY_SHEET_CHECK_FAILED', 503],
    ['medicoach_unreachable', 502],
    ['invalid_actor_name', 400],
    ['BAD_REQUEST', 400],
  ])('%s does not (the card, a tick or a retry can fix it)', (code, status) => {
    expect(blocksConfirm(view(code, status))).toBe(false);
  });
});

describe('checkAgain: only for a connection that is off right now', () => {
  it.each(['medicoach_sync_off', 'medicoach_not_configured'])('%s offers it', (code) => {
    expect(explainCorrectionError(new ApiError(409, 'x', code), null, 'submit').checkAgain).toBe(
      true,
    );
  });
  it.each(['NO_MC_TEAM', 'fixture_not_synced', 'CORRECTION_WINDOW_CLOSED'])(
    '%s does not',
    (code) => {
      expect(
        explainCorrectionError(new ApiError(409, 'x', code), null, 'submit').checkAgain,
      ).toBeFalsy();
    },
  );
});
