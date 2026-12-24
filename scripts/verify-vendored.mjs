#!/usr/bin/env node
/**
 * Refuse to install when a vendored tarball differs from what package-lock.json pinned.
 *
 * npm does NOT check the lockfile `integrity` of a `file:` tarball (it re-hashes whatever is on
 * disk), so this preinstall step does it: every lockfile package resolved from `file:vendor/…`
 * must hash to its recorded sha512, or the install exits non-zero. Dependency-free. npm runs a
 * root `preinstall` after unpacking the dependencies, so this fails the install; it does not
 * stop the unpack.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const bad = [];
let checked = 0;
for (const [name, pkg] of Object.entries(lock.packages ?? {})) {
  const resolved = pkg?.resolved;
  if (typeof resolved !== 'string' || !resolved.startsWith('file:vendor/')) continue;
  const file = path.join(root, resolved.slice('file:'.length));
  const want = pkg.integrity;
  let got;
  try {
    got = `sha512-${createHash('sha512').update(readFileSync(file)).digest('base64')}`;
  } catch (err) {
    bad.push(`${name}: cannot read ${resolved} (${err.code ?? err.message})`);
    continue;
  }
  checked++;
  if (!want) bad.push(`${name}: package-lock.json records no integrity for ${resolved}`);
  else if (got !== want) bad.push(`${name}: ${resolved} is ${got}, package-lock.json pins ${want}`);
}
if (bad.length) {
  console.error(`verify-vendored: vendored tarball check failed\n  ${bad.join('\n  ')}`);
  console.error('See vendor/README.md before changing a vendored package.');
  process.exit(1);
}
console.log(`verify-vendored: ${checked} vendored tarball(s) match package-lock.json`);
