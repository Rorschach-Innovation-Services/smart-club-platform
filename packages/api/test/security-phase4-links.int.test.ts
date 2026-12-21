/**
 * Security plan Task 4.3 (Smart Club links) through the REAL Hono app on an in-process dynalite:
 *
 * - Player registration links: a new link expires 30 days out; an expired one answers 410
 *   `link_expired` on every public route; a legacy link (no `expiresAt`) keeps working and is
 *   counted; regenerating kills the old token; the token works from the POST body.
 * - Public ID upload: the local POST sink stores the file, the submit HEADs it and records the
 *   STORED size (not the one the form claimed), and a missing, oversized or retyped object is
 *   refused (and an oversized one deleted).
 */
import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { putRegLink } from './reg-link-helper.js';
import type { Server } from 'node:http';
import { copyFile, mkdtemp, mkdir, writeFile, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Club, PlayerRegistration } from '../src/types.js';
import { dynaliteEnv, freePort, startDynalite, stopDynalite } from './dynalite-harness.js';
import { acceptAnyUpload } from './upload-head-stub.js';

const DDB_PORT = await freePort();
const TABLE = 'SmartClubSecurityPhase4Test';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const T = 'dolphins';
const devAuth = (sub: string, email: string, memberships: unknown) =>
  Buffer.from(JSON.stringify({ sub, email, memberships })).toString('base64');
const REP = devAuth('sub-rep-p4', 'rep@test', [{ tenantId: T, role: 'rep', clubIds: ['p4-club'] }]);
const REP_POINTER = devAuth('sub-rep-p4p', 'rep-p@test', [
  { tenantId: T, role: 'rep', clubIds: ['p4-pointer'] },
]);

let ddb: Server;
let index: typeof import('../src/index.js');
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');
let metrics: typeof import('../src/metrics.js');
let teamKey = '';
let uploadsDir = '';

const club = (id: string, name: string): Club =>
  ({
    id,
    name,
    district: 'North',
    sub: '',
    chair: `Chair ${id}`,
    exco: { chair: { name: `Chair ${id}` } },
    affiliation: 'complete',
    cqi: 0,
    docs: {},
    players: 0,
    playerCount: 0,
    teams: 1,
    women: 0,
    juniors: 0,
    color: '#123456',
    ground: {},
    leagues: [],
    version: 1,
  }) as Club;

let lines: string[] = [];
const emf = (name: string) =>
  lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => name in r);

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-tenant': T },
  body: JSON.stringify(body),
});

/** A registration body for an adult with a valid RSA ID (dob 1995-01-01). */
const registration = (
  idNumber: string,
  idDocMeta: unknown,
  extra: Record<string, unknown> = {},
) => ({
  firstName: 'Sipho',
  lastName: 'Ndlovu',
  idType: 'sa-id',
  idNumber,
  nationality: 'South African',
  race: 'African',
  gender: 'Male',
  cell: '0821234567',
  team: teamKey,
  district: 'Ethekwini',
  lastClub: '—',
  idDocMeta,
  ...extra,
});

const epoch = (iso: string) => Math.floor(Date.parse(iso) / 1000);

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  index = await import('../src/index.js');
  app = index.app;
  repo = await import('../src/repo.js');
  metrics = await import('../src/metrics.js');
  const seed = await import('../src/seed-core.js');
  await seed.seedTenantConfig(T);
  teamKey = ((await repo.getTenantConfig(T))?.leagues ?? [])[0]?.key ?? '';
  for (const id of ['p4-club', 'p4-legacy', 'p4-expired', 'p4-upload', 'p4-pointer', 'p4-cutoff'])
    await repo.createClub(T, club(id, `Club ${id}`));
  uploadsDir = await mkdtemp(path.join(tmpdir(), 'p4-uploads-'));
});

after(async () => {
  metrics.setMetricSinkForTests(null);
  index.setUploadHeadForTests(null);
  await rm(uploadsDir, { recursive: true, force: true });
  return stopDynalite(ddb);
});

beforeEach(() => {
  lines = [];
  metrics.setMetricSinkForTests((l) => lines.push(l));
  index.setUploadHeadForTests(acceptAnyUpload);
});

