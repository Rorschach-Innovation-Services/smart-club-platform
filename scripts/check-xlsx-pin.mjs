#!/usr/bin/env node
/**
 * SheetJS (`xlsx`) is not on the npm registry past 0.18.5; the SPA installs 0.20.3 from a
 * tarball vendored in the repo (`vendor/`, see vendor/README.md), downloaded once from the
 * SheetJS CDN. This check (run by .github/workflows/security-scan.yml, and by hand:
 * `node scripts/check-xlsx-pin.mjs`) fails unless:
 *  - package.json pins an exact, versioned `file:vendor/xlsx-<x.y.z>.tgz` (no range, no URL);
 *  - package-lock.json resolves xlsx to that same file and carries a sha512 integrity hash.
 * npm does not verify a `file:` tarball against that hash, so `scripts/verify-vendored.mjs` (the
 * root preinstall, also run by the workflow) hashes the bytes on disk against it.
 * To upgrade: follow vendor/README.md.
 */
import { readFileSync } from 'node:fs';
import process from 'node:process';

const fail = (msg) => {
  console.error(`check-xlsx-pin: ${msg}`);
  process.exit(1);
};

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));

const spec = pkg.dependencies?.xlsx;
if (!spec) fail('xlsx is not a dependency of package.json (remove this check if that is intended)');
const m = /^file:vendor\/xlsx-(\d+\.\d+\.\d+)\.tgz$/.exec(spec);
if (!m) fail(`package.json xlsx must be an exact file:vendor/xlsx-<version>.tgz, got "${spec}"`);

const entry = lock.packages?.['node_modules/xlsx'];
if (!entry) fail('package-lock.json has no node_modules/xlsx entry (run npm install)');
if (entry.resolved !== spec) fail(`lockfile resolves xlsx to "${entry.resolved}", not "${spec}"`);
if (entry.version !== m[1]) fail(`lockfile xlsx version ${entry.version} != ${m[1]}`);
if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity ?? ''))
  fail('lockfile xlsx entry has no sha512 integrity hash');

console.log(`check-xlsx-pin: xlsx ${m[1]} pinned to ${spec} with ${entry.integrity.slice(0, 20)}…`);
