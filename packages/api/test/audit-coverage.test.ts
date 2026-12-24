/**
 * Audit route registry coverage: every route registered on the app, GETs included, has a
 * registry decision (audited or an explicit skip), and every registry key still names a route.
 * A GET is skipped only when it returns no personal information (the reviewed list below). Walks
 * `app.routes` — a guarded route appears once per handler (e.g. `requireAdmin` + the handler),
 * and `app.use` registers as method ALL, so both are de-duplicated / ignored.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TABLE_NAME ??= 'AuditCoverageTest';
process.env.LOCAL_AUTH = '1';
process.env.STAGE = 'local';
process.env.AWS_REGION ??= 'localhost';

const { app } = await import('../src/index.js');
const { AUDIT_ENTITY_TYPES, AUDIT_ROUTES, MUTATING_METHODS, auditPathParams, isSkipped } =
  await import('../src/audit-routes.js');

const routeKeys = new Set(
  app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`),
);

/** The GETs that return personal information: each must write a read entry. */
const PII_GET_READS = [
  'GET /clubs',
  'GET /clubs/:id',
  'GET /clubs/:id/players',
  // One player's full record (ID number, dob, contacts, guardian) and the admin player export.
  'GET /clubs/:id/players/:nk',
  'GET /admin/clubs/:id/players/export',
  'GET /clubs/:id/clearances',
  'GET /clubs/:id/veterans-candidates',
  'GET /clubs/:id/veterans-requests',
  'GET /clubs/:id/veterans-affiliates',
  'GET /clubs/:id/postponements',
  'GET /clubs/:id/teams/:teamId/captain-candidates',
  'GET /clubs/:id/teams/:teamId/captain',
  'GET /admin/clearances',
  'GET /admin/registration-reviews',
  'GET /admin/users',
  'GET /admin/doc-requests',
  'GET /admin/veterans-requests',
  'GET /admin/club-signups',
  'GET /admin/postponements',
  'GET /admin/result-posts',
  'GET /admin/result-posts/alerts',
  'GET /admin/squad-requests',
  'GET /integrations/medicoach/player-reviews',
  'GET /integrations/medicoach/player-opt-outs',
  'GET /integrations/medicoach/players/alias-refused',
  'GET /integrations/medicoach/live',
  'GET /verify/:serial',
  'GET /series',
  'GET /series/:id/officials/notify-status',
  'GET /season-runs',
  'GET /season-runs/:id',
  'GET /series/:id/fixtures/:fixtureId/result',
  'GET /series/:id/fixtures/:fixtureId/result/correction',
  'GET /scorers',
  'GET /scorers/:id/erase-preview',
  'GET /umpires',
  'GET /umpires/:id/erase-preview',
  'GET /club/captains-reports',
  'GET /club/captains-reports/:id',
  'GET /club/captains-reports/:id/forward-candidates',
  'GET /captains-reports',
  'GET /captains-report-link/:token',
  'GET /captains-report-link/:token/forward-candidates',
  'GET /squad-link/:token',
  'GET /squad-link/:token/forward-candidates',
  'GET /doc-request-link/:token',
  'GET /platform/tenants/:slug',
  'GET /platform/tenants/:slug/overview',
  'GET /platform/tenants/:slug/reps',
  'GET /platform/tenants/:slug/scouting/files',
  'GET /platform/tenants/:slug/scouting/lists',
  'GET /platform/tenants/:slug/scouting/source',
  'GET /platform/captains-report-scorecards',
] as const;

/**
 * The GETs deliberately NOT audited, each because it returns no personal information (or only
 * the caller's own profile), plus the audit trail's own reads (see below). Adding one here is a
 * reviewed decision: check the response first.
 */
const SKIPPED_GETS = [
  'GET /local-uploads/local/*',
  'GET /tenant',
  'GET /verify-keys',
  'GET /register/:clubId',
  'GET /official-signup',
  'GET /club-signup',
  'GET /me',
  'GET /clubs/directory',
  'GET /integrations/medicoach/status',
  'GET /integrations/medicoach/conflicts',
  'GET /competitions/:id/standings',
  'GET /captains-reports/contact-gaps',
  'GET /venues',
  'GET /tenant/config',
  'GET /platform/tenants',
  'GET /platform/tenants/:slug/medicoach/connection',
  'GET /platform/medicoach/overview',
  'GET /platform/tenants/:slug/scouting/settings',
  'GET /admin/insights/demographics',
  // Presence and creation time only: the live token comes from the audited `/copy` POSTs.
  'GET /admin/club-signup-link',
  'GET /admin/official-signup-link/:role',
] as const;