describe('player registration link expiry', () => {
  test('a new link expires 30 days out and regenerating kills the previous token', async () => {
    const mint = async () => {
      const res = await app.request('/clubs/p4-club/reg-link', {
        method: 'POST',
        headers: { 'x-tenant': T, 'x-dev-auth': REP, 'content-type': 'application/json' },
      });
      assert.equal(res.status, 200);
      return ((await res.json()) as { playerRegLink: NonNullable<Club['playerRegLink']> })
        .playerRegLink;
    };
    const first = await mint();
    assert.ok(first.expiresAt, 'the pointer carries the expiry');
    const days = (Date.parse(first.expiresAt!) - Date.parse(first.createdAt)) / 86_400_000;
    assert.equal(days, 30);
    const stored = await repo.getToken(first.token);
    assert.equal(stored?.expiresAt, epoch(first.expiresAt!), 'the TOKEN# item carries it too');
    assert.equal((await app.request(`/register/p4-club?t=${first.token}`)).status, 200);

    const second = await mint();
    assert.notEqual(second.token, first.token);
    assert.equal((await app.request(`/register/p4-club?t=${first.token}`)).status, 404);
    assert.equal((await app.request(`/register/p4-club?t=${second.token}`)).status, 200);
  });

  test('an expired link answers 410 link_expired on the page, the upload and the submit', async () => {
    await putRegLink(
      repo,
      'p4-expired-tok',
      T,
      'p4-expired',
      '2026-01-01T00:00:00.000Z',
      Math.floor(Date.now() / 1000) - 60,
    );
    const page = await app.request('/register/p4-expired?t=p4-expired-tok');
    assert.equal(page.status, 410);
    assert.equal(((await page.json()) as { code?: string }).code, 'link_expired');
    const up = await app.request(
      '/register/p4-expired/id-doc/upload-url',
      json({ token: 'p4-expired-tok', contentType: 'image/png' }),
    );
    assert.equal(up.status, 410);
    const submit = await app.request(
      '/register/p4-expired',
      json({ token: 'p4-expired-tok', ...registration('9501015009085', { objectKey: 'x' }) }),
    );
    assert.equal(submit.status, 410);
    assert.ok(emf('RegLinkExpired').length >= 3, 'each refusal is counted');
  });

  test('a link that has not reached its expiry still works', async () => {
    await putRegLink(
      repo,
      'p4-live-tok',
      T,
      'p4-expired',
      '2026-01-01T00:00:00.000Z',
      Math.floor(Date.now() / 1000) + 3600,
    );
    assert.equal((await app.request('/register/p4-expired?t=p4-live-tok')).status, 200);
    assert.equal(emf('RegLinkWithoutExpiry').length, 0);
  });

  test('a legacy link (no expiresAt) keeps working and is counted', async () => {
    // Minted long before link expiry existed: it must not start failing on deploy day.
    await putRegLink(repo, 'p4-legacy-tok', T, 'p4-legacy', '2025-01-01T00:00:00.000Z');
    const res = await app.request('/register/p4-legacy?t=p4-legacy-tok');
    assert.equal(res.status, 200);
    assert.equal(emf('RegLinkWithoutExpiry').length, 1);
  });

  test('the submit takes the token from the body', async () => {
    await putRegLink(repo, 'p4-body-tok', T, 'p4-legacy', '2025-01-01T00:00:00.000Z');
    const res = await app.request(
      '/register/p4-legacy',
      json({
        token: 'p4-body-tok',
        ...registration('9501015009085', {
          objectKey: `staging/${T}/p4-legacy/reg-00000000-0000-4000-8000-000000000001-id.png`,
          size: 100,
          contentType: 'image/png',
        }),
      }),
    );
    assert.equal(res.status, 201, await res.text());
    const missing = await app.request('/register/p4-legacy', json(registration('1', {})));
    assert.equal(missing.status, 400, 'no token anywhere is a 400');
  });
});

describe("a registration token works only while it is the club's current link", () => {
  const mint = () =>
    app.request('/clubs/p4-pointer/reg-link', {
      method: 'POST',
      headers: { 'x-tenant': T, 'x-dev-auth': REP_POINTER, 'content-type': 'application/json' },
    });
  const routes = (token: string) => ({
    page: () => app.request(`/register/p4-pointer?t=${token}`),
    upload: () =>
      app.request(
        '/register/p4-pointer/id-doc/upload-url',
        json({ token, contentType: 'image/png' }),
      ),
    submit: () =>
      app.request(
        '/register/p4-pointer',
        json({
          token,
          ...registration('9101015009086', {
            objectKey: `staging/${T}/p4-pointer/reg-00000000-0000-4000-8000-0000000000dd-id.png`,
            size: 100,
            contentType: 'image/png',
          }),
        }),
      ),
  });

  test('a token row the club pointer does not name is refused on every route', async () => {
    // A stray token: an old token whose delete failed, or a mint whose pointer write threw.
    await repo.putToken('p4-stray-tok', T, 'p4-pointer', new Date().toISOString());
    const r = routes('p4-stray-tok');
    assert.equal((await r.page()).status, 404);
    assert.equal((await r.upload()).status, 404);
    assert.equal((await r.submit()).status, 404);
  });

  test('two racing renewals leave exactly one working link: the one the pointer names', async () => {
    const results = await Promise.all([mint(), mint()]);
    const tokens: string[] = [];
    for (const res of results)
      if (res.status === 200)
        tokens.push(
          ((await res.json()) as { playerRegLink: { token: string } }).playerRegLink.token,
        );
    assert.ok(tokens.length >= 1);
    const current = (await repo.getClub(T, 'p4-pointer'))?.playerRegLink?.token;
    assert.ok(current && tokens.includes(current));
    for (const tok of tokens)
      assert.equal(
        (await routes(tok).page()).status,
        tok === current ? 200 : 404,
        tok === current ? 'the pointer token works' : 'the losing token is dead',
      );
  });
});

