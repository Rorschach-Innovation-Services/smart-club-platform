/**
 * The correction dialog under the conditions a cross-repo E2E run found wanting: every select
 * edits the draft without crashing, the footer names checks that don't block, the header never
 * claims a result the card can't confirm, the ruling / stale-lock banners, the no-change note,
 * close rules while submitting and with unsaved edits, and where focus goes. Only the two
 * network calls are stubbed; the validator and the editor are the real ones.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../api';
import { Sentry } from '../sentry';
import type {
  ResultCorrectionPrefill,
  ResultCorrectionResponse,
  ResultCorrectionSubmitBody,
} from '../types';
import { CorrectResultDialog } from './CorrectResultDialog';
import { GENERIC_FAILURE, UNKNOWN_OUTCOME } from './errors';
import { balancedTestDraft, testPrefill } from './test-prefill';

vi.mock('../sentry', () => ({ Sentry: { captureMessage: vi.fn(), captureException: vi.fn() } }));

const okResponse: ResultCorrectionResponse = {
  ok: true,
  corrected: {
    confirmed: {},
    rev: 4,
    resultText: 'Alpha CC won by 11 runs',
    previousResultText: 'Alpha CC won by 20 runs',
    result: null,
    replay: false,
    currentRev: null,
  },
  syncQueued: true,
};

function open(prefill: ResultCorrectionPrefill, submit = vi.fn().mockResolvedValue(okResponse)) {
  const onClose = vi.fn();
  render(
    <CorrectResultDialog
      seriesId="s1"
      fixtureId="f1"
      matchLabel="Alpha CC v Beta CC"
      seriesName="Premier T20"
      load={vi.fn().mockResolvedValue(prefill)}
      submit={submit}
      onClose={onClose}
      onCorrected={vi.fn()}
      defaultActorName="Thandi Mokoena"
    />,
  );
  return { onClose, submit };
}

const pill = (name: RegExp) =>
  within(screen.getByRole('navigation', { name: 'Scorecard steps' })).getByRole('button', { name });
const summary = () => screen.getByTestId('rc-blocker-summary');
const reviewBtn = () => screen.getByRole('button', { name: 'Review correction' });
const hero = () => screen.getByTestId('rc-hero-result');

/** A balanced card whose 1st-innings bowling is 6 runs short: medicoach warns, never blocks. */
function bowlingShortDraft() {
  const d = balancedTestDraft(0);
  d.innings[0].bowling[0] = { ...d.innings[0].bowling[0], runs: 25 };
  return d;
}

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  consoleError = vi.spyOn(console, 'error');
});
afterEach(() => vi.restoreAllMocks());

