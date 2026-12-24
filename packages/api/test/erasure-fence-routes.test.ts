/**
 * Every write route passes the erasure fence (auth.ts refuseWriteWhileErasing, #56). A route under
 * a member mount gets it from requireTenantMembership; an operator's write to a tenant from the
 * `/platform/tenants/:slug` middleware; a PUBLIC route (registration, signup and the captain's
 * report, squad and document links) must call it itself, or through a link helper that does.
 * This reads src/index.ts, so a new public write route without the check fails here.
 * The repo-level CONFIG / USER# guard is pinned by erasure-fence-guard.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
const auth = readFileSync(new URL('../src/auth.ts', import.meta.url), 'utf8');

/** Path prefixes whose `app.use` mounts run requireTenantMembership or the platform fence. */
function fencedMounts(): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/^app\.use\('([^']+)',([^)]*)\);/gm))
    if (/requireTenantMembership/.test(m[2])) out.push(m[1]);
  // The operator portal: requirePlatformOperator, plus the fence on every /platform/tenants/:slug
  // write (checked below).
  out.push('/platform/tenants/:slug', '/platform/tenants/:slug/*');
  return out;
}

const matches = (mount: string, path: string) =>
  mount.endsWith('/*') ? path.startsWith(mount.slice(0, -1)) : path === mount;

/** Top-level helpers in index.ts that call refuseWriteWhileErasing. */
function fencingHelpers(): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/^(?:async )?function (\w+)[\s\S]*?^\}$/gm))
    if (/refuseWriteWhileErasing\(/.test(m[0])) out.push(m[1]);
  return out;
}

/** dev:local only (404 unless isLocalUploadsMode), never a tenant write in a deployed stage. */
const DEV_ONLY = new Set(['/local-uploads/local/*']);

test('requireTenantMembership refuses writes to a fenced tenant', () => {
  const body = /export const requireTenantMembership[\s\S]*?^\};$/m.exec(auth)?.[0] ?? '';
  assert.match(body, /await refuseWriteWhileErasing\(c, tenant\)/);
});

test('the operator portal fences every write under /platform/tenants/:slug', () => {
  assert.match(
    src,
    /for \(const p of \['\/platform\/tenants\/:slug', '\/platform\/tenants\/:slug\/\*'\]\)\s*app\.use\(p, async \(c, next\) => \{\s*await refuseWriteWhileErasing\(c, c\.req\.param\('slug'\) \?\? ''\);/,
  );
});

test('every public write route calls the erasure fence', () => {
  const mounts = fencedMounts();
  const helpers = fencingHelpers();
  assert.ok(helpers.length >= 3, 'the link helpers still fence (scan sanity)');
  const routes = [...src.matchAll(/^app\.(post|put|patch|delete)\(\s*'([^']+)'/gm)];
  assert.ok(routes.length > 50, 'the scan still sees the routes');
  const publicRoutes = routes.filter(
    (m) =>
      m[1] !== 'delete' && !mounts.some((mount) => matches(mount, m[2])) && !m[2].startsWith('/me'),
  );
  // /platform/* routes outside :slug (e.g. creating a tenant) are guarded in repo.ts
  // (createTenantConfig refuses a slug whose erasure has not finished).
  const unfenced = publicRoutes
    .filter((m) => !m[2].startsWith('/platform/') && !DEV_ONLY.has(m[2]))
    .filter((m) => {
      const start = m.index!;
      const next = src.indexOf('\napp.', start + 1);
      const body = src.slice(start, next === -1 ? undefined : next);
      return (
        !/refuseWriteWhileErasing\(/.test(body) &&
        !helpers.some((h) => new RegExp(`\\b${h}\\(`).test(body))
      );
    })
    .map((m) => `${m[1].toUpperCase()} ${m[2]}`);
  assert.deepEqual(
    unfenced,
    [],
    `public write routes with no erasure fence: ${unfenced.join(', ')}`,
  );
  // The ones this release relies on are still seen as public (scan sanity).
  for (const p of [
    '/register/:clubId',
    '/club-signup',
    '/official-signup',
    '/doc-request-link/:token/upload-url',
    '/doc-request-link/:token/complete',
  ])
    assert.ok(
      publicRoutes.some((m) => m[2] === p),
      `${p} is still a public route`,
    );
});
