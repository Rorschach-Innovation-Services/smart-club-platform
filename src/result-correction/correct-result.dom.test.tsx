/**
 * Correct a result (contract §9): the editor judged by medicoach's vendored validator, its
 * banners per prefill origin and flags, the review step, and medicoach's refusals shown as sent.
 * Only the two network calls (load / submit) are stubbed — the validator, the editor model and
 * the components are the real ones.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../api';
import { Sentry } from '../sentry';

// Sentry is a third-party service: the one call the dialog makes is observed, nothing sent.
vi.mock('../sentry', () => ({ Sentry: { captureMessage: vi.fn(), captureException: vi.fn() } }));
import type { ResultCorrectionPrefill, ResultCorrectionResponse } from '../types';
import { newSummaryDraft } from '../vendor/medicoach-cricket-summary';
import { CorrectResultDialog, type CorrectResultDialogProps } from './CorrectResultDialog';
import { balancedTestDraft, testPrefill } from './test-prefill';

const okResponse: ResultCorrectionResponse = {
  ok: true,
  corrected: {
    confirmed: {},
    rev: 4,
    resultText: 'Alpha CC won by 11 runs',
    previousResultText: 'Alpha CC won by 20 runs',
    result: {
      recordedAt: '2026-12-15T09:00:00Z',
      homeScore: '31/1 (2)',
      awayScore: '20/2 (2)',
      winner: 'home',
      method: 'normal',
      summary: 'Alpha CC won by 11 runs',
    },
    replay: false,
    currentRev: null,
  },
  syncQueued: true,
};

function open(
  prefills: ResultCorrectionPrefill | ResultCorrectionPrefill[],
  submit = vi.fn(),
  defaultActorName: string | null = 'Thandi Mokoena',
  extra: Partial<CorrectResultDialogProps> = {},
) {
  const list = Array.isArray(prefills) ? prefills : [prefills];
  const load = vi.fn();
  list.forEach((p) => load.mockResolvedValueOnce(p));
  load.mockResolvedValue(list[list.length - 1]);
  const onClose = vi.fn();
  const onCorrected = vi.fn();
  render(
    <CorrectResultDialog
      seriesId="s1"
      fixtureId="f1"
      matchLabel="Alpha CC v Beta CC"
      seriesName="Premier T20"
      load={load}
      submit={submit}
      onClose={onClose}
      onCorrected={onCorrected}
      defaultActorName={defaultActorName ?? undefined}
      {...extra}
    />,
  );
  return { load, submit, onClose, onCorrected };
}

const dialog = () => screen.getByRole('dialog');
/** A step pill ("Setup", "1st innings · Alpha CC" …), found in the step navigation. */
const pill = (name: RegExp) =>
  within(screen.getByRole('navigation', { name: 'Scorecard steps' })).getByRole('button', { name });
const summary = () => screen.getByTestId('rc-blocker-summary');
const reviewBtn = () => screen.getByRole('button', { name: 'Review correction' });
/** Fix the 9 extra runs on the prefilled card: 1st innings total back to 31. */
async function balance(user: ReturnType<typeof userEvent.setup>) {
  await user.click(pill(/^1st innings/));
  const runs = within(screen.getByTestId('rc-block-total-0')).getByLabelText('Runs');
  await user.clear(runs);
  await user.type(runs, '31');
}

let warn: ReturnType<typeof vi.spyOn>;
const capture = vi.mocked(Sentry.captureMessage);
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  capture.mockClear();
  localStorage.clear();
});
afterEach(() => vi.restoreAllMocks());