/** The audit trail's own reads: each an `audit.read` entry with counts only, never a target. */
const AUDIT_TRAIL_READS = [
  'GET /admin/audit',
  'GET /admin/audit/entity/:type/:id',
  'GET /admin/audit/entry/:at/:id',
  'GET /platform/tenants/:slug/audit',
  'GET /platform/tenants/:slug/audit/entity/:type/:id',
  'GET /platform/tenants/:slug/audit/entry/:at/:id',
  'GET /platform/audit',
  'GET /platform/audit/entry/:at/:id',
] as const;

test('the audit trail reads are count-only audit.read entries with no target', () => {
  for (const k of AUDIT_TRAIL_READS) {
    const s = AUDIT_ROUTES[k];
    assert.ok(s && !isSkipped(s), `${k}: audited`);
    assert.equal(s.action, 'audit.read', k);
    assert.equal(s.read, true, k);
    assert.equal(s.entity, undefined, `${k}: no target (the entity :id is caller input)`);
    assert.equal(s.club, undefined, k);
    if (k.startsWith('GET /platform/')) assert.equal(s.visibility, 'operator', k);
  }
});

test('every mutating route has a registry decision', () => {
  const missing = [...routeKeys].filter(
    (k) => MUTATING_METHODS.has(k.split(' ')[0]) && !(k in AUDIT_ROUTES),
  );
  assert.deepEqual(missing, [], `add these to src/audit-routes.ts: ${missing.join(', ')}`);
});

test('every registry key matches a registered route', () => {
  const stale = Object.keys(AUDIT_ROUTES).filter((k) => !routeKeys.has(k));
  assert.deepEqual(stale, [], `stale registry keys: ${stale.join(', ')}`);
});

test('every GET route has a registry decision', () => {
  const missing = [...routeKeys].filter((k) => k.startsWith('GET ') && !(k in AUDIT_ROUTES));
  assert.deepEqual(missing, [], `add these to src/audit-routes.ts: ${missing.join(', ')}`);
});

test('the skipped GETs are exactly the reviewed no-personal-data list', () => {
  const skipped = Object.entries(AUDIT_ROUTES)
    .filter(([k, s]) => k.startsWith('GET ') && isSkipped(s))
    .map(([k]) => k)
    .sort();
  assert.deepEqual(skipped, [...SKIPPED_GETS].sort());
});

test('no audited read takes its target from a param that can hold a natural key', () => {
  for (const [k, spec] of Object.entries(AUDIT_ROUTES)) {
    if (isSkipped(spec) || !spec.read || !spec.entity?.param) continue;
    // The audit entity routes' :id is the audited record's id: a player's natural key.
    assert.ok(!k.includes('/audit/entity/'), `${k}: the entity id is caller input`);
  }
});

test('specs are well-formed: dotted actions, known entity types, params on the pattern', () => {
  const types = new Set<string>(AUDIT_ENTITY_TYPES);
  for (const [k, spec] of Object.entries(AUDIT_ROUTES)) {
    if (isSkipped(spec)) {
      assert.ok(spec.skip.trim().length > 0, `${k}: skip needs a reason`);
      continue;
    }
    assert.match(spec.action, /^[a-z][a-z-]*(\.[a-z][a-z-]*)+$/, `${k}: action "${spec.action}"`);
    const pattern = k.slice(k.indexOf(' ') + 1);
    const params = new Set(
      pattern
        .split('/')
        .filter((s) => s.startsWith(':'))
        .map((s) => s.slice(1)),
    );
    if (spec.entity) {
      assert.ok(types.has(spec.entity.type), `${k}: unknown entity type ${spec.entity.type}`);
      for (const p of [spec.entity.param ?? []].flat())
        if (p !== '@tenant') assert.ok(params.has(p), `${k}: entity param :${p} not in pattern`);
      for (const p of [spec.entity.param ?? []].flat())
        assert.ok(!spec.redactParams?.includes(p), `${k}: entity uses redacted param :${p}`);
    }
    if (spec.club) assert.ok(params.has(spec.club), `${k}: club param :${spec.club}`);
    if (params.has('token'))
      assert.ok(spec.redactParams?.includes('token'), `${k}: a :token param must be redacted`);
    if (pattern.startsWith('/platform/')) {
      assert.equal(spec.visibility, 'operator', `${k}: platform routes are operator-only`);
      if (params.has('slug')) assert.equal(spec.tenant, 'param:slug', `${k}: tenant from :slug`);
    }
  }
});

