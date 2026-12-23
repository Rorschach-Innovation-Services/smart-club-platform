# Vendored packages

Packages installed from a tarball committed here instead of a remote URL, so `npm ci` never
depends on a third-party host being up or serving the same bytes.

## `xlsx-0.20.3.tgz` (SheetJS Community Edition 0.20.3, Apache-2.0)

- **Source:** https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz (SheetJS publishes current
  releases on its own CDN only; the npm registry's `xlsx` stops at 0.18.5).
- **sha512 (npm integrity):**
  `sha512-oLDq3jw7AcLqKWH2AhCpVTZl8mf6X2YReP+Neh0SJUzV/BdZYjth94tG5toiMB1PPrYtxOCfaoUCkvtuH+3AJA==`
- **sha256:** `8dc73fc3b00203e72d176e85b50938627c7b086e607c682e8d3c22c02bb99fe8`
- **Checked:** downloaded on 2026-12-23. The sha512 matches the `integrity` that
  `package-lock.json` recorded when the package was first installed from the CDN URL. The CDN
  publishes no separate checksum file (`.sha256` / `.sha512` next to the tarball are 404), so
  the lockfile's earlier record is the comparison.
- **Used by:** `package.json` as `"xlsx": "file:vendor/xlsx-0.20.3.tgz"`; `package-lock.json`
  records the same `integrity`.
- **Guard:** npm does not check the lockfile `integrity` of a `file:` tarball (it hashes
  whatever is on disk). The root `preinstall` script, `scripts/verify-vendored.mjs`, does: every
  lockfile package resolved from `file:vendor/…` must hash to its pinned sha512, or `npm ci` /
  `npm install` exits non-zero. npm runs the root `preinstall` after unpacking the dependencies,
  so the files are on disk by then: the guard makes the install (and any CI job) fail, it does
  not stop the unpack. `--ignore-scripts` skips it.

### Upgrading

1. Download the new tarball from `https://cdn.sheetjs.com/xlsx-<version>/xlsx-<version>.tgz`
   into a new, empty directory.
2. Compute its integrity: `echo "sha512-$(openssl dgst -sha512 -binary <file> | openssl base64 -A)"`
   and compare it with any checksum SheetJS publishes for that release.
3. Copy it here, delete the old tarball, point `package.json` at the new file, run
   `npm install --package-lock-only --ignore-scripts`, and update this file (version, URL, both
   checksums). `--ignore-scripts` is needed here: without it npm runs the root `preinstall`
   against the old lockfile, which still names the deleted tarball, so the guard fails with
   `ENOENT`. Check that the lockfile's new `integrity` equals the sha512 from step 2.
4. Run `npm ci` (scripts enabled, so the guard checks the new archive) in a clean checkout and
   the spreadsheet import / export tests.