describe('the prefill, per origin', () => {
  it('summary: the confirmed card, with its scores in the header and no origin banner', async () => {
    open(testPrefill({ origin: 'summary' }));
    await screen.findByText('Summary scorecard · Premier T20 · 2 overs a side');
    expect(screen.getByText('40/1 (2.0)')).toBeTruthy();
    expect(screen.getByText('20/2 (2.0)')).toBeTruthy();
    // The card is 9 runs out: the header won't claim a result until it adds up.
    expect(screen.getByTestId('rc-hero-result').textContent).toBe('Provisional — 1 thing to fix');
    expect(screen.queryByText(/Scored ball by ball/)).toBeNull();
    expect(screen.queryByTestId('rc-override')).toBeNull();
  });

  it('live: says confirming replaces the live book', async () => {
    open(testPrefill({ origin: 'live' }));
    expect(
      await screen.findByText('Scored ball by ball — confirming replaces the live book.'),
    ).toBeTruthy();
  });

  it('manual + overridden: the union-office banner', async () => {
    open(testPrefill({ origin: 'manual', overridden: true }));
    expect((await screen.findByTestId('rc-override')).textContent).toBe(
      'This result was set by the union office. Confirming replaces that ruling with this scorecard.',
    );
  });

  it('none: an empty card opens on Setup with who batted first as the one thing to fix', async () => {
    open(
      testPrefill({ origin: 'none', draft: newSummaryDraft({ oversPerSide: 20, teamSheet: [] }) }),
    );
    await screen.findByText(/Summary scorecard/);
    expect(pill(/^Setup/).getAttribute('aria-current')).toBe('step');
    expect(summary().textContent).toMatch(/^1 thing to fix before confirming/);
    // Our sheet lists the roster; the opposition's starts empty (typed names).
    expect(within(screen.getByTestId('rc-our-sheet')).getAllByRole('checkbox')).toHaveLength(4);
    expect(within(screen.getByTestId('rc-their-sheet')).queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('a closed window: read only, explained, nothing can be reviewed', async () => {
    open(
      testPrefill({
        window: {
          opensAt: '2026-12-01T22:00:00.000Z',
          closesAt: '2026-12-09T22:00:00.000Z',
          open: false,
        },
        draft: balancedTestDraft(0),
      }),
    );
    expect(
      await screen.findByText(/Results can be corrected from the match day until 7 days/),
    ).toBeTruthy();
    expect(within(screen.getByTestId('rc-block-total-0')).getByLabelText('Runs')).toBeDisabled();
    expect(reviewBtn()).toBeDisabled();
  });

  it('a validator SHA that differs from medicoach’s warns once (console + Sentry) and still edits', async () => {
    const user = userEvent.setup();
    open(testPrefill({ validatorSha: 'f'.repeat(64) }));
    await screen.findByText(/Summary scorecard/);
    await balance(user);
    expect(reviewBtn()).toBeEnabled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][0]).toMatch(/validator SHA mismatch/);
  });

  it('a matching SHA reports nothing', async () => {
    open(testPrefill());
    await screen.findByText(/Summary scorecard/);
    expect(capture).not.toHaveBeenCalled();
  });
});

describe('blockers', () => {
  it('the count and the step badges follow the figures as they are typed', async () => {
    const user = userEvent.setup();
    open(testPrefill());
    await screen.findByText(/Summary scorecard/);
    expect(summary().textContent).toMatch(/^1 thing to fix before confirming/);
    expect(screen.getByTestId('rc-badge-innings-0').textContent).toBe('1');
    await user.click(within(summary()).getByRole('button'));
    expect(
      within(screen.getByTestId('rc-blockers')).getByText(
        "1st innings (Alpha CC): runs don't add up",
      ),
    ).toBeTruthy();

    // Blank the 2nd innings extras: a second thing to fix, on the 2nd innings.
    await user.click(pill(/^2nd innings/));
    const extras = within(screen.getByTestId('rc-block-extras-1'));
    await user.clear(extras.getByLabelText('b'));
    await user.clear(extras.getByLabelText('Total'));
    expect(summary().textContent).toMatch(/^2 things to fix before confirming/);
    expect(screen.getByTestId('rc-badge-innings-1').textContent).toBe('1');
    await user.type(extras.getByLabelText('Total'), '0');
    expect(summary().textContent).toMatch(/^1 thing to fix/);

    await balance(user);
    expect(summary().textContent).toBe('Balanced — ready to review');
    expect(screen.queryByTestId('rc-badge-innings-0')).toBeNull();
    expect(screen.getByTestId('rc-hero-result').textContent).toBe('Alpha CC won by 11 runs');
  });

  /** The prefilled card with its overs per side set (the figures are a 2-over game either way). */
  const withOvers = (oversPerSide: number) => {
    const d = balancedTestDraft(0);
    return { ...d, format: { ...d.format, oversPerSide } };
  };
  const oversBlocker = () => screen.queryByText('Setup: overs below the competition format');
  async function showList(user: ReturnType<typeof userEvent.setup>) {
    const btn = within(summary()).queryByRole('button');
    if (btn?.getAttribute('aria-expanded') === 'false') await user.click(btn);
  }

  it('overs medicoach recorded below the format were decided at the match: nothing to ask', async () => {
    open(testPrefill({ origin: 'live', competitionOversPerSide: 20, draft: balancedTestDraft(0) }));
    await screen.findByText(/Summary scorecard/);
    expect(summary().textContent).toBe('Balanced — ready to review');
    expect(reviewBtn()).toBeEnabled();
    await userEvent.setup().click(pill(/^Setup/));
    expect(screen.queryByTestId('rc-overs-reason')).toBeNull();
  });

  it('shortening the overs here below the competition asks why (medicoach’s web-only blocker)', async () => {
    const user = userEvent.setup();
    open(testPrefill({ origin: 'summary', competitionOversPerSide: 20, draft: withOvers(20) }));
    await screen.findByText(/Summary scorecard/);
    await user.click(pill(/^Setup/));
    expect(screen.queryByTestId('rc-overs-reason')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'T10' }));
    expect(screen.getByTestId('rc-overs-reason')).toBeTruthy();
    await showList(user);
    expect(oversBlocker()).toBeTruthy();
    expect(pill(/^Setup/).textContent).toMatch(/1$/);
    await user.click(screen.getByLabelText('Captains agreed a shorter game'));
    expect(oversBlocker()).toBeNull();
    expect(screen.queryByTestId('rc-badge-setup')).toBeNull();
  });

  it('putting the overs back to what medicoach recorded drops the question', async () => {
    const user = userEvent.setup();
    open(testPrefill({ origin: 'live', competitionOversPerSide: 20, draft: withOvers(10) }));
    await screen.findByText(/Summary scorecard/);
    await user.click(pill(/^Setup/));
    expect(screen.queryByTestId('rc-badge-setup')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'T20' }));
    await user.click(screen.getByRole('button', { name: 'T10' }));
    // Back to the recorded 10: no reason needed, none asked.
    expect(screen.queryByTestId('rc-overs-reason')).toBeNull();
    expect(screen.queryByTestId('rc-badge-setup')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'T20' }));
    await user.click(screen.getByRole('button', { name: 'T30' }));
    expect(screen.queryByTestId('rc-overs-reason')).toBeNull(); // above the format: never asked
  });

  it('a card started from empty asks why when fewer overs than the format are picked', async () => {
    const user = userEvent.setup();
    open(
      testPrefill({
        origin: 'none',
        competitionOversPerSide: 20,
        draft: newSummaryDraft({ oversPerSide: 20, teamSheet: [] }),
      }),
    );
    await screen.findByText(/Summary scorecard/);
    expect(screen.queryByTestId('rc-overs-reason')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'T10' }));
    expect(screen.getByTestId('rc-overs-reason')).toBeTruthy();
    await showList(user);
    expect(oversBlocker()).toBeTruthy();
  });

  it('a card started from empty that medicoach set shorter than the format still asks why', async () => {
    const user = userEvent.setup();
    open(
      testPrefill({
        origin: 'none',
        competitionOversPerSide: 20,
        draft: newSummaryDraft({ oversPerSide: 10, teamSheet: [] }),
      }),
    );
    await screen.findByText(/Summary scorecard/);
    expect(screen.getByTestId('rc-overs-reason')).toBeTruthy();
    await showList(user);
    expect(oversBlocker()).toBeTruthy();
  });

  it('confirm stays shut until 0 blockers, and while a scorer’s draft is not overwritten', async () => {
    const user = userEvent.setup();
    const submit = vi.fn().mockResolvedValue(okResponse);
    const h = open(testPrefill({ openScorerDraft: true, rev: 7, liveRev: 42 }), submit);
    await screen.findByText(/Summary scorecard/);
    expect(reviewBtn()).toBeDisabled();
    await balance(user);
    // Balanced, but the scorer's open draft is not to be overwritten yet.
    expect(reviewBtn()).toBeDisabled();
    expect(summary().textContent).toMatch(/overwrite it/);
    await user.click(
      screen.getByRole('checkbox', {
        name: 'A scorer has a draft in progress in Medicoach — overwrite it',
      }),
    );
    expect(reviewBtn()).toBeEnabled();
    await user.click(reviewBtn());
    const review = screen.getByTestId('rc-review');
    // Smart club holds no result here (no `recordedSummary`): medicoach's, labelled as such.
    expect(review.textContent).toContain('Was (in Medicoach): Alpha CC won by 20 runs');
    expect(review.textContent).toContain('Now: Alpha CC won by 11 runs');
    await user.click(within(review).getByRole('button', { name: 'Confirm correction' }));
    // With the line medicoach stores for this card (summaryWireResult), for the toast.
    await waitFor(() =>
      expect(h.onCorrected).toHaveBeenCalledWith(okResponse, 'Alpha CC won by 11 runs'),
    );
    expect(h.onClose).toHaveBeenCalled();
    const [sid, fid, body] = submit.mock.calls[0];
    expect([sid, fid]).toEqual(['s1', 'f1']);
    expect(body).toMatchObject({
      rev: 7,
      liveRev: 42,
      overwriteScorerDraft: true,
      actorName: 'Thandi Mokoena',
    });
    // A v4 UUID, as the API and medicoach require.
    expect(body.idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(body.draft.innings[0].total.runs).toBe(31);
  });

  it('without crypto.randomUUID (not a secure context) the key is still a v4 UUID', async () => {
    const user = userEvent.setup();
    const submit = vi.fn().mockResolvedValue(okResponse);
    const real = globalThis.crypto.randomUUID;
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      value: undefined,
      configurable: true,
    });
    try {
      open(testPrefill({ draft: balancedTestDraft(0) }), submit);
      await screen.findByText(/Summary scorecard/);
      await user.click(reviewBtn());
      await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    } finally {
      Object.defineProperty(globalThis.crypto, 'randomUUID', { value: real, configurable: true });
    }
    expect(submit.mock.calls[0][2].idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});

