/**
 * Platform audit trail — the route registry (plan: audit-trail Phase 1, ADR 0023).
 *
 * One key per route registered in `index.ts`, `'METHOD /pattern'` exactly as Hono stores it.
 * Every mutating route (POST / PUT / PATCH / DELETE) MUST appear, either audited or with an
 * explicit `skip` reason. Every GET appears too: audited when it returns personal information
 * (a `read`), or skipped with the reason it returns none.
 * `test/audit-coverage.test.ts` walks `app.routes` and fails on a missing or stale key, so a
 * new route cannot ship unaudited.
 *
 * The middleware (`audit-middleware.ts`) uses a spec to name the action, derive a default
 * target from path params, pick the tenant and visibility, and decide whether to write a
 * "started" headline before the handler (`bulk`). Path params are only ever used as record
 * ids; raw paths, query strings and `redactParams` are never stored.
 */

/** Record types an entry may name (entity pointers, cohort clear and erasure match on these). */
export const AUDIT_ENTITY_TYPES = [
  'club',
  'player',
  'clearance',
  'registration-review',
  'club-invite',
  'veterans-affiliation',
  'veterans-request',
  'postponement',
  'series',
  'fixture',
  'season-run',
  'fixture-result',
  'scorecard',
  'fixture-officials',
  'captains-report',
  'squad-request',
  'doc-request',
  'umpire',
  'scorer',
  'user',
  'tenant-config',
  'venue',
  'competition',
  'signup-link',
  'tenant',
  'scouting-file',
  'scouting-settings',
  'scouting-list',
] as const;
export type AuditEntityType = (typeof AUDIT_ENTITY_TYPES)[number];

/**
 * The default target a route names. `param` is a path param (an array joins several with `#`,
 * e.g. series + fixture → `s1#f1`); `'@tenant'` is the request's tenant; `id` is a literal.
 */
export interface AuditEntitySpec {
  type: AuditEntityType;
  param?: string | string[];
  id?: string;
}

export interface AuditedRouteSpec {
  /** Dotted action name, e.g. `umpire.update`. A handler may refine it with auditSet. */
  action: string;
  entity?: AuditEntitySpec;
  /** Path param holding the club id (sets the target's clubId, or names the club itself). */
  club?: string;
  /**
   * Where the tenant comes from: `auth` (the caller's membership — the default), `param:slug`
   * (operator portal), or `handler` (a public link route: the resolver calls auditSet).
   */
  tenant?: 'auth' | 'param:slug' | 'handler';
  /** Long or destructive: a "started" headline is written before the handler. */
  bulk?: true;
  /**
   * The route erases records of this type. Its own entry is flushed after the scrub, so the
   * middleware strips that type's labels, change values and mention labels from it (and, for
   * a player, the id: a natural key is derived from the ID number).
   */
  erases?: 'umpire' | 'scorer' | 'club' | 'player';
  /** Path params never used as ids (bearer tokens, a natural key under erasure). */
  redactParams?: readonly string[];
  /** `operator` hides the entry from tenant admins (the operator portal's settings). */
  visibility?: 'operator';
  /**
   * A READ of personal information (ADR 0023, read audit): the entry is marked `kind: 'read'`.
   * Only PII-bearing routes are listed (a club's players, the club list, clearances, reviews,
   * users, document views, the roster parse). The entry carries counts and the default target
   * only, never a value from the response. A refused read (403 / 404 from a signed-in member) is
   * recorded too, with its status, so a sweep of other clubs' rosters leaves a trace.
   */
  read?: true;
}

export interface SkippedRouteSpec {
  skip: string;
}

export type AuditRouteSpec = AuditedRouteSpec | SkippedRouteSpec;

export const isSkipped = (s: AuditRouteSpec): s is SkippedRouteSpec => 'skip' in s;

const PRESIGN = 'presigns an upload; the commit that uses it is audited';
const PARSE = 'parses or previews; writes nothing';
const HINTS = 'computes clash hints; writes nothing';

const club = (param = 'id'): AuditEntitySpec => ({ type: 'club', param });
const player: AuditEntitySpec = { type: 'player', param: 'nk' };
const token = { tenant: 'handler', redactParams: ['token'] } as const;
const platform = { tenant: 'param:slug', visibility: 'operator' } as const;
/** A read of personal information (ADR 0023, read audit). */
const read = { read: true } as const;
/** A read of the audit trail itself: counts only, never a target (see the audit routes). */
const auditRead = { action: 'audit.read', read: true } as const;

