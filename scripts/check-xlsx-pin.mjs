#!/usr/bin/env node
/**
 * SheetJS (`xlsx`) is not on the npm registry past 0.18.5; the SPA installs 0.20.3 from the
 * SheetJS CDN tarball. A URL dependency is only as safe as its lockfile entry, so this check
 * (run by .github/workflows/security-scan.yml, and by hand: `node scripts/check-xlsx-pin.mjs`)
 * fails unless:
 *  - package.json pins an exact, versioned https://cdn.sheetjs.com tarball (no "latest", no range);
 *  - package-lock.json resolves xlsx to that same URL and carries a sha512 integrity hash, which
 *    `npm ci` verifies against the downloaded bytes (a swapped tarball fails the install).
 * To upgrade: change the URL in package.json, `npm install`, review the new integrity, commit both.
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
const m = /^https:\/\/cdn\.sheetjs\.com\/xlsx-(\d+\.\d+\.\d+)\/xlsx-\1\.tgz$/.exec(spec);
if (!m) fail(`package.json xlsx must be an exact https://cdn.sheetjs.com tarball, got "${spec}"`);

const entry = lock.packages?.['node_modules/xlsx'];
if (!entry) fail('package-lock.json has no node_modules/xlsx entry (run npm install)');
if (entry.resolved !== spec) fail(`lockfile resolves xlsx to "${entry.resolved}", not "${spec}"`);
if (entry.version !== m[1]) fail(`lockfile xlsx version ${entry.version} != ${m[1]}`);
if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity ?? ''))
  fail('lockfile xlsx entry has no sha512 integrity hash');

console.log(`check-xlsx-pin: xlsx ${m[1]} pinned to ${spec} with ${entry.integrity.slice(0, 20)}…`);
