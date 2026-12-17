/**
 * The vendored medicoach validator (npm run vendor:mc-summary). Pins the exact words of a few
 * Confirm blockers — the editor shows them verbatim, and a re-vendor that changes them should be
 * a visible diff here — and that the baked-in VALIDATOR_SHA is the hash of this bundle's probe,
 * computed the way medicoach computes the prefill's `validatorSha`.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  VALIDATOR_SHA,
  newSummaryDraft,
  setBattedFirst,
  summaryConfirmBlockers,
  summaryValidatorProbe,
  updateExtras,
  updateInningsTotal,
} from '../vendor/medicoach-cricket-summary';

const names = { us: 'Home CC', them: 'Away CC' };

describe('vendored medicoach summary validator', () => {
  it('VALIDATOR_SHA is the sha256 of a fresh summaryValidatorProbe()', () => {
    const fresh = createHash('sha256').update(summaryValidatorProbe()).digest('hex');
    expect(VALIDATOR_SHA).toBe(fresh);
    expect(VALIDATOR_SHA).toMatch(/^[0-9a-f]{64}$/);
  });

  it('an empty card: who batted first is the one blocker', () => {
    const blockers = summaryConfirmBlockers(
      newSummaryDraft({ oversPerSide: 20, teamSheet: [] }),
      names,
    );
    expect(blockers.map((b) => [b.step, b.title, b.detail])).toEqual([
      [
        'setup',
        "Setup: who batted first isn't set",
        "Pick the side that batted first in Setup — the innings open once it's chosen.",
      ],
    ]);
  });

  it('a first-innings total with an empty card, and a blank second innings', () => {
    let d = setBattedFirst(newSummaryDraft({ oversPerSide: 20, teamSheet: [] }), 'us');
    d = updateInningsTotal(d, 0, {
      runs: 120,
      wickets: 5,
      legalBalls: 120,
      endReason: 'overs-complete',
    });
    d = updateExtras(d, 0, { total: 5 });
    const byId = Object.fromEntries(summaryConfirmBlockers(d, names).map((b) => [b.id, b]));
    expect(byId['innings-0:runs']).toMatchObject({
      step: 'innings-0',
      title: "1st innings (Home CC): runs don't add up",
      detail:
        'Batting runs plus extras add up to 5 but the total is 120 — 115 runs short. Check the batting scores or extras.',
    });
    expect(byId['innings-0:balls']).toMatchObject({
      title: "1st innings (Home CC): overs don't add up",
      detail:
        "The bowlers bowled 0.0 overs but the innings lasted 20.0. Check each bowler's overs on the Bowling card, or the overs in the Innings total.",
    });
    expect(byId['innings-1:total']).toMatchObject({
      step: 'innings-1',
      title: "2nd innings (Away CC): the innings total isn't complete",
      detail: 'Enter the runs, wickets and overs in the Innings total.',
    });
    expect(byId['innings-1:extras']).toMatchObject({
      title: "2nd innings (Away CC): total extras isn't entered",
      detail: 'Enter the total extras in Extras — put 0 if there were none.',
    });
  });
});