describe('your name (the actor medicoach records)', () => {
  async function toReview(defaultActorName: string | null) {
    const user = userEvent.setup();
    const submit = vi.fn().mockResolvedValue(okResponse);
    const h = open(testPrefill(), submit, defaultActorName);
    await screen.findByText(/Summary scorecard/);
    await balance(user);
    await user.click(reviewBtn());
    const review = screen.getByTestId('rc-review');
    const name = within(review).getByLabelText('Your name (shown in Medicoach’s records)');
    const confirm = within(review).getByRole('button', { name: 'Confirm correction' });
    return { user, h, submit, name, confirm };
  }

  it('is prefilled from the profile and sent as actorName', async () => {
    const { user, submit, name, confirm } = await toReview('Thandi Mokoena');
    expect(name).toHaveValue('Thandi Mokoena');
    expect(name).toBeRequired();
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0][2].actorName).toBe('Thandi Mokoena');
  });

  it('is required: blank (or only spaces) keeps Confirm shut; a typed name is sent trimmed', async () => {
    const { user, submit, name, confirm } = await toReview(null);
    expect(name).toHaveValue('');
    expect(confirm).toBeDisabled();
    await user.type(name, '   ');
    expect(confirm).toBeDisabled();
    await user.type(name, 'Sipho  Dlamini ');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0][2].actorName).toBe('Sipho Dlamini');
  });

  it("refuses a name that poses as an identity, inline, with the API's rule", async () => {
    const { user, submit, name, confirm } = await toReview(null);
    await user.type(name, 'Thandi (ceo@club.org)');
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent(/can't contain @/);
    expect(confirm).toBeDisabled();
    await user.clear(name);
    await user.type(name, 'Thandi Mokoena');
    expect(screen.queryByText(/can't contain @/)).toBeNull();
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0][2].actorName).toBe('Thandi Mokoena');
  });

  it('an initial before a dot is a name ("T.Me Khumalo"); a host ("x.co.za") is refused', async () => {
    const { user, submit, name, confirm } = await toReview(null);
    await user.type(name, 'Sipho x.co.za');
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(confirm).toBeDisabled();
    await user.clear(name);
    await user.type(name, 'T.Me Khumalo');
    expect(name).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByText(/can't contain @/)).toBeNull();
    await user.click(confirm);
    await waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0][2].actorName).toBe('T.Me Khumalo');
  });

  it('accepts at most 80 characters', async () => {
    const { name } = await toReview(null);
    expect(name).toHaveAttribute('maxLength', '80');
  });
});

