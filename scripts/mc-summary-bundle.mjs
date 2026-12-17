/* eslint-env node */
/**
 * Bundle medicoach's summary-scorecard module in memory and hash its probe (result corrections,
 * contract §9). Shared by `vendor-medicoach-summary.mjs` (which writes the bundle into
 * `src/vendor/medicoach-cricket-summary/`) and the drift check
 * (`src/result-correction/vendor-drift.test.ts`, which compares a fresh bundle's probe with the
 * vendored `VALIDATOR_SHA`).
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

/** The smart club repo root (this file lives in `scripts/`). */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Medicoach's checkout: `MC_DIR` (relative to the repo root), else `../medicoach`. */
export function resolveMcDir(env = process.env) {
  return resolve(repoRoot, env.MC_DIR ?? '../medicoach');
}

/** `<mcDir>/packages/types/src/cricket-summary`, the module that is vendored. */
export function summaryModuleDir(mcDir) {
  return join(mcDir, 'packages/types/src/cricket-summary');
}

/**
 * Bundle `<module>/index.ts` (pure, dependency-free) as ONE ES module with esbuild, in memory.
 * Throws if the bundle still imports anything.
 */
export async function bundleMcSummary(mcDir) {
  const result = await build({
    entryPoints: [join(summaryModuleDir(mcDir), 'index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2020',
    write: false,
    legalComments: 'none',
    logLevel: 'warning',
  });
  const code = result.outputFiles[0].text;
  if (/^\s*import\s/m.test(code)) throw new Error('the bundle still imports something');
  return code;
}

/**
 * sha256 (hex) of the bundle's own `summaryValidatorProbe()`, exactly as medicoach computes the
 * prefill's `validatorSha`. Null when the bundle exports no probe (a medicoach checkout that
 * predates contract §9).
 */
export async function probeShaOf(code) {
  const tmp = mkdtempSync(join(tmpdir(), 'mc-summary-'));
  try {
    const probeFile = join(tmp, 'probe.mjs');
    writeFileSync(probeFile, code);
    const mod = await import(/* @vite-ignore */ pathToFileURL(probeFile).href);
    if (typeof mod.summaryValidatorProbe !== 'function') return null;
    return createHash('sha256').update(mod.summaryValidatorProbe()).digest('hex');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
