/**
 * Test helper: take a pending club signup (docs/api/signup.md) through to an approved club, as
 * the real flow does: the rep's first sign-in stamps the email proof (what PreTokenGen does,
 * signup-email-proof.ts), then a tenant admin approves it through the real route.
 *
 * Import it only after the suite set its env (TABLE_NAME etc.): it loads repo lazily.
 */
import assert from 'node:assert/strict';

type App = { request: (path: string, init?: RequestInit) => Response | Promise<Response> };

export async function approvePendingSignup(
  app: App,
  tenant: string,
  adminAuth: string,
  clubId: string,
): Promise<void> {
  const repo = await import('../src/repo.js');
  const rec = await repo.getPendingSignup(tenant, clubId);
  assert.ok(rec?.sub, `precondition: a pending signup for ${clubId}`);
  await repo.markSignupEmailProven(rec.sub, new Date().toISOString());
  const res = await app.request(`/admin/club-signups/${encodeURIComponent(clubId)}/approve`, {
    method: 'POST',
    headers: { 'x-tenant': tenant, 'x-dev-auth': adminAuth, 'content-type': 'application/json' },
  });
  assert.equal(res.status, 200, await res.clone().text());
}