describe('the result line is the one medicoach stores (summaryWireResult)', () => {
  const derived = () => screen.getByTestId('rc-derived-result').textContent;
  async function onResultStep(prefill: ResultCorrectionPrefill) {
    const user = userEvent.setup();
    open(prefill);
    await screen.findByText(/Summary scorecard/);
    await user.click(pill(/^Result/));
    return user;
  }

  it('a normal win: the header, the Result step and the review all read it', async () => {
    const user = await onResultStep(testPrefill({ draft: balancedTestDraft(0) }));
    expect(derived()).toBe('Alpha CC won by 11 runs');
    expect(screen.getByTestId('rc-hero-result').textContent).toBe('Alpha CC won by 11 runs');
    await user.click(reviewBtn());
    expect(screen.getByTestId('rc-review').textContent).toContain('Now: Alpha CC won by 11 runs');
  });

  it('abandoned reads "Abandoned" (not "No result")', async () => {
    const user = await onResultStep(testPrefill({ draft: balancedTestDraft(0) }));
    await user.selectOptions(screen.getByLabelText('How it was decided'), 'abandoned');
    expect(derived()).toBe('Abandoned');
  });

  it('DLS carries "(DLS)"', async () => {
    const user = await onResultStep(testPrefill({ draft: balancedTestDraft(0) }));
    await user.selectOptions(screen.getByLabelText('How it was decided'), 'dls');
    expect(derived()).toMatch(/^Alpha CC won by \d+ runs? \(DLS\)$/);
  });

  it('a DLS revision method other than DLS reads without "(DLS)", and is sent; DLS sends no method', async () => {
    const submit = vi.fn().mockResolvedValue(okResponse);
    const user = userEvent.setup();
    open(testPrefill({ draft: balancedTestDraft(0) }), submit);
    await screen.findByText(/Summary scorecard/);
    await user.click(pill(/^Result/));
    await user.selectOptions(screen.getByLabelText('How it was decided'), 'dls');
    const method = screen.getByLabelText('Revision method');
    expect(method).toHaveValue('dls');
    await user.type(screen.getByLabelText('Revised target (runs to win)'), '25');
    await user.type(screen.getByLabelText('Revised overs'), '2');
    expect(derived()).toBe('Alpha CC won by 4 runs (DLS)');
    await user.selectOptions(method, 'manual');
    expect(derived()).toBe('Alpha CC won by 4 runs');
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0][2].draft.result).toMatchObject({
      method: 'dls',
      revisedTarget: { runs: 25, overs: 2, method: 'manual' },
    });
  });

  it('back to DLS: the "(DLS)" returns and no method is stored', async () => {
    const user = await onResultStep(testPrefill({ draft: balancedTestDraft(0) }));
    await user.selectOptions(screen.getByLabelText('How it was decided'), 'dls');
    await user.type(screen.getByLabelText('Revised target (runs to win)'), '25');
    await user.type(screen.getByLabelText('Revised overs'), '2');
    await user.selectOptions(screen.getByLabelText('Revision method'), 'arr');
    expect(derived()).toBe('Alpha CC won by 4 runs');
    await user.selectOptions(screen.getByLabelText('Revision method'), 'dls');
    expect(derived()).toBe('Alpha CC won by 4 runs (DLS)');
  });

  it('names the sides in the fixture frame when the scoring side is away', async () => {
    await onResultStep(
      testPrefill({
        draft: balancedTestDraft(0),
        scoringSide: 'away',
        sides: { us: 'Beta CC', them: 'Alpha CC' },
      }),
    );
    expect(derived()).toBe('Beta CC won by 11 runs');
  });

  it('an undecided card keeps the provisional header', async () => {
    open(
      testPrefill({ origin: 'none', draft: newSummaryDraft({ oversPerSide: 20, teamSheet: [] }) }),
    );
    await screen.findByText(/Summary scorecard/);
    expect(screen.getByTestId('rc-hero-result').textContent).toMatch(/^Provisional — /);
  });
});