test('the decisions the plan names explicitly', () => {
  const skip = (k: string) => {
    const s = AUDIT_ROUTES[k];
    assert.ok(s && isSkipped(s), `${k} should be skipped`);
  };
  skip('POST /integrations/whatsapp/status');
  skip('PATCH /me');
  skip('POST /admin/export-log');
  skip('PUT /local-uploads/local/*');
  for (const k of Object.keys(AUDIT_ROUTES))
    if (
      /(upload-url|presign|\/parse|preview|clash-check|clash-hints)$/.test(k) &&
      // The chair roster parse writes nothing but is a bulk ID lookup: an audited read. An
      // official's erase preview (a GET) names the person: an audited read too.
      k !== 'POST /clubs/:id/roster/parse' &&
      !k.startsWith('GET ')
    )
      skip(k);

  const bulk = (k: string) => {
    const s = AUDIT_ROUTES[k];
    assert.ok(s && !isSkipped(s) && s.bulk, `${k} should be bulk`);
  };
  for (const k of [
    'DELETE /clubs/:id',
    'DELETE /admin/players/:nk',
    'DELETE /umpires/:id',
    'DELETE /scorers/:id',
    'POST /umpires/:id/merge',
    'POST /scorers/:id/merge',
    'POST /clubs/:id/roster/commit',
    'POST /clubs/:id/players/batch',
    'POST /umpires/appointments/confirm',
    'POST /platform/tenants/:slug/fixture-amendments/confirm',
    'POST /platform/tenants/:slug/doc-intake/commit',
    'POST /platform/tenants/:slug/roster-intake/commit',
    'POST /platform/tenants/:slug/structure-intake/commit',
    'POST /season-runs/:id/rebase',
    'POST /competitions/:id/regenerate',
    'POST /platform/tenants/:slug/medicoach/reconcile',
  ])
    bulk(k);

  const erase = AUDIT_ROUTES['DELETE /admin/players/:nk'];
  assert.ok(!isSkipped(erase) && erase.redactParams?.includes('nk'));
  for (const k of [
    'GET /captains-reports/:id/link',
    'GET /admin/squad-requests/:id/link',
    // The only routes that return the live signup token.
    'POST /admin/club-signup-link/copy',
    'POST /admin/official-signup-link/:role/copy',
  ]) {
    const s = AUDIT_ROUTES[k];
    assert.ok(s && !isSkipped(s) && s.action === 'link.copy', k);
  }
});

test('reads of personal information are audited as reads (ADR 0023, read audit)', () => {
  const reads = Object.entries(AUDIT_ROUTES).filter(([, s]) => !isSkipped(s) && s.read);
  // Every document view-URL route is a read: a new one cannot ship as a silent skip.
  const viewUrls = [...routeKeys].filter((k) => k.endsWith('/view-url'));
  assert.ok(viewUrls.length >= 5, 'the view-url routes are registered on the app');
  for (const k of viewUrls) {
    const s = AUDIT_ROUTES[k];
    assert.ok(s && !isSkipped(s) && s.read, `${k} must be an audited read`);
  }
  // The personal-data reads (review of #40, item 3), plus the chair roster parse: a bulk ID
  // lookup that writes nothing but names the club each ID number is registered at.
  for (const k of [...PII_GET_READS, 'POST /clubs/:id/roster/parse']) {
    const s = AUDIT_ROUTES[k];
    assert.ok(s && !isSkipped(s) && s.read, `${k} must be an audited read`);
  }
  // A read is never bulk and never erases.
  for (const [k, s] of reads) {
    assert.ok(!isSkipped(s) && !s.bulk && !s.erases, `${k}: a read is neither bulk nor erasing`);
    assert.match(s.action, /\.(read|view)$/, `${k}: a read action ends in .read or .view`);
  }
  // The audited GETs are exactly the listed ones: adding or dropping one is a reviewed change.
  assert.deepEqual(
    reads
      .map(([k]) => k)
      .filter((k) => k.startsWith('GET '))
      .sort(),
    [...PII_GET_READS, ...AUDIT_TRAIL_READS].sort(),
  );
});

test('auditPathParams reads params off the pattern', () => {
  assert.deepEqual(auditPathParams('/clubs/:id/players/:nk', '/clubs/c1/players/abc'), {
    id: 'c1',
    nk: 'abc',
  });
  assert.deepEqual(auditPathParams('/series/:id', '/series/s%231'), { id: 's#1' });
  assert.deepEqual(auditPathParams('/local-uploads/local/*', '/local-uploads/local/a/b'), {});
});
