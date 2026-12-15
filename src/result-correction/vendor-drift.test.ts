/**
 * Local drift check for the vendored medicoach validator (smart club has no CI that sees both
 * repos). Bundles medicoach's live `packages/types/src/cricket-summary` from MC_DIR (default
 * `../medicoach`) the way `npm run vendor:mc-summary` does, hashes its `summaryValidatorProbe()`
 * and requires it to equal the vendored `VALIDATOR_SHA`.
 *
 * Skipped, with the reason in the test name, when that checkout is absent or predates
 * contract §9 (no probe exported).
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  bundleMcSummary,
  probeShaOf,
  resolveMcDir,
  summaryModuleDir,
} from '../../scripts/mc-summary-bundle.mjs';
import { VALIDATOR_SHA } from '../vendor/medicoach-cricket-summary';

const mcDir = resolveMcDir();
const present = existsSync(summaryModuleDir(mcDir));
const liveSha = present ? await probeShaOf(await bundleMcSummary(mcDir)) : null;

const skipReason = !present
  ? `medicoach not found at ${mcDir} (set MC_DIR)`
  : !liveSha
    ? `medicoach at ${mcDir} exports no summaryValidatorProbe (pre-§9 checkout; set MC_DIR)`
    : null;

describe('vendored medicoach validator vs medicoach checkout', () => {
  it.skipIf(skipReason !== null)(
    skipReason ? `drift check skipped: ${skipReason}` : `matches medicoach at ${mcDir}`,
    () => {
      expect(
        liveSha,
        `medicoach's cricket-summary at ${mcDir} has changed since it was vendored: ` +
          'run `npm run vendor:mc-summary` (MC_DIR=<medicoach checkout>) and commit the result',
      ).toBe(VALIDATOR_SHA);
    },
  );
});