describe('public ID upload: presigned POST and HEAD verification', () => {
  /** Run `fn` with the dev:local upload sink pointed at a fresh temp dir and the REAL HEAD. */
  async function inLocalUploads<R>(fn: () => Promise<R>): Promise<R> {
    const prev = process.env.LOCAL_UPLOADS_DIR;
    process.env.LOCAL_UPLOADS_DIR = uploadsDir;
    index.setUploadHeadForTests(null);
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete process.env.LOCAL_UPLOADS_DIR;
      else process.env.LOCAL_UPLOADS_DIR = prev;
    }
  }
  const onDisk = (objectKey: string) => path.join(uploadsDir, objectKey.slice('local/'.length));
  const exists = (p: string) =>
    access(p).then(
      () => true,
      () => false,
    );

  before(() => putRegLink(repo, 'p4-upload-tok', T, 'p4-upload', '2025-01-01T00:00:00.000Z'));

  test('the stored size is what S3 holds, not what the form claimed', () =>
    inLocalUploads(async () => {
      const up = await app.request(
        'http://localhost/register/p4-upload/id-doc/upload-url',
        json({ token: 'p4-upload-tok', contentType: 'image/png' }),
      );
      assert.equal(up.status, 200);
      const grant = (await up.json()) as {
        objectKey: string;
        post: { url: string; fields: Record<string, string> };
      };
      // Submit the multipart form exactly as the SPA does: fields first, the file last.
      const form = new FormData();
      for (const [k, v] of Object.entries(grant.post.fields)) form.append(k, v);
      form.append('file', new Blob([new Uint8Array(1234)], { type: 'image/png' }), 'id.png');
      const stored = await app.request(grant.post.url, { method: 'POST', body: form });
      assert.equal(stored.status, 204);

      const res = await app.request(
        '/register/p4-upload',
        json({
          token: 'p4-upload-tok',
          ...registration('8001015009087', {
            objectKey: grant.objectKey,
            size: 1,
            contentType: 'image/png',
          }),
        }),
      );
      assert.equal(res.status, 201, await res.text());
      const rows = (await repo.listPlayers(T, 'p4-upload')) as PlayerRegistration[];
      const row = rows.find((p) => p.idNumber === '8001015009087');
      assert.equal(row?.idDocMeta?.size, 1234, 'the HEAD size, not the claimed 1 byte');
      assert.equal(row?.idDocMeta?.contentType, 'image/png');
      // The grant wrote under staging/; the submit copied it to the final key and removed it.
      assert.match(grant.objectKey, new RegExp(`^local/staging/${T}/p4-upload/reg-`));
      const finalKey = row?.idDocMeta?.objectKey ?? '';
      assert.match(finalKey, new RegExp(`^local/${T}/p4-upload/reg-[0-9a-f-]{36}-id\\.png$`));
      assert.equal(await exists(onDisk(finalKey)), true, 'the final copy exists');
      assert.equal(await exists(onDisk(grant.objectKey)), false, 'the staged object is gone');
    }));

  test('a refused registration leaves no promoted copy behind', () =>
    inLocalUploads(async () => {
      const staged = `local/staging/${T}/p4-upload/reg-00000000-0000-4000-8000-0000000000f1-id.png`;
      await mkdir(path.dirname(onDisk(staged)), { recursive: true });
      await writeFile(onDisk(staged), Buffer.alloc(200));
      const body = (idNumber: string, objectKey: string) =>
        json({
          token: 'p4-upload-tok',
          ...registration(idNumber, { objectKey, size: 200, contentType: 'image/png' }),
        });
      // First registration of this ID number lands.
      assert.equal(
        (await app.request('/register/p4-upload', body('8501015009084', staged))).status,
        201,
      );
      // The same person again: 409, and the second upload's promoted copy is discarded.
      const staged2 = staged.replace('0000000000f1', '0000000000f2');
      await writeFile(onDisk(staged2), Buffer.alloc(200));
      const promoted: string[] = [];
      index.setUploadPromoteForTests(async (from, to) => {
        await copyFile(onDisk(from), onDisk(to));
        promoted.push(to);
      });
      try {
        const dup = await app.request('/register/p4-upload', body('8501015009084', staged2));
        assert.equal(dup.status, 409);
      } finally {
        index.setUploadPromoteForTests(null);
      }
      assert.equal(promoted.length, 1);
      assert.equal(await exists(onDisk(promoted[0])), false, 'the refused copy is gone');
    }));

  test("a double submit of one upload never deletes the registered player's document", () =>
    inLocalUploads(async () => {
      const staged = `local/staging/${T}/p4-upload/reg-00000000-0000-4000-8000-0000000000f4-id.png`;
      await mkdir(path.dirname(onDisk(staged)), { recursive: true });
      await writeFile(onDisk(staged), Buffer.alloc(200, 7));
      // Both submits HEAD and copy the staged object before either deletes it: hold it in place.
      index.setUploadPromoteForTests((from, to) => copyFile(onDisk(from), onDisk(to)));
      const submit = () =>
        app.request(
          '/register/p4-upload',
          json({
            token: 'p4-upload-tok',
            ...registration('9001015009086', {
              objectKey: staged,
              size: 200,
              contentType: 'image/png',
            }),
          }),
        );
      try {
        assert.equal((await submit()).status, 201);
        assert.equal((await submit()).status, 409);
      } finally {
        index.setUploadPromoteForTests(null);
      }
      const rows = (await repo.listPlayers(T, 'p4-upload')) as PlayerRegistration[];
      const key = rows.find((p) => p.idNumber === '9001015009086')?.idDocMeta?.objectKey;
      assert.ok(key);
      assert.equal(await exists(onDisk(key)), true, 'the document the row names still exists');
    }));

  test('a staged object rewritten after the HEAD fails the copy and records nothing', async () => {
    index.setUploadPromoteForTests(async () => {
      const err = new Error('At least one of the pre-conditions you specified did not hold');
      err.name = 'PreconditionFailed';
      throw err;
    });
    try {
      const res = await app.request(
        '/register/p4-upload',
        json({
          token: 'p4-upload-tok',
          ...registration('3001015009083', {
            objectKey: `staging/${T}/p4-upload/reg-00000000-0000-4000-8000-0000000000f3-id.png`,
            size: 100,
            contentType: 'image/png',
          }),
        }),
      );
      assert.equal(res.status, 400);
      assert.match(((await res.json()) as { error: string }).error, /attach it again/);
      const rows = (await repo.listPlayers(T, 'p4-upload')) as PlayerRegistration[];
      assert.ok(!rows.some((p) => p.idNumber === '3001015009083'));
    } finally {
      index.setUploadPromoteForTests(null);
    }
  });

  test('an oversized object is refused and deleted', () =>
    inLocalUploads(async () => {
      const objectKey = `local/staging/${T}/p4-upload/reg-00000000-0000-4000-8000-0000000000aa-id.pdf`;
      await mkdir(path.dirname(onDisk(objectKey)), { recursive: true });
      await writeFile(onDisk(objectKey), Buffer.alloc(5 * 1024 * 1024 + 1));
      const res = await app.request(
        '/register/p4-upload',
        json({
          token: 'p4-upload-tok',
          // The form claims a small file; S3 (here the sink) holds a 5 MB + 1 byte one.
          ...registration('7001015009088', {
            objectKey,
            size: 100,
            contentType: 'application/pdf',
          }),
        }),
      );
      assert.equal(res.status, 400);
      assert.match(((await res.json()) as { error: string }).error, /under 5 MB/);
      assert.equal(await exists(onDisk(objectKey)), false, 'the oversized object is gone');
    }));

  test('an upload that never arrived is refused', () =>
    inLocalUploads(async () => {
      const objectKey = `local/staging/${T}/p4-upload/reg-00000000-0000-4000-8000-0000000000bb-id.png`;
      const res = await app.request(
        '/register/p4-upload',
        json({
          token: 'p4-upload-tok',
          ...registration('6001015009089', { objectKey, size: 100, contentType: 'image/png' }),
        }),
      );
      assert.equal(res.status, 400);
      assert.match(((await res.json()) as { error: string }).error, /upload not found/);
    }));

  test('the submit accepts only a key the registration presign minted', async () => {
    let heads = 0;
    index.setUploadHeadForTests(async (key) => {
      heads++;
      return acceptAnyUpload(key);
    });
    // Under the club prefix, but minted by another route (a doc-request PUT has no size bound),
    // nested below the prefix, under another club, or the FINAL key shape (outside staging/,
    // which a browser grant never writes): all refused before any HEAD.
    for (const objectKey of [
      `${T}/p4-upload/player-id-00000000-0000-4000-8000-0000000000ee`,
      `${T}/p4-upload/nested/reg-00000000-0000-4000-8000-0000000000ee-id.png`,
      `${T}/p4-upload/compliance.pdf`,
      `${T}/p4-upload/reg-00000000-0000-4000-8000-0000000000ee-id.png`,
      `staging/${T}/p4-club/reg-00000000-0000-4000-8000-0000000000ee-id.png`,
      `staging/other/p4-upload/reg-00000000-0000-4000-8000-0000000000ee-id.png`,
    ]) {
      const res = await app.request(
        '/register/p4-upload',
        json({
          token: 'p4-upload-tok',
          ...registration('4001015009081', { objectKey, size: 100, contentType: 'image/png' }),
        }),
      );
      assert.equal(res.status, 400, objectKey);
      assert.match(((await res.json()) as { error: string }).error, /upload not found/);
    }
    assert.equal(heads, 0, 'no foreign key is ever HEADed or recorded');
  });

  test('an object stored with another type is refused', async () => {
    index.setUploadHeadForTests(async () => ({ size: 100, contentType: 'text/html' }));
    const res = await app.request(
      '/register/p4-upload',
      json({
        token: 'p4-upload-tok',
        ...registration('5001015009080', {
          objectKey: `staging/${T}/p4-upload/reg-00000000-0000-4000-8000-0000000000cc-id.png`,
          size: 100,
          contentType: 'image/png',
        }),
      }),
    );
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /image\/PDF/);
  });
});

