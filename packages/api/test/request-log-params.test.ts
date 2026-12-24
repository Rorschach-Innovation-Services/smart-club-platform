/**
 * The request log (request-log.ts) writes only allowlisted path params. This walks every route
 * the app registers and fails when a route uses a param name nobody has reviewed, so a branch
 * that adds `/x/:token` or `/x/:name` has to decide here whether that value may be logged.
 * Query strings are never read by the logger, so they need no list.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TABLE_NAME ??= 'RequestLogParamsTest';
process.env.LOCAL_AUTH = '1';
process.env.STAGE = 'local';
process.env.AWS_REGION ??= 'localhost';

const { app } = await import('../src/index.js');
const { LOGGED_PARAMS, requestLogLine } = await import('../src/request-log.js');

/** Every route param name, with whether it may be logged and why. */
const REVIEWED: Record<string, { logged: boolean; why: string }> = {
  id: {
    logged: true,
    why: 'record ids (umpire/scorer and audited-entity ids are dropped per route)',
  },
  slug: { logged: true, why: 'tenant slug' },
  clubId: { logged: true, why: 'club id' },
  teamId: { logged: true, why: 'team id' },
  fixtureId: { logged: true, why: 'fixture id' },
  specId: { logged: true, why: 'season-run stage id' },
  fileId: { logged: true, why: 'scouting file id' },
  reqId: { logged: true, why: 'postponement id' },
  rid: { logged: true, why: 'veterans request id' },
  cid: { logged: true, why: 'clearance id' },
  key: { logged: true, why: 'document type key' },
  index: { logged: true, why: 'list position' },
  list: { logged: true, why: 'scouting list name' },
  role: { logged: true, why: 'official role (umpire / scorer)' },
  type: { logged: true, why: 'audited entity type' },
  at: { logged: true, why: 'audit entry timestamp' },
  sub: { logged: true, why: 'Cognito sub (the line logs the caller sub too)' },
  token: { logged: false, why: 'a bearer link token' },
  nk: { logged: false, why: 'a player natural key, derived from an ID number' },
  serial: { logged: false, why: 'a certificate serial, public verification handle' },
};

const paramNames = new Set<string>();
for (const r of app.routes) for (const m of r.path.matchAll(/:(\w+)/g)) paramNames.add(m[1]);

test('every route param name is reviewed for the request log', () => {
  const unreviewed = [...paramNames].filter((p) => !(p in REVIEWED)).sort();
  assert.deepEqual(unreviewed, [], `route params nobody reviewed: ${unreviewed.join(', ')}`);
});

test('the logger allowlist matches the review', () => {
  for (const [name, r] of Object.entries(REVIEWED))
    assert.equal(LOGGED_PARAMS.has(name), r.logged, `${name}: ${r.why}`);
});

test('the routes this release adds log no token, natural key or name', () => {
  const routes: Array<{ pattern: string; params: Record<string, string> }> = [
    { pattern: '/clubs/:id/players/:nk', params: { id: 'c1', nk: 'a'.repeat(10) } },
    { pattern: '/integrations/medicoach/players/:nk/send-v2-only', params: { nk: 'nk-1' } },
    { pattern: '/doc-request-link/:token/upload-url', params: { token: 'secret-token' } },
    { pattern: '/admin/club-signups/:clubId/approve', params: { clubId: 'new-cc' } },
    { pattern: '/umpires/:id', params: { id: 'u-jane-smith' } },
  ];
  const lines = routes.map((x) =>
    requestLogLine({ method: 'POST', status: 200, requestId: 'r', ...x }),
  );
  const all = lines.join('\n');
  for (const secret of ['secret-token', 'nk-1', 'aaaaaaaaaa', 'jane-smith'])
    assert.ok(!all.includes(secret), `${secret} stays out of the log`);
  assert.match(lines[3], /"clubId":"new-cc"/);
});