describe('every select edits the draft (an updater never reads a spent event)', () => {
  it('How it was decided: each option is taken, with no error', async () => {
    const user = userEvent.setup();
    open(testPrefill({ draft: balancedTestDraft(0) }));
    await screen.findByText(/Summary scorecard/);
    await user.click(pill(/^Result/));
    const method = screen.getByLabelText('How it was decided') as HTMLSelectElement;
    for (const v of ['dls', 'run-rate', 'tie', 'no-result', 'abandoned', 'normal']) {
      await user.selectOptions(method, v);
      // Controlled by the draft: the value shown IS the draft's.
      expect(screen.getByLabelText('How it was decided')).toHaveValue(v);
    }
    await user.selectOptions(screen.getByLabelText('How it was decided'), 'dls');
    expect(screen.getByLabelText('Revised target (runs to win)')).toBeTruthy();
    expect(screen.queryByTestId('rc-edit-error')).toBeNull();
    expect(screen.queryByTestId('rc-step-error')).toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('How it ended and the wicketkeeper are taken, with no error', async () => {
    const user = userEvent.setup();
    open(testPrefill({ draft: balancedTestDraft(0) }));
    await screen.findByText(/Summary scorecard/);
    await user.click(pill(/^1st innings/));
    const total = within(screen.getByTestId('rc-block-total-0'));
    await user.selectOptions(total.getByLabelText('How it ended'), 'all-out');
    expect(total.getByLabelText('How it ended')).toHaveValue('all-out');
    await user.selectOptions(total.getByLabelText('How it ended'), 'overs-complete');
    expect(total.getByLabelText('How it ended')).toHaveValue('overs-complete');
    await user.selectOptions(total.getByLabelText(/Wicketkeeper/), 'opponent-t2');
    expect(total.getByLabelText(/Wicketkeeper/)).toHaveValue('opponent-t2');
    await user.selectOptions(total.getByLabelText(/Wicketkeeper/), '');
    expect(total.getByLabelText(/Wicketkeeper/)).toHaveValue('');
    expect(screen.queryByTestId('rc-edit-error')).toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe('the header and the footer', () => {
  it('the header says "Provisional" while anything is left to fix, and the result once balanced', async () => {
    const user = userEvent.setup();
    open(testPrefill());
    await screen.findByText(/Summary scorecard/);
    expect(hero().textContent).toBe('Provisional — 1 thing to fix');
    await user.click(pill(/^1st innings/));
    const runs = within(screen.getByTestId('rc-block-total-0')).getByLabelText('Runs');
    await user.clear(runs);
    await user.type(runs, '31');
    expect(hero().textContent).toBe('Alpha CC won by 11 runs');
  });

  it('a check that does not block (bowling short of the total) is counted, listed, and Review stays open', async () => {
    const user = userEvent.setup();
    open(testPrefill({ draft: bowlingShortDraft() }));
    await screen.findByText(/Summary scorecard/);
    expect(summary().textContent).toBe('Balanced — 1 check to review · Show');
    expect(reviewBtn()).toBeEnabled();
    await user.click(within(summary()).getByRole('button', { name: /1 check to review/ }));
    const list = screen.getByTestId('rc-checks');
    expect(list.textContent).toContain('1st innings (Alpha CC): worth a check');
    expect(list.textContent).toContain('Bowling 25 + byes and leg byes 0 = 25, not 31');
    // The list takes the admin to the step.
    await user.click(pill(/^Result/));
    await user.click(within(list).getByRole('button'));
    expect(pill(/^1st innings/).getAttribute('aria-current')).toBe('step');
  });

  it('two checks read in the plural', async () => {
    const d = bowlingShortDraft();
    d.innings[1].bowling[0] = { ...d.innings[1].bowling[0], runs: 15 };
    open(testPrefill({ draft: d }));
    await screen.findByText(/Summary scorecard/);
    expect(summary().textContent).toBe('Balanced — 2 checks to review · Show');
  });
});

describe('banners from the prefill', () => {
  it('a stale lock says confirming unlocks it, and nothing about a ruling', async () => {
    // Medicoach's shape for a stale lock: overridden, but no ruling.
    open(testPrefill({ overridden: true, override: null, staleLock: true }));
    expect((await screen.findByTestId('rc-stale-lock')).textContent).toBe(
      'This result was locked in Medicoach without a ruling. Confirming unlocks it.',
    );
    expect(screen.queryByTestId('rc-override')).toBeNull();
  });

  it("the union office's ruling: when, by whom, what and why", async () => {
    open(
      testPrefill({
        overridden: true,
        override: {
          summary: 'Alpha CC won (awarded)',
          note: 'Beta CC fielded an ineligible player',
          at: '2026-12-13T08:00:00.000Z',
          by: 'Union Office',
        },
      }),
    );
    expect((await screen.findByTestId('rc-override')).textContent).toBe(
      'The union office set this result on Sun 13 Dec by Union Office: Alpha CC won (awarded) — Beta CC fielded an ineligible player. Confirming replaces that ruling with this scorecard.',
    );
  });

  it('a ruling with no name, line or note still reads as a sentence', async () => {
    open(
      testPrefill({
        overridden: true,
        override: { summary: null, note: null, at: '2026-12-13T08:00:00.000Z', by: null },
      }),
    );
    expect((await screen.findByTestId('rc-override')).textContent).toBe(
      'The union office set this result on Sun 13 Dec. Confirming replaces that ruling with this scorecard.',
    );
  });

  it('an older medicoach (no override / staleLock fields) falls back to `overridden`', async () => {
    const { override: _o, staleLock: _s, ...older } = testPrefill({ overridden: true });
    open(older as ResultCorrectionPrefill);
    expect((await screen.findByTestId('rc-override')).textContent).toMatch(
      /^This result was set by the union office\./,
    );
    expect(screen.queryByTestId('rc-stale-lock')).toBeNull();
  });

  it('an undated fixture says why it is read only', async () => {
    open(testPrefill({ window: { opensAt: null, closesAt: null, open: false } }));
    expect(
      await screen.findByText(
        /This fixture has no confirmed date, so its result can't be corrected here\./,
      ),
    ).toBeTruthy();
    expect(reviewBtn()).toBeDisabled();
  });
});

describe('confirming an unchanged card', () => {
  async function reviewUnchanged(prefill: ResultCorrectionPrefill) {
    const user = userEvent.setup();
    open(prefill);
    await screen.findByText(/Summary scorecard/);
    return user;
  }

  it('says nothing changed, and Confirm stays enabled', async () => {
    const user = await reviewUnchanged(testPrefill({ draft: balancedTestDraft(0) }));
    await user.click(reviewBtn());
    expect(screen.getByTestId('rc-no-change').textContent).toBe(
      'No figures changed — confirming will just re-confirm this scorecard.',
    );
    expect(screen.getByRole('button', { name: 'Confirm correction' })).toBeEnabled();
  });

  it.each([
    [{ staleLock: true }, ' and unlock it'],
    // Medicoach's shape for a stale lock: no ruling to replace.
    [{ overridden: true, override: null, staleLock: true }, ' and unlock it'],
    [{ overridden: true }, ' and replace the union office’s ruling'],
  ] as const)('names what confirming still does (%o)', async (over, tail) => {
    const user = await reviewUnchanged(testPrefill({ draft: balancedTestDraft(0), ...over }));
    await user.click(reviewBtn());
    expect(screen.getByTestId('rc-no-change').textContent).toBe(
      `No figures changed — confirming will just re-confirm this scorecard${tail}.`,
    );
  });

  it("with a scorer's draft in progress: discards it (the checkbox says so)", async () => {
    const user = await reviewUnchanged(
      testPrefill({ draft: balancedTestDraft(0), openScorerDraft: true }),
    );
    await user.click(
      screen.getByRole('checkbox', {
        name: 'A scorer has a draft in progress in Medicoach — overwrite it',
      }),
    );
    await user.click(reviewBtn());
    expect(screen.getByTestId('rc-no-change').textContent).toBe(
      'No figures changed — confirming will just re-confirm this scorecard and discard the scorer’s draft.',
    );
  });

  it('an edited card has no such note', async () => {
    const user = await reviewUnchanged(testPrefill());
    await user.click(pill(/^1st innings/));
    const runs = within(screen.getByTestId('rc-block-total-0')).getByLabelText('Runs');
    await user.clear(runs);
    await user.type(runs, '31');
    await user.click(reviewBtn());
    expect(screen.queryByTestId('rc-no-change')).toBeNull();
  });
});

describe('closing', () => {
  it('while "Confirming…": Escape, the × and the backdrop do nothing; Back is disabled; Confirm keeps focus but ignores clicks', async () => {
    const user = userEvent.setup();
    let finish!: (r: ResultCorrectionResponse) => void;
    const submit = vi.fn(
      () => new Promise<ResultCorrectionResponse>((resolve) => (finish = resolve)),
    );
    const h = open(testPrefill({ draft: balancedTestDraft(0) }), submit);
    await screen.findByText(/Summary scorecard/);
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    // Still focusable (focus is not dropped to the page), announced as unavailable.
    const confirming = screen.getByRole('button', { name: 'Confirming…' });
    expect(confirming).not.toBeDisabled();
    expect(confirming).toHaveAttribute('aria-disabled', 'true');
    expect(document.activeElement).toBe(confirming);
    await user.click(confirming);
    await user.keyboard('{Enter}');
    expect(submit).toHaveBeenCalledTimes(1);
    const x = screen.getByTitle('Close');
    expect(x).toBeDisabled();
    await user.keyboard('{Escape}');
    await user.click(document.querySelector('.task-modal-backdrop')!);
    expect(h.onClose).not.toHaveBeenCalled();
    expect(screen.queryByText('Discard your changes?')).toBeNull();
    expect(screen.getByRole('button', { name: 'Back to the scorecard' })).toBeDisabled();
    finish(okResponse);
    await waitFor(() => expect(h.onClose).toHaveBeenCalledTimes(1));
  });

  it('Cancel with unsaved edits asks first, like Escape: Keep editing stays, Discard closes', async () => {
    const user = userEvent.setup();
    const h = open(testPrefill());
    await screen.findByText(/Summary scorecard/);
    await user.click(pill(/^1st innings/));
    const runs = within(screen.getByTestId('rc-block-total-0')).getByLabelText('Runs');
    await user.clear(runs);
    await user.type(runs, '31');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Discard your changes?')).toBeTruthy();
    expect(h.onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByText('Discard your changes?')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('Cancel with nothing edited closes at once', async () => {
    const user = userEvent.setup();
    const h = open(testPrefill());
    await screen.findByText(/Summary scorecard/);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });
});

describe('focus', () => {
  it('Review moves focus to the review heading; Back moves it to the step heading', async () => {
    const user = userEvent.setup();
    open(testPrefill({ draft: balancedTestDraft(0) }));
    await screen.findByText(/Summary scorecard/);
    await user.click(reviewBtn());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Review your correction' }),
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Back to the scorecard' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: '1st innings · Alpha CC' }),
      ),
    );
    // The step navigation's Back does the same, naming the step it went to.
    await user.click(pill(/^2nd innings/));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: '1st innings · Alpha CC' }),
      ),
    );
  });
});

describe('a submit whose outcome is unknown, or already applied', () => {
  /** Open on a balanced card, go to review and confirm; `submit` decides what happens. */
  async function confirmWith(submit: ReturnType<typeof vi.fn>, load?: ReturnType<typeof vi.fn>) {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const loader = load ?? vi.fn().mockResolvedValue(testPrefill({ draft: balancedTestDraft(0) }));
    render(
      <CorrectResultDialog
        seriesId="s1"
        fixtureId="f1"
        matchLabel="Alpha CC v Beta CC"
        load={loader}
        submit={submit}
        onClose={onClose}
        onCorrected={vi.fn()}
        defaultActorName="Thandi Mokoena"
      />,
    );
    await screen.findByText(/Summary scorecard/);
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    return { user, onClose, load: loader };
  }
  const bodyOf = (submit: ReturnType<typeof vi.fn>, i: number) =>
    submit.mock.calls[i][2] as ResultCorrectionSubmitBody;

  it.each([
    ['medicoach unreachable (502)', new ApiError(502, 'x', 'medicoach_unreachable')],
    ['no answer at all (a network failure or a timeout)', new TypeError('Failed to fetch')],
    ['a server failure (500)', new ApiError(500, 'Internal Server Error')],
  ])(
    '%s: the card locks, the error takes focus, and only "Try again" is offered — it resends the IDENTICAL body',
    async (_, failure) => {
      const submit = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(okResponse);
      const { user, onClose } = await confirmWith(submit);
      const box = await screen.findByTestId('rc-error');
      expect(box.textContent).toContain(UNKNOWN_OUTCOME);
      expect(box.textContent).not.toMatch(/Nothing was changed/);
      await waitFor(() => expect(document.activeElement).toBe(box));
      // Locked: no edits, no name change, no way back to the card, no new confirm.
      expect(screen.getByTestId('rc-actor-name')).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'Back to the scorecard' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Confirm correction' })).toBeNull();
      expect(document.querySelector('fieldset.rc-fieldset')).toBeDisabled();

      await user.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(submit).toHaveBeenCalledTimes(2);
      expect(bodyOf(submit, 1)).toEqual(bodyOf(submit, 0));
      expect(bodyOf(submit, 1).idempotencyKey).toBe(bodyOf(submit, 0).idempotencyKey);
    },
  );

  it('a retry that still gets no answer stays locked; a definite refusal unlocks the card', async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(502, 'x', 'medicoach_unreachable'))
      .mockRejectedValueOnce(new ApiError(502, 'x', 'medicoach_unreachable'))
      .mockRejectedValueOnce(
        new ApiError(409, 'stale', 'CRICKET_SUMMARY_REV_CONFLICT', { rev: 5, liveRev: null }),
      );
    const { user } = await confirmWith(submit);
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect((await screen.findByTestId('rc-error')).textContent).toContain(UNKNOWN_OUTCOME);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(3));
    expect(bodyOf(submit, 2)).toEqual(bodyOf(submit, 0));
    // Medicoach answered: it had NOT applied the first send, and now refuses it.
    expect(await screen.findByRole('button', { name: 'Reload latest' })).toBeTruthy();
    expect(screen.getByTestId('rc-actor-name')).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Back to the scorecard' })).toBeTruthy();
  });

  describe('closing while the outcome is unknown', () => {
    const lockedBy = () =>
      vi
        .fn()
        .mockRejectedValueOnce(new ApiError(502, 'x', 'medicoach_unreachable'))
        .mockResolvedValueOnce(okResponse);
    const xButton = () => document.querySelector<HTMLButtonElement>('.task-modal-close')!;

    it.each([
      ['the ×', async (user: ReturnType<typeof userEvent.setup>) => user.click(xButton())],
      ['Escape', async (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Escape}')],
    ])('%s asks its own question (not "Discard?") and does not close', async (_, closeVia) => {
      const submit = lockedBy();
      const { user, onClose } = await confirmWith(submit);
      await screen.findByTestId('rc-error');
      await closeVia(user);
      const ask = await screen.findByRole('alertdialog', {
        name: 'Medicoach may already have saved this correction',
      });
      expect(ask.textContent).toContain(
        'If Medicoach saved it, Smart Club will find it within about 20 minutes and record it in Activity. Try again now to find out straight away.',
      );
      expect(screen.queryByText('Discard your changes?')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      // Try again is the default: it has focus.
      expect(within(ask).getByRole('button', { name: 'Try again' })).toHaveFocus();
      // Asking again (Escape) keeps the question up; it never closes by itself.
      await user.keyboard('{Escape}');
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId('rc-unknown-close')).toBeTruthy();
    });

    it('"Try again" resends the identical body with the same key', async () => {
      const submit = lockedBy();
      const { user, onClose } = await confirmWith(submit);
      await screen.findByTestId('rc-error');
      await user.click(xButton());
      const ask = await screen.findByTestId('rc-unknown-close');
      await user.click(within(ask).getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
      expect(bodyOf(submit, 1)).toEqual(bodyOf(submit, 0));
      // Applied (a replay or a first apply): the dialog closes as after any success.
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(Sentry.captureMessage).not.toHaveBeenCalledWith(
        'result-correction: closed with the outcome unknown',
        expect.anything(),
      );
    });

    it('"Close anyway" closes and tells Sentry (fixture ids and key only, no personal data)', async () => {
      vi.mocked(Sentry.captureMessage).mockClear();
      const submit = lockedBy();
      const { user, onClose } = await confirmWith(submit);
      await screen.findByTestId('rc-error');
      await user.click(xButton());
      await user.click(
        within(await screen.findByTestId('rc-unknown-close')).getByRole('button', {
          name: 'Close anyway',
        }),
      );
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'result-correction: closed with the outcome unknown',
        {
          // An expected path: info, not a warning (the sweep warns if it stays unknown).
          level: 'info',
          tags: { feature: 'result-correction' },
          extra: {
            seriesId: 's1',
            fixtureId: 'f1',
            idempotencyKey: bodyOf(submit, 0).idempotencyKey,
          },
        },
      );
      const sent = JSON.stringify(vi.mocked(Sentry.captureMessage).mock.calls);
      expect(sent).not.toContain('Thandi');
    });
  });

  it('a retry answered LIVE_BOOK_IN_PROGRESS clears the unknown-outcome error and its lock', async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(502, 'x', 'medicoach_unreachable'))
      .mockRejectedValueOnce(
        new ApiError(409, 'live', 'LIVE_BOOK_IN_PROGRESS', {
          lastBallAt: '2026-12-14T09:30:00.000Z',
        }),
      );
    const { user } = await confirmWith(submit);
    await screen.findByTestId('rc-error');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('rc-live-in-progress')).toBeTruthy();
    expect(screen.queryByTestId('rc-error')).toBeNull();
    // Medicoach answered (it applied nothing): the card is no longer locked.
    expect(screen.queryByTestId('rc-retry-same')).toBeNull();
    expect(document.querySelector('fieldset.rc-fieldset')).not.toBeDisabled();
  });

  it('IDEMPOTENCY_KEY_REUSED: an earlier version was saved; "Load the latest" refetches and starts a new key', async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, 'reused', 'IDEMPOTENCY_KEY_REUSED'))
      .mockResolvedValueOnce(okResponse);
    const { user, load, onClose } = await confirmWith(submit);
    const box = await screen.findByTestId('rc-error');
    expect(box.textContent).toMatch(
      /An earlier version of this correction was already saved in Medicoach/,
    );
    await waitFor(() => expect(document.activeElement).toBe(box));
    await user.click(screen.getByRole('button', { name: 'Load the latest' }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('rc-error')).toBeNull());
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(bodyOf(submit, 1).idempotencyKey).not.toBe(bodyOf(submit, 0).idempotencyKey);
  });

  it.each([
    ['BAD_REQUEST', new ApiError(400, 'draft.innings[0].total: expected object', 'BAD_REQUEST')],
    ['a code this dialog does not know', new ApiError(409, 'some detail', 'SOMETHING_NEW')],
  ])('%s: plain words for the admin, the detail to Sentry', async (_, failure) => {
    vi.mocked(Sentry.captureMessage).mockClear();
    const submit = vi.fn().mockRejectedValueOnce(failure);
    await confirmWith(submit);
    const box = await screen.findByTestId('rc-error');
    expect(box.textContent).toBe(GENERIC_FAILURE);
    expect(box.textContent).not.toContain(failure.message);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'result-correction: an error with no explanation',
      expect.objectContaining({ extra: { message: failure.message } }),
    );
    // Not locked: a definite refusal, so the admin can change the card and send again.
    expect(screen.getByRole('button', { name: 'Confirm correction' })).toBeTruthy();
  });
});
