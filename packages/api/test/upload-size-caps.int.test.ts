/**
 * Signed-in presigned PUT size caps (owner decision, Dec 2026: a 15 MB ceiling for every
 * signed-in PUT). The player ID-document and club-document presigns now take the file's `size`,
 * refuse a missing or over-cap one with a typed 400, and sign it as the PUT's Content-Length so
 * S3 itself refuses any other body. Isolation matrix: another tenant's admin, a rep of another
 * club, and an unauthenticated caller never get a grant, whatever the size.
 *
 * Run with the API package's test runner (tsx --test).
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { Club, PlayerRegistration, TenantConfig } from '../src/types.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubUploadSizeCapsTest';
dynaliteEnv(DDB_PORT, TABLE);

const T = 'capsunion';
const OTHER_T = 'otherunion';
const devAuth = (sub: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub, email: `${sub}@test`, memberships })).toString('base64');
const ADMIN = devAuth('caps-admin', [{ tenantId: T, role: 'admin', clubIds: [] }]);
const REP_A = devAuth('caps-rep-a', [{ tenantId: T, role: 'rep', clubIds: ['club-a'] }]);
const REP_B = devAuth('caps-rep-b', [{ tenantId: T, role: 'rep', clubIds: ['club-b'] }]);
const OTHER_ADMIN = devAuth('caps-other', [{ tenantId: OTHER_T, role: 'admin', clubIds: [] }]);

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let index: typeof import('../src/index.js');

const MB = 1024 * 1024;
const NK = 'nk-caps-1';

const call = (path: string, auth: string | null, body?: unknown, tenant = T) =>
  app.request(path, {
    method: 'POST',
    headers: {
      'x-tenant': tenant,
      'content-type': 'application/json',
      ...(auth ? { 'x-dev-auth': auth } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const club = (id: string): Club =>
  ({
    id,
    name: id,
    district: 'North',
    sub: '',
    affiliation: 'complete',
    cqi: 0,
    docs: {},
    players: 0,
    teams: 0,
    women: 0,
    juniors: 0,
    leagues: [],
    version: 1,
  }) as unknown as Club;

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  index = await import('../src/index.js');
  app = index.app;
  repo = await import('../src/repo.js');
  for (const tenant of [T, OTHER_T])
    await repo.putTenantConfig({
      tenant,
      branding: { name: tenant, title: tenant, logoUrl: '', colors: {}, copy: {} },
      submissionDeadline: '2026-12-31',
      knownClubs: [],
    } as unknown as TenantConfig);
  await repo.createClub(T, club('club-a'));
  await repo.createClub(T, club('club-b'));
  await repo.createPlayer(T, {
    naturalKey: NK,
    clubId: 'club-a',
    firstName: 'Cap',
    lastName: 'Size',
    dob: '1990-01-01',
    isMinor: false,
    status: 'active',
    consentAt: '2026-05-01T00:00:00.000Z',
    createdAt: '2026-05-01T00:00:00.000Z',
  } as PlayerRegistration);
});

after(() => stopDynalite(ddb));

const routes = [
  {
    name: 'player ID document',
    path: `/clubs/club-a/players/${NK}/id-doc/upload-url`,
    cap: 5 * MB,
  },
  { name: 'club document', path: '/clubs/club-a/docs/constitution/upload-url', cap: 10 * MB },
];

describe('the 15 MB ceiling', () => {
  test('is 15 MB and every route cap sits under it', () => {
    assert.equal(index.SIGNED_IN_UPLOAD_MAX_BYTES, 15 * MB);
    for (const r of routes) assert.ok(r.cap <= index.SIGNED_IN_UPLOAD_MAX_BYTES);
  });
});

for (const r of routes) {
  describe(`${r.name} presign`, () => {
    test('signs the declared size as the Content-Length', async () => {
      const res = await call(r.path, REP_A, { contentType: 'application/pdf', size: 4321 });
      assert.equal(res.status, 200, await res.clone().text());
      const { uploadUrl } = (await res.json()) as { uploadUrl: string };
      const signed = new URL(uploadUrl).searchParams.get('X-Amz-SignedHeaders') ?? '';
      assert.ok(signed.split(';').includes('content-length'), `signed headers: ${signed}`);
    });

    test('a missing, zero, fractional or over-cap size is a typed 400', async () => {
      for (const size of [undefined, 0, -1, 1.5, '10']) {
        const res = await call(r.path, REP_A, { contentType: 'application/pdf', size });
        assert.equal(res.status, 400, `size ${String(size)}`);
        assert.equal(((await res.json()) as { code?: string }).code, 'UPLOAD_SIZE_REQUIRED');
      }
      const over = await call(r.path, REP_A, { contentType: 'application/pdf', size: r.cap + 1 });
      assert.equal(over.status, 400);
      const body = (await over.json()) as { code?: string; maxBytes?: number };
      assert.equal(body.code, 'UPLOAD_TOO_LARGE');
      assert.equal(body.maxBytes, r.cap);
      const atCap = await call(r.path, REP_A, { contentType: 'application/pdf', size: r.cap });
      assert.equal(atCap.status, 200);
      const ceiling = await call(r.path, ADMIN, { contentType: 'application/pdf', size: 16 * MB });
      assert.equal(ceiling.status, 400, 'never above the 15 MB ceiling');
    });

    test('isolation: other tenant, other club, unauthenticated get no grant', async () => {
      const body = { contentType: 'application/pdf', size: 100 };
      // Under its own tenant header another union's admin can only ever mint a key in ITS OWN
      // prefix (pre-existing behaviour: the presign does not look the club up); never in ours.
      const own = await call(r.path, OTHER_ADMIN, body, OTHER_T);
      if (own.status === 200) {
        const { objectKey } = (await own.json()) as { objectKey: string };
        assert.ok(objectKey.startsWith(`${OTHER_T}/`), objectKey);
      } else assert.ok([403, 404].includes(own.status), `got ${own.status}`);
      assert.equal((await call(r.path, OTHER_ADMIN, body, T)).status, 403);
      assert.equal((await call(r.path, REP_B, body)).status, 403);
      assert.equal((await call(r.path, null, body)).status, 401);
    });
  });
}