describe("medicoach's refusals", () => {
  async function submitAndFail(err: ApiError, prefill = testPrefill()) {
    const user = userEvent.setup();
    const submit = vi.fn().mockRejectedValue(err);
    const h = open(
      [prefill, testPrefill({ draft: balancedTestDraft(0), rev: 8, liveRev: 43 })],
      submit,
    );
    await screen.findByText(/Summary scorecard/);
    await balance(user);
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await screen.findByTestId('rc-error');
    return { user, h, submit };
  }

  it('422 UNBALANCED lists the checks medicoach says fail', async () => {
    await submitAndFail(
      new ApiError(422, "The scorecard doesn't balance yet", 'CRICKET_SUMMARY_UNBALANCED', {
        reconcile: {
          confirmable: false,
          innings: [
            {
              checks: [
                { id: 'runs-batting', status: 'fail', message: 'Batting 30 + extras 1 ≠ 40' },
              ],
            },
            { checks: [{ id: 'balls', status: 'pass' }] },
          ],
          match: [{ id: 'result', status: 'fail', message: 'The result does not fit the totals' }],
        },
      }),
    );
    const box = screen.getByTestId('rc-error');
    expect(box.textContent).toContain("Medicoach says the scorecard doesn't add up:");
    const items = within(box)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items).toEqual([
      '1st innings: Batting 30 + extras 1 ≠ 40',
      'Result: The result does not fit the totals',
    ]);
  });

  it('422 INVALID lists the problems', async () => {
    await submitAndFail(
      new ApiError(422, 'x', 'CRICKET_SUMMARY_INVALID', {
        problems: ['Sipho Ndlovu is not a Alpha CC player'],
      }),
    );
    expect(within(screen.getByTestId('rc-error')).getByRole('listitem').textContent).toBe(
      'Sipho Ndlovu is not a Alpha CC player',
    );
  });

  it('REV_CONFLICT (balls scored since) offers "Reload latest", which refetches the prefill', async () => {
    const { user, h } = await submitAndFail(
      new ApiError(409, 'changed', 'CRICKET_SUMMARY_REV_CONFLICT', { rev: 8, liveRev: 43 }),
      testPrefill({ liveRev: 42, origin: 'live' }),
    );
    expect(screen.getByTestId('rc-error').textContent).toContain(
      "Balls were scored in Medicoach since you opened this. Reloading loads Medicoach's latest card and discards your changes.",
    );
    // The card was edited: reloading asks before it discards the edits.
    await user.click(screen.getByRole('button', { name: 'Reload latest' }));
    expect(screen.getByTestId('rc-reload-ask').textContent).toBe(
      'Discard your changes and load Medicoach’s latest card?',
    );
    expect(h.load).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Keep my changes' }));
    expect(screen.queryByTestId('rc-reload-ask')).toBeNull();
    expect(h.load).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Reload latest' }));
    await user.click(screen.getByRole('button', { name: 'Discard and reload' }));
    await waitFor(() => expect(h.load).toHaveBeenCalledTimes(2));
    // The latest card is back in the editor, balanced, and the error is gone.
    await waitFor(() => expect(screen.queryByTestId('rc-error')).toBeNull());
    expect(summary().textContent).toBe('Balanced — ready to review');
  });

  it.each([
    ['result-overridden', 'An administrator changed this result in Medicoach since you opened it.'],
    ['balls-scored', 'Balls were scored in Medicoach since you opened this.'],
    ['card-changed', 'This scorecard changed in Medicoach since you opened it.'],
  ])(
    'REV_CONFLICT reason %s has its own words and still offers Reload latest',
    async (reason, text) => {
      await submitAndFail(
        new ApiError(409, 'changed', 'CRICKET_SUMMARY_REV_CONFLICT', { reason, rev: 9 }),
      );
      expect(screen.getByTestId('rc-error').textContent).toContain(
        `${text} Reloading loads Medicoach's latest card and discards your changes.`,
      );
      expect(screen.getByRole('button', { name: 'Reload latest' })).toBeTruthy();
    },
  );

  it('a plain REV_CONFLICT says the scorecard changed', async () => {
    await submitAndFail(new ApiError(409, 'changed', 'CRICKET_SUMMARY_REV_CONFLICT', { rev: 9 }));
    expect(screen.getByTestId('rc-error').textContent).toContain(
      "This scorecard changed in Medicoach since you opened it. Reloading loads Medicoach's latest card and discards your changes.",
    );
  });

  it('a REV_CONFLICT on an unedited card reloads at once (nothing to discard)', async () => {
    const user = userEvent.setup();
    const submit = vi
      .fn()
      .mockRejectedValue(new ApiError(409, 'changed', 'CRICKET_SUMMARY_REV_CONFLICT', { rev: 9 }));
    const h = open([testPrefill({ draft: balancedTestDraft(0) }), testPrefill({ rev: 9 })], submit);
    await screen.findByText(/Summary scorecard/);
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await screen.findByTestId('rc-error');
    await user.click(screen.getByRole('button', { name: 'Reload latest' }));
    expect(screen.queryByTestId('rc-reload-ask')).toBeNull();
    await waitFor(() => expect(h.load).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('rc-error')).toBeNull());
  });

  it('a wrong shared secret (medicoach_auth_failed) on confirm offers only Close', async () => {
    const { user, h } = await submitAndFail(new ApiError(502, 'x', 'medicoach_auth_failed'));
    expect(screen.getByTestId('rc-error').textContent).toContain(
      "Smart Club's connection to Medicoach isn't set up correctly.",
    );
    expect(screen.queryByRole('button', { name: 'Confirm correction' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Back to the scorecard' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Try again|Reload latest/ })).toBeNull();
    const footer = screen.getByTestId('rc-review');
    await user.click(within(footer).getByRole('button', { name: 'Close' }));
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('a wrong shared secret on load offers only Close', async () => {
    const onClose = vi.fn();
    render(
      <CorrectResultDialog
        seriesId="s1"
        fixtureId="f1"
        matchLabel="Alpha CC v Beta CC"
        load={vi.fn().mockRejectedValue(new ApiError(502, 'x', 'medicoach_auth_failed'))}
        submit={vi.fn()}
        onClose={onClose}
        onCorrected={vi.fn()}
      />,
    );
    expect(await screen.findByText(/isn't set up correctly/)).toBeTruthy();
    expect(within(dialog()).queryByRole('button', { name: 'Try again' })).toBeNull();
    const closes = within(dialog()).getAllByRole('button', { name: 'Close' });
    await userEvent.setup().click(closes.at(-1)!);
    expect(onClose).toHaveBeenCalled();
  });

  it('a REV_CONFLICT whose liveRev did not move (a locked match, an override) gets the plain copy', async () => {
    await submitAndFail(
      new ApiError(409, 'changed', 'CRICKET_SUMMARY_REV_CONFLICT', { rev: 3, liveRev: 42 }),
      testPrefill({ liveRev: 42, origin: 'live' }),
    );
    const text = screen.getByTestId('rc-error').textContent;
    expect(text).toContain(
      "This scorecard changed in Medicoach since you opened it. Reloading loads Medicoach's latest card and discards your changes.",
    );
    expect(text).not.toContain('Balls were scored');
    expect(screen.getByRole('button', { name: 'Reload latest' })).toBeTruthy();
  });

  it('a prefill that fails to load says why and can be retried', async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, 'x', 'NO_MC_TEAM'))
      .mockResolvedValueOnce(testPrefill());
    render(
      <CorrectResultDialog
        seriesId="s1"
        fixtureId="f1"
        matchLabel="Alpha CC v Beta CC"
        load={load}
        submit={vi.fn()}
        onClose={vi.fn()}
        onCorrected={vi.fn()}
      />,
    );
    expect(await screen.findByText(/Neither side plays on Medicoach/)).toBeTruthy();
    await userEvent.setup().click(within(dialog()).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Summary scorecard/)).toBeTruthy();
  });
});

describe('team sheets', () => {
  it('opposition names typed in become opponent- players; bowlers pick from the fielding sheet only', async () => {
    const user = userEvent.setup();
    open(testPrefill({ draft: balancedTestDraft(0) }));
    await screen.findByText(/Summary scorecard/);
    await user.click(pill(/^Setup/));
    await user.type(screen.getByLabelText('Add a Beta CC player'), 'Dumisani Khumalo{Enter}');
    expect(
      within(screen.getByTestId('rc-their-sheet')).getByRole('checkbox', {
        name: 'Dumisani Khumalo',
      }),
    ).toBeChecked();
    // A sheet player on the card can't be unticked.
    expect(
      within(screen.getByTestId('rc-our-sheet')).getByRole('checkbox', { name: 'Sipho Ndlovu' }),
    ).toBeDisabled();

    await user.click(pill(/^1st innings/));
    await user.click(screen.getByRole('button', { name: '+ Add a bowler' }));
    const picker = screen.getByRole('combobox', { name: '1st innings: bowler 2' });
    const options = within(picker)
      .getAllByRole('option')
      .map((o) => o.textContent);
    // Beta CC bowled the 1st innings: their sheet only, minus the bowler already on the card.
    expect(options).toEqual(['Pick bowler', 'Ben Zulu', 'Chris Dlamini', 'Dumisani Khumalo']);
  });
});

describe('a live book still being scored (§9 liveInProgress / LIVE_BOOK_IN_PROGRESS)', () => {
  // 09:30 UTC = 11:30 SAST; idle 2 hours ⇒ 13:30 SAST.
  const LAST = '2026-12-14T09:30:00.000Z';
  const LIVE_TEXT =
    'Being scored live in Medicoach — last update 11:30 on Mon 14 Dec. You can correct it once scoring has been idle for 2 hours, from 13:30 on Mon 14 Dec.';

  it('the prefill says so up front, and Review stays shut', async () => {
    open(
      testPrefill({
        draft: balancedTestDraft(0),
        origin: 'live',
        liveRev: 42,
        liveInProgress: true,
        lastBallAt: LAST,
      }),
    );
    const banner = await screen.findByTestId('rc-live-in-progress');
    expect(banner.textContent).toContain(LIVE_TEXT);
    expect(summary().textContent).toBe('Balanced — ready to review');
    expect(reviewBtn()).toBeDisabled();
  });

  it('without lastBallAt it says the rule without times', async () => {
    open(testPrefill({ draft: balancedTestDraft(0), liveInProgress: true, lastBallAt: null }));
    expect((await screen.findByTestId('rc-live-in-progress')).textContent).toContain(
      'Being scored live in Medicoach. You can correct it once scoring has been idle for 2 hours.',
    );
  });

  it('a 409 on submit shows the same banner, holds Confirm, and "Check again" lifts it once scoring stops', async () => {
    const user = userEvent.setup();
    const submit = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, 'live', 'LIVE_BOOK_IN_PROGRESS', { lastBallAt: LAST }),
      )
      .mockResolvedValue(okResponse);
    const h = open(
      [
        testPrefill({ draft: balancedTestDraft(0), liveRev: 42 }),
        testPrefill({ draft: balancedTestDraft(0), liveRev: 50, liveInProgress: false }),
      ],
      submit,
    );
    await screen.findByText(/Summary scorecard/);
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    const banner = await screen.findByTestId('rc-live-in-progress');
    expect(banner.textContent).toContain(LIVE_TEXT);
    expect(banner).toHaveFocus();
    expect(screen.queryByTestId('rc-error')).toBeNull();
    expect(reviewBtn()).toBeDisabled();
    await user.click(within(banner).getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(h.load).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('rc-live-in-progress')).toBeNull());
    expect(reviewBtn()).toBeEnabled();
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    // The fresh prefill's live revision is the one sent.
    expect(submit.mock.calls[1][2].liveRev).toBe(50);
  });
});

