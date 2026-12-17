/**
 * Local drift check for the vendored medicoach validator (smart club has no CI that sees both
 * repos). Bundles medicoach's live `packages/types/src/cricket-summary` from MC_DIR the way
 * `npm run vendor:mc-summary` does, hashes its `summaryValidatorProbe()` and requires it to
 * equal the vendored `VALIDATOR_SHA`.
 *
 * Opt-in: it runs only when MC_DIR is set (the deploy runbook sets it), so the ordinary root
 * vitest run neither reads a sibling checkout nor loads esbuild. With MC_DIR set, a checkout
 * that is missing or predates contract §9 (no probe exported) fails, naming the reason: the
 * caller asked for a check that could not be made.
 */
import { describe, expect, it } from 'vitest';
import { VALIDATOR_SHA } from '../vendor/medicoach-cricket-summary';

const asked = !!process.env.MC_DIR;

describe('vendored medicoach validator vs medicoach checkout', () => {
  it.runIf(asked)(
    `matches medicoach at MC_DIR (${process.env.MC_DIR ?? 'unset'})`,
    async () => {
      // Loaded here, not at import: esbuild only starts when the check was asked for.
      const { existsSync } = await import('node:fs');
      const { bundleMcSummary, probeShaOf, resolveMcDir, summaryModuleDir } =
        await import('../../scripts/mc-summary-bundle.mjs');
      const mcDir = resolveMcDir();
      expect(
        existsSync(summaryModuleDir(mcDir)),
        `medicoach's cricket-summary module not found under ${mcDir}`,
      ).toBe(true);
      const liveSha = await probeShaOf(await bundleMcSummary(mcDir));
      expect(
        liveSha,
        `medicoach at ${mcDir} exports no summaryValidatorProbe (a checkout before contract §9)`,
      ).not.toBeNull();
      expect(
        liveSha,
        `medicoach's cricket-summary at ${mcDir} has changed since it was vendored: ` +
          'run `npm run vendor:mc-summary` (MC_DIR=<medicoach checkout>) and commit the result',
      ).toBe(VALIDATOR_SHA);
    },
    60_000,
  );
});