describe('legacy registration links: the stored cutoff (owner decision, Dec 2026)', () => {
  const DAY = 86_400_000;
  const setCutoff = (iso: string | undefined) =>
    repo.putLinkLegacyConfig({
      refuseLegacyAfter: {},
      refuseUnexpiringAfter: iso ? { registration: iso } : {},
      updatedAt: new Date().toISOString(),
    });
  before(() => putRegLink(repo, 'p4-cutoff-tok', T, 'p4-cutoff', '2025-01-01T00:00:00.000Z'));
  after(() => setCutoff(undefined));

  test('before the cutoff a legacy link works on every route', async () => {
    await setCutoff(new Date(Date.now() + 30 * DAY).toISOString());
    assert.equal((await app.request('/register/p4-cutoff?t=p4-cutoff-tok')).status, 200);
    assert.equal(emf('RegLinkWithoutExpiry').length, 1);
    assert.equal(emf('RegLinkRetired').length, 0);
  });

  test('after it the page, the upload and the submit answer 410 link_expired, retired', async () => {
    await setCutoff(new Date(Date.now() - 1000).toISOString());
    const page = await app.request('/register/p4-cutoff?t=p4-cutoff-tok');
    assert.equal(page.status, 410);
    const body = (await page.json()) as { code?: string; reason?: string; error: string };
    assert.equal(body.code, 'link_expired');
    assert.equal(body.reason, 'retired');
    assert.match(body.error, /retired: ask your club/);
    const up = await app.request(
      '/register/p4-cutoff/id-doc/upload-url',
      json({ token: 'p4-cutoff-tok', contentType: 'image/png' }),
    );
    assert.equal(up.status, 410);
    const submit = await app.request(
      '/register/p4-cutoff',
      json({ token: 'p4-cutoff-tok', ...registration('9501015009085', { objectKey: 'x' }) }),
    );
    assert.equal(submit.status, 410);
    assert.equal(emf('RegLinkRetired').length, 3, 'each refusal is counted');
  });

  test('an expiring link ignores the cutoff', async () => {
    await setCutoff(new Date(Date.now() - 1000).toISOString());
    await putRegLink(
      repo,
      'p4-cutoff-new',
      T,
      'p4-cutoff',
      new Date().toISOString(),
      Math.floor(Date.now() / 1000) + 3600,
    );
    assert.equal((await app.request('/register/p4-cutoff?t=p4-cutoff-new')).status, 200);
  });
});