describe('an unfinished live book (§9 liveUnfinished / LIVE_BOOK_UNFINISHED)', () => {
  const UNFINISHED_TEXT =
    'This match was being scored ball by ball and the scorer never finished it. They may still have unsynced balls on their phone. If they sync later, Medicoach keeps their balls for review, but this correction stays the result.';
  const replaceBox = () =>
    screen.getByRole('checkbox', { name: 'Replace the unfinished live book' });

  it('the prefill says so: Review stays shut until the admin ticks "Replace the unfinished live book", which is sent', async () => {
    const user = userEvent.setup();
    const submit = vi.fn().mockResolvedValue(okResponse);
    open(
      testPrefill({
        draft: balancedTestDraft(0),
        origin: 'live',
        liveRev: 42,
        liveUnfinished: true,
        lastBallAt: '2026-12-13T15:30:00.000Z',
      }),
      submit,
    );
    const banner = await screen.findByTestId('rc-live-unfinished');
    expect(banner.textContent).toContain(UNFINISHED_TEXT);
    expect(replaceBox()).not.toBeChecked();
    // The card itself is fine; the consent is what's missing. The hint is announced (a polite
    // status) and describes the disabled Review button.
    const HINT = 'Tick “Replace the unfinished live book” above to continue.';
    expect(summary().textContent).toBe(HINT);
    const hint = screen.getByRole('status');
    expect(hint).toHaveTextContent(HINT);
    expect(hint).toHaveAttribute('aria-live', 'polite');
    expect(reviewBtn()).toBeDisabled();
    expect(reviewBtn()).toHaveAccessibleDescription(HINT);
    await user.click(replaceBox());
    expect(summary().textContent).toBe('Balanced — ready to review');
    expect(reviewBtn()).toBeEnabled();
    expect(reviewBtn()).not.toHaveAttribute('aria-describedby');
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0][2]).toMatchObject({ replaceUnfinishedLiveBook: true, liveRev: 42 });
  });

  it('a book still being scored is the stronger hold: its banner, not this one', async () => {
    open(
      testPrefill({
        draft: balancedTestDraft(0),
        liveInProgress: true,
        liveUnfinished: true,
        lastBallAt: '2026-12-14T09:30:00.000Z',
      }),
    );
    await screen.findByTestId('rc-live-in-progress');
    expect(screen.queryByTestId('rc-live-unfinished')).toBeNull();
  });

  it('no flag, no banner, and nothing extra is sent', async () => {
    const user = userEvent.setup();
    const submit = vi.fn().mockResolvedValue(okResponse);
    open(testPrefill({ draft: balancedTestDraft(0) }), submit);
    await screen.findByText(/Summary scorecard/);
    expect(screen.queryByTestId('rc-live-unfinished')).toBeNull();
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect('replaceUnfinishedLiveBook' in submit.mock.calls[0][2]).toBe(false);
  });

  it('a 409 LIVE_BOOK_UNFINISHED on submit refetches the prefill and shows the same banner and checkbox; ticked, the resend consents', async () => {
    const user = userEvent.setup();
    const submit = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, 'unfinished', 'LIVE_BOOK_UNFINISHED', {
          lastBallAt: '2026-12-13T15:30:00.000Z',
        }),
      )
      .mockResolvedValue(okResponse);
    // An older prefill that did not say so; the fresh one (after the 409) does.
    const h = open(
      [
        testPrefill({ draft: balancedTestDraft(0), liveRev: 42 }),
        testPrefill({ draft: balancedTestDraft(0), liveRev: 42, liveUnfinished: true }),
      ],
      submit,
    );
    await screen.findByText(/Summary scorecard/);
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    const banner = await screen.findByTestId('rc-live-unfinished');
    await waitFor(() => expect(h.load).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(banner).toHaveFocus());
    expect(banner.textContent).toContain(UNFINISHED_TEXT);
    // Said by the banner, not as an error.
    expect(screen.queryByTestId('rc-error')).toBeNull();
    expect(reviewBtn()).toBeDisabled();
    await user.click(replaceBox());
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[0][2].replaceUnfinishedLiveBook).toBeUndefined();
    expect(submit.mock.calls[1][2]).toMatchObject({ replaceUnfinishedLiveBook: true });
  });

  it('the 409 holds the banner even if the fresh prefill does not say so (an older medicoach)', async () => {
    const user = userEvent.setup();
    const submit = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, 'unfinished', 'LIVE_BOOK_UNFINISHED', { lastBallAt: null }),
      )
      .mockResolvedValue(okResponse);
    open(testPrefill({ draft: balancedTestDraft(0) }), submit);
    await screen.findByText(/Summary scorecard/);
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await screen.findByTestId('rc-live-unfinished');
    expect(reviewBtn()).toBeDisabled();
    await user.click(replaceBox());
    expect(reviewBtn()).toBeEnabled();
  });
});