/** `'METHOD /pattern'` → spec. Keep grouped as in index.ts. */
export const AUDIT_ROUTES: Record<string, AuditRouteSpec> = {
  // ── Local dev + public ──
  'PUT /local-uploads/local/*': { skip: 'dev-only local upload sink (404 outside dev:local)' },
  'POST /local-uploads/local/*': { skip: 'dev-only local upload sink (404 outside dev:local)' },
  'POST /register/:clubId': { action: 'player.register', club: 'clubId', tenant: 'handler' },
  'POST /register/:clubId/id-doc/upload-url': { skip: PRESIGN },
  'POST /official-signup': { action: 'official.signup', tenant: 'handler' },
  'POST /club-signup': { action: 'club.signup', tenant: 'handler' },
  'POST /integrations/whatsapp/status': { skip: 'machine webhook (delivery statuses)' },
  'PATCH /me': { skip: "the caller's own onboarding flags" },
  'PUT /me/cell': { action: 'user.cell.update' },
  'PUT /me/name': { action: 'user.name.update' },

  // ── Clubs, players, rosters ──
  // Reads of personal information (ADR 0023, read audit). A certificate view that lazily
  // issues the certificate records clearance.certificate.issue itself (a change, not a read).
  'GET /clubs': { action: 'clubs.read', ...read },
  'GET /clubs/:id/players': { action: 'club.players.read', entity: club(), ...read },
  'GET /clubs/:id/players/:nk': {
    action: 'player.read',
    entity: player,
    club: 'id',
    ...read,
  },
  // Bulk reads that return raw ID numbers or other personal information (review of #40, item 3).
  'GET /clubs/:id/clearances': { action: 'club.clearances.read', entity: club(), ...read },
  'GET /clubs/:id/veterans-candidates': {
    action: 'club.veterans-candidates.read',
    entity: club(),
    ...read,
  },
  'GET /clubs/:id/veterans-requests': {
    action: 'club.veterans-requests.read',
    entity: club(),
    ...read,
  },
  'GET /clubs/:id/veterans-affiliates': {
    action: 'club.veterans-affiliates.read',
    entity: club(),
    ...read,
  },
  'GET /admin/veterans-requests': { action: 'veterans-requests.read', ...read },
  // Pending club signups carry the applicant's name, email and cell.
  'GET /admin/club-signups': { action: 'club-signups.read', ...read },
  'GET /platform/tenants/:slug/reps': { action: 'reps.read', ...platform, ...read },
  'GET /admin/clearances': { action: 'clearances.read', ...read },
  'GET /admin/registration-reviews': { action: 'registration-reviews.read', ...read },
  'GET /admin/users': { action: 'users.read', ...read },
  'GET /admin/doc-requests': { action: 'doc-requests.read', ...read },
  'GET /integrations/medicoach/player-reviews': {
    action: 'medicoach.player-reviews.read',
    ...read,
  },
  'GET /integrations/medicoach/player-opt-outs': {
    action: 'medicoach.player-opt-outs.read',
    ...read,
  },
  'GET /integrations/medicoach/players/alias-refused': {
    action: 'medicoach.players.alias-refused.read',
    ...read,
  },
  'PATCH /clubs/:id': { action: 'club.update', entity: club() },
  'DELETE /clubs/:id': { action: 'club.delete', entity: club(), bulk: true, erases: 'club' },
  'POST /clubs/:id/players': { action: 'player.create', entity: club() },
  'POST /clubs/:id/players/batch': { action: 'player.batch-create', entity: club(), bulk: true },
  // A parse writes nothing, but it is a bulk identity lookup: every row is checked against every
  // club's roster and the response names the club an ID number is registered at. Audited as a read
  // (counts only), metered (RosterParseRows) and canary-checked in the handler.
  'POST /clubs/:id/roster/parse': {
    action: 'club.roster.parse.read',
    entity: club(),
    ...read,
  },
  'POST /clubs/:id/roster/commit': { action: 'roster.commit', entity: club(), bulk: true },
  'POST /clubs/:id/players/:nk/id-doc/upload-url': { skip: PRESIGN },
  'PATCH /clubs/:id/players/:nk/id-doc': {
    action: 'player.id-doc.update',
    entity: player,
    club: 'id',
  },
  'POST /clubs/:id/players/:nk/id-doc/view-url': {
    action: 'player.id-doc.view',
    entity: player,
    club: 'id',
    ...read,
  },
  'DELETE /clubs/:id/players/:nk': { action: 'player.remove', entity: player, club: 'id' },
  'PUT /clubs/:id/players/:nk/veterans-club': {
    action: 'veterans-affiliation.set',
    entity: player,
    club: 'id',
  },
  'DELETE /clubs/:id/players/:nk/veterans-club': {
    action: 'veterans-affiliation.remove',
    entity: player,
    club: 'id',
  },
  'POST /clubs/:id/veterans-requests': { action: 'veterans-request.create', entity: club() },
  'POST /clubs/:id/veterans-requests/:rid/accept': {
    action: 'veterans-request.accept',
    entity: { type: 'veterans-request', param: 'rid' },
    club: 'id',
  },
  'POST /clubs/:id/veterans-requests/:rid/decline': {
    action: 'veterans-request.decline',
    entity: { type: 'veterans-request', param: 'rid' },
    club: 'id',
  },
  'POST /clubs/:id/veterans-requests/:rid/withdraw': {
    action: 'veterans-request.withdraw',
    entity: { type: 'veterans-request', param: 'rid' },
    club: 'id',
  },
  'POST /clubs/:id/clearances': { action: 'clearance.create', entity: club() },
  'PATCH /clubs/:id/clearances/:cid': {
    action: 'clearance.update',
    entity: { type: 'clearance', param: 'cid' },
    club: 'id',
  },
  'POST /clubs/:id/clearances/:cid/certificate/view-url': {
    action: 'clearance.certificate.view',
    entity: { type: 'clearance', param: 'cid' },
    club: 'id',
    ...read,
  },
  'POST /clubs/:id/exco': { action: 'club.exco.update', entity: club() },
  'POST /clubs/:id/docs/:key/upload-url': { skip: PRESIGN },
  'PATCH /clubs/:id/docs/:key': { action: 'club.doc.update', entity: club() },
  'DELETE /clubs/:id/docs/:key/file': { action: 'club.doc.delete-file', entity: club() },
  'POST /clubs/:id/docs/:key/view-url': { action: 'club.doc.view', entity: club(), ...read },
  'POST /clubs/:id/reg-link': { action: 'link.mint', entity: club() },
  // The only read of the live token (club reads carry its presence alone): a copy, recorded
  // once per click, never with the token.
  'POST /clubs/:id/reg-link/copy': { action: 'link.copy', entity: club() },
  'POST /clubs/:id/notes': { action: 'club.note.add', entity: club() },
  'POST /clubs/:id/send-fixtures': { action: 'message.send-fixtures', entity: club() },
  'PUT /clubs/:id/teams/:teamId/captain': { action: 'club.team-captain.set', entity: club() },

  // ── Series, fixtures, competitions, season runs, venues ──
  'POST /series': { action: 'series.create' },
  'PATCH /series/:id': { action: 'series.patch', entity: { type: 'series', param: 'id' } },
  'POST /series/:id/clash-check': { skip: HINTS },
  'DELETE /series/:id': {
    action: 'series.delete',
    entity: { type: 'series', param: 'id' },
    bulk: true,
  },
  'POST /series/:id/duplicate': {
    action: 'series.duplicate',
    entity: { type: 'series', param: 'id' },
  },
  'PUT /series/:id/fixtures/:fixtureId/officials': {
    action: 'fixture-officials.set',
    entity: { type: 'fixture-officials', param: ['id', 'fixtureId'] },
  },
  'POST /series/:id/fixtures/:fixtureId/result/confirm': {
    action: 'fixture-result.confirm',
    entity: { type: 'fixture-result', param: ['id', 'fixtureId'] },
  },
  'DELETE /series/:id/fixtures/:fixtureId/result/confirm': {
    action: 'fixture-result.unconfirm',
    entity: { type: 'fixture-result', param: ['id', 'fixtureId'] },
  },
  // Audited by the handler, once per applied correction (`fixture-result.correct`, claimed via
  // the pending row's `auditedAt`): a replay, a retry or a medicoach refusal changed nothing
  // here and writes no entry. A registry action would write one for every request.
  'POST /series/:id/fixtures/:fixtureId/result/correction': {
    skip: 'the handler records fixture-result.correct once per applied correction',
  },
  'POST /clubs/:id/clash-hints': { skip: HINTS },
  'POST /competitions/preview': { skip: PARSE },
  'POST /competitions': { action: 'competition.create' },
  'PATCH /competitions/:id': {
    action: 'competition.update',
    entity: { type: 'competition', param: 'id' },
  },
  'POST /competitions/:id/regenerate': {
    action: 'competition.regenerate',
    entity: { type: 'competition', param: 'id' },
    bulk: true,
  },
  'DELETE /competitions/:id': {
    action: 'competition.delete',
    entity: { type: 'competition', param: 'id' },
    bulk: true,
  },
  'POST /competitions/:id/advance': {
    action: 'competition.advance',
    entity: { type: 'competition', param: 'id' },
  },
  'POST /season-runs': { action: 'season-run.create' },
  'PATCH /season-runs/:id': {
    action: 'season-run.update',
    entity: { type: 'season-run', param: 'id' },
  },
  'POST /season-runs/:id/stages/:specId/generate': {
    action: 'season-run.generate',
    entity: { type: 'season-run', param: 'id' },
    bulk: true,
  },
  'POST /season-runs/:id/rebase': {
    action: 'season-run.rebase',
    entity: { type: 'season-run', param: 'id' },
    bulk: true,
  },
  'DELETE /season-runs/:id': {
    action: 'season-run.delete',
    entity: { type: 'season-run', param: 'id' },
  },
  'PUT /venues/:id': { action: 'venue.save', entity: { type: 'venue', param: 'id' } },
  'DELETE /venues/:id': { action: 'venue.delete', entity: { type: 'venue', param: 'id' } },

  // ── Postponements ──
  'POST /clubs/:id/postponements': { action: 'postponement.create', entity: club() },
  'POST /clubs/:id/postponements/:reqId/counter': {
    action: 'postponement.counter',
    entity: { type: 'postponement', param: 'reqId' },
    club: 'id',
  },
  'POST /clubs/:id/postponements/:reqId/accept': {
    action: 'postponement.accept',
    entity: { type: 'postponement', param: 'reqId' },
    club: 'id',
  },
  'POST /clubs/:id/postponements/:reqId/withdraw': {
    action: 'postponement.withdraw',
    entity: { type: 'postponement', param: 'reqId' },
    club: 'id',
  },
  'POST /clubs/:id/postponements/:reqId/decline': {
    action: 'postponement.decline',
    entity: { type: 'postponement', param: 'reqId' },
    club: 'id',
  },
  'POST /clubs/:id/postponements/:reqId/acknowledge': {
    action: 'postponement.acknowledge',
    entity: { type: 'postponement', param: 'reqId' },
    club: 'id',
  },
  'POST /admin/postponements/:reqId/override': {
    action: 'postponement.override',
    entity: { type: 'postponement', param: 'reqId' },
  },

  // ── Medicoach integration (admin console) ──
  // The sync code never calls the audit helpers: this records who triggered it, not what the
  // sync then changed.
  'POST /integrations/medicoach/sync-now': { action: 'medicoach.sync-trigger' },
  'POST /integrations/medicoach/conflicts/apply': { action: 'medicoach.conflicts.apply' },
  'POST /integrations/medicoach/conflicts/discard': { action: 'medicoach.conflicts.discard' },
  'POST /integrations/medicoach/outbox/retry': { action: 'medicoach.outbox.retry' },
  'POST /integrations/medicoach/outbox/drop': { action: 'medicoach.outbox.drop' },
  'POST /integrations/medicoach/players/retry': { action: 'medicoach.players.retry' },
  'POST /integrations/medicoach/players/:nk/send-v2-only': {
    action: 'medicoach.player.send-new-ref-only',
    entity: player,
  },
  'POST /integrations/medicoach/player-reviews/:nk/resolve': {
    action: 'medicoach.player-review.resolve',
    entity: player,
  },

  // ── Officials ──
  'POST /umpires': { action: 'umpire.create' },
  'PATCH /umpires/:id': { action: 'umpire.update', entity: { type: 'umpire', param: 'id' } },
  'POST /umpires/:id/approve': {
    action: 'umpire.approve',
    entity: { type: 'umpire', param: 'id' },
  },
  'POST /umpires/:id/merge': {
    action: 'umpire.merge',
    entity: { type: 'umpire', param: 'id' },
    bulk: true,
  },
  'DELETE /umpires/:id': {
    action: 'umpire.delete',
    entity: { type: 'umpire', param: 'id' },
    bulk: true,
    erases: 'umpire',
  },
  'POST /umpires/appointments/preview': { skip: PARSE },
  'POST /umpires/appointments/confirm': { action: 'umpire.appointments.confirm', bulk: true },
  'POST /scorers': { action: 'scorer.create' },
  'PATCH /scorers/:id': { action: 'scorer.update', entity: { type: 'scorer', param: 'id' } },
  'POST /scorers/:id/approve': {
    action: 'scorer.approve',
    entity: { type: 'scorer', param: 'id' },
  },
  'POST /scorers/:id/merge': {
    action: 'scorer.merge',
    entity: { type: 'scorer', param: 'id' },
    bulk: true,
  },
  'DELETE /scorers/:id': {
    action: 'scorer.delete',
    entity: { type: 'scorer', param: 'id' },
    bulk: true,
    erases: 'scorer',
  },

  // ── Captain's reports + squads (portal) ──
  'POST /club/captains-reports': { action: 'captains-report.create' },
  'POST /club/captains-reports/unlisted': { action: 'captains-report.create-unlisted' },
  'PUT /club/captains-reports/:id': {
    action: 'captains-report.save',
    entity: { type: 'captains-report', param: 'id' },
  },
  'POST /club/captains-reports/:id/forward': {
    action: 'captains-report.forward',
    entity: { type: 'captains-report', param: 'id' },
  },
  'POST /captains-reports/:id/umpires/:index/attribute': {
    action: 'captains-report.attribute-umpire',
    entity: { type: 'captains-report', param: 'id' },
  },
  'GET /captains-reports/:id/link': {
    action: 'link.copy',
    entity: { type: 'captains-report', param: 'id' },
  },
  'POST /admin/squad-requests/:id/resend': {
    action: 'squad-request.resend',
    entity: { type: 'squad-request', param: 'id' },
  },
  'POST /admin/squad-requests/:id/void': {
    action: 'squad-request.void',
    entity: { type: 'squad-request', param: 'id' },
  },
  'GET /admin/squad-requests/:id/link': {
    action: 'link.copy',
    entity: { type: 'squad-request', param: 'id' },
  },
  // Results posts: a download stores a fingerprint (no player names) to watch for changes.
  'POST /admin/result-posts/downloads': { action: 'result-posts.download' },
  'POST /admin/result-posts/handled': { action: 'result-posts.mark-handled' },
  // Shared slide edits (headline / highlight / hidden): the same edits for every admin.
  'PUT /admin/result-posts/edits': { action: 'result-posts.edit' },

  // ── Public links (the token is the capability; the resolver names tenant + actor) ──
  'POST /captains-report-link/:token/forward': { action: 'captains-report.forward', ...token },
  'PUT /captains-report-link/:token': { action: 'captains-report.save', ...token },
  'PUT /squad-link/:token': { action: 'squad-request.save', ...token },
  'POST /squad-link/:token/forward': { action: 'squad-request.forward', ...token },
  'POST /doc-request-link/:token/upload-url': { skip: PRESIGN },
  'POST /doc-request-link/:token/complete': { action: 'doc-request.complete', ...token },

  // ── Tenant settings ──
  'PUT /tenant/config': {
    action: 'tenant-config.update',
    entity: { type: 'tenant-config', param: '@tenant' },
  },
  'PUT /tenant/support': {
    action: 'tenant-config.support.update',
    entity: { type: 'tenant-config', param: '@tenant' },
  },

  // ── Operator portal (operator-only entries; tenant from :slug) ──
  'POST /platform/tenants': { action: 'tenant.create', visibility: 'operator' },
  'PUT /platform/tenants/:slug': {
    action: 'tenant.update',
    entity: { type: 'tenant-config', param: 'slug' },
    ...platform,
  },
  'PUT /platform/tenants/:slug/address': {
    action: 'tenant.address.update',
    entity: { type: 'tenant', param: 'slug' },
    ...platform,
  },
  'POST /platform/tenants/:slug/medicoach/reconcile': {
    action: 'medicoach.reconcile',
    bulk: true,
    ...platform,
  },
  'POST /platform/tenants/:slug/admins': { action: 'user.invite-admin', ...platform },
  'POST /platform/tenants/:slug/logo-upload': { skip: PRESIGN },
  'POST /platform/tenants/:slug/tutorial-upload': { skip: PRESIGN },
  'POST /platform/tenants/:slug/tutorial-upload/complete': {
    action: 'tutorial.upload',
    ...platform,
  },
  'POST /platform/tenants/:slug/tutorial-upload/abort': {
    skip: 'aborts an unfinished multipart upload; nothing is stored',
  },
  'POST /platform/tenants/:slug/scouting/files/presign': { skip: PRESIGN },
  'POST /platform/tenants/:slug/scouting/files': { action: 'scouting.file-upload', ...platform },
  'DELETE /platform/tenants/:slug/scouting/files/:fileId': {
    action: 'scouting.file-delete',
    entity: { type: 'scouting-file', param: 'fileId' },
    ...platform,
  },
  'PUT /platform/tenants/:slug/scouting/settings': {
    action: 'scouting.settings-update',
    entity: { type: 'scouting-settings', param: 'slug' },
    ...platform,
  },
  // The handler names the entry (`scouting-list`, id `<list>:<key>`, op create/update/delete).
  'POST /platform/tenants/:slug/scouting/lists/:list': {
    action: 'scouting.list-change',
    ...platform,
  },
  'POST /platform/tenants/:slug/doc-intake/presign': { skip: PRESIGN },
  'POST /platform/tenants/:slug/doc-intake/commit': {
    action: 'doc-intake.commit',
    bulk: true,
    ...platform,
  },
  'POST /platform/tenants/:slug/roster-intake/parse': { skip: PARSE },
  'POST /platform/tenants/:slug/roster-intake/commit': {
    action: 'roster-intake.commit',
    bulk: true,
    ...platform,
  },
  'POST /platform/tenants/:slug/structure-intake/parse': { skip: PARSE },
  'POST /platform/tenants/:slug/structure-intake/commit': {
    action: 'structure-intake.commit',
    bulk: true,
    ...platform,
  },
  'POST /platform/tenants/:slug/reps': { action: 'user.invite-rep', ...platform },
  'POST /platform/tenants/:slug/clubs/:clubId/committee-extract': {
    skip: 'extracts invite candidates from a stored document; writes nothing',
  },
  'POST /platform/tenants/:slug/clubs/:clubId/docs/:key/view-url': {
    action: 'club.doc.view',
    entity: club('clubId'),
    ...platform,
    ...read,
  },
  'POST /platform/tenants/:slug/clubs': { action: 'club.create', ...platform },
  'POST /platform/tenants/:slug/setup-complete': {
    action: 'tenant.setup-complete',
    entity: { type: 'tenant', param: 'slug' },
    ...platform,
  },
  'DELETE /platform/tenants/:slug/setup-complete': {
    action: 'tenant.setup-reopen',
    entity: { type: 'tenant', param: 'slug' },
    ...platform,
  },
  'POST /platform/tenants/:slug/fixture-amendments/preview': { skip: PARSE },
  'POST /platform/tenants/:slug/fixture-amendments/confirm': {
    action: 'fixture-amendments.confirm',
    bulk: true,
    ...platform,
  },

  // ── Team & access ──
  'POST /admin/users': { action: 'user.invite' },
  'PATCH /admin/users/:sub': { action: 'user.update', entity: { type: 'user', param: 'sub' } },
  'DELETE /admin/users/:sub': { action: 'user.delete', entity: { type: 'user', param: 'sub' } },
  'POST /admin/users/:sub/resend': {
    action: 'user.invite-resend',
    entity: { type: 'user', param: 'sub' },
  },
  'PATCH /admin/users/:sub/email': {
    action: 'user.email-change',
    entity: { type: 'user', param: 'sub' },
  },

  // ── Signup links ──
  // The GETs say only whether a link is active and since when (listed with the skipped GETs
  // below). The live token comes from the `/copy` POSTs alone: a copy, like the captain's-report
  // and squad link copies, recorded once per click. The token itself is never recorded (no
  // response value is) and never logged (it is not a path param).
  'POST /admin/club-signup-link/copy': {
    action: 'link.copy',
    entity: { type: 'signup-link', id: 'club' },
  },
  'POST /admin/official-signup-link/:role/copy': {
    action: 'link.copy',
    entity: { type: 'signup-link', param: 'role' },
  },
  'POST /admin/club-signup-link': {
    action: 'link.mint',
    entity: { type: 'signup-link', id: 'club' },
  },
  'DELETE /admin/club-signup-link': {
    action: 'link.revoke',
    entity: { type: 'signup-link', id: 'club' },
  },
  'POST /admin/official-signup-link/:role': {
    action: 'link.mint',
    entity: { type: 'signup-link', param: 'role' },
  },
  'DELETE /admin/official-signup-link/:role': {
    action: 'link.revoke',
    entity: { type: 'signup-link', param: 'role' },
  },

  // ── Pending club signups (security plan Task 1.2) ──
  'POST /admin/club-signups/:clubId/approve': {
    action: 'club.signup-approve',
    entity: club('clubId'),
  },
  'POST /admin/club-signups/:clubId/reject': {
    action: 'club.signup-reject',
    entity: club('clubId'),
  },

  // ── Admin: exports, erasure, clearances, doc requests, reviews, veterans ──
  'POST /admin/export-log': { skip: 'exports are out of scope (EXPORT# rows record them)' },
  'GET /admin/clubs/:id/players/export': {
    action: 'club.players.export.read',
    entity: club(),
    ...read,
  },
  'DELETE /admin/players/:nk': {
    action: 'player.erase',
    bulk: true,
    redactParams: ['nk'],
    erases: 'player',
  },
  'POST /admin/clearances/:cid/override': {
    action: 'clearance.override',
    entity: { type: 'clearance', param: 'cid' },
  },
  'POST /admin/clearances/:cid/certificate/view-url': {
    action: 'clearance.certificate.view',
    entity: { type: 'clearance', param: 'cid' },
    ...read,
  },
  'POST /admin/clearances/:cid/certificate/revoke': {
    action: 'clearance.certificate.revoke',
    entity: { type: 'clearance', param: 'cid' },
  },
  'POST /admin/clearances/:cid/reassign': {
    action: 'clearance.reassign',
    entity: { type: 'clearance', param: 'cid' },
  },
  'POST /admin/clearances/:cid/reject': {
    action: 'clearance.reject',
    entity: { type: 'clearance', param: 'cid' },
  },
  'POST /admin/clearances/:cid/reopen': {
    action: 'clearance.reopen',
    entity: { type: 'clearance', param: 'cid' },
  },
  'POST /admin/clearances/:cid/remind': {
    action: 'clearance.remind',
    entity: { type: 'clearance', param: 'cid' },
  },
  'POST /admin/doc-requests': { action: 'doc-request.send' },
  'POST /admin/doc-requests/link': { action: 'link.copy' },
  'POST /admin/registration-reviews/:rid/ack': {
    action: 'registration-review.ack',
    entity: { type: 'registration-review', param: 'rid' },
  },
  'POST /admin/veterans-requests/:rid/accept': {
    action: 'veterans-request.accept',
    entity: { type: 'veterans-request', param: 'rid' },
  },
  'POST /admin/veterans-requests/:rid/decline': {
    action: 'veterans-request.decline',
    entity: { type: 'veterans-request', param: 'rid' },
  },

  // ── Every other GET: an explicit decision (audit-coverage.test.ts). A GET that returns
  // anyone's personal information (names, contacts, ID-derived data) is an audited read; only a
  // GET that returns none is skipped, with the reason. Never give a read an entity param that
  // can hold a natural key (the audit entity routes take one).
  'GET /local-uploads/local/*': { skip: 'dev-only local upload sink (404 outside dev:local)' },
  'GET /tenant': { skip: 'public branding and catalogues; no personal data' },
  'GET /verify-keys': { skip: 'public certificate signing keys; no personal data' },
  'GET /register/:clubId': { skip: 'link check: club and league names only' },
  'GET /official-signup': { skip: 'link check: the register and the organisation name only' },
  'GET /club-signup': { skip: 'link check: the organisation name and districts only' },
  'GET /me': { skip: "the caller's own profile and memberships; no one else's data" },
  'GET /clubs/directory': { skip: 'club ids and names only' },
  'GET /integrations/medicoach/status': { skip: 'sync health, counts and fixture refs only' },
  'GET /integrations/medicoach/conflicts': { skip: 'schedule conflicts: fixture refs and dates' },
  'GET /competitions/:id/standings': { skip: 'league tables: team names and points only' },
  'GET /captains-reports/contact-gaps': { skip: 'club ids and names only' },
  'GET /venues': { skip: 'venue names and grounds; no personal data' },
  'GET /tenant/config': { skip: 'allowlisted tenant config; holds back the operator email' },
  'GET /platform/tenants': { skip: 'tenant names and counts only' },
  'GET /platform/tenants/:slug/medicoach/connection': {
    skip: 'connection health, counts and fixture refs only',
  },
  'GET /platform/medicoach/overview': { skip: 'one connection row per tenant; counts only' },
  'GET /platform/tenants/:slug/scouting/settings': { skip: 'scouting settings; no personal data' },
  'GET /admin/insights/demographics': { skip: 'histogram buckets only; no player rows' },
  'GET /admin/club-signup-link': { skip: 'link presence and creation time; never the token' },
  'GET /admin/official-signup-link/:role': {
    skip: 'link presence and creation time; never the token',
  },

  'GET /verify/:serial': { action: 'certificate.verify.read', tenant: 'handler', ...read },
  // Review of #40: an official's id is a slug of their name (`u-jane-smith`).
  'GET /series/:id/officials/notify-status': {
    action: 'series.officials-notify.read',
    entity: { type: 'series', param: 'id' },
    ...read,
  },
  // A stored run keeps `createdBy`, the creating admin's email.
  'GET /season-runs': { action: 'season-runs.read', ...read },
  'GET /season-runs/:id': {
    action: 'season-run.read',
    entity: { type: 'season-run', param: 'id' },
    ...read,
  },
  'GET /clubs/:id': { action: 'club.read', entity: club(), ...read },
  'GET /series': { action: 'series.read', ...read },
  'GET /integrations/medicoach/live': { action: 'medicoach.live.read', ...read },
  'GET /clubs/:id/postponements': { action: 'club.postponements.read', entity: club(), ...read },
  'GET /admin/postponements': { action: 'postponements.read', ...read },
  'GET /scorers': { action: 'scorers.read', ...read },
  'GET /umpires': { action: 'umpires.read', ...read },
  'GET /scorers/:id/erase-preview': {
    action: 'scorer.erase-preview.read',
    entity: { type: 'scorer', param: 'id' },
    ...read,
  },
  'GET /umpires/:id/erase-preview': {
    action: 'umpire.erase-preview.read',
    entity: { type: 'umpire', param: 'id' },
    ...read,
  },
  'GET /series/:id/fixtures/:fixtureId/result': {
    action: 'fixture.result.read',
    entity: { type: 'fixture', param: ['id', 'fixtureId'] },
    ...read,
  },
  'GET /series/:id/fixtures/:fixtureId/result/correction': {
    action: 'fixture.result-correction.read',
    entity: { type: 'fixture', param: ['id', 'fixtureId'] },
    ...read,
  },
  'GET /club/captains-reports': { action: 'club.captains-reports.read', ...read },
  'GET /club/captains-reports/:id': {
    action: 'captains-report.read',
    entity: { type: 'captains-report', param: 'id' },
    ...read,
  },
  'GET /club/captains-reports/:id/forward-candidates': {
    action: 'captains-report.forward-candidates.read',
    entity: { type: 'captains-report', param: 'id' },
    ...read,
  },
  'GET /captains-reports': { action: 'captains-reports.read', ...read },
  'GET /captains-report-link/:token': { action: 'captains-report.link.read', ...token, ...read },
  'GET /captains-report-link/:token/forward-candidates': {
    action: 'captains-report.link.forward-candidates.read',
    ...token,
    ...read,
  },
  'GET /squad-link/:token': { action: 'squad-request.link.read', ...token, ...read },
  'GET /squad-link/:token/forward-candidates': {
    action: 'squad-request.link.forward-candidates.read',
    ...token,
    ...read,
  },
  'GET /doc-request-link/:token': { action: 'doc-request.link.read', ...token, ...read },
  'GET /clubs/:id/teams/:teamId/captain-candidates': {
    action: 'club.captain-candidates.read',
    entity: club(),
    ...read,
  },
  'GET /clubs/:id/teams/:teamId/captain': {
    action: 'club.team-captain.read',
    entity: club(),
    ...read,
  },
  'GET /admin/result-posts': { action: 'result-posts.read', ...read },
  'GET /admin/result-posts/alerts': { action: 'result-posts.alerts.read', ...read },
  'GET /admin/squad-requests': { action: 'squad-requests.read', ...read },
  // Each club's chair name, email and cell, and its team roster names (toInsightsClub).
  'GET /platform/tenants/:slug/overview': {
    action: 'tenant.overview.read',
    entity: { type: 'tenant', param: 'slug' },
    ...platform,
    ...read,
  },
  'GET /platform/tenants/:slug': {
    action: 'tenant.config.read',
    entity: { type: 'tenant', param: 'slug' },
    ...platform,
    ...read,
  },
  'GET /platform/tenants/:slug/scouting/files': {
    action: 'scouting.files.read',
    ...platform,
    ...read,
  },
  'GET /platform/tenants/:slug/scouting/lists': {
    action: 'scouting.lists.read',
    ...platform,
    ...read,
  },
  'GET /platform/tenants/:slug/scouting/source': {
    action: 'scouting.source.read',
    ...platform,
    ...read,
  },
  'GET /platform/captains-report-scorecards': {
    action: 'captains-report.scorecards.read',
    visibility: 'operator',
    ...read,
  },
  // The audit trail's own reads (ADR 0023): `audit.read`, COUNTS ONLY. The entry carries the
  // route pattern and how many entries were returned, never an entry's contents and never a
  // target: the entity routes' :id is caller input (a player natural key), so no route here
  // has an entity, and the request log drops that id too (request-log.ts). The entry is written
  // after the response is built, so a read never shows its own entry; the console's default
  // feed (kind=change) hides read entries, so viewing the feed does not fill it.
  'GET /admin/audit': auditRead,
  'GET /admin/audit/entity/:type/:id': auditRead,
  'GET /admin/audit/entry/:at/:id': auditRead,
  'GET /platform/tenants/:slug/audit': { ...auditRead, ...platform },
  'GET /platform/tenants/:slug/audit/entity/:type/:id': { ...auditRead, ...platform },
  'GET /platform/tenants/:slug/audit/entry/:at/:id': { ...auditRead, ...platform },
  // The platform partition (no tenant): operator-only like every platform entry.
  'GET /platform/audit': { ...auditRead, visibility: 'operator' },
  'GET /platform/audit/entry/:at/:id': { ...auditRead, visibility: 'operator' },
};

export const MUTATING_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const auditRouteKey = (method: string, pattern: string) => `${method} ${pattern}`;

export const auditRouteSpec = (method: string, pattern: string): AuditRouteSpec | undefined =>
  AUDIT_ROUTES[auditRouteKey(method, pattern)];

/**
 * Path params of `path` under the Hono `pattern` (`:name` segments; a trailing `*` matches the
 * rest). Independent of Hono's per-handler route index, so it works before the handler ran.
 */
export function auditPathParams(pattern: string, path: string): Record<string, string> {
  const ps = pattern.split('/');
  const xs = path.split('/');
  const out: Record<string, string> = {};
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i];
    if (p === '*') break;
    if (!p.startsWith(':') || xs[i] === undefined) continue;
    const name = p
      .slice(1)
      .replace(/\{.*\}$/, '')
      .replace(/\?$/, '');
    try {
      out[name] = decodeURIComponent(xs[i]);
    } catch {
      out[name] = xs[i];
    }
  }
  return out;
}
