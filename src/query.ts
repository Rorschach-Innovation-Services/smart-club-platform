/**
 * Shared TanStack Query client + query-key factory.
 *
 * Keys are tenant-scoped so switching tenants never serves another's cache.
 * Mutations live in main.jsx (so they keep the prototype's handler signatures);
 * they call api.js then invalidate these keys.
 */
import { QueryClient } from '@tanstack/react-query';
import { getActiveTenant } from './api';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
      // Refresh when the user returns to the tab so a screen left open updates
      // without navigating. Gated by staleTime (30s), so it never fires inside the
      // sub-second GSI-write window that the clubs/club setQueryData seeds protect.
      refetchOnWindowFocus: true,
    },
  },
});

const t = () => getActiveTenant() ?? 'unknown';

export const qk = {
  tenant: () => ['tenant', t()],
  // Global, not tenant-scoped: a certificate serial resolves its own tenant server-side.
  certificateVerify: (serial: string) => ['certificate-verify', serial],
  me: () => ['me', t()],
  clubs: () => ['clubs', t()],
  club: (id: string) => ['club', t(), id],
  series: () => ['series', t()],
  seasonRuns: () => ['season-runs', t()],
  venues: () => ['venues', t()],
  umpires: () => ['umpires', t()],
  scorers: () => ['scorers', t()],
  captainsReports: () => ['captains-reports', t()],
  captainsReportContactGaps: () => ['captains-report-contact-gaps', t()],
  medicoachSync: () => ['medicoach-sync', t()],
  matchMonitor: (date: string) => ['match-monitor', t(), date],
  medicoachPlayerReviews: () => ['medicoach-sync', t(), 'player-reviews'],
  medicoachPlayerOptOuts: () => ['medicoach-sync', t(), 'player-opt-outs'],
  medicoachPlayersAliasRefused: () => ['medicoach-sync', t(), 'players-alias-refused'],
  clubCaptainsReports: (clubId: string) => ['club-captains-reports', t(), clubId],
  clubCaptainsReport: (id: string) => ['club-captains-report', t(), id],
  // Every clubCaptainsReport entry, for invalidation; must match its first element.
  clubCaptainsReportPrefix: () => ['club-captains-report'],
  // Global: the token names its own tenant.
  linkedCaptainsReport: (token: string) => ['captains-report-link', token],
  // Global: the token names its own tenant.
  linkedSquadRequest: (token: string) => ['squad-link', token],
  // Global: the token names its own tenant.
  linkedDocRequest: (token: string) => ['doc-request-link', token],
  docRequests: () => ['doc-requests', t()],
  squadRequests: () => ['squad-requests', t()],
  resultPosts: (from: string, to: string) => ['result-posts', t(), from, to],
  resultPostsAlerts: () => ['result-posts-alerts', t()],
  teamCaptain: (clubId: string, teamId: string) => ['team-captain', t(), clubId, teamId],
  captainCandidates: (clubId: string, teamId: string) => [
    'captain-candidates',
    t(),
    clubId,
    teamId,
  ],
  tenantConfig: () => ['tenant-config', t()],
  users: () => ['users', t()],
  players: (clubId: string) => ['players', t(), clubId],
  // One player's full record (GET /clubs/:id/players/:nk). Under the roster's key, so every
  // invalidate(qk.players(clubId)) after a change refreshes an open detail too.
  playerDetail: (clubId: string, naturalKey: string) => [
    'players',
    t(),
    clubId,
    'detail',
    naturalKey,
  ],
  // Prefix of every club's roster query — invalidates them all at once (tenant-wide erasure).
  playersAll: () => ['players', t()],
  clearances: (clubId: string) => ['clearances', t(), clubId],
  // Prefix of every club's clearance query.
  clearancesAllClubs: () => ['clearances', t()],
  allClearances: () => ['clearances-all', t()],
  allRegistrationReviews: () => ['registration-reviews-all', t()],
  demographics: () => ['demographics', t()],
  clubDirectory: () => ['club-directory', t()],
  veteransAffiliates: (clubId: string) => ['veterans-affiliates', t(), clubId],
  // Veterans squad-selection requests (ADR 0013): a club's inbound (it is the primary club) +
  // outbound (it is the veterans club) requests; and the admin cohort-wide list.
  veteransRequests: (clubId: string) => ['veterans-requests', t(), clubId],
  allVeteransRequests: () => ['veterans-requests-all', t()],
  // The finder search is keyed on the (debounced) query so each term caches independently.
  veteransCandidates: (clubId: string, q: string) => ['veterans-candidates', t(), clubId, q],
  // Fixture postponements (ADR 0015): a club's inbound + outbound requests; the admin list;
  // and the date picker's clash hints, keyed on the candidate move.
  postponements: (clubId: string) => ['postponements', t(), clubId],
  allPostponements: () => ['postponements-all', t()],
  clashHints: (clubId: string, seriesId: string, fixtureId: string, date: string, time: string) => [
    'clash-hints',
    t(),
    clubId,
    seriesId,
    fixtureId,
    date,
    time,
  ],
  signupLink: () => ['signup-link', t()],
  clubSignups: () => ['club-signups', t()],
  // Audit trail (ADR 0023). The feed key carries its filters; every audit key shares the
  // ['audit', tenant] prefix, which main.tsx's withToast invalidates after every write so an
  // open Activity page or History refreshes. (Operator-portal audit keys are separate.)
  audit: () => ['audit', t()],
  auditFeed: (filters: Record<string, string | undefined>) => ['audit', t(), 'feed', filters],
  auditEntity: (type: string, id: string) => ['audit', t(), 'entity', type, id],
  auditEntry: (at: string, id: string) => ['audit', t(), 'entry', at, id],
  // Operator portal keys are deliberately NOT tenant-scoped: /platform/* is
  // tenant-independent (the slug in the key names the MANAGED tenant, not the host's).
  platformTenants: () => ['platform-tenants'],
  platformTenant: (slug: string) => ['platform-tenant', slug],
  platformTenantOverview: (slug: string) => ['platform-tenant-overview', slug],
  platformTenantReps: (slug: string) => ['platform-tenant-reps', slug],
  platformMedicoachConnection: (slug: string) => ['platform-medicoach-connection', slug],
  platformMedicoachOverview: () => ['platform-medicoach-overview'],
  // Scouting (ADR 0025): the same keys the lazily loaded scouting provider uses
  // (src/scouting/data.tsx `scoutingKeys`, kept equal by platform-scouting.dom.test.tsx) —
  // spelled out here so the main bundle never imports the scouting chunk.
  // Invalidating platformScouting(slug) reloads every dashboard for that client.
  platformScouting: (slug: string) => ['platform-scouting', slug],
  platformScoutingFiles: (slug: string) => ['platform-scouting', slug, 'files'],
  platformScoutingSettings: (slug: string) => ['platform-scouting', slug, 'settings'],
  platformScoutingLists: (slug: string) => ['platform-scouting', slug, 'lists'],
  platformScoutingFile: (slug: string, fileId: string, sha256: string) => [
    'platform-scouting',
    slug,
    'file',
    fileId,
    sha256,
  ],
  // Audit trail for a managed union (slug) or the platform partition ('*').
  platformAuditFeed: (slug: string, filters: Record<string, string | undefined>) => [
    'platform-audit',
    slug,
    'feed',
    filters,
  ],
  platformAuditEntity: (slug: string, type: string, id: string) => [
    'platform-audit',
    slug,
    'entity',
    type,
    id,
  ],
  platformAuditEntry: (slug: string, at: string, id: string) => [
    'platform-audit',
    slug,
    'entry',
    at,
    id,
  ],
  // Cross-tenant.
  platformCaptainsReportScorecards: (days: number, status: string, tenant: string) => [
    'platform-captains-report-scorecards',
    days,
    status,
    tenant,
  ],
};

/**
 * After a tenant-wide erasure: close the erased player's open detail (`closeDetail`), then cancel
 * and REMOVE every detail query for them, at any club. Call it BEFORE invalidating
 * qk.playersAll(): that prefix covers the detail keys too, so an invalidate first would refetch
 * the erased player's detail (a 404 for a record that is gone).
 */
export function forgetErasedPlayer(
  client: QueryClient,
  naturalKey: string,
  closeDetail?: () => void,
): void {
  closeDetail?.();
  const [root, tenant] = qk.playersAll();
  const predicate = (q: { queryKey: readonly unknown[] }) =>
    q.queryKey[0] === root &&
    q.queryKey[1] === tenant &&
    q.queryKey[3] === 'detail' &&
    q.queryKey[4] === naturalKey;
  void client.cancelQueries({ predicate });
  client.removeQueries({ predicate });
}