describe('end-to-end review fixes (Dec 2026)', () => {
  it('a totals-only (manual) prefill says why the cards are empty, with its totals filled in', async () => {
    const user = userEvent.setup();
    const totalsOnly = balancedTestDraft(0);
    totalsOnly.innings = totalsOnly.innings.map((inn) => ({
      ...inn,
      batting: [],
      bowling: [],
    })) as typeof totalsOnly.innings;
    open(testPrefill({ origin: 'manual', draft: totalsOnly }));
    expect((await screen.findByTestId('rc-manual-origin')).textContent).toBe(
      'This result was entered as totals only — add the batting and bowling cards to correct it.',
    );
    await user.click(pill(/^1st innings/));
    expect(within(screen.getByTestId('rc-block-total-0')).getByLabelText('Runs')).toHaveValue('31');
  });

  it('no banner for a card that came from a summary', async () => {
    open(testPrefill({ origin: 'summary' }));
    await screen.findByText(/Summary scorecard/);
    expect(screen.queryByTestId('rc-manual-origin')).toBeNull();
  });

  it('"Was" is the result smart club holds, even after a reload brings medicoach’s newer card', async () => {
    const user = userEvent.setup();
    const submit = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, 'changed', 'CRICKET_SUMMARY_REV_CONFLICT', { reason: 'balls-scored' }),
      )
      .mockResolvedValue(okResponse);
    open(
      [
        testPrefill({ draft: balancedTestDraft(0) }),
        testPrefill({
          draft: balancedTestDraft(0),
          rev: 9,
          currentResult: { summary: 'Match tied', winner: 'tie', method: 'tie' },
        }),
      ],
      submit,
      'Thandi Mokoena',
      { recordedSummary: 'Alpha CC won by 20 runs' },
    );
    await screen.findByText(/Summary scorecard/);
    await user.click(reviewBtn());
    expect(screen.getByTestId('rc-was').textContent).toBe('Was: Alpha CC won by 20 runs');
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await screen.findByTestId('rc-error');
    await user.click(screen.getByRole('button', { name: 'Reload latest' }));
    await waitFor(() => expect(screen.queryByTestId('rc-error')).toBeNull());
    await user.click(reviewBtn());
    expect(screen.getByTestId('rc-was').textContent).toBe('Was: Alpha CC won by 20 runs');
  });

  it('with no result in smart club, "Was" is medicoach’s, labelled so; with neither, none yet', async () => {
    const user = userEvent.setup();
    open(testPrefill({ draft: balancedTestDraft(0) }), vi.fn(), 'Thandi Mokoena', {
      recordedSummary: null,
    });
    await screen.findByText(/Summary scorecard/);
    await user.click(reviewBtn());
    expect(screen.getByTestId('rc-was').textContent).toBe(
      'Was (in Medicoach): Alpha CC won by 20 runs',
    );
  });

  it('"Was" with no result anywhere: no result yet', async () => {
    const user = userEvent.setup();
    open(testPrefill({ draft: balancedTestDraft(0), currentResult: null }));
    await screen.findByText(/Summary scorecard/);
    await user.click(reviewBtn());
    expect(screen.getByTestId('rc-was').textContent).toBe('Was: No result yet');
  });

  async function conflicted(err: ApiError) {
    const user = userEvent.setup();
    const submit = vi.fn().mockRejectedValueOnce(err).mockResolvedValue(okResponse);
    const h = open(
      [testPrefill(), testPrefill({ draft: balancedTestDraft(0), rev: 9, liveRev: 43 })],
      submit,
    );
    await screen.findByText(/Summary scorecard/);
    await balance(user);
    await user.click(reviewBtn());
    await user.click(screen.getByRole('button', { name: 'Confirm correction' }));
    await screen.findByTestId('rc-error');
    return { user, h, submit };
  }
  const confirmBtn = () => screen.getByRole('button', { name: 'Confirm correction' });

  it('a REV_CONFLICT holds Confirm (it can only fail again) until the latest card is loaded', async () => {
    const { user, h, submit } = await conflicted(
      new ApiError(409, 'changed', 'CRICKET_SUMMARY_REV_CONFLICT', { reason: 'balls-scored' }),
    );
    expect(confirmBtn()).toBeDisabled();
    expect(confirmBtn()).toHaveAttribute('aria-describedby', 'rc-error-box');
    // "Keep my changes" keeps the edits — and the conflict: Confirm stays shut.
    await user.click(screen.getByRole('button', { name: 'Reload latest' }));
    await user.click(screen.getByRole('button', { name: 'Keep my changes' }));
    expect(confirmBtn()).toBeDisabled();
    // Editing the card doesn't lift it either.
    await user.click(screen.getByRole('button', { name: 'Back to the scorecard' }));
    const runs = within(screen.getByTestId('rc-block-total-0')).getByLabelText('Runs');
    await user.clear(runs);
    await user.type(runs, '31');
    expect(screen.getByTestId('rc-error').textContent).toContain('Balls were scored');
    // Reloading the latest card settles it.
    await user.click(screen.getByRole('button', { name: 'Reload latest' }));
    await user.click(screen.getByRole('button', { name: 'Discard and reload' }));
    await waitFor(() => expect(h.load).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('rc-error')).toBeNull());
    await user.click(reviewBtn());
    expect(confirmBtn()).toBeEnabled();
    await user.click(confirmBtn());
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1][2]).toMatchObject({ rev: 9, liveRev: 43 });
  });

  it('IDEMPOTENCY_KEY_REUSED holds Confirm until "Load the latest"', async () => {
    const { user, h } = await conflicted(new ApiError(409, 'used', 'IDEMPOTENCY_KEY_REUSED'));
    expect(confirmBtn()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Load the latest' }));
    await waitFor(() => expect(h.load).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('rc-error')).toBeNull());
  });

  it.each([
    ['NO_MC_TEAM', 409],
    ['FIXTURE_NOT_FOUND', 404],
    ['CORRECTION_WINDOW_CLOSED', 409],
    ['correction_window_closed', 409],
  ])('%s on confirm holds Confirm (nothing on the card can fix it)', async (code, status) => {
    await conflicted(new ApiError(status, 'x', code));
    expect(confirmBtn()).toBeDisabled();
  });

  it('a refusal the card can fix (DOWNSTREAM_PLAYED) leaves Confirm to the edit', async () => {
    const { user } = await conflicted(new ApiError(409, 'x', 'CRICKET_SUMMARY_DOWNSTREAM_PLAYED'));
    expect(confirmBtn()).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Back to the scorecard' }));
    const runs = within(screen.getByTestId('rc-block-total-0')).getByLabelText('Runs');
    await user.clear(runs);
    await user.type(runs, '31');
    expect(screen.queryByTestId('rc-error')).toBeNull();
  });

  it('a "Reload latest" that fails says so, keeps the hold, and keeps the stashed draft', async () => {
    const user = userEvent.setup();
    const stash = { current: null as unknown };
    const load = vi
      .fn()
      .mockResolvedValueOnce(testPrefill())
      .mockRejectedValueOnce(new ApiError(502, 'x', 'medicoach_unreachable'))
      .mockResolvedValue(testPrefill({ draft: balancedTestDraft(0), rev: 9 }));
    const submit = vi
      .fn()
      .mockRejectedValue(new ApiError(409, 'changed', 'CRICKET_SUMMARY_REV_CONFLICT', {}));
    render(
      <CorrectResultDialog
        seriesId="s1"
        fixtureId="f1"
        matchLabel="Alpha CC v Beta CC"
        load={load}
        submit={submit}
        onClose={vi.fn()}
        onCorrected={vi.fn()}
        defaultActorName="Thandi Mokoena"
        stash={stash as never}
      />,
    );
    await screen.findByText(/Summary scorecard/);
    await balance(user);
    const edited = stash.current;
    expect(edited).toBeTruthy();
    await user.click(reviewBtn());
    await user.click(confirmBtn());
    await screen.findByTestId('rc-error');
    await user.click(screen.getByRole('button', { name: 'Reload latest' }));
    await user.click(screen.getByRole('button', { name: 'Discard and reload' }));
    await waitFor(() =>
      expect(screen.getByTestId('rc-error').textContent).toContain(
        "Couldn't load Medicoach's latest card: Medicoach couldn't be reached.",
      ),
    );
    // Said where focus is.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('rc-error')));
    // Still stale: Confirm held, Reload still offered, the admin's draft still stashed.
    expect(confirmBtn()).toBeDisabled();
    expect(stash.current).toBe(edited);
    await user.click(screen.getByRole('button', { name: 'Reload latest' }));
    await user.click(screen.getByRole('button', { name: 'Discard and reload' }));
    await waitFor(() => expect(screen.queryByTestId('rc-error')).toBeNull());
    expect(stash.current).toBeNull();
  });

  it.each(['medicoach_sync_off', 'medicoach_not_configured'])(
    '%s on confirm: "Check again" refetches, keeps the edits, and lifts the hold when it answers',
    async (code) => {
      const { user, h } = await conflicted(new ApiError(409, 'x', code));
      expect(confirmBtn()).toBeDisabled();
      await user.click(screen.getByRole('button', { name: 'Check again' }));
      await waitFor(() => expect(h.load).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByTestId('rc-error')).toBeNull());
      // The 1st innings is still the admin's 31, not the reloaded card's.
      await user.click(pill(/^1st innings/));
      expect(within(screen.getByTestId('rc-block-total-0')).getByLabelText('Runs')).toHaveValue(
        '31',
      );
      await user.click(reviewBtn());
      expect(confirmBtn()).toBeEnabled();
    },
  );

  it('a blocker in the list takes you to its step and its field: an innings card', async () => {
    const user = userEvent.setup();
    open(testPrefill());
    await screen.findByText(/Summary scorecard/);
    await user.click(screen.getByRole('button', { name: /thing to fix before confirming/ }));
    const list = screen.getByTestId('rc-blockers');
    await user.click(within(list).getByRole('button', { name: /runs don't add up/ }));
    const block = screen.getByTestId('rc-block-batting-0');
    await waitFor(() => expect(block.contains(document.activeElement)).toBe(true));
  });

  it('a Result-step blocker takes you to the Result step and focuses "How it was decided"', async () => {
    const user = userEvent.setup();
    const tie = { ...balancedTestDraft(0), result: { method: 'tie' as const } };
    open(testPrefill({ draft: tie as unknown as ReturnType<typeof balancedTestDraft> }));
    await screen.findByText(/Summary scorecard/);
    await user.click(screen.getByRole('button', { name: /to fix before confirming/ }));
    const list = screen.getByTestId('rc-blockers');
    await user.click(within(list).getByRole('button', { name: /^Result:/ }));
    await waitFor(() => expect(screen.getByLabelText('How it was decided')).toHaveFocus());
  });

  it('every blocker names a field to focus (blockerField)', async () => {
    const { blockerField } = await import('./CorrectResultDialog');
    expect(blockerField({ id: 'result:result', step: 'result' })).toBe('result:method');
    expect(blockerField({ id: 'setup:batted-first', step: 'setup' })).toBe('setup:batted-first');
    expect(blockerField({ id: 'setup:overs-reason', step: 'setup' })).toBe('setup:overs-reason');
    expect(blockerField({ id: 'innings-1:runs', step: 'innings-1', block: 'batting' })).toBe(
      'innings-1:batting',
    );
    expect(blockerField({ id: 'innings-0:x', step: 'innings-0' })).toBeNull();
  });

  it('"Your name" is never carried over from another session in this browser (no local memory)', async () => {
    const user = userEvent.setup();
    const submit = vi.fn().mockResolvedValue(okResponse);
    open(testPrefill({ draft: balancedTestDraft(0) }), submit, null);
    await screen.findByText(/Summary scorecard/);
    await user.click(reviewBtn());
    await user.type(screen.getByLabelText('Your name (shown in Medicoach’s records)'), 'Sipho D');
    await user.click(confirmBtn());
    await waitFor(() => expect(submit).toHaveBeenCalled());
    expect(localStorage.length).toBe(0);
  });

  it('the card headings spell the arithmetic out: batters + extras, bowlers + byes/leg byes', async () => {
    const user = userEvent.setup();
    open(testPrefill({ draft: balancedTestDraft(0) }));
    await screen.findByText(/Summary scorecard/);
    await user.click(pill(/^1st innings/));
    // 10 + 20 off the bat, 1 extra (a wide); the bowler went for 31, no byes or leg byes.
    expect(screen.getByTestId('rc-block-batting-0').textContent).toContain(
      'Batters 30 + extras 1 = 31',
    );
    expect(screen.getByTestId('rc-block-bowling-0').textContent).toContain(
      'Bowlers 31 + byes/leg byes 0 = 31',
    );
  });
});
