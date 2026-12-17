/**
 * LOCAL DEV ONLY: give a dev "login as" identity (the `x-dev-auth` header) its stored profile.
 *
 * In the cloud a profile is created when someone is invited (tenant-admin.ts) or bootstrapped
 * (bootstrap-operator.ts), and the `/me` writes only ever update it — a removed or erased user
 * is never recreated from their token. The offline stack has no invite step for its dev
 * identities, so the local server calls this before `/me` requests: the identity IS the
 * invite here. Only a missing profile is created; an existing one is left exactly as stored.
 *
 * Wired in local/server.ts outside the Hono app, so the Lambda (which serves `app.fetch`
 * only) never runs it.
 */
import * as repo from '../repo.js';
import type { Membership } from '../types.js';

export async function ensureDevProfile(req: Request): Promise<void> {
  const { pathname } = new URL(req.url);
  if (pathname !== '/me' && !pathname.startsWith('/me/')) return;
  const raw = req.headers.get('x-dev-auth');
  if (!raw) return;
  let dev: { sub?: unknown; email?: unknown; memberships?: unknown };
  try {
    dev = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
  } catch {
    return; // the app's authenticate answers 401 for this
  }
  // Same defaults as authenticate's dev bypass (auth.ts).
  const sub = typeof dev.sub === 'string' && dev.sub ? dev.sub : 'dev';
  if (await repo.getUser(sub)) return;
  await repo.putUser({
    sub,
    email: typeof dev.email === 'string' && dev.email ? dev.email : 'dev@local',
    memberships: Array.isArray(dev.memberships) ? (dev.memberships as Membership[]) : [],
    onboardingSeen: {},
  });
}
