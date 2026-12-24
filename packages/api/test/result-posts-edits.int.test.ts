/**
 * Shared slide edits (`PUT /admin/result-posts/edits`, `edits` on `GET /admin/result-posts`)
 * through the REAL Hono app on an in-process dynalite:
 *
 *  - one admin's headline / highlight / hidden edit is what every admin of the tenant sees;
 *  - null (or empty text) and `hidden: false` go back to automatic; a slide with no edit left
 *    is dropped; orphaned slide ids are kept as they are;
 *  - validation: slide id shape, unknown fields, text limits, control characters, 400 slides;
 *  - a write with a stale `rev` is refused 409 with the current edits; without `rev` it merges;
 *  - audited `result-posts.edit`; erased with the tenant and the cohort;
 *  - every error body is `{ error, code }` in plain words (feature off, not an admin, bad JSON).
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AuditEntry, TenantConfig } from '../src/types.js';
import {
  dynaliteEnv,
  freePort,
  startDynalite,
  stopDynalite,
  withLocalUploads,
} from './dynalite-harness.js';

const DDB_PORT = await freePort(); // OS-assigned: unique across suites running in parallel
const TABLE = 'SmartClubResultPostsEditsTest';
const TENANT = 'dolphins';
dynaliteEnv(DDB_PORT, TABLE);
process.env.NOTIFY_DRY_RUN = '1';

const FROM = '2026-10-17';
const TO = '2026-10-18';
const SLIDE = 'results:premier:group-1:1';

const devAuth = (sub: string, role: 'admin' | 'rep' = 'admin', tenant = TENANT) =>
  Buffer.from(
    JSON.stringify({
      sub,
      email: `${sub}@example.com`,
      memberships: [{ tenantId: tenant, role, clubIds: role === 'rep' ? ['c1'] : [] }],
    }),
  ).toString('base64');

let ddb: Server;
let app: (typeof import('../src/index.js'))['app'];
let repo: typeof import('../src/repo.js');

const call = (method: string, path: string, auth: string, body?: unknown, tenant = TENANT) =>
  app.request(path, {
    method,
    headers: { 'x-tenant': tenant, 'x-dev-auth': auth, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });

async function json<T>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  const text = await r.text();
  assert.equal(r.status, status, text);
  return JSON.parse(text) as T;
}

type EditsView = {
  overrides: Record<string, { hidden?: boolean; title?: string; highlight?: string }>;
  updatedAt: string;
  updatedBy: { name?: string; email?: string; sub?: string };
  rev: number;
};
type ErrorBody = { error: string; code: string; edits?: EditsView | null };

const config = (tenant: string, resultPosts = true): TenantConfig =>
  ({
    tenant,
    branding: { name: 'KZN Coastal', title: 'KZN Coastal', logoUrl: '', colors: {}, copy: {} },
    submissionDeadline: '2026-12-01',
    knownClubs: [],
    features: { medicoachSync: true, resultPosts },
    resultPosts: { template: 'dolphins-pipeline' },
    leagues: [{ key: 'premier', label: 'Premier League', district: 'D' }],
  }) as unknown as TenantConfig;

const put = (auth: string, body: unknown, status = 200) =>
  json<EditsView>(call('PUT', '/admin/result-posts/edits', auth, body), status);

before(async () => {
  ddb = await startDynalite(DDB_PORT, TABLE);
  repo = await import('../src/repo.js');
  ({ app } = await import('../src/index.js'));
  await repo.putTenantConfig(config(TENANT));
  await repo.putUser({
    sub: 'sipho',
    email: 'sipho@example.com',
    name: 'Alex Example',
    memberships: [{ tenantId: TENANT, role: 'admin', clubIds: [] }],
    onboardingSeen: {},
  });
});

after(async () => {
  await stopDynalite(ddb);
});

describe('shared slide edits', () => {
  test('an edit is stored once and every admin sees it on the GET', async () => {
    const edits = await put(devAuth('sipho'), {
      from: FROM,
      slideId: SLIDE,
      patch: { title: '  Premier: Delta stay top  ', highlight: 'Delta win by 9 wickets' },
    });
    assert.deepEqual(edits.overrides, {
      [SLIDE]: { title: 'Premier: Delta stay top', highlight: 'Delta win by 9 wickets' },
    });
    assert.equal(edits.rev, 1);
    assert.deepEqual(edits.updatedBy, { name: 'Alex Example', email: 'sipho@example.com' });

    // Another admin, another tab: the same edits come back with the posts.
    const page = await json<{ edits: EditsView | null; slides: unknown[] }>(
      call('GET', `/admin/result-posts?from=${FROM}&to=${TO}`, devAuth('thandi')),
    );
    assert.deepEqual(page.edits, edits);
    assert.ok(Array.isArray(page.slides));

    // A weekend nobody edited: null.
    const other = await json<{ edits: EditsView | null }>(
      call('GET', '/admin/result-posts?from=2026-10-24&to=2026-10-25', devAuth('thandi')),
    );
    assert.equal(other.edits, null);
  });

  test('null, empty text and hidden:false go back to automatic; an empty slide is dropped', async () => {
    const from = '2026-11-07';
    const a = devAuth('thandi');
    await put(a, { from, slideId: SLIDE, patch: { hidden: true, title: 'X' } });
    let e = await put(a, { from, slideId: SLIDE, patch: { title: null } });
    assert.deepEqual(e.overrides[SLIDE], { hidden: true });
    e = await put(a, { from, slideId: 'roundup:all:all:1', patch: { highlight: 'Big win' } });
    e = await put(a, { from, slideId: 'roundup:all:all:1', patch: { highlight: '   ' } });
    assert.equal(e.overrides['roundup:all:all:1'], undefined);
    e = await put(a, { from, slideId: SLIDE, patch: { hidden: false } });
    assert.deepEqual(e.overrides, {});
    assert.equal(e.updatedBy.email, 'thandi@example.com');
    assert.equal(e.updatedBy.name, undefined); // no display name set
  });

  test('a slide the posts no longer have is kept (clients ignore it)', async () => {
    const from = '2026-11-14';
    const a = devAuth('sipho');
    await put(a, { from, slideId: 'results:gone-league:group-9:4', patch: { hidden: true } });
    const e = await put(a, { from, slideId: SLIDE, patch: { title: 'Now' } });
    assert.deepEqual(Object.keys(e.overrides).sort(), ['results:gone-league:group-9:4', SLIDE]);
    const page = await json<{ edits: EditsView }>(
      call('GET', `/admin/result-posts?from=${from}&to=2026-11-15`, a),
    );
    assert.ok(page.edits.overrides['results:gone-league:group-9:4']);
  });

  test('validation: slide id, fields, limits, control characters (400 rp-validation)', async () => {
    const a = devAuth('sipho');
    const bad = async (body: unknown, pattern: RegExp) => {
      const r = await json<ErrorBody>(call('PUT', '/admin/result-posts/edits', a, body), 400);
      assert.equal(r.code, 'rp-validation');
      assert.match(r.error, pattern);
    };
    await bad({ from: FROM, slideId: 'nope', patch: { hidden: true } }, /slide is not recognised/);
    await bad({ from: FROM, slideId: 'results:a b:c:1', patch: { hidden: true } }, /slide/);
    await bad({ from: FROM, slideId: SLIDE, patch: { colour: 'red' } }, /"colour" can't be edited/);
    await bad({ from: FROM, slideId: SLIDE, patch: {} }, /Nothing to change/);
    await bad({ from: FROM, slideId: SLIDE, patch: { hidden: 'yes' } }, /true or false/);
    await bad({ from: FROM, slideId: SLIDE, patch: { title: 7 } }, /headline must be text/);
    await bad({ from: FROM, slideId: SLIDE, patch: { title: 'x'.repeat(81) } }, /at most 80/);
    await bad({ from: FROM, slideId: SLIDE, patch: { highlight: 'x'.repeat(241) } }, /at most 240/);
    await bad({ from: FROM, slideId: SLIDE, patch: { title: 'a\nb' } }, /can't be shown/);
    await bad({ from: 'tomorrow', slideId: SLIDE, patch: { hidden: true } }, /real dates/);
    await bad({ slideId: SLIDE, patch: { hidden: true } }, /first and a last day/);
    await bad({ from: FROM, slideId: SLIDE, patch: { hidden: true }, rev: -1 }, /out of date/);
    const notJson = await json<ErrorBody>(
      call('PUT', '/admin/result-posts/edits', a, '{nope'),
      400,
    );
    assert.equal(notJson.code, 'rp-validation');
    // Exactly at the limits is fine; a highlight may run over two lines.
    const ok = await put(a, {
      from: '2026-11-21',
      slideId: SLIDE,
      patch: { title: 'x'.repeat(80), highlight: `${'y'.repeat(120)}\n${'z'.repeat(119)}` },
    });
    assert.equal(ok.overrides[SLIDE].title?.length, 80);
  });

  test('at most 400 edited slides per weekend', async () => {
    const from = '2026-11-28';
    const overrides = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [`results:premier:g:${i + 1}`, { hidden: true }]),
    );
    await repo.putResultPostsEdits(
      TENANT,
      { from, overrides, updatedAt: '2026-11-28T10:00:00.000Z', updatedBy: { sub: 'sipho' } },
      0,
    );
    const a = devAuth('sipho');
    const r = await json<ErrorBody>(
      call('PUT', '/admin/result-posts/edits', a, {
        from,
        slideId: 'results:premier:g:401',
        patch: { hidden: true },
      }),
      400,
    );
    assert.equal(r.code, 'rp-validation');
    assert.match(r.error, /At most 400 slides/);
    // Changing one of the 400 is still allowed.
    const e = await put(a, { from, slideId: 'results:premier:g:1', patch: { title: 'One' } });
    assert.equal(e.overrides['results:premier:g:1'].title, 'One');
  });

  test('a stale rev is refused 409 with the current edits; no rev merges', async () => {
    const from = '2026-12-05';
    const a = devAuth('sipho');
    const b = devAuth('thandi');
    const first = await put(a, { from, slideId: SLIDE, patch: { title: 'A' }, rev: 0 });
    assert.equal(first.rev, 1);
    // B loaded the page before A's edit (rev 0): refused, and shown A's edit.
    const conflict = await json<ErrorBody>(
      call('PUT', '/admin/result-posts/edits', b, {
        from,
        slideId: 'roundup:all:all:1',
        patch: { hidden: true },
        rev: 0,
      }),
      409,
    );
    assert.equal(conflict.code, 'rp-edit-conflict');
    assert.match(conflict.error, /Someone else changed these slides/);
    assert.deepEqual(conflict.edits?.overrides, { [SLIDE]: { title: 'A' } });
    assert.equal(conflict.edits?.rev, 1);
    // With the current rev it goes through and keeps A's edit.
    const second = await put(b, {
      from,
      slideId: 'roundup:all:all:1',
      patch: { hidden: true },
      rev: 1,
    });
    assert.equal(second.rev, 2);
    assert.deepEqual(second.overrides, {
      [SLIDE]: { title: 'A' },
      'roundup:all:all:1': { hidden: true },
    });
    // Without a rev the patch is merged onto the latest.
    const third = await put(a, { from, slideId: SLIDE, patch: { highlight: 'H' } });
    assert.equal(third.rev, 3);
    assert.deepEqual(third.overrides[SLIDE], { title: 'A', highlight: 'H' });
    // Many concurrent rev-less edits to different slides all land.
    await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        put(a, { from, slideId: `logs:premier:g:${i + 1}`, patch: { hidden: true } }),
      ),
    );
    const final = (await repo.getResultPostsEdits(TENANT, from))!;
    for (let i = 1; i <= 4; i++) assert.ok(final.overrides[`logs:premier:g:${i}`], `slide ${i}`);
  });

  test('audited as result-posts.edit', async () => {
    await put(devAuth('sipho'), { from: '2026-12-12', slideId: SLIDE, patch: { hidden: true } });
    const page = await json<{ items: AuditEntry[] }>(
      call('GET', '/admin/audit?limit=100', devAuth('sipho')),
    );
    const entries = page.items.filter((e) => e.action === 'result-posts.edit');
    assert.ok(entries.length >= 1, JSON.stringify(page.items.map((e) => e.action)));
  });

  test('errors are { error, code } in plain words', async () => {
    const T = 'rp-off';
    await repo.putTenantConfig(config(T, false));
    const off = await json<ErrorBody>(
      call(
        'PUT',
        '/admin/result-posts/edits',
        devAuth('x', 'admin', T),
        {
          from: FROM,
          slideId: SLIDE,
          patch: { hidden: true },
        },
        T,
      ),
      404,
    );
    assert.deepEqual(off, {
      code: 'feature_off',
      error: 'Results posts are not turned on for this union.',
    });
    // A club rep: the admin middleware's 403 gains a code.
    const rep = await json<ErrorBody>(
      call('GET', `/admin/result-posts?from=${FROM}&to=${TO}`, devAuth('rep1', 'rep')),
      403,
    );
    assert.equal(rep.code, 'forbidden');
    assert.ok(rep.error.length > 0);
    // Signed out.
    const anon = await app.request(`/admin/result-posts/alerts`, {
      headers: { 'x-tenant': TENANT },
    });
    const anonBody = (await anon.json()) as ErrorBody;
    assert.equal(anon.status, 401);
    assert.equal(anonBody.code, 'unauthenticated');
    // A bad window on the GET.
    const win = await json<ErrorBody>(
      call('GET', `/admin/result-posts?from=${TO}&to=${FROM}`, devAuth('sipho')),
      400,
    );
    assert.equal(win.code, 'rp-validation');
    assert.equal(win.error, 'The weekend’s first day must not be after its last day.');
  });
});

describe('erasure', () => {
  test('tenant erasure and cohort clear remove the edits with the watches', async () => {
    for (const [T, erase] of [
      ['rp-erase', (t: string) => withLocalUploads(() => repo.eraseTenantData(t))],
      ['rp-clear', (t: string) => repo.clearCohort(t)],
    ] as const) {
      await repo.putTenantConfig(config(T));
      await repo.putResultPostsEdits(
        T,
        {
          from: FROM,
          overrides: { [SLIDE]: { title: 'T' } },
          updatedAt: '2026-10-19T08:00:00.000Z',
          updatedBy: { sub: 'u', email: 'u@example.com' },
        },
        0,
      );
      assert.ok(await repo.getResultPostsEdits(T, FROM));
      await erase(T);
      assert.equal(await repo.getResultPostsEdits(T, FROM), null, T);
    }
  });
});
