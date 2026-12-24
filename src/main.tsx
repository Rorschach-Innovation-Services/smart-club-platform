import { resolveCompetitionDefaults } from '../packages/engine/src/defaults';
import { Sentry } from './sentry'; // first — installs global error handlers before render
import { awaitingCarryNotice } from './medicoachAwaitingCarry';
import { useState as useStateApp, useMemo as useMemoApp, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { ResultCorrectionSubmitBody, Scorer, Umpire } from './types';
import {
  overlayPendingCorrections,
  reconcileCorrection,
  type PendingCorrections,
} from './result-correction/optimistic';
import { useSettledCorrections } from './result-correction/useSettledCorrections';
import { ErrorBoundary } from 'react-error-boundary';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import {
  BrowserRouter,
  Routes,
  Route,
  Navigate,
  useNavigate,
  useLocation,
  useParams,
} from 'react-router-dom';
import { QueryClientProvider, useQuery, useQueries } from '@tanstack/react-query';
import { forgetErasedPlayer, queryClient, qk } from './query';
import { refreshSeasonSetup } from './season-setup-refresh';
import { clubPlaysVeterans } from '../packages/engine/src/leagues';
import { allocateVenues, buildLedger } from '../packages/engine/src/venues';
import * as api from './api';
import { ApiError } from './api';
import { resolveTenantSlug, applyTheme, redirectToCanonicalOrigin } from './config';
import { setActiveTenant } from './api';
import { AuthProvider, useAuth, membershipFor } from './auth';
import { routingRole, clubRouteRedirect, isOperator } from './routing';
import { PlatformPortal } from './platform';
import { ClientSwitcher } from './client-switcher';
import { Login } from './Login';
import { RegisterPage } from './RegisterPage';
import { ClubSignupPage } from './ClubSignupPage';
import { TutorialsPage } from './TutorialsPage';
import { VerifyCertificatePage } from './VerifyCertificatePage';
import {
  DEFAULT_REQUIRED_DOCS,
  activeDocs,
  completionDocs,
  affiliationSubmitDocs,
  SUBMISSION_DEADLINE_DEFAULT,
  docCompletion,
  docsAllComplete,
  affiliationSubmitted,
  computeMarkCompliance,
  computeRevertCompliance,
  safeguardingMeta,
  computeDocUnavailable,
  MIN_SAFEGUARDING_FILES,
  teamIdsForClub,
  DISTRICTS,
  resolveTeam,
} from './data';
import { exportRowsToXlsx } from './exportXlsx';
import { seasonConflictMessage } from './generate-feedback';
import {
  releaseErrorMessage,
  seasonRunConflictMessage,
  startSeasonErrorMessage,
  toastCopy,
  type ToastCopyOptions,
} from './error-copy';
import { openBccReminder } from './mailto';
import {
  Icon,
  Pill,
  Btn,
  EmptyState,
  Modal,
  NavDot,
  ProgChip,
  ClubNameCell,
  affPill,
  cqiBand,
  useToast,
  useEscapeClose,
  ScrollX,
} from './atoms';
import {
  AdminDashboard,
  AdminClubsList,
  AdminClubDetail,
  AdminPlayersView,
  AdminFixtures,
  AdminLeagues,
  AdminSettingsView,
  AdminTeamAccessView,
  AdminClearances,
  AdminRegistrationReviews,
  AdminVeteransRequests,
  LeagueForm,
  nextChairContact,
} from './admin';
import { AdminInsightsPage, AdminLeagueDetailPage } from './insights';
import { parseSupport } from './support';
import { HelpProvider } from './help/HelpDrawer';
import {
  ClubHome,
  AffiliationForm,
  DocumentsView,
  CQIView,
  ClubFixturesView,
  ClubPlayersView,
  RequestPlayerForm,
  ClubClearancesView,
  ClubVeteransSquadView,
} from './club';
import { AdminPostponements, postponementAttentionCount } from './club-postponements';
import { Onboarding } from './onboarding';
import { AdminUmpiresView, mergeErrorMessage } from './umpires';
import { AdminScorersView, scorerMergeErrorMessage } from './scorers';
import { AuditActivityView } from './AuditLog';
import { OfficialSignupPage } from './OfficialSignupPage';
import {
  isErased,
  officialNameTakenMessage,
  officialWriteErrorMessage,
  pendingCount,
} from './officialsAdmin';
import { UmpireAppointmentsUpload } from './UmpireAppointmentsUpload';
import { ResyncDialog, isResyncRequired } from './ResyncDialog';

import { CaptainsReportView, CaptainsReportLinkPage } from './CaptainsReport';
import { AdminCaptainsReportsView } from './AdminCaptainsReports';
import { SquadSelectionLinkPage } from './SquadSelection';
import { DocRequestLinkPage } from './DocRequestLinkPage';
import { AdminSquadRequestsView } from './AdminSquadRequests';
import { AdminClubSignupsView } from './AdminClubSignups';
import { AdminResultPostsView, RESULT_POSTS_VIEW, useResultPostsNav } from './AdminResultPosts';
import { AdminMedicoachSyncView } from './AdminMedicoachSync';
import { erasureSummary } from './PlayerDetailModal';
import { clearanceRemindToast } from './clearance-remind-copy';
import {
  tenantQueryOptions,
  useFeature,
  useModule,
  useSeasonLabel,
  useTenantId,
  useVertical,
} from './branding';

/** The admin cancelled the medicoach-resync confirmation: the request is simply not sent. */
class ResyncCancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'ResyncCancelled';
  }
}

// Resolve the tenant before any query runs so x-tenant is attached to requests.
// ADR 0024: this is the PUBLIC ADDRESS LABEL the host presents (it keys x-tenant and the
// query cache). The tenant's internal ID can differ; it arrives on GET /tenant
// (`tenantConfig.tenant`, also useTenantId() in branding.ts) and is what memberships match.
const TENANT_SLUG = resolveTenantSlug();
setActiveTenant(TENANT_SLUG);
// Tag every frontend event with the tenant, mirroring the API's tagging — Sentry is
// one platform-wide project, so tenant is an event tag, not a project. Safe without a
// DSN: sentry.ts guards init, and setTag on an uninitialised SDK is a no-op. The host
// label is known now; the `tenant` tag (the internal ID) is set once GET /tenant loads.
Sentry.setTag('tenantLabel', TENANT_SLUG);

/* ─── HelpModal — support guidance + union office contacts ─── */
function HelpModal({ onClose, support }) {
  useEscapeClose(onClose);
  const t = useVertical().terms;
  // parseSupport (admin.jsx) is the single source of truth for splitting the
  // "Name · email" support string — same logic the edit modal uses.
  const contacts = support
    ? [{ ...parseSupport(support), role: t.office }]
    : [{ name: t.office, role: 'Support', email: '' }];
  return createPortal(
    <div className="task-modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="task-modal narrow" style={{ maxWidth: 560 }}>
        <div className="task-modal-head">
          <div className="task-modal-head-text">
            <div className="task-modal-head-eyebrow">Need Help</div>
            <div className="task-modal-head-title">
              Support &amp; <em>{t.union} office</em>
            </div>
          </div>
          <button className="task-modal-close" onClick={onClose} title="Close">
            <Icon.X />
          </button>
        </div>
        <div className="task-modal-body">
          <a
            href="/tutorials"
            target="_blank"
            rel="noopener noreferrer"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              padding: '14px 16px',
              marginBottom: 16,
              borderRadius: 10,
              border: '1px solid var(--line)',
              background: 'rgba(15,143,74,0.06)',
              textDecoration: 'none',
              color: 'inherit',
            }}
          >
            <span style={{ color: 'var(--teal-deep)' }}>
              <Icon.Form />
            </span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span
                style={{
                  display: 'block',
                  fontFamily: "'Montserrat',sans-serif",
                  fontSize: 13,
                  fontWeight: 700,
                  color: 'var(--ink)',
                }}
              >
                How to use the app
              </span>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                Watch short video tutorials
              </span>
            </span>
            <span style={{ color: 'var(--muted-2)' }}>
              <Icon.Arrow />
            </span>
          </a>
          <div
            style={{
              background: 'var(--paper)',
              borderRadius: 10,
              padding: '16px 18px',
              marginBottom: 16,
              border: '1px solid var(--line)',
            }}
          >
            <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55, color: 'var(--ink)' }}>
              If your {t.club} is missing one of the required documents, reach out to the {t.union}{' '}
              office.
            </p>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {contacts.map((c) => (
              <a
                key={c.email || c.name}
                href={c.email ? `mailto:${c.email}` : undefined}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 14,
                  padding: '14px 16px',
                  border: '1px solid var(--line)',
                  borderRadius: 10,
                  background: 'var(--white)',
                  textDecoration: 'none',
                  color: 'inherit',
                }}
              >
                <div
                  style={{
                    width: 38,
                    height: 38,
                    borderRadius: '50%',
                    flexShrink: 0,
                    background: 'rgba(15,143,74,0.12)',
                    color: 'var(--teal-deep)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontFamily: "'Montserrat',sans-serif",
                    fontSize: 13,
                    fontWeight: 700,
                  }}
                >
                  {c.name[0]}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      fontFamily: "'Montserrat',sans-serif",
                      fontSize: 13,
                      fontWeight: 700,
                      color: 'var(--ink)',
                    }}
                  >
                    {c.name}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{c.role}</div>
                  {c.email && (
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--teal-deep)',
                        marginTop: 2,
                        fontWeight: 500,
                      }}
                    >
                      {c.email}
                    </div>
                  )}
                </div>
                <span style={{ color: 'var(--muted-2)' }}>
                  <Icon.Mail />
                </span>
              </a>
            ))}
          </div>
          <div
            style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 14, fontStyle: 'italic' }}
          >
            Tip: include your {t.club} name and which document is outstanding so the office can help
            quickly.
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ─── Splash / status screens ─── */
function Splash({ message, action }: { message?: ReactNode; action?: ReactNode }) {
  return (
    <div className="ps-screen">
      <div className="ps-intro" style={{ textAlign: 'center' }}>
        <div className="ps-eyebrow">Smart Club Integration</div>
        <p className="ps-desc">{message}</p>
        {action}
      </div>
    </div>
  );
}

/**
 * Full-page state when the host names no tenant (GET /tenant → 404). On the shared
 * wildcard host every `<slug>.club.medicoach.co.za` resolves DNS-wise, so an unclaimed
 * or mistyped slug lands here instead of a half-broken app. So does a RETIRED address
 * (ADR 0024: a club that changed its web address), hence the "may have moved" line — which
 * deliberately never names or links the new address. Neutral-branded (no tenant theme
 * loaded) — never leaks another club's identity.
 */
function UnknownClub() {
  return (
    <Splash
      message={
        <>
          <strong style={{ display: 'block', color: 'var(--ink)', marginBottom: 8 }}>
            This club isn’t available
          </strong>
          Check the web address, or contact your union if you think it should be here.
          <span style={{ display: 'block', marginTop: 8 }}>
            The club may have moved to a new web address. Ask your club for its new address.
          </span>
        </>
      }
    />
  );
}

/* ─── Root ─── */
/**
 * Fallback shown when a single view throws during render, so one crashing screen shows a
 * recoverable message instead of blanking the whole app (as a stray `ReferenceError` once
 * did to the admin Fixtures tab). Used with `react-error-boundary`'s <ErrorBoundary>, which
 * resets on navigation via `resetKeys`.
 */
function ViewErrorFallback({ resetErrorBoundary }) {
  return (
    <div style={{ padding: 40, textAlign: 'center', color: 'var(--muted)' }}>
      <h2 style={{ fontSize: 18, color: 'var(--ink)', marginBottom: 8 }}>
        Something went wrong loading this view
      </h2>
      <p style={{ fontSize: 13, marginBottom: 16 }}>
        Try again, or pick another section from the menu. If it keeps happening, contact support.
      </p>
      <button className="btn btn-ink" onClick={resetErrorBoundary}>
        Try again
      </button>
    </div>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <BrowserRouter>
          <AppRoutes />
        </BrowserRouter>
      </AuthProvider>
    </QueryClientProvider>
  );
}

function AppRoutes() {
  const { status } = useAuth();
  // The public certificate check is tenant-INDEPENDENT: it runs on the platform verify host
  // (which may resolve to no tenant, or the wrong one) and themes itself from the
  // certificate's own tenant. So neither the host's /tenant theme nor its 404 screen applies.
  const { pathname } = useLocation();
  // The captain's-report link page (/r/<token>) is tenant-independent the same way: the token
  // names its tenant, and the page themes itself from that tenant.
  const onVerify =
    pathname === '/verify' ||
    pathname.startsWith('/verify/') ||
    pathname.startsWith('/r/') ||
    // The pre-match squad link (/sq/<token>) likewise names its own tenant.
    pathname.startsWith('/sq/') ||
    // …and so does a player's document-request link (/d/<token>).
    pathname.startsWith('/d/');

  // Tenant branding/config (public). Apply theme as soon as it loads.
  // retry the tenant config: it carries the league/district catalogue the authed app
  // derives everything from, so a transient failure here (previously retry:0) would
  // otherwise leave `tenantConfig` undefined and silently zero the leagues/teams breakdown.
  // A 404 is NOT transient: tenantQueryOptions doesn't retry it, and we show the dedicated
  // "unknown club" screen below.
  const tenantQuery = useQuery(tenantQueryOptions());
  useEffect(() => {
    if (tenantQuery.data?.branding && !onVerify) applyTheme(tenantQuery.data.branding);
  }, [tenantQuery.data, onVerify]);
  const tenantId = tenantQuery.data?.tenant;
  useEffect(() => {
    if (tenantId) Sentry.setTag('tenant', tenantId);
  }, [tenantId]);

  const tenantMissing = tenantQuery.error instanceof ApiError && tenantQuery.error.status === 404;
  if (tenantMissing && !onVerify) return <UnknownClub />;

  return (
    <Routes>
      {/* Public player registration — available with or without auth. */}
      <Route path="/register/:clubId" element={<RegisterPage />} />
      {/* Public club self-registration — the tenant-wide signup link. */}
      <Route path="/signup" element={<ClubSignupPage />} />
      {/* Public umpire / scorer self-registration — the per-role link from the Umpires and
          Scorers pages (the token names the role). */}
      <Route path="/officials/register" element={<OfficialSignupPage />} />
      {/* Public how-to-use-the-app tutorial videos (linked from chair onboarding + portal nav). */}
      <Route path="/tutorials" element={<TutorialsPage />} />
      {/* Public transfer-certificate check — the target of the certificate's QR code. */}
      <Route path="/verify" element={<VerifyCertificatePage />} />
      <Route path="/verify/:serial" element={<VerifyCertificatePage />} />
      {/* Public submit-once captain's report link (the token is the capability). */}
      <Route path="/r/:token" element={<CaptainsReportLinkPage />} />
      {/* Public pre-match squad link (editable until expiry; the token is the capability). */}
      <Route path="/sq/:token" element={<SquadSelectionLinkPage />} />
      {/* Public player document-request upload link (the token is the capability). */}
      <Route path="/d/:token" element={<DocRequestLinkPage />} />
      <Route
        path="/*"
        element={
          status === 'loading' ? (
            <Splash message="Loading…" />
          ) : status === 'signedIn' ? (
            // The tenant config carries the league/district catalogue; AuthedApp gates its
            // tenant-scoped console on it internally (after the operator branch, so the
            // tenant-INDEPENDENT platform portal is never blocked). Pass the error/retry
            // handle down for that gate.
            <AuthedApp
              tenantConfig={tenantQuery.data}
              tenantConfigError={tenantQuery.isError}
              onRetryTenantConfig={() => tenantQuery.refetch()}
            />
          ) : (
            <Login tenantConfig={tenantQuery.data} />
          )
        }
      />
    </Routes>
  );
}

/* ─── Authenticated app: loads tenant-scoped data + builds API-backed handlers ─── */
function AuthedApp({ tenantConfig, tenantConfigError, onRetryTenantConfig }) {
  const { memberships, email, signOutUser } = useAuth();
  const location = useLocation();
  const [toastShow, toastNode] = useToast();
  const authedTerms = useVertical().terms;
  const [showOnboarding, setShowOnboarding] = useStateApp(false);
  // null = closed; {} = create; a league object = edit
  const [showLeagueForm, setShowLeagueForm] = useStateApp(null);
  const [showHelp, setShowHelp] = useStateApp(false);
  // Medicoach sync: a regenerate/rebase that would orphan synced fixtures asks first
  // (ResyncDialog); the pending answer resolves the request that is waiting on it.
  const [resyncAsk, setResyncAsk] = useStateApp<{
    error: ApiError;
    action: 'regenerate' | 'rebase';
    resolve: (ok: boolean) => void;
  } | null>(null);
  function askResync(error: ApiError, action: 'regenerate' | 'rebase') {
    return new Promise<boolean>((resolve) => setResyncAsk({ error, action, resolve }));
  }
  function answerResync(ok: boolean) {
    resyncAsk?.resolve(ok);
    setResyncAsk(null);
  }

  // Memberships carry the tenant's INTERNAL ID, which since ADR 0024 can differ from the
  // host label (TENANT_SLUG), so match on the ID from the GET /tenant payload. Until that
  // payload has loaded there is no membership decision at all: the gates below wait for it
  // rather than bounce a renamed tenant's users to /platform or "No access".
  const tenantId: string | null = tenantConfig?.tenant ?? null;
  const membership = tenantId ? membershipFor(memberships, tenantId) : null;
  const role = routingRole(membership);
  const operator = isOperator(memberships);

  // Tag frontend errors with the same tenant/role context the API tags backend errors
  // with. No user identity (no email, no id): POPIA data minimisation, and sentry.ts drops
  // any `user` an event carries anyway. No-op without a DSN. Effect (not render) to avoid
  // side effects during render; runs before the early returns below so hook order is stable.
  useEffect(() => {
    if (!membership) return;
    if (tenantId) Sentry.setTag('tenant', tenantId);
    Sentry.setTag('role', role);
  }, [role, membership, tenantId]);

  // ── Data ──
  const clubsQuery = useQuery({
    queryKey: qk.clubs(),
    queryFn: api.getClubs,
    enabled: !!membership && role === 'admin',
  });
  const repClubQueries = useQueries({
    queries: (membership && role === 'club' ? membership.clubIds : []).map((id) => ({
      queryKey: qk.club(id),
      queryFn: () => api.getClub(id),
    })),
  });
  const seriesQuery = useQuery({
    queryKey: qk.series(),
    queryFn: api.getSeriesList,
    enabled: !!membership,
  });
  // Season runs (ADR 0008). Not part of the initial-load gate: a tenant with no
  // structured competition has none, and the fixtures page renders fine without them.
  const seasonRunsQuery = useQuery({
    queryKey: qk.seasonRuns(),
    queryFn: api.getSeasonRuns,
    enabled: !!membership && role === 'admin',
  });
  // The master ground list (ADR 0008 phase 2). Admin-only: reps read fixtures, which
  // already carry a denormalised venue name, so they never need the registry itself.
  // Admin-only setup config (structures) that deliberately isn't on the public
  // GET /tenant payload. Merged over `tenantConfig` below so consumers keep reading one
  // object.
  // Reps read it too, for the one field the club portal needs off it: the tenant's
  // travel-cost defaults (competitionDefaults.travel), which the anonymous payload omits.
  const tenantConfigQuery = useQuery({
    queryKey: qk.tenantConfig(),
    queryFn: api.getTenantConfig,
    enabled: !!membership,
  });
  const venuesQuery = useQuery({
    queryKey: qk.venues(),
    queryFn: api.getVenues,
    enabled: !!membership && role === 'admin',
  });
  const meQuery = useQuery({ queryKey: qk.me(), queryFn: api.getMe, enabled: !!membership });
  // Tenant roster for Team & Access (admins only). Not part of the initial-load gate —
  // the Team page handles its own loading/empty so the rest of the console renders immediately.
  const usersQuery = useQuery({
    queryKey: qk.users(),
    queryFn: api.getUsers,
    enabled: !!membership && role === 'admin',
  });

  // Platform operator portal — authenticated but tenant-INDEPENDENT, so it renders
  // before the tenant-membership gate and the tenant-data loading gates below (an
  // operator may hold no membership for this host's tenant at all).
  if (
    operator &&
    (location.pathname === '/platform' || location.pathname.startsWith('/platform/'))
  ) {
    return (
      <PlatformPortal
        userEmail={email}
        signOutUser={signOutUser}
        hasTenantConsole={!!membership}
        hostSlug={TENANT_SLUG}
        hostTenantId={tenantId}
      />
    );
  }

  // Gate the tenant-scoped console on the tenant config having loaded. Two reasons:
  // the membership decision below needs its internal ID (see `membership` above), and
  // everything after derives from it (`allLeagues = tenantConfig?.leagues ?? []`);
  // rendering with an undefined config silently collapses the catalogue to [], zeroing the
  // leagues/teams breakdown (every club league key becomes an "orphan") while the rest of
  // the page renders. This sits AFTER the operator/`/platform` branch on purpose — the
  // tenant-independent platform portal must never be blocked by a broken/absent config.
  // An operator whose host config fails to load goes home to the platform portal instead
  // (they may hold no membership here at all, so a Retry splash would dead-end them).
  if (!tenantConfig)
    return tenantConfigError && operator ? (
      <Navigate to="/platform" replace />
    ) : tenantConfigError ? (
      <Splash
        message={`Couldn't load configuration for this ${authedTerms.union}. Refresh to retry.`}
        action={
          <Btn tone="ink" size="sm" onClick={onRetryTenantConfig}>
            Retry
          </Btn>
        }
      />
    ) : (
      <Splash message="Loading…" />
    );

  if (!membership) {
    // An operator with no membership for this tenant isn't dead-ended on the
    // "not linked" splash — their home is the platform portal.
    if (operator) return <Navigate to="/platform" replace />;
    return (
      <div className="ps-screen">
        <div className="ps-intro" style={{ textAlign: 'center' }}>
          <h1 className="ps-title" style={{ fontSize: 22 }}>
            No access
          </h1>
          <p className="ps-desc">
            Your account isn&apos;t linked to{' '}
            {tenantConfig?.branding?.name ?? `this ${authedTerms.union}`}. If you registered a{' '}
            {authedTerms.club} through the signup link, the {authedTerms.union} office still has to
            approve it: you&apos;ll see your {authedTerms.club} the next time you sign in after
            that. Otherwise ask an administrator to invite you, or sign out and try another account.
          </p>
          <Btn tone="ink" size="sm" onClick={signOutUser}>
            Sign out
          </Btn>
        </div>
      </div>
    );
  }

  const clubs =
    role === 'admin' ? (clubsQuery.data ?? []) : repClubQueries.map((q) => q.data).filter(Boolean);
  const allSeries = seriesQuery.data ?? [];
  const users = usersQuery.data ?? [];
  // Leagues live in tenant config (admin-managed catalogue clubs opt into).
  const allLeagues = tenantConfig?.leagues ?? [];
  // Districts too (operator-managed); legacy tenants without the field fall back
  // to the shared constant — mirrors resolveDistricts on the API.
  const allDistricts = tenantConfig?.districts ?? DISTRICTS;
  // Season calendars (operator-managed, ADR 0008). Empty ⇒ the create-series form keeps
  // its legacy single start/end window, so a tenant with none configured is unaffected.
  const allCalendars = tenantConfig?.calendars ?? [];
  // Structures live only on the authenticated read; absent for reps, who never need them.
  const allStructures = tenantConfigQuery.data?.structures ?? [];
  // Competition defaults (ADR 0014): only travel cost and venue aliases survive, and only
  // the authenticated read carries them; absent ⇒ the built-in travel fallback.
  const competitionDefaults =
    tenantConfigQuery.data?.competitionDefaults ?? tenantConfig?.competitionDefaults;
  const allSeasonRuns = seasonRunsQuery.data ?? [];
  const allVenues = venuesQuery.data ?? [];
  // A FAILED fetch is not an empty registry, and the difference matters: the venues card
  // reads an empty list as "no grounds yet" and offers to sync every club ground in —
  // which, against a registry that actually has them, mints a duplicate of each with a
  // fresh id and hands the allocator twice the capacity. Same shape for structures ("that
  // competition points at a structure that no longer exists" about one that is fine) and
  // for season runs (a Start CTA whose duplicate guard checks an empty list). Pass the
  // failure down so those surfaces can say so instead of inviting the destructive action.
  const venuesFailed = venuesQuery.isError;
  const structuresFailed = tenantConfigQuery.isError;
  const seasonRunsFailed = seasonRunsQuery.isError;
  // Same reasoning for IN FLIGHT: these queries sit outside the initial-load gate, and
  // `?? []` above makes "still loading" indistinguishable from "empty" — which the fixtures
  // page would render as "No season running" with a live Start CTA. Loading, not failed.
  // `isPending` (not `isLoading`) so an offline admin's paused queries still count as
  // not-ready instead of rendering as empty.
  const seasonSetupLoading =
    venuesQuery.isPending || tenantConfigQuery.isPending || seasonRunsQuery.isPending;
  const onboarded = meQuery.data?.onboardingSeen ?? {};
  const submissionDeadline = tenantConfig?.submissionDeadline ?? SUBMISSION_DEADLINE_DEFAULT;

  const dataLoading =
    role === 'admin' ? clubsQuery.isLoading : repClubQueries.some((q) => q.isLoading);
  const dataError = role === 'admin' ? clubsQuery.isError : repClubQueries.some((q) => q.isError);
  // A 404 means the requested club is gone (deleted, or a stale membership) — not an outage.
  const dataErrorObj =
    role === 'admin' ? clubsQuery.error : repClubQueries.find((q) => q.isError)?.error;
  const clubNotFound = dataErrorObj instanceof ApiError && dataErrorObj.status === 404;
  // Wait for `me` too so `onboardingSeen` is known before the club portal's auto-open
  // onboarding effect runs — otherwise it races an unresolved /me, reads an empty map, and
  // re-opens the walkthrough every visit even after it's been dismissed/completed.
  if (dataLoading || seriesQuery.isLoading || meQuery.isLoading)
    return <Splash message={`Loading your ${authedTerms.clubs}…`} />;
  if (dataError || seriesQuery.isError)
    return (
      <Splash
        message={
          clubNotFound
            ? `That ${authedTerms.club} could not be found — it may have been removed. Sign out and choose another account.`
            : import.meta.env.VITE_LOCAL_AUTH === '1'
              ? 'Could not reach the local API. Is it running? Start it with `npm run dev:local`.'
              : `Could not load your ${authedTerms.clubs}. Refresh to retry.`
        }
        action={
          clubNotFound ? (
            <Btn tone="ink" size="sm" onClick={signOutUser}>
              Sign out
            </Btn>
          ) : null
        }
      />
    );

  // ── Series mutations (preserve prototype signatures; back with the API) ──
  const invalidate = (key) => queryClient.invalidateQueries({ queryKey: key });
  async function withToast(
    fn: () => Promise<any>,
    errMsg?: string,
    // Which copy the toast shows is `toastCopy`'s call (error-copy.ts); `invalidate` names
    // the queries a 409 refetches.
    opts: ToastCopyOptions & { invalidate?: any[] } = {},
  ) {
    try {
      const result = await fn();
      // The write left an audit entry: an open Activity page or History refreshes.
      invalidate(qk.audit());
      return result;
    } catch (err) {
      // A refused write can leave one too (a `failed` entry after a partial write).
      invalidate(qk.audit());
      const conflict = err instanceof ApiError && err.status === 409;
      // The admin cancelled a confirmation (ResyncCancelled): nothing to tell them.
      if (!(err instanceof ResyncCancelled)) toastShow(toastCopy(err, errMsg, opts), 'warn');
      if (conflict) {
        (opts.invalidate ?? [qk.clubs(), qk.series(), qk.tenant()]).forEach(invalidate);
      }
      // Flag so callers that rethrow (e.g. an upload UI) don't toast this a second time.
      if (err && typeof err === 'object') err.alreadyToasted = true;
      throw err;
    }
  }
  // updateSeries keeps the (id, updater) shape: apply the updater to the cached
  // series, then PATCH the computed value with its version (→ 409 on conflict).
  function updateSeries(seriesId, updater) {
    const cur = allSeries.find((s) => s.id === seriesId);
    // Always hand back a promise so callers can sequence on the write landing (open the
    // new row, toast success, close the editor) and surface the clash-gate 409 inline —
    // even on this early return where there is nothing to save.
    if (!cur) return Promise.resolve();
    const next = updater(cur);
    // Strip approval from generic edits: approval is toggled only via setApproved
    // (a dedicated, single-field write). Omitting it lets the server's gate recall a
    // draft series' approval whenever its fixtures are edited — so the admin must
    // re-approve before release. (A live series keeps its state, per the server rule.)
    // Strip withheld/revealedAt too: withholding is server-owned, chosen only at
    // release and changed only via reveal/recall. The server also drops them from a
    // whole-object PATCH, but omitting them here keeps a stale-tab edit from ever
    // carrying an out-of-date mask on the wire (ADR 0011).
    const { approved: _a, approvedAt: _aa, withheld: _w, revealedAt: _ra, ...rest } = next;
    // `rawConflict` surfaces the clash gate's actionable "Change blocked — …" copy in the
    // toast (a plain concurrency 409 still gets the friendly refresh line via
    // SERIES_CONFLICT_MESSAGE inside withToast). The chain is RETURNED with no trailing
    // swallow so a caller can react to the rejection (keep the editor open, show the
    // structured clashes inline); withToast has already toasted, so callers that only
    // needed the toast add their own `.catch(() => {})`.
    return withToast(
      () => api.patchSeries(seriesId, { ...rest, version: cur.version }),
      'Could not save fixtures',
      { rawConflict: true },
    ).then((res) => {
      // Non-blocking: added fixtures Match Centre can't be sent as creates await a carry.
      const notice = awaitingCarryNotice(res);
      if (notice) toastShow(notice, 'warn');
      return invalidate(qk.series());
    });
  }
  // Knockout Set team / revert (ADR 0018): one server action on one fixture side, pinned to
  // the cached version. Resolves once the series list has refetched, so the editor's next
  // Save already carries the new side and version; rejects (after the toast) on a 409.
  function setFixtureSide(seriesId, fixtureId, side, teamId) {
    const cur = allSeries.find((s) => s.id === seriesId);
    if (!cur) return Promise.reject(new Error('That series is no longer loaded — refresh.'));
    return withToast(
      () =>
        api.patchSeries(seriesId, {
          setSide: { fixtureId, side, teamId },
          version: cur.version,
        }),
      teamId ? 'Could not set the team' : 'Could not revert to the placeholder',
      { rawConflict: true },
    ).then(() => invalidate(qk.series()));
  }
  // Delete/duplicate/approve return the promise unswallowed (like setReleased): the caller
  // chains its success toast off success only and mops up the rejection itself — withToast
  // has already surfaced the error (ADR 0021 "Known, unchanged" toast bugs, fixed).
  function deleteSeries(seriesId) {
    return withToast(() => api.deleteSeriesReq(seriesId), 'Could not delete series').then(() =>
      invalidate(qk.series()),
    );
  }
  function duplicateSeries(seriesId) {
    return withToast(() => api.duplicateSeriesReq(seriesId), 'Could not duplicate series').then(
      () => invalidate(qk.series()),
    );
  }
  /**
   * Run a generate/rebase; when the server refuses because released fixtures are synced with
   * medicoach (409 `sync_resync_required`), list them in ResyncDialog and, only on confirm,
   * send it again with `allowResync: true`. Cancel throws ResyncCancelled (never toasted).
   */
  async function withResync<T>(
    action: 'regenerate' | 'rebase',
    send: (allowResync: { allowResync?: true }) => Promise<T>,
  ): Promise<T> {
    try {
      return await send({});
    } catch (err) {
      if (!isResyncRequired(err)) throw err;
      if (!(await askResync(err, action))) throw new ResyncCancelled();
      return send({ allowResync: true });
    }
  }
  /* ─── Season runs (ADR 0008) ─── */
  function createSeasonRun(run) {
    // A league with no setup, or whose structure or calendar is gone (400 setup_missing /
    // structure_missing / calendar_missing), or a label already running (409 season_exists)
    // gets copy that says what to do, not the generic refresh line. A 409 means this tab's
    // runs list missed a season, so that is what it refetches; the Start a season modal
    // refetches the setup itself on a 400.
    return withToast(() => api.createSeasonRun(run), 'Could not start the season', {
      errorMessage: startSeasonErrorMessage,
      invalidate: [qk.seasonRuns()],
    }).then((r) => {
      invalidate(qk.seasonRuns());
      return r;
    });
  }
  function patchSeasonRun(id, patch) {
    return withToast(() => api.patchSeasonRun(id, patch), 'Could not save the season', {
      invalidate: [qk.seasonRuns()],
      conflictMessage: seasonRunConflictMessage,
    }).then((r) => {
      invalidate(qk.seasonRuns());
      return r;
    });
  }
  function deleteSeasonRun(id) {
    withToast(() => api.deleteSeasonRunReq(id), 'Could not delete the season')
      .then(() => invalidate(qk.seasonRuns()))
      .catch(() => {});
  }
  // Adopt the live structure version (POST /season-runs/:id/rebase). A 409 names which
  // thing moved — the structure (reopen Review changes) or the run (refreshed) — rather
  // than the generic series-conflict line; any other 409 is shown as the server worded it.
  function rebaseSeasonRun(id, body) {
    return withToast(
      () =>
        withResync('rebase', (allowResync) => api.rebaseSeasonRun(id, { ...body, ...allowResync })),
      'Could not apply the structure',
      {
        invalidate: [qk.seasonRuns()],
        rawConflict: true,
        conflictMessage: seasonRunConflictMessage,
      },
    ).then((r) => {
      invalidate(qk.seasonRuns());
      return r;
    });
  }
  // A fresh read of ONE run, straight from the server — the rebase flow regenerates
  // stages one after another, and each generate patches the run with the version it was
  // handed, so every stage after the first needs the version the previous one left.
  function fetchSeasonRun(id) {
    return api.getSeasonRun(id);
  }
  /**
   * Materialise one stage into Series — one per group (ADR 0008), so every downstream
   * path (approval, release, broadcast, travel cost) is the existing tested one. The
   * server does the writing (`POST /season-runs/:id/stages/:specId/generate`, ADR 0014):
   * it records each group's seriesId on the run, so a re-generate replaces rather than
   * duplicates.
   */
  async function generateStageSeries(run, stage) {
    return withToast(
      () =>
        withResync('regenerate', (allowResync) =>
          generateStageSeriesInner(run, stage, allowResync),
        ),
      'Could not generate the fixtures',
      // A structured refusal (clash gate, released overwrite, awaiting entrants, does not
      // fit, missing block) names what to do; any other 409 is a
      // version race and keeps the generic refresh line. Both refetch (below).
      { invalidate: [qk.series(), qk.seasonRuns()], conflictMessage: seasonConflictMessage },
    ).catch((e) => {
      // Partial progress is possible — some groups may already have series. Refresh so
      // the stage card reflects what actually landed rather than the pre-click state.
      invalidate(qk.series());
      invalidate(qk.seasonRuns());
      throw e;
    });
  }
  // The server materialises the stage itself with the shared engine (ADR 0014); the
  // browser's materialisation only drives the preview.
  async function generateStageSeriesInner(run, stage, allowResync: { allowResync?: true } = {}) {
    // The Seasons panel asks "Regenerate a released schedule?" before calling here whenever
    // this cache shows any of the stage's series released — so a released series in the
    // cache means the admin has already confirmed. When the cache is stale (released
    // elsewhere since it loaded) this sends no confirmation, the server refuses with
    // `ReleasedOverwriteError` (a 409), withToast refreshes the queries, and the next click
    // prompts. The server, not this cache, decides what is released.
    const linked = new Set(
      (run.stages.find((x) => x.specId === stage.id)?.groups ?? []).map((g) => g.seriesId),
    );
    const confirmed = allSeries.some(
      (s) =>
        s.released &&
        ((s.seasonRunId === run.id && s.stageSpecId === stage.id) || linked.has(s.id)),
    );
    const { series, warnings = [] } = await api.generateStage(run.id, stage.id, {
      version: run.version,
      ...(confirmed ? { confirmReleasedOverwrite: true as const } : {}),
      ...allowResync,
    });
    invalidate(qk.series());
    invalidate(qk.seasonRuns());
    // A generate that succeeded with a caveat (a pool pairing drawn as a seeded bracket)
    // says so in the same toast, as a warning, rather than reading as a clean success.
    if (warnings.length)
      toastShow(`${stage.name} · ${series.length} series generated. ${warnings.join(' ')}`, 'warn');
    else toastShow(`${stage.name} · ${series.length} series generated`);
    return { warnings };
  }

  /**
   * Allocate venues across one series' fixtures.
   *
   * The ledger is built from EVERY series in the tenant, excluding this one — that is
   * what stops Premier Men 50 Over and Premier Men T20 double-booking the same ground on
   * the same Saturday, and what stops a side being scheduled twice in a day across two
   * competitions. Excluding this series lets a re-run move its own fixtures instead of
   * treating their current placements as conflicts.
   */
  function allocateSeriesVenues(series) {
    if (!allVenues.length) {
      toastShow(
        'There are no grounds to allocate yet. Add them in the Venues card on this page, then allocate again.',
        'warn',
      );
      return;
    }
    const ledger = buildLedger(allSeries, { excludeSeriesIds: [series.id] });
    // A side's home ground: the venue whose homeClubIds names its club, else the ground
    // recorded on the club itself (which is where the coordinates come from).
    const venueForClub = new Map();
    for (const v of allVenues)
      for (const cid of v.homeClubIds ?? []) if (!venueForClub.has(cid)) venueForClub.set(cid, v);
    const teamHome = (teamId) => {
      const t = resolveTeam(series, teamId, (id) => clubs.find((c) => c.id === id));
      const v = t.clubId ? venueForClub.get(t.clubId) : undefined;
      return {
        venueId: v?.id,
        lat: Number.isFinite(t.ground?.lat) ? t.ground.lat : v?.lat,
        lon: Number.isFinite(t.ground?.lon) ? t.ground.lon : v?.lon,
      };
    };
    const report = allocateVenues({
      fixtures: series.fixtures,
      venues: allVenues,
      teamHome,
      ledger,
    });
    // Announce the allocation only AFTER the write lands. The client ledger is
    // venueId-keyed while the server gate is name-keyed, so the server can refuse an
    // allocation the client thought clean (the clash gate runs on this released-series
    // write too); toasting "N of M allocated" up front would then contradict the
    // "Change blocked" toast withToast already showed. On rejection do nothing further.
    updateSeries(series.id, (cur) => ({ ...cur, fixtures: report.fixtures }))
      .then(() => {
        const placed = report.fixtures.length - report.unresolved;
        toastShow(
          `${placed} of ${report.fixtures.length} fixtures allocated` +
            (report.unresolved ? ` · ${report.unresolved} need a ground` : ''),
          report.unresolved ? 'warn' : undefined,
        );
        for (const w of report.warnings) toastShow(w, 'warn');
      })
      .catch(() => {});
  }

  /* ─── Venues (ADR 0008 phase 2) ─── */
  function saveVenue(venue) {
    return withToast(() => api.putVenue(venue.id, venue), 'Could not save the ground').then((v) => {
      invalidate(qk.venues());
      return v;
    });
  }
  function deleteVenue(id) {
    withToast(() => api.deleteVenueReq(id), 'Could not delete the ground')
      .then(() => invalidate(qk.venues()))
      .catch(() => {});
  }

  function setReleased(seriesId, value, withheld) {
    // Send the cached version so release/recall is race-safe (409 on conflict),
    // not silent last-write-wins. rawConflict: the server's 409s here carry copy the
    // admin must read — "Release blocked — N venue clash(es): …" from the clash gate,
    // or "series changed; refetch" on a genuine version race.
    // `withheld` is honoured ONLY on release (value === true); the server writes it only
    // on the false→true transition. Recall (value === false) sends no mask — the server
    // clears withheld/revealedAt (ADR 0011).
    const cur = allSeries.find((s) => s.id === seriesId);
    // Return the promise so the release dialog can chain its "released…" toast off success
    // only — a failed PATCH (clash gate, version race) rejects the chain and withToast has
    // already surfaced the error. The caller mops up the rejection with its own `.catch`.
    return withToast(
      () =>
        api.patchSeries(seriesId, {
          released: value,
          ...(value && withheld ? { withheld } : {}),
          version: cur?.version,
        }),
      'Could not update release',
      {
        rawConflict: true,
        // An unapproved series is a 400 with a code; say what to do rather than
        // "Could not update release".
        errorMessage: (e) =>
          e instanceof ApiError && e.code === 'not_approved' ? releaseErrorMessage(e) : null,
      },
    ).then(() => invalidate(qk.series()));
  }
  // Reveal one or more withheld fields on a released series (per-field, whole series).
  // An action key computed server-side from the CURRENT withheld set — never a whole-
  // object write — so a stale tab can't un-reveal or re-withhold. rawConflict: the
  // server's 409s ("series is not released", "nothing withheld for venue") are copy the
  // admin must read. Returns the promise so the caller can chain a toast (ADR 0011).
  function revealSeries(seriesId, fields) {
    const cur = allSeries.find((s) => s.id === seriesId);
    // Return the promise WITHOUT swallowing: the caller chains a success toast off it, so
    // the chain must reject on a failed PATCH (a 409) rather than resolve. withToast has
    // already surfaced the error toast; the caller's own `.catch` mops up the rejection.
    return withToast(
      () => api.patchSeries(seriesId, { reveal: fields, version: cur?.version }),
      'Could not reveal',
      { rawConflict: true },
    ).then(() => invalidate(qk.series()));
  }
  // Approve / unapprove a series for release (single-field write so a fixture edit
  // can independently recall approval server-side). Returns the promise so callers
  // can chain a toast.
  function setApproved(seriesId, value) {
    const cur = allSeries.find((s) => s.id === seriesId);
    return withToast(
      () => api.patchSeries(seriesId, { approved: value, version: cur?.version }),
      'Could not update approval',
    ).then(() => invalidate(qk.series()));
  }
  function setSubmissionDeadline(iso) {
    // Returned raw (no .catch swallow) so the deadline modal stays open on a failed save.
    return withToast(
      () => api.putTenantConfig({ submissionDeadline: iso }),
      'Could not save deadline',
    ).then(() => invalidate(qk.tenant()));
  }
  function saveOrgName(name) {
    const trimmed = (name || '').trim();
    if (!trimmed) return Promise.reject(new Error('name required'));
    // Branding is replaced wholesale by PUT /tenant/config (shallow merge), so spread the
    // current branding (incl. copy.support) and override only the name to avoid clobbering.
    return withToast(
      () => api.putTenantConfig({ branding: { ...tenantConfig?.branding, name: trimmed } }),
      'Could not save organisation name',
    ).then(() => invalidate(qk.tenant()));
  }
  function setSupportContact({ name, email }) {
    // Return the chain raw (no .catch swallow) so the edit modal's own .catch
    // sees a failed save — otherwise it would show "updated" and close on error.
    return withToast(
      () => api.putSupportContact({ name, email }),
      'Could not save support contact',
    ).then(() => invalidate(qk.tenant()));
  }
  function setOnboarded(updater) {
    const next = typeof updater === 'function' ? updater(onboarded) : updater;
    api
      .patchMe({ onboardingSeen: next })
      .then(() => invalidate(qk.me()))
      .catch(() => {});
  }
  // ── League mutations: leagues are a config array, written whole via PUT /tenant/config. ──
  function onCreateLeague(league) {
    if (allLeagues.some((l) => l.key === league.key)) {
      toastShow('A league with that name already exists.', 'warn');
      return Promise.reject(new Error('duplicate league key'));
    }
    const next = [...allLeagues, league];
    return withToast(() => api.putTenantConfig({ leagues: next }), 'Could not create league').then(
      (cfg) => {
        invalidate(qk.tenant());
        return cfg;
      },
    );
  }
  function updateLeague(key, patch) {
    const cur = allLeagues.find((l) => l.key === key);
    if (!cur) return Promise.resolve();
    const merged = { ...cur, ...patch, key: cur.key }; // key is immutable
    const next = allLeagues.map((l) => (l.key === key ? merged : l));
    return withToast(() => api.putTenantConfig({ leagues: next }), 'Could not save league').then(
      () => invalidate(qk.tenant()),
    );
  }
  function deleteLeague(key) {
    const next = allLeagues.filter((l) => l.key !== key);
    return withToast(() => api.putTenantConfig({ leagues: next }), 'Could not delete league')
      .then(() => {
        invalidate(qk.tenant());
        invalidate(qk.clubs());
      })
      .catch(() => {});
  }

  return (
    <>
      <Routes>
        <Route
          path="/"
          element={
            <Navigate
              to={role === 'admin' ? '/admin/dashboard' : `/club/${membership.clubIds[0] ?? ''}`}
              replace
            />
          }
        />
        <Route
          path="/admin/*"
          element={
            role === 'admin' ? (
              <Shell
                role="admin"
                {...{
                  clubs,
                  users,
                  allSeries,
                  seriesData: seriesQuery.data,
                  seriesUpdatedAt: seriesQuery.dataUpdatedAt,
                  allLeagues,
                  allDistricts,
                  allCalendars,
                  allSeasonRuns,
                  allVenues,
                  allStructures,
                  competitionDefaults,
                  venuesFailed,
                  structuresFailed,
                  seasonRunsFailed,
                  seasonSetupLoading,
                  saveVenue,
                  deleteVenue,
                  allocateSeriesVenues,
                  createSeasonRun,
                  patchSeasonRun,
                  deleteSeasonRun,
                  rebaseSeasonRun,
                  fetchSeasonRun,
                  generateStageSeries,
                  toastShow,
                  onboarded,
                  setOnboarded,
                  showOnboarding,
                  setShowOnboarding,
                  showLeagueForm,
                  setShowLeagueForm,
                  showHelp,
                  setShowHelp,
                  submissionDeadline,
                  setSubmissionDeadline,
                  setSupportContact,
                  saveOrgName,
                  updateSeries,
                  setFixtureSide,
                  deleteSeries,
                  duplicateSeries,
                  setReleased,
                  revealSeries,
                  setApproved,
                  onCreateLeague,
                  updateLeague,
                  deleteLeague,
                  withToast,
                  invalidate,
                  membership,
                  tenantConfig,
                  userEmail: email,
                  signOutUser,
                }}
              />
            ) : (
              <Navigate to={`/club/${membership.clubIds[0] ?? ''}`} replace />
            )
          }
        />
        <Route
          path="/club/:clubId/*"
          element={
            // Role guard, symmetric with /admin/* above (see clubRouteRedirect): admins
            // manage clubs via /admin/clubs/:id, never the rep portal, so an admin left on
            // a /club URL (e.g. an in-tab sign-out→sign-in from a rep session, which does
            // not re-run the "/" role redirect) is bounced to the admin dashboard instead
            // of rendering the club shell.
            clubRouteRedirect(role) ? (
              <Navigate to={clubRouteRedirect(role)} replace />
            ) : (
              <Shell
                role="club"
                {...{
                  clubs,
                  allSeries,
                  seriesData: seriesQuery.data,
                  seriesUpdatedAt: seriesQuery.dataUpdatedAt,
                  allLeagues,
                  allDistricts,
                  allCalendars,
                  allSeasonRuns,
                  allVenues,
                  allStructures,
                  competitionDefaults,
                  venuesFailed,
                  structuresFailed,
                  seasonRunsFailed,
                  seasonSetupLoading,
                  saveVenue,
                  deleteVenue,
                  allocateSeriesVenues,
                  createSeasonRun,
                  patchSeasonRun,
                  deleteSeasonRun,
                  rebaseSeasonRun,
                  fetchSeasonRun,
                  generateStageSeries,
                  toastShow,
                  onboarded,
                  setOnboarded,
                  showOnboarding,
                  setShowOnboarding,
                  showLeagueForm,
                  setShowLeagueForm,
                  showHelp,
                  setShowHelp,
                  submissionDeadline,
                  setSubmissionDeadline,
                  setSupportContact,
                  saveOrgName,
                  updateSeries,
                  deleteSeries,
                  duplicateSeries,
                  setReleased,
                  revealSeries,
                  setApproved,
                  onCreateLeague,
                  updateLeague,
                  deleteLeague,
                  withToast,
                  invalidate,
                  membership,
                  tenantConfig,
                  userEmail: email,
                  signOutUser,
                }}
              />
            )
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      {toastNode}
      {resyncAsk && (
        <ResyncDialog
          error={resyncAsk.error}
          action={resyncAsk.action}
          onCancel={() => answerResync(false)}
          onConfirm={() => answerResync(true)}
        />
      )}
      {showHelp && (
        <HelpModal
          onClose={() => setShowHelp(false)}
          support={tenantConfig?.branding?.copy?.support}
        />
      )}
    </>
  );
}

// Query-key roots skipped by the refetch-on-navigation invalidate below.
// Consistency guards: 'clubs'/'club' are GSI-seeded via setQueryData (updateClub/addNote) so
// an immediate refetch can revert a just-saved edit; 'tenant' honours branding's
// staleTime:Infinity "cache hits only" contract.
// Heavy aggregates: 'clearances-all'/'demographics' are N+1 enrichment endpoints (each row
// enriched via getUser) shown on only one admin view each — refetching them on every sidebar
// click is wasteful, so they ride the 30s staleTime + focus-refetch instead.
const NAV_REFETCH_SKIP = new Set(['clubs', 'club', 'tenant', 'clearances-all', 'demographics']);

function Shell({
  role,
  clubs,
  users = [],
  allSeries,
  // When GET /series last succeeded (the query's dataUpdatedAt): settles corrections whose
  // result arrived while their own refetch failed.
  seriesUpdatedAt = 0,
  // GET /series's data as the query holds it (undefined while none), for settling corrections.
  seriesData = undefined,
  allLeagues,
  allDistricts = DISTRICTS,
  allCalendars = [],
  allSeasonRuns = [],
  allVenues = [],
  allStructures = [],
  competitionDefaults = undefined,
  venuesFailed = false,
  structuresFailed = false,
  seasonRunsFailed = false,
  seasonSetupLoading = false,
  saveVenue,
  deleteVenue,
  allocateSeriesVenues,
  createSeasonRun,
  patchSeasonRun,
  deleteSeasonRun,
  rebaseSeasonRun,
  fetchSeasonRun,
  generateStageSeries,
  toastShow,
  onboarded,
  setOnboarded,
  showOnboarding,
  setShowOnboarding,
  showLeagueForm,
  setShowLeagueForm,
  showHelp,
  setShowHelp,
  submissionDeadline,
  setSubmissionDeadline,
  setSupportContact,
  saveOrgName,
  updateSeries,
  setFixtureSide = undefined,
  deleteSeries,
  duplicateSeries,
  setReleased,
  revealSeries,
  setApproved,
  onCreateLeague,
  updateLeague,
  deleteLeague,
  withToast,
  invalidate,
  membership,
  tenantConfig,
  userEmail,
  signOutUser,
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const routeParams = useParams();
  // Operator shortcut into the cross-tenant /platform portal — rendered only for
  // holders of the platform membership (unobtrusive: one item, own nav section).
  const { memberships: authMemberships } = useAuth();
  const showOperatorNav = isOperator(authMemberships);
  const branding = tenantConfig?.branding;
  // The tenant's travel-cost defaults for the club portal's estimates (ADR 0014).
  const travel = resolveCompetitionDefaults({ competitionDefaults }).travel;
  // Union office email for mailto actions — parsed from the tenant support copy
  // slot via the shared parseSupport helper, so it stays correct per tenant.
  const unionEmail = parseSupport(branding?.copy?.support).email;
  // Per-tenant compliance-doc catalogue (ADR 0009). Absent ⇒ the shared default list —
  // same fallback shape as allDistricts above — so a legacy tenant's behaviour is unchanged.
  const requiredDocs = tenantConfig?.requiredDocs ?? DEFAULT_REQUIRED_DOCS;
  // Sport-vertical modules: a disabled module's nav items, views and always-on queries are
  // dropped (the API 403s its routes), so e.g. a football tenant never fetches clearances.
  const vertical = useVertical();
  const terms = vertical.terms;
  const seasonLabel = useSeasonLabel();
  // The host tenant's internal ID (matched against registry rows by the client switcher).
  const hostTenantId = useTenantId();
  const veteransOn = useModule('veterans');
  const cqiOn = useModule('cqi');
  const complianceOn = useModule('compliance');
  // Medicoach fixture/result sync (ADR 0016): the admin "Medicoach sync" page.
  const medicoachSyncOn = useFeature('medicoachSync');
  // Pre-match captain squad links ride the medicoach sync run (default off per tenant).
  const squadLinksFlag = useFeature('preMatchSquadLinks');
  const squadLinksOn = medicoachSyncOn && squadLinksFlag;
  // Weekend results posts (operator-enabled per tenant): the admin "Results posts" page.
  const resultPostsNav = useResultPostsNav(role === 'admin');
  const resultPostsOn = resultPostsNav.length > 0;
  const clearancesOn = useModule('clearances');

  // ── Derive clubId from URL ──
  let clubId;
  if (role === 'club') {
    clubId = routeParams.clubId;
  } else {
    const m = location.pathname.match(/^\/admin\/clubs\/([^/]+)/);
    clubId = m ? m[1] : (clubs[0]?.id ?? '');
  }
  // League drill-down key from /admin/insights/leagues/<key> (URL-encoded league key).
  // Guarded decode: a hand-typed bad escape ("100%") must not URIError mid-render.
  const lkm = location.pathname.match(/^\/admin\/insights\/leagues\/([^/]+)/);
  let activeLeagueKey = '';
  if (lkm) {
    try {
      activeLeagueKey = decodeURIComponent(lkm[1]);
    } catch {
      activeLeagueKey = lkm[1];
    }
  }

  const activeClub = useMemoApp(
    () => clubs.find((c) => c.id === clubId) || clubs[0],
    [clubs, clubId],
  );

  // ── Player roster + clearance state/data (lives here, where clubId is known) ──
  const [showRequestPlayer, setShowRequestPlayer] = useStateApp(false);
  const [busyClearanceId, setBusyClearanceId] = useStateApp(null);
  // Which admin action is in flight for busyClearanceId, so the card can label the
  // right button ('Rejecting…' vs 'Issuing…') instead of greying Reject while the
  // Override button reads "Issuing…". (approveClearance is the club-rep view — it
  // sets only busyClearanceId and needs no action kind.)
  const [busyClearanceAction, setBusyClearanceAction] = useStateApp<
    'reject' | 'override' | 'reassign' | 'reopen' | 'revoke' | 'remind' | null
  >(null);
  const [busyReviewId, setBusyReviewId] = useStateApp(null);
  // Which veterans request (id) is mid-action, and which action, so the admin table can label
  // the busy button (ADR 0013).
  const [busyVetReqId, setBusyVetReqId] = useStateApp(null);
  const [busyVetReqAction, setBusyVetReqAction] = useStateApp<'accept' | 'decline' | null>(null);
  // The veterans squad-selection request (accept/decline/withdraw) currently in flight, so the
  // inbox/squad buttons can show a pending label (ADR 0013). The finder's Request button tracks
  // its own local busy inside the squad view (it has no request id yet).
  const [busyVeteransId, setBusyVeteransId] = useStateApp<string | null>(null);
  // Signup-link share modal, lifted to Shell (which persists across admin views)
  // so empty-state buttons can open it in one click: set true + route to the
  // clubs list, where AdminClubsList renders it.
  const [showShareLink, setShowShareLink] = useStateApp(false);

  // The signed-in user's profile (App already loaded it: same cache entry, no extra fetch).
  const meQuery = useQuery({ queryKey: qk.me(), queryFn: api.getMe });
  const playersQuery = useQuery({
    queryKey: qk.players(clubId),
    queryFn: () => api.getPlayers(clubId),
    enabled: role === 'club' && !!clubId,
  });
  const clearancesQuery = useQuery({
    queryKey: qk.clearances(clubId),
    queryFn: () => api.getClearances(clubId),
    enabled: role === 'club' && !!clubId && clearancesOn,
  });
  const clubDirectoryQuery = useQuery({
    queryKey: qk.clubDirectory(),
    queryFn: api.getClubDirectory,
    enabled: role === 'club',
  });
  // Veterans squad-selection requests for this club (ADR 0013): inbound (it is the primary club,
  // it must confirm) + outbound (it is the veterans club that asked). Drives the "Veterans squad"
  // nav badge, the gold dot on Players, and the inbox/squad views.
  const veteransRequestsQuery = useQuery({
    queryKey: qk.veteransRequests(clubId),
    queryFn: () => api.getVeteransRequests(clubId),
    enabled: role === 'club' && !!clubId && veteransOn,
  });
  // Fixture postponements (ADR 0015): the club's inbound + outbound requests (Fixtures inbox +
  // nav badge) and the admin's tenant-wide list (nav badge; the view reads the same key).
  const postponementsQuery = useQuery({
    queryKey: qk.postponements(clubId),
    queryFn: () => api.getPostponements(clubId),
    enabled: role === 'club' && !!clubId,
  });
  // Medicoach sync (ADR 0016/0018): the nav badge counts what waits on an admin — held schedule
  // changes, player reviews, players waiting for a team. Same query (and cache) as the page.
  const medicoachStatusQuery = useQuery({
    queryKey: qk.medicoachSync(),
    queryFn: api.getMedicoachSyncStatus,
    enabled: role === 'admin' && medicoachSyncOn,
  });
  const medicoachAttention = medicoachStatusQuery.data?.attention?.total ?? 0;
  const allPostponementsQuery = useQuery({
    queryKey: qk.allPostponements(),
    queryFn: () => api.getAllPostponements(),
    enabled: role === 'admin',
  });
  const allClearancesQuery = useQuery({
    queryKey: qk.allClearances(),
    queryFn: api.getAllClearances,
    enabled: role === 'admin' && clearancesOn,
  });
  // Tenant-wide club signup link (admin) — drives the share modal + Settings card.
  const signupLinkQuery = useQuery({
    queryKey: qk.signupLink(),
    queryFn: api.getClubSignupLink,
    enabled: role === 'admin',
  });
  // Club signups waiting for approval (security plan Task 1.2): drives the nav badge.
  const clubSignupsQuery = useQuery({
    queryKey: qk.clubSignups(),
    queryFn: api.listClubSignups,
    enabled: role === 'admin',
  });
  // Every registration review in the tenant (admin console): off-system alerts.
  const allReviewsQuery = useQuery({
    queryKey: qk.allRegistrationReviews(),
    queryFn: api.getAllRegistrationReviews,
    enabled: role === 'admin' && clearancesOn,
  });
  // Every veterans squad-selection request in the tenant (admin oversight, ADR 0013).
  const allVeteransRequestsQuery = useQuery({
    queryKey: qk.allVeteransRequests(),
    queryFn: api.getAllVeteransRequests,
    enabled: role === 'admin' && veteransOn,
  });
  // Anonymised player demographics for Insights + the league drill-down (admin only;
  // reps never reach /admin/*). Undefined until loaded — the card is simply skipped.
  const demographicsQuery = useQuery({
    queryKey: qk.demographics(),
    queryFn: api.getDemographics,
    enabled: role === 'admin',
  });
  const players = playersQuery.data ?? [];
  const clearances = clearancesQuery.data ?? { incoming: [], outbound: [] };
  const veteransRequests = veteransRequestsQuery.data ?? { inbound: [], outbound: [] };
  const clubDirectory = clubDirectoryQuery.data ?? [];
  const allClearances = allClearancesQuery.data ?? [];
  const allReviews = allReviewsQuery.data ?? [];
  const allVeteransRequests = allVeteransRequestsQuery.data ?? [];
  const signupLink = signupLinkQuery.data?.clubSignupLink ?? null;

  // ── Umpire allocation (admin) ──
  // The registry with contacts; appointments ride on GET /series as each fixture's
  // `officials`, so saving one refetches the series list rather than a separate query.
  // Admins get the full registry; club members (cricket) the names-only list the captain's
  // report's "a different umpire stood" picker offers.
  const umpiresQuery = useQuery({
    queryKey: qk.umpires(),
    queryFn: api.getUmpires,
    enabled: role === 'admin' || vertical.sport === 'cricket',
  });
  const allUmpires = umpiresQuery.data ?? [];
  // Captain's reports (union office view + the Umpires page's rating averages).
  const captainsReportsQuery = useQuery({
    queryKey: qk.captainsReports(),
    queryFn: () => api.getCaptainsReports(),
    enabled: role === 'admin' && vertical.sport === 'cricket',
  });
  const allCaptainsReports = captainsReportsQuery.data ?? [];
  // ── Scorer allocation (admin) ── the union's register; appointments ride on GET /series
  // as each fixture's `officials.scorers`, like umpires.
  const scorersQuery = useQuery({
    queryKey: qk.scorers(),
    queryFn: api.getScorers,
    enabled: role === 'admin' && vertical.sport === 'cricket',
  });
  const allScorers = scorersQuery.data ?? [];
  function saveScorers(seriesId: string, fixtureId: string, scorerIds: string[]) {
    return withToast(
      () => api.putFixtureScorers(seriesId, fixtureId, scorerIds),
      'Could not save the scorers',
    ).then(() => invalidate(qk.series()));
  }
  function createScorer(body: Partial<Scorer>): Promise<Scorer> {
    return withToast(() => api.createScorer(body), 'Could not add the scorer', {
      // Name already on the register: say who holds it, not the generic race line.
      errorMessage: (e) => officialNameTakenMessage('scorer', e, 'add'),
      rawConflict: true,
    }).then((x) => {
      invalidate(qk.scorers());
      return x;
    });
  }
  function patchScorer(id: string, body: Partial<Scorer>) {
    return withToast(() => api.patchScorer(id, body), 'Could not save the scorer', {
      // A deleted (erased) or still-pending scorer refuses the write: say why; the 409 refetches.
      errorMessage: (e) =>
        officialNameTakenMessage('scorer', e, 'edit') ?? officialWriteErrorMessage('scorer', e),
      rawConflict: true,
      invalidate: [qk.scorers()],
    }).then(() => {
      invalidate(qk.scorers());
    });
  }
  function mergeScorer(sourceId: string, targetId: string) {
    return withToast(() => api.mergeScorer(sourceId, targetId), 'Could not merge the scorers', {
      errorMessage: (e) => scorerMergeErrorMessage(e) ?? officialWriteErrorMessage('scorer', e),
      invalidate: [qk.scorers(), qk.series()],
    }).then((res) => {
      toastShow(`Merged — ${res.repointed} appointment(s) moved to ${res.target.displayName}`);
      invalidate(qk.scorers());
      invalidate(qk.series());
    });
  }
  // Result confirmation: errors are the caller's (a 409 result_changed is shown in place,
  // with the newer result, not as a generic toast).
  function confirmResult(seriesId: string, fixtureId: string, recordedAt: string) {
    return api
      .confirmResult(seriesId, fixtureId, recordedAt)
      .finally(() => invalidate(qk.series()));
  }
  // Polls started by result corrections run under this controller; it is aborted (and
  // replaced) on unmount, sign-out (the user changes) or a tenant switch, so no poll keeps
  // refetching for a session that has gone.
  const correctionPollAbort = useRef(new AbortController());
  // Corrections whose result had not synced back when their poll gave up (card notice).
  const [correctionsAwaitingSync, setCorrectionsAwaitingSync] = useStateApp<Record<string, string>>(
    {},
  );
  // Corrections medicoach accepted whose result smart club may not hold yet: laid over the
  // series on the Fixtures hub (result-correction/optimistic.ts), so no refetch meanwhile can
  // show the old result. Each goes once the data holds it, the poll gives up, or the session ends.
  const [pendingCorrections, setPendingCorrections] = useStateApp<PendingCorrections>({});
  useEffect(() => {
    const ctrl = new AbortController();
    correctionPollAbort.current = ctrl;
    setCorrectionsAwaitingSync({});
    setPendingCorrections({});
    return () => ctrl.abort();
  }, [hostTenantId, userEmail, setCorrectionsAwaitingSync, setPendingCorrections]);
  const seriesWithCorrections = useMemoApp(
    () => overlayPendingCorrections(allSeries, pendingCorrections),
    [allSeries, pendingCorrections],
  );
  // Settled against the query's own data (undefined while there is none), never `allSeries`'
  // `?? []`: an empty stand-in would prune every pending correction as "left the series".
  useSettledCorrections(seriesData, pendingCorrections, setPendingCorrections, seriesUpdatedAt);
  // "Sync now" from a Results card: the medicoach page's pull, then the series refetched.
  async function syncNowForResults() {
    const r = await api.medicoachSyncNow();
    await invalidate(qk.series());
    return r;
  }
  // Result correction (contract §9): the dialog shows refusals itself. On success the corrected
  // result is laid over the card at once (confirmed for this admin, as the API will show it),
  // while the API's queued sync run brings it back: `reconcileCorrection` polls the fixture's
  // result alone (3, 6, 12, 24 s apart: 45 s in all), then refetches the series once. If it is
  // not back by then, the stand-in goes and the card says "Saved in Medicoach" with Sync now.
  async function submitResultCorrection(
    seriesId: string,
    fixtureId: string,
    body: ResultCorrectionSubmitBody,
  ) {
    // Captured BEFORE the request: a sign-out or tenant switch while it is in flight aborts it,
    // so a late answer never lays a stand-in over another session's data.
    const signal = correctionPollAbort.current.signal;
    const res = await api.submitResultCorrection(seriesId, fixtureId, body);
    invalidate(qk.audit());
    // The API keeps the name given as the admin's displayName: prefill it next time.
    invalidate(qk.me());
    const omit =
      (k: string) =>
      <T,>(m: Record<string, T>) => {
        if (!(k in m)) return m;
        const next = { ...m };
        delete next[k];
        return next;
      };
    void reconcileCorrection({
      seriesId,
      fixtureId,
      res,
      by: { label: userEmail || 'Admin', at: new Date().toISOString() },
      cancelSeries: () => queryClient.cancelQueries({ queryKey: qk.series() }),
      refetchSeries: () => invalidate(qk.series()),
      getStamp: async () => (await api.getFixtureResultStamp(seriesId, fixtureId))?.recordedAt,
      addPending: (k, p) => setPendingCorrections((m) => ({ ...m, [k]: p })),
      dropPending: (k, recordedAt) =>
        setPendingCorrections((m) => (m[k]?.corrected.recordedAt === recordedAt ? omit(k)(m) : m)),
      // After `cancelSeries` (reconcile): no fetch begun before this stamp can still land, so
      // the next `dataUpdatedAt` past it is from a fetch that started after the result stored.
      markArrived: (k, recordedAt) =>
        setPendingCorrections((m) =>
          m[k]?.corrected.recordedAt === recordedAt
            ? { ...m, [k]: { ...m[k], arrivedAt: Date.now() } }
            : m,
        ),
      markAwaiting: (k, expected) => setCorrectionsAwaitingSync((m) => ({ ...m, [k]: expected })),
      clearAwaiting: (k) => setCorrectionsAwaitingSync(omit(k)),
      signal,
    });
    return res;
  }
  function unconfirmResult(seriesId: string, fixtureId: string) {
    return withToast(
      () => api.unconfirmResult(seriesId, fixtureId),
      'Could not withdraw the confirmation',
    ).then(() => invalidate(qk.series()));
  }
  function saveOfficials(seriesId: string, fixtureId: string, umpireIds: string[]) {
    return withToast(
      () => api.putFixtureOfficials(seriesId, fixtureId, umpireIds),
      'Could not save the umpires',
    ).then(() => invalidate(qk.series()));
  }
  function createUmpire(body: Partial<Umpire>): Promise<Umpire> {
    return withToast(() => api.createUmpire(body), 'Could not add the umpire', {
      // Name already on the register: say who holds it, not the generic race line.
      errorMessage: (e) => officialNameTakenMessage('umpire', e, 'add'),
      rawConflict: true,
    }).then((u) => {
      invalidate(qk.umpires());
      return u;
    });
  }
  function patchUmpire(id: string, body: Partial<Umpire>) {
    return withToast(() => api.patchUmpire(id, body), 'Could not save the umpire', {
      // A deleted (erased) or still-pending umpire refuses the write: say why; the 409 refetches.
      errorMessage: (e) =>
        officialNameTakenMessage('umpire', e, 'edit') ?? officialWriteErrorMessage('umpire', e),
      rawConflict: true,
      invalidate: [qk.umpires()],
    }).then(() => {
      invalidate(qk.umpires());
      invalidate(qk.series());
    });
  }
  function mergeUmpire(sourceId: string, targetId: string) {
    // An umpire already merged elsewhere (a stale page) says where it went, and the 409
    // refreshes the list so its row shows "Merged into …".
    return withToast(() => api.mergeUmpire(sourceId, targetId), 'Could not merge the umpires', {
      errorMessage: (e) => mergeErrorMessage(e) ?? officialWriteErrorMessage('umpire', e),
      invalidate: [qk.umpires(), qk.series()],
    }).then((res) => {
      toastShow(`Merged — ${res.repointed} appointment(s) moved to ${res.target.displayName}`);
      invalidate(qk.umpires());
      invalidate(qk.series());
    });
  }

  // ── Officials: Pending queue, Delete (erase) and the self-registration link ──
  // Errors are the views' to show (an Approve clash or a contact choice is answered in place);
  // a 409/404 still refetches the register so a stale row corrects itself.
  function officialAdminProps(role: api.OfficialRole) {
    const key = role === 'umpire' ? qk.umpires() : qk.scorers();
    const refetchOn = (err: unknown) => {
      if (
        err instanceof ApiError &&
        (err.status === 404 || err.status === 409) &&
        err.code !== 'contact_choice_required'
      )
        invalidate(key);
      throw err;
    };
    return {
      onApprove: (id: string, submittedAt: string) =>
        api.approveOfficial(role, id, submittedAt).then(() => invalidate(key), refetchOn),
      onMergePending: (
        id: string,
        targetId: string,
        submittedAt: string,
        contact?: api.ContactChoice,
      ) =>
        api.mergePendingOfficial(role, id, targetId, submittedAt, contact).then((res) => {
          invalidate(key);
          invalidate(qk.series());
          return res;
        }, refetchOn),
      onErase: (id: string) =>
        api.eraseOfficial(role, id).then((res) => {
          // Vacated appointments ride on GET /series; report snapshots name umpires.
          invalidate(key);
          invalidate(qk.series());
          if (role === 'umpire') invalidate(qk.captainsReports());
          return res;
        }, refetchOn),
      loadErasePreview: (id: string) => api.getOfficialErasePreview(role, id),
      signupLink: {
        load: () => api.getOfficialSignupLink(role),
        copy: () => api.copyOfficialSignupLink(role),
        create: () => api.createOfficialSignupLink(role),
        revoke: () => api.revokeOfficialSignupLink(role),
      },
    };
  }

  // ── Derive view from URL ──
  let view;
  if (role === 'admin') {
    const seg = location.pathname.replace(/^\/admin\/?/, '');
    if (seg.startsWith('clubs/')) view = 'club_detail';
    else if (seg.startsWith('insights/leagues/')) view = 'insights_league';
    else if (seg === 'clubs') view = 'clubs_list';
    else if (seg === 'cqi') view = 'cqi_admin';
    else if (seg === '' || seg === 'dashboard') view = 'dashboard';
    else view = seg;
  } else {
    const base = `/club/${clubId}`;
    if (location.pathname === base || location.pathname === base + '/') view = 'home';
    else view = location.pathname.slice(base.length + 1);
  }
  // Deep-link guard: a disabled module's view (hand-typed or stale URL) renders home instead
  // of a broken page — its API routes 403 and its nav item is hidden.
  const moduleForView: Record<string, boolean> =
    role === 'admin'
      ? {
          documents: complianceOn,
          cqi_admin: cqiOn,
          clearances: clearancesOn,
          reg_reviews: clearancesOn,
          vet_requests: veteransOn,
        }
      : { documents: complianceOn, cqi: cqiOn, clearances: clearancesOn, veterans: veteransOn };
  if (moduleForView[view] === false) view = role === 'admin' ? 'dashboard' : 'home';

  // ── Refetch page data on every in-console navigation ──
  // Shell stays mounted (pages are URL-derived), so its useQuery hooks never remount and
  // nothing refetches on its own. Invalidate active queries on pathname change so all users
  // see current state, minus the NAV_REFETCH_SKIP roots (see that constant for the why).
  // refetchType defaults to 'active', so only mounted queries refetch and old data stays on
  // screen during the background refetch (no blank/flicker). firstNav skips the initial mount
  // (already fetched); relies on no <StrictMode> — under StrictMode the double-mount would
  // defeat the skip and fire one dev-only refetch.
  const firstNav = useRef(true);
  useEffect(() => {
    if (firstNav.current) {
      firstNav.current = false; // initial mount already fetches; don't double-fetch
      return;
    }
    queryClient.invalidateQueries({
      predicate: (q) => !NAV_REFETCH_SKIP.has(q.queryKey[0] as string),
    });
  }, [location.pathname]);

  // ── Auto-open onboarding the first time a club portal is entered ──
  useEffect(() => {
    // Only for a club the rep actually owns — never on a foreign/cross-club URL (which
    // renders the access-denied splash; onboarding must not pop over it for the wrong club).
    const ownsClub = clubs.some((c) => c.id === clubId);
    if (
      role === 'club' &&
      ownsClub &&
      activeClub &&
      !affiliationSubmitted(activeClub) &&
      !onboarded[clubId]
    ) {
      const t = setTimeout(() => setShowOnboarding(true), 350);
      return () => clearTimeout(t);
    }
    // `onboarded[clubId]` in deps: a later /me refetch that flips it to seen re-runs this
    // and clears any pending open, so a dismissed walkthrough never re-pops.
  }, [role, clubId, onboarded[clubId]]);

  // ── Navigation helpers ──
  function switchProfile() {
    setShowOnboarding(false);
    signOutUser();
  }
  function gotoAdminView(v) {
    const map = { dashboard: 'dashboard', clubs_list: 'clubs', cqi_admin: 'cqi' };
    navigate(`/admin/${map[v] || v}`);
  }
  // One-click path to the signup-link share modal from any admin view.
  function openShareLink() {
    setShowShareLink(true);
    gotoAdminView('clubs_list');
  }
  function gotoClubView(v, cid = clubId) {
    navigate(v === 'home' ? `/club/${cid}` : `/club/${cid}/${v}`);
  }
  function setActiveClub(id) {
    if (role === 'admin') navigate(`/admin/clubs/${id}`);
    else gotoClubView('home', id);
  }
  function changeClub(id) {
    navigate(`/club/${id}`);
    const c = clubs.find((x) => x.id === id);
    if (!onboarded[id] && c && !affiliationSubmitted(c))
      setTimeout(() => setShowOnboarding(true), 250);
  }

  // ── Club mutations (API-backed; curried by current clubId) ──
  // Resolves on success, rejects on failure (withToast already surfaces the error
  // toast). Fire-and-forget callers append .catch(() => {}); callers that need to
  // confirm success (e.g. Save draft) chain off the returned promise.
  function updateClub(updates) {
    return withToast(
      () => api.patchClub(clubId, { ...updates, version: activeClub?.version }),
      'Could not save changes',
    ).then((updated) => {
      // Seed the cache from the AUTHORITATIVE PATCH response rather than refetching the
      // clubs list — that list is a GSI query (eventually consistent, no ConsistentRead),
      // so an immediate refetch can read the pre-write item and make a just-saved change
      // (e.g. a chairperson email) appear to revert on reload. The next natural refetch
      // (staleTime 30s) lands well past the sub-second GSI lag.
      if (!updated) return;
      queryClient.setQueryData(qk.clubs(), (old) =>
        Array.isArray(old) ? old.map((c) => (c.id === clubId ? updated : c)) : old,
      );
      queryClient.setQueryData(qk.club(clubId), updated);
    });
  }

  // ── Compliance override mark / revert (reversible "Mark as compliant") ──
  // Patch with an EXPLICIT base version (not activeClub's) and resolve to the
  // server's fresh club, so a chained Undo carries the correct (incremented)
  // version. Without this, a fast Undo would race the post-write refetch and
  // send a stale version → 409 ("Someone else just changed this") and no-op.
  function patchClubAt(version, updates) {
    return withToast(
      () => api.patchClub(clubId, { ...updates, version }),
      'Could not save changes',
    ).then((updated) => {
      invalidate(qk.club(clubId));
      invalidate(qk.clubs());
      return updated;
    });
  }
  // Mark `keys` compliant, then offer an Undo that reverts exactly the docs this
  // call flipped. The Undo closure binds the server-returned `updated` club so it
  // carries the correct (incremented) version — never the stale `activeClub`.
  // Doc/meta computation lives in computeMarkCompliance (data.jsx) so it's tested.
  function markComplianceFor(club, keys) {
    if (!club) return Promise.resolve(club);
    const { docs, docMeta, flipped } = computeMarkCompliance(
      club,
      keys,
      new Date().toISOString(),
      requiredDocs,
    );
    // Nothing was Missing → every requested doc is already compliant (upload or
    // existing override). Skip the no-op version-bumping write; just confirm.
    if (!flipped.length) {
      toastShow('All documents already compliant');
      return Promise.resolve(club);
    }
    return (
      patchClubAt(club.version, { docs, docMeta })
        .then((updated) => {
          toastShow('Marked compliant', 'ok', {
            label: 'Undo',
            onClick: () => revertComplianceFor(updated, flipped),
          });
          return updated;
        })
        // withToast already surfaced the error toast and re-threw; swallow here only
        // to avoid an unhandled rejection. No Undo is offered on a failed write.
        .catch(() => undefined)
    );
  }
  // Revert override-only docs (markedCompliant && no uploaded file); uploads are
  // structurally untouchable. Relies on repo.updateClub replacing docMeta wholesale
  // (shallow merge), so a deleted key does not resurrect server-side.
  function revertComplianceFor(club, keys) {
    if (!club) return Promise.resolve(club);
    const { docs, docMeta, reverted } = computeRevertCompliance(club, keys, requiredDocs);
    if (!reverted.length) return Promise.resolve(club);
    return (
      patchClubAt(club.version, { docs, docMeta })
        .then((updated) => {
          toastShow('Compliance override removed', 'ok', {
            label: 'Undo',
            onClick: () => markComplianceFor(updated, reverted),
          });
          return updated;
        })
        // withToast owns the user-facing error; swallow to avoid an unhandled rejection.
        .catch(() => undefined)
    );
  }
  // Admin appends a note to the active club's communication log (server-side
  // list_append, so concurrent notes don't clobber each other). Seed the cache from
  // the route's authoritative response rather than invalidating — the clubs list is
  // an eventually-consistent GSI query, so a refetch fired right after a write (e.g.
  // the auto-note that follows a CQI save) can read the pre-write item and make the
  // just-saved change appear to revert. Same reasoning as updateClub above.
  function addNote(text) {
    return withToast(() => api.addClubNote(clubId, text), 'Could not save note').then((updated) => {
      if (!updated) return;
      queryClient.setQueryData(qk.clubs(), (old) =>
        Array.isArray(old) ? old.map((c) => (c.id === clubId ? updated : c)) : old,
      );
      queryClient.setQueryData(qk.club(clubId), updated);
    });
  }
  // Safeguarding writes are version-pinned server-side (append/remove are
  // read-modify-write), so a parallel writer 409s instead of losing a file.
  // One silent retry re-reads and re-applies server-side — safe for both ops.
  const retryOnConflict = (send) =>
    send().catch((err) => (err?.status === 409 ? send() : Promise.reject(err)));
  // Compliance doc: DocumentsView uploads to S3 first, then calls this with the
  // stored object metadata. (No-arg legacy callers just flip the flag server-side.)
  function uploadDoc(key, meta) {
    // Rejects on failure (withToast rethrows, flagged alreadyToasted) so the upload UI
    // doesn't report a false success.
    return withToast(
      () =>
        retryOnConflict(() => api.markDocUploaded(clubId, key, meta ?? { objectKey: '', size: 0 })),
      'Could not record upload',
    ).then(() => {
      invalidate(qk.club(clubId));
      invalidate(qk.clubs());
    });
  }
  // Mark a doc "Unavailable" (or undo it) — e.g. a club with no financial
  // statements to upload. Sets the docs flag so compliance reads complete, and
  // stamps a distinct {unavailable} sentinel (vs the admin {markedCompliant}
  // override) so the UI can label it correctly. Undo clears both.
  function setDocUnavailable(key, makeUnavailable) {
    const club = activeClub;
    if (!club) return Promise.resolve();
    // Doc/meta computation lives in computeDocUnavailable (data.ts) so it's tested —
    // same split as computeMarkCompliance/computeRevertCompliance above.
    const { docs, docMeta } = computeDocUnavailable(
      club,
      key,
      makeUnavailable,
      new Date().toISOString(),
      requiredDocs,
    );
    return patchClubAt(club.version, { docs, docMeta })
      .then((updated) => {
        if (makeUnavailable) {
          toastShow('Marked unavailable', 'ok', {
            label: 'Undo',
            onClick: () => setDocUnavailable(key, false),
          });
        } else {
          toastShow('Reset — upload when ready');
        }
        return updated;
      })
      .catch(() => undefined);
  }
  // Course booking (the safeguarding pattern, `allowCourseBooked`): a club with no
  // certificates yet declares the date its people will complete the course for `key`.
  // Sets docs[key] so compliance reads complete, and stamps a {courseBooked, courseDate}
  // sentinel (preserving any files already uploaded). Undo clears the booking,
  // re-deriving the flag from files against the doc's own minimum.
  function setCourseBooked(key, courseDate) {
    const club = activeClub;
    if (!club) return Promise.resolve();
    const norm = safeguardingMeta(club.docMeta?.[key]);
    const docs = { ...(club.docs || {}), [key]: true };
    const docMeta = {
      ...(club.docMeta || {}),
      [key]: {
        files: norm.files,
        courseBooked: true,
        courseDate,
        at: new Date().toISOString(),
      },
    };
    return patchClubAt(club.version, { docs, docMeta })
      .then((updated) => {
        toastShow('Course date recorded', 'ok', {
          label: 'Undo',
          onClick: () => clearCourseBooked(key),
        });
        return updated;
      })
      .catch(() => undefined);
  }
  function clearCourseBooked(key) {
    const club = activeClub;
    if (!club) return Promise.resolve();
    const def = requiredDocs.find((d) => d.key === key);
    const norm = safeguardingMeta(club.docMeta?.[key]);
    const stillSatisfied = norm.files.length >= (def?.minFiles ?? MIN_SAFEGUARDING_FILES);
    const docs = { ...(club.docs || {}), [key]: stillSatisfied };
    const docMeta = { ...(club.docMeta || {}) };
    if (norm.files.length) docMeta[key] = { files: norm.files };
    else delete docMeta[key];
    return patchClubAt(club.version, { docs, docMeta })
      .then((updated) => {
        toastShow('Reset — upload files when ready');
        return updated;
      })
      .catch(() => undefined);
  }
  // Meeting booking (the AGM pattern, `allowMeetingBooked`): a club with no minutes to
  // upload records the future date its meeting for `key` will be held. Sets docs[key] so
  // compliance reads complete (per decision a booked meeting counts the doc complete), and
  // stamps a {meetingBooked, meetingDate} sentinel — the single-file analogue of the
  // course booking above. Undo clears it.
  function setMeetingBooked(key, meetingDate) {
    const club = activeClub;
    if (!club) return Promise.resolve();
    const docs = { ...(club.docs || {}), [key]: true };
    const docMeta = {
      ...(club.docMeta || {}),
      [key]: { meetingBooked: true, meetingDate, at: new Date().toISOString() },
    };
    return patchClubAt(club.version, { docs, docMeta })
      .then((updated) => {
        toastShow('Meeting date recorded', 'ok', {
          label: 'Undo',
          onClick: () => clearMeetingBooked(key),
        });
        return updated;
      })
      .catch(() => undefined);
  }
  function clearMeetingBooked(key) {
    const club = activeClub;
    if (!club) return Promise.resolve();
    // A real upload (objectKey) outranks the booking — keep the file and stay complete.
    const existing = club.docMeta?.[key];
    const hasUpload = !!existing?.objectKey;
    const docs = { ...(club.docs || {}), [key]: hasUpload };
    const docMeta = { ...(club.docMeta || {}) };
    if (hasUpload) docMeta[key] = existing;
    else delete docMeta[key];
    return patchClubAt(club.version, { docs, docMeta })
      .then((updated) => {
        toastShow('Reset — upload document when ready');
        return updated;
      })
      .catch(() => undefined);
  }
  // Remove one stored file from a multi-file doc (or an archived single-file doc).
  function removeDocFile(key, objectKey) {
    return withToast(
      () => retryOnConflict(() => api.deleteDocFile(clubId, key, objectKey)),
      'Could not remove file',
    ).then(() => {
      invalidate(qk.club(clubId));
      invalidate(qk.clubs());
      toastShow('File removed');
    });
  }
  // ── Player roster + clearances (club role) ──
  // Players self-register via the shared Registration link (RegLinkModal → public RegisterPage),
  // or the chair registers them from the Players page (single form, quick-add grid, spreadsheet
  // upload — see club-register.tsx, which owns those calls). Destination club initiates a clearance request for a player at another club.
  // busyClearanceId === 'new' disables the request form's submit so a double-click
  // can't fire two POSTs (which would race the duplicate-pending guard).
  function requestClearance({ fromClubId, idNumber, note }) {
    setBusyClearanceId('new');
    return withToast(
      () => api.createClearance(clubId, { fromClubId, idNumber, note }),
      'Could not request clearance',
      { rawConflict: true },
    )
      .then(() => {
        invalidate(qk.clearances(clubId));
        setShowRequestPlayer(false);
        toastShow('Clearance requested — the source club will be asked to action it.');
      })
      .catch(() => {})
      .finally(() => setBusyClearanceId(null));
  }
  // Source club toggles a fees/misconduct confirmation on an incoming request.
  function toggleClearanceFlag(req, field) {
    setBusyClearanceId(req.id);
    return withToast(
      () =>
        api.patchClearance(req.fromClubId, req.id, {
          [field]: !req[field],
          version: req.version,
        }),
      'Could not update clearance',
    )
      .then(() => invalidate(qk.clearances(clubId)))
      .catch(() => {})
      .finally(() => setBusyClearanceId(null));
  }
  // Source club issues the clearance (both confirmations done) → the player moves.
  function approveClearance(req) {
    setBusyClearanceId(req.id);
    return withToast(
      () =>
        api.patchClearance(req.fromClubId, req.id, {
          action: 'issue',
          feesCleared: true,
          misconductCleared: true,
          version: req.version,
        }),
      'Could not issue clearance',
      { rawConflict: true },
    )
      .then(() => {
        invalidate(qk.clearances(clubId));
        invalidate(qk.players(clubId));
        toastShow(`${req.playerName} cleared to ${req.toClubName}`);
      })
      .catch(() => {})
      .finally(() => setBusyClearanceId(null));
  }
  // ── Veterans squad-selection (ADR 0013) — club-rep mutations ──
  // This club is the VETERANS club: open a request for a tenant-wide player the finder returned.
  // Resolves even on error (withToast owns the toast) so the finder's local busy resets; the
  // 409 message (ineligible / duplicate pending) is surfaced raw.
  function requestVeteransPlayer(body) {
    return withToast(
      () => api.createVeteransRequest(clubId, body),
      'Could not send the veterans request',
      { rawConflict: true },
    )
      .then(() => {
        invalidate(qk.veteransRequests(clubId));
        toastShow('Veterans request sent — the player’s club will confirm it.');
      })
      .catch(() => {});
  }
  // This club is the PRIMARY club: confirm a request, which writes the veterans affiliation under
  // the requesting club (no roster row / player-count change here). Invalidate this club's
  // requests + roster and the veterans club's affiliates list.
  function acceptVeteransRequest(req) {
    setBusyVeteransId(req.id);
    return withToast(
      () => api.acceptVeteransRequest(clubId, req.id, { version: req.version }),
      'Could not accept the veterans request',
      { rawConflict: true },
    )
      .then(() => {
        invalidate(qk.veteransRequests(clubId));
        invalidate(qk.players(clubId));
        invalidate(qk.veteransAffiliates(req.veteransClubId));
        toastShow(`${req.playerName} registered for veterans cricket with ${req.veteransClubName}`);
      })
      .catch(() => {})
      .finally(() => setBusyVeteransId(null));
  }
  // Primary club declines (optional reason, shown to the veterans club).
  function declineVeteransRequest(req, reason) {
    setBusyVeteransId(req.id);
    return withToast(
      () =>
        api.declineVeteransRequest(clubId, req.id, {
          ...(reason ? { reason } : {}),
          version: req.version,
        }),
      'Could not decline the veterans request',
      { rawConflict: true },
    )
      .then(() => {
        invalidate(qk.veteransRequests(clubId));
        toastShow('Veterans request declined.');
      })
      .catch(() => {})
      .finally(() => setBusyVeteransId(null));
  }
  // This club is the VETERANS club: withdraw its own pending request.
  function withdrawVeteransRequest(req) {
    setBusyVeteransId(req.id);
    return withToast(
      () => api.withdrawVeteransRequest(clubId, req.id, { version: req.version }),
      'Could not withdraw the veterans request',
      { rawConflict: true },
    )
      .then(() => {
        invalidate(qk.veteransRequests(clubId));
        toastShow('Veterans request withdrawn.');
      })
      .catch(() => {})
      .finally(() => setBusyVeteransId(null));
  }
  // Admin overrides an overdue request, issuing it on the source club's behalf.
  // `issueCertificate` (default true) — the admin unticks it when the override is a disposal of
  // a clearance that should never have existed, not a genuine transfer.
  function overrideClearance(req, reason, issueCertificate = true) {
    setBusyClearanceId(req.id);
    setBusyClearanceAction('override');
    // Its 409 set includes DestinationClubGoneError (a stale destination club), so a
    // failed override must refetch the clubs list too, not just the clearance caches.
    return (
      withToast(
        () =>
          api.overrideClearance(req.id, {
            fromClubId: req.fromClubId,
            version: req.version,
            reason: reason || undefined,
            issueCertificate,
          }),
        'Could not override clearance',
        {
          rawConflict: true,
          invalidate: [
            qk.allClearances(),
            qk.clearances(req.fromClubId),
            qk.clearances(req.toClubId),
            qk.clubs(),
          ],
        },
      )
        .then((res) => {
          // Both clubs' clearance views AND rosters change (the player moved), so the
          // club-scoped caches must drop too — not just the admin list.
          invalidate(qk.allClearances());
          invalidate(qk.clearances(req.fromClubId));
          invalidate(qk.clearances(req.toClubId));
          invalidate(qk.players(req.fromClubId));
          invalidate(qk.players(req.toClubId));
          invalidate(qk.demographics());
          // A reason means the admin was explaining something — often that they are DISPOSING of a
          // clearance that should never have existed, in which case "cleared to X" is the wrong
          // sentence. Stay neutral when one was given.
          toastShow(
            (reason
              ? `${req.playerName}'s clearance resolved · Union override`
              : `${req.playerName} cleared to ${req.toClubName} · Union override`) +
              // Issuance is non-fatal server-side: the approval stands and the certificate is
              // issued lazily on first view.
              ((res as { certificatePending?: boolean } | null)?.certificatePending
                ? ' · certificate will be issued on first view'
                : ''),
          );
          return 'ok';
        })
        // Swallow so the promise resolves — the confirm dialog reads the outcome to know
        // whether to close. A 409 ('conflict') means the list was already refetched, so a
        // retry would re-send the stale version and 409 forever: close on it too. Only a
        // transient 'failed' keeps the dialog open with the toast visible for a retry.
        .catch((err) => (err instanceof ApiError && err.status === 409 ? 'conflict' : 'failed'))
        .finally(() => {
          setBusyClearanceId(null);
          setBusyClearanceAction(null);
        })
    );
  }
  // Admin revokes an issued transfer certificate (reason required). The clearance itself stands;
  // only the certificate stops verifying — /verify/<serial> then shows REVOKED.
  function revokeClearanceCertificateReq(req, reason) {
    setBusyClearanceId(req.id);
    setBusyClearanceAction('revoke');
    return withToast(
      () => api.revokeClearanceCertificate(req.id, req.fromClubId, reason),
      'Could not revoke certificate',
      {
        invalidate: [
          qk.allClearances(),
          qk.clearances(req.fromClubId),
          qk.clearances(req.toClubId),
        ],
      },
    )
      .then(() => {
        invalidate(qk.allClearances());
        invalidate(qk.clearances(req.fromClubId));
        invalidate(qk.clearances(req.toClubId));
        toastShow(`${req.playerName}'s transfer certificate revoked`);
        return 'ok';
      })
      .catch(() => 'failed')
      .finally(() => {
        setBusyClearanceId(null);
        setBusyClearanceAction(null);
      });
  }
  // Admin rejects a pending request on the clubs' behalf. Reject now CANCELS THE MOVE: the
  // player ends up active at the source club, regardless of how the clearance was created. How
  // exactly (source reactivated, registration moved to the source, or left at the destination
  // when the source is off-system) comes back on `rejectOutcome`, which drives the toast. It is
  // reversible via reopenClearanceReq — no player status is flagged terminally any more.
  function rejectClearanceReq(req, reason) {
    setBusyClearanceId(req.id);
    setBusyClearanceAction('reject');
    return (
      withToast(
        () =>
          api.rejectClearance(req.id, {
            fromClubId: req.fromClubId,
            version: req.version,
            reason: reason || undefined,
          }),
        'Could not reject clearance',
        // A "clearance changed; refetch" 409 must drop the admin list (staleTime 30s, in
        // NAV_REFETCH_SKIP) so the stale card doesn't linger — the default 409 set only
        // invalidates clubs/series/tenant. Reject can move rows between clubs and shift roster
        // counts (cases B″/C), so the clubs list refetches too.
        {
          rawConflict: true,
          invalidate: [
            qk.allClearances(),
            qk.clearances(req.fromClubId),
            qk.clearances(req.toClubId),
            qk.clubs(),
          ],
        },
      )
        .then((res) => {
          invalidate(qk.allClearances());
          invalidate(qk.clearances(req.fromClubId));
          invalidate(qk.clearances(req.toClubId));
          invalidate(qk.players(req.fromClubId));
          invalidate(qk.players(req.toClubId));
          invalidate(qk.clubs());
          invalidate(qk.demographics());
          const outcome = res?.rejectOutcome;
          toastShow(
            outcome === 'source-reactivated'
              ? `${req.playerName}'s clearance rejected — the move is cancelled; they stay at ${req.fromClubName}`
              : outcome === 'moved-to-source'
                ? `${req.playerName}'s clearance rejected — their registration moved back to ${req.fromClubName}`
                : outcome === 'stays-at-destination'
                  ? `${req.playerName}'s clearance rejected — ${req.fromClubName} is not on the system, so they stay at ${req.toClubName}`
                  : outcome === 'not-registered'
                    ? `${req.playerName}'s clearance rejected — they are not registered at ${req.toClubName}`
                    : `${req.playerName}'s clearance rejected`,
          );
          return 'ok';
        })
        // Swallow so the promise resolves — the confirm dialog reads the outcome to know
        // whether to close. A 409 ('conflict') means the list was already refetched, so a
        // retry would re-send the stale version and 409 forever: close on it too. Only a
        // transient 'failed' keeps the dialog open with the toast visible for a retry.
        .catch((err) => (err instanceof ApiError && err.status === 409 ? 'conflict' : 'failed'))
        .finally(() => {
          setBusyClearanceId(null);
          setBusyClearanceAction(null);
        })
    );
  }
  // Admin nudges a pending clearance's source chair. At most once per clearance per day (shared
  // with the daily reminders cron): the server's 409/422 copy is shown as-is.
  function remindClearanceReq(req) {
    setBusyClearanceId(req.id);
    setBusyClearanceAction('remind');
    return withToast(
      () => api.remindClearance(req.id, req.fromClubId),
      'Could not send the reminder',
      // `invalidate` here is withToast's 409-only refetch list; the success path below refetches
      // clubs itself (for the new comm-log rows) — the two never both run for one call.
      { rawClientError: true, invalidate: [qk.allClearances(), qk.clubs()] },
    )
      .then((res) => {
        invalidate(qk.clubs());
        const { message, tone } = clearanceRemindToast(req.fromClubName, res?.results);
        toastShow(message, tone);
        return 'ok';
      })
      .catch(() => 'failed')
      .finally(() => {
        setBusyClearanceId(null);
        setBusyClearanceAction(null);
      });
  }
  // Admin reopens a rejected clearance (rejected → pending) — restores the pre-reject rows from
  // the snapshot the reject stored, and the source club gets to decide again. Reversible: a
  // reopened clearance can be rejected again.
  function reopenClearanceReq(req) {
    setBusyClearanceId(req.id);
    setBusyClearanceAction('reopen');
    return (
      withToast(
        () =>
          api.reopenClearance(req.id, {
            fromClubId: req.fromClubId,
            version: req.version,
          }),
        'Could not reopen clearance',
        {
          rawConflict: true,
          invalidate: [
            qk.allClearances(),
            qk.clearances(req.fromClubId),
            qk.clearances(req.toClubId),
            qk.clubs(),
          ],
        },
      )
        .then(() => {
          invalidate(qk.allClearances());
          invalidate(qk.clearances(req.fromClubId));
          invalidate(qk.clearances(req.toClubId));
          invalidate(qk.players(req.fromClubId));
          invalidate(qk.players(req.toClubId));
          invalidate(qk.clubs());
          invalidate(qk.demographics());
          toastShow(
            `${req.playerName}'s clearance reopened — awaiting ${req.fromClubName}'s decision again`,
          );
          return 'ok';
        })
        // Swallow so the promise resolves — the confirm dialog reads the outcome to know
        // whether to close. A 409 ('conflict') means the list was already refetched, so a
        // retry would re-send the stale version and 409 forever: close on it too. Only a
        // transient 'failed' keeps the dialog open with the toast visible for a retry.
        .catch((err) => (err instanceof ApiError && err.status === 409 ? 'conflict' : 'failed'))
        .finally(() => {
          setBusyClearanceId(null);
          setBusyClearanceAction(null);
        })
    );
  }
  // Admin reallocates a directory-sourced clearance to a real club that has since
  // registered — it lands in that club's queue for its rep to action normally.
  function reassignClearanceReq(req, newFromClubId) {
    setBusyClearanceId(req.id);
    setBusyClearanceAction('reassign');
    return (
      withToast(
        () =>
          api.reassignClearance(req.id, {
            fromClubId: req.fromClubId,
            newFromClubId,
            version: req.version,
          }),
        'Could not reallocate clearance',
        {
          rawConflict: true,
          invalidate: [
            qk.allClearances(),
            qk.clearances(req.fromClubId),
            qk.clearances(req.toClubId),
            qk.clubs(),
          ],
        },
      )
        .then((next) => {
          // The clearance moved partitions, the target club gained a placeholder row, and
          // the destination row's lastClub was rewritten to the new source name.
          invalidate(qk.allClearances());
          invalidate(qk.clearances(req.fromClubId));
          invalidate(qk.clearances(newFromClubId));
          invalidate(qk.clearances(req.toClubId));
          invalidate(qk.players(newFromClubId));
          invalidate(qk.players(req.toClubId));
          invalidate(qk.demographics());
          toastShow(`${req.playerName}'s clearance reallocated to ${next.fromClubName}`);
          return 'ok';
        })
        // Swallow so the promise resolves — the confirm dialog reads the outcome to know
        // whether to close. A 409 ('conflict') means the list was already refetched, so a
        // retry would re-send the stale version and 409 forever: close on it too. Only a
        // transient 'failed' keeps the dialog open with the toast visible for a retry.
        .catch((err) => (err instanceof ApiError && err.status === 409 ? 'conflict' : 'failed'))
        .finally(() => {
          setBusyClearanceId(null);
          setBusyClearanceAction(null);
        })
    );
  }
  // Admin acknowledges an off-system alert (a player named a club not on the system).
  function ackRegistrationReview(review) {
    setBusyReviewId(review.id);
    return withToast(
      () =>
        api.ackRegistrationReview(review.id, {
          destClubId: review.destClubId,
          version: review.version,
        }),
      'Could not mark the alert reviewed',
      { rawConflict: true, invalidate: [qk.allRegistrationReviews()] },
    )
      .then(() => {
        invalidate(qk.allRegistrationReviews());
        toastShow('Marked reviewed');
      })
      .catch(() => {})
      .finally(() => setBusyReviewId(null));
  }
  // Admin override accept of a veterans squad-selection request (ADR 0013). Resolves to a
  // tri-state ('ok' | 'conflict' | 'failed') the confirm dialog reads to know whether to close —
  // a 409 already refetched the list, so a retry would re-send the stale version and loop.
  function acceptVeteransReq(req) {
    setBusyVetReqId(req.id);
    setBusyVetReqAction('accept');
    return withToast(
      () =>
        api.adminResolveVeteransRequest(req.id, 'accept', {
          primaryClubId: req.primaryClubId,
          version: req.version,
        }),
      'Could not accept the veterans request',
      { rawConflict: true, invalidate: [qk.allVeteransRequests(), qk.players(req.primaryClubId)] },
    )
      .then(() => {
        invalidate(qk.allVeteransRequests());
        invalidate(qk.players(req.primaryClubId));
        invalidate(qk.veteransAffiliates(req.veteransClubId));
        toastShow(`${req.playerName} confirmed for ${req.veteransClubName} · Union override`);
        return 'ok';
      })
      .catch((err) => (err instanceof ApiError && err.status === 409 ? 'conflict' : 'failed'))
      .finally(() => {
        setBusyVetReqId(null);
        setBusyVetReqAction(null);
      });
  }
  // Admin override decline of a veterans request. Same tri-state contract as accept.
  function declineVeteransReq(req, reason) {
    setBusyVetReqId(req.id);
    setBusyVetReqAction('decline');
    return withToast(
      () =>
        api.adminResolveVeteransRequest(req.id, 'decline', {
          primaryClubId: req.primaryClubId,
          version: req.version,
          ...(reason ? { reason } : {}),
        }),
      'Could not decline the veterans request',
      { rawConflict: true, invalidate: [qk.allVeteransRequests()] },
    )
      .then(() => {
        invalidate(qk.allVeteransRequests());
        toastShow(`Declined the veterans request for ${req.playerName} · Union override`);
        return 'ok';
      })
      .catch((err) => (err instanceof ApiError && err.status === 409 ? 'conflict' : 'failed'))
      .finally(() => {
        setBusyVetReqId(null);
        setBusyVetReqAction(null);
      });
  }
  function saveExco(members) {
    return withToast(() => api.saveExco(clubId, members), 'Could not save exco')
      .then(() => {
        invalidate(qk.club(clubId));
        invalidate(qk.clubs());
      })
      .catch(() => {});
  }
  // Admin invites a rep/admin: creates the Cognito account + membership server-side. The
  // spec carries { email, role, clubIds?, channels?, link? }; the modal owns the success view
  // (login link + per-channel results) off the returned { sub, email, loginUrl, results? }.
  // User-mgmt 409s ("user already active", "cannot remove the last admin") are surfaced
  // verbatim (rawConflict) and refresh the users list rather than clubs/series/tenant.
  const userConflictOpts = { rawConflict: true, invalidate: [qk.users()] };
  function inviteUser(spec) {
    return withToast(() => api.inviteUser(spec), 'Could not send invite', userConflictOpts).then(
      (res) => {
        invalidate(qk.users());
        return res;
      },
    );
  }
  // Change a user's role and/or club scope.
  function patchUser(sub, body) {
    return withToast(
      () => api.patchUser(sub, body),
      'Could not update user',
      userConflictOpts,
    ).then((res) => {
      invalidate(qk.users());
      return res;
    });
  }
  // Remove a user's access to this tenant (server hard-revokes + enforces last-admin).
  function removeUser(sub) {
    return withToast(() => api.removeUser(sub), 'Could not remove user', userConflictOpts).then(
      () => invalidate(qk.users()),
    );
  }
  // Permanently remove a club (server cascades players/docs/clearances and
  // offboards reps whose only club it was). Touches clubs, users (rep rescope),
  // series (fixtures now reference a missing id) and the admin clearance list —
  // refresh all four, then land back on the list the club just vanished from.
  function deleteClub(id) {
    return withToast(() => api.deleteClub(id), `Could not remove ${terms.club}`).then(() => {
      invalidate(qk.clubs());
      invalidate(qk.users());
      invalidate(qk.series());
      invalidate(qk.allClearances());
      // Club deletion cascades player deletion (repo cascade) — demographics shift.
      invalidate(qk.demographics());
      gotoAdminView('clubs_list');
      toastShow(`${terms.Club} removed`);
    });
  }
  // Re-send the staff invite notification. Resolves to { results } for the caller to surface.
  function resendInvite(sub) {
    return withToast(() => api.resendInvite(sub), 'Could not resend invite');
  }
  // Correct a not-yet-signed-in member's email (server relocates the Cognito alias +
  // re-syncs markers, then auto-resends). Resolves to { results } so the modal can surface
  // the resend outcome. rawClientError surfaces the server's actionable 4xx copy — the 409
  // collision AND the 404 orphan "remove and re-invite" — instead of a generic message.
  function changeUserEmail(sub, email) {
    return withToast(() => api.changeUserEmail(sub, email), 'Could not update email', {
      rawClientError: true,
      invalidate: [qk.users()],
    }).then((res) => {
      invalidate(qk.users());
      return res;
    });
  }
  async function generatePlayerRegLink(targetClubId) {
    const res = await withToast(() => api.generateRegLink(targetClubId), 'Could not create link');
    invalidate(qk.club(targetClubId));
    invalidate(qk.clubs());
    // The fresh token is not kept: the share dialog copies it from the audited copy route.
    return res ? { createdAt: res.playerRegLink.createdAt } : undefined;
  }
  // Chair removes a player from their own roster (hard delete; the server purges the ID doc).
  // Invalidate the roster, the club, and the club list — the denormalized playerCount just
  // changed and the admin dashboard card reads it off the club list.
  function deletePlayer(naturalKey, playerName) {
    return withToast(() => api.deletePlayer(clubId, naturalKey), 'Could not delete player')
      .then(() => {
        invalidate(qk.players(clubId));
        invalidate(qk.club(clubId));
        invalidate(qk.clubs());
        invalidate(qk.demographics());
        toastShow(`${playerName} removed`);
      })
      .catch(() => {});
  }
  // Union admin erases a person from EVERY club in the organisation (POPIA). Rows at any club,
  // clearances, reviews and veterans requests may all have changed, so refetch every roster, the
  // club list (playerCount), demographics and every clearance/review/request list. Resolves on
  // success (the modal closes); rejects after withToast has toasted the failure (it stays open).
  // `closeDetail` closes the open player modal; it and the erased player's detail queries go
  // BEFORE the roster refetch, so nothing asks for the erased record again.
  function erasePlayerEverywhere(naturalKey, playerName, closeDetail = undefined) {
    return withToast(() => api.adminErasePlayer(naturalKey), 'Could not erase player').then(
      (res) => {
        forgetErasedPlayer(queryClient, naturalKey, closeDetail);
        invalidate(qk.playersAll());
        invalidate(qk.clubs());
        invalidate(qk.demographics());
        invalidate(qk.allClearances());
        invalidate(qk.clearancesAllClubs());
        invalidate(qk.allRegistrationReviews());
        invalidate(qk.allVeteransRequests());
        toastShow(`${playerName} erased — ${erasureSummary(res?.counts)}`);
      },
    );
  }
  // Mint (or replace) the tenant-wide club signup link. The server revokes any
  // prior token in the same call, so the old link dies the moment this resolves.
  function generateSignupLink() {
    return withToast(() => api.generateClubSignupLink(), 'Could not generate signup link').then(
      (res) => {
        invalidate(qk.signupLink());
        return res?.clubSignupLink;
      },
    );
  }
  function revokeSignupLink() {
    return withToast(() => api.revokeClubSignupLink(), 'Could not revoke signup link').then(() =>
      invalidate(qk.signupLink()),
    );
  }
  // Share released fixtures with the club's players (email/WhatsApp). The modal owns
  // the result toast, so this just refreshes the comm log on success.
  async function sendFixtures(targetClubId, payload) {
    const res = await api.sendClubFixtures(targetClubId, payload);
    invalidate(qk.club(targetClubId));
    invalidate(qk.clubs());
    return res;
  }

  if (!activeClub && role === 'club') {
    return <Splash message={`This ${terms.club} isn't available on your account.`} />;
  }

  // — NAV —
  // A left-nav entry. `action` (when present) replaces view-switching with a side effect.
  // eslint-disable-next-line no-unused-vars
  interface NavItem {
    v: string;
    label: string;
    icon: () => ReactNode;
    num?: number | string;
    dot?: string;
    /** Accessible name for the dot, when it means something (the results-posts `alert`). */
    dotLabel?: string;
    /** Items waiting for review, shown as a dot beside `num` (Umpires / Scorers). */
    pending?: number;
    action?: () => void;
  }
  // Clearance badge counts: admin sees cohort-wide; a club counts only requests it must action.
  // Clearances no longer carry a time limit, so there is no "overdue" tier — just pending.
  const adminPendingClearances = allClearances.filter((r) => r.status === 'pending').length;
  const myIncomingClearances = (clearances.incoming ?? []).filter((r) => r.status === 'pending');
  const myPendingClearances = myIncomingClearances.length;
  const myPlayerCount = players.length;
  // Veterans squad-selection (ADR 0013): pending outbound drives the "Veterans squad" badge;
  // pending inbound (this club is a player's primary club) drives the gold dot on Players.
  const myPendingVetOutbound = (veteransRequests.outbound ?? []).filter(
    (r) => r.status === 'pending',
  ).length;
  const myPendingVetInbound = (veteransRequests.inbound ?? []).filter(
    (r) => r.status === 'pending',
  ).length;
  const showVeteransNav =
    role === 'club' && veteransOn && clubPlaysVeterans(activeClub, allLeagues);
  // Registration-review badge: admin sees every open review (off-system alerts) cohort-wide.
  const adminOpenReviews = allReviews.filter((r) => r.status === 'open').length;
  const adminClubSignups = (clubSignupsQuery.data ?? []).length;
  const adminPendingVetRequests = allVeteransRequests.filter((r) => r.status === 'pending').length;
  // Postponements: the admin badge counts open negotiations; the club badge counts requests
  // awaiting this club's answer plus union rulings it hasn't acknowledged.
  const adminOpenPostponements = (allPostponementsQuery.data ?? []).filter(
    (r) => r.status === 'open',
  ).length;
  const myPostponementAttention = postponementAttentionCount(postponementsQuery.data, clubId);

  // Nav items are listed in their natural journey order here, then sorted alphabetically
  // by label for display (see the `.sort` below) — same for clubNav.
  const adminNav: NavItem[] = [
    { v: 'dashboard', label: 'Cohort Dashboard', icon: Icon.Dashboard },
    { v: 'clubs_list', label: `All ${terms.Clubs}`, icon: Icon.Clubs, num: clubs.length },
    { v: 'players', label: 'Players', icon: Icon.Users },
    {
      v: 'affiliations',
      label: 'Affiliations',
      icon: Icon.Form,
      num: clubs.filter((c) => affiliationSubmitted(c)).length + '/' + clubs.length,
      dot: clubs.filter((c) => !affiliationSubmitted(c)).length ? 'gold' : 'teal',
    },
    ...(complianceOn
      ? [
          {
            v: 'documents',
            label: 'Compliance Docs',
            icon: Icon.Upload,
            // Wrapped, not passed bare: filter hands its callback the array index, which would
            // land in docsAllComplete's catalogue argument.
            num: clubs.filter((c) => docsAllComplete(c, requiredDocs)).length + '/' + clubs.length,
            dot: 'gold',
          },
        ]
      : []),
    ...(cqiOn
      ? [
          {
            v: 'cqi_admin',
            label: 'CQI Submissions',
            icon: Icon.Star,
            num: clubs.filter((c) => c.cqi > 0).length + '/' + clubs.length,
            dot: 'gold',
          },
        ]
      : []),
    { v: 'leagues', label: 'Leagues', icon: Icon.Shield, num: allLeagues.length },
    { v: 'insights', label: 'Insights', icon: Icon.Chart },
    { v: 'fixtures', label: 'Fixtures & Venues', icon: Icon.Field, dot: 'teal' },
    {
      v: 'postponements',
      label: 'Postponements',
      icon: Icon.Clock,
      num: adminOpenPostponements || undefined,
      dot: adminOpenPostponements ? 'gold' : 'teal',
    },
    // Umpires and captain's reports are cricket modules (the union's umpire panel).
    ...(vertical.sport === 'cricket'
      ? [
          {
            v: 'umpires',
            label: 'Umpires',
            icon: Icon.Whistle,
            num: allUmpires.filter((u) => u.active).length || undefined,
            pending: pendingCount(allUmpires),
          },
          {
            v: 'scorers',
            label: 'Scorers',
            icon: Icon.Doc,
            num: allScorers.filter((s) => s.active).length || undefined,
            pending: pendingCount(allScorers),
          },
          {
            v: 'captains_reports',
            label: "Captain's reports",
            icon: Icon.Form,
            num: allCaptainsReports.filter((r) => r.status === 'pending').length || undefined,
          },
        ]
      : []),
    ...(clearancesOn
      ? [
          {
            v: 'clearances',
            label: 'Clearances',
            icon: Icon.Shield,
            num: adminPendingClearances || undefined,
            dot: adminPendingClearances ? 'gold' : 'teal',
          },
          {
            v: 'reg_reviews',
            label: 'Registration Reviews',
            icon: Icon.Bell,
            num: adminOpenReviews || undefined,
            dot: adminOpenReviews ? 'gold' : 'teal',
          },
        ]
      : []),
    ...(veteransOn
      ? [
          {
            v: 'vet_requests',
            label: 'Veterans Requests',
            icon: Icon.Shield,
            num: adminPendingVetRequests || undefined,
            dot: adminPendingVetRequests ? 'gold' : 'teal',
          },
        ]
      : []),
    ...(medicoachSyncOn
      ? [
          {
            v: 'medicoach_sync',
            label: 'Medicoach sync',
            icon: Icon.Live,
            num: medicoachAttention || undefined,
            dot: medicoachAttention ? 'gold' : 'teal',
          },
        ]
      : []),
    ...resultPostsNav,
    ...(squadLinksOn
      ? [
          {
            v: 'squad_requests',
            label: 'Squad requests',
            icon: Icon.Users,
          },
        ]
      : []),
    {
      v: 'club_signups',
      label: `${terms.Club} signups`,
      icon: Icon.Bell,
      num: adminClubSignups || undefined,
      dot: adminClubSignups ? 'gold' : 'teal',
    },
    { v: 'team', label: 'Team & Access', icon: Icon.Users, num: users.length || undefined },
    // Audit trail (ADR 0023): who changed what. Admins only; no module gate.
    { v: 'activity', label: 'Activity', icon: Icon.Clock },
  ].sort((a, b) => a.label.localeCompare(b.label));

  // A multi-team club appears under its `tm_…` ids — match its resolved team set.
  const releasedForMe = allSeries.filter(
    (s) =>
      s.released &&
      Array.isArray(s.teams) &&
      teamIdsForClub(s, clubId).some((tid) => s.teams.includes(tid)),
  );
  const hasReleased = releasedForMe.length > 0;

  // Built only for the club role (admins never use it). activeClub is guaranteed
  // defined past the guard above for the club role, but is undefined for an admin
  // with a blank cohort — so guard the whole array to avoid a deref crash.
  const clubNav: NavItem[] =
    role === 'club' && activeClub
      ? [
          { v: 'home', label: 'Home', icon: Icon.Dashboard },
          {
            v: 'affiliation',
            label: 'Affiliation',
            icon: Icon.Form,
            dot: affiliationSubmitted(activeClub) ? 'teal' : 'coral',
          },
          ...(complianceOn
            ? [
                {
                  v: 'documents',
                  label: 'Documents',
                  icon: Icon.Upload,
                  dot: docCompletion(activeClub, requiredDocs) === 100 ? 'teal' : 'gold',
                },
              ]
            : []),
          ...(cqiOn
            ? [
                {
                  v: 'cqi',
                  label: 'CQI',
                  icon: Icon.Star,
                  dot: activeClub.cqi > 0 ? 'teal' : 'muted',
                },
              ]
            : []),
          {
            v: 'players',
            label: 'Players',
            icon: Icon.Clubs,
            num: myPlayerCount || undefined,
            // A pending inbound veterans request needs the chair's attention, so it outranks the
            // plain teal "has players" dot.
            dot: myPendingVetInbound ? 'gold' : myPlayerCount ? 'teal' : 'muted',
          },
          ...(clearancesOn
            ? [
                {
                  v: 'clearances',
                  label: 'Clearances',
                  icon: Icon.Shield,
                  num: myPendingClearances || undefined,
                  dot: myPendingClearances ? 'gold' : 'muted',
                },
              ]
            : []),
          // Only for a club the union has fixtured into veterans cricket (nav visibility is
          // cosmetic; the finder is gated server-side on released-series participation).
          ...(showVeteransNav
            ? [
                {
                  v: 'veterans',
                  label: 'Veterans squad',
                  icon: Icon.Users,
                  num: myPendingVetOutbound || undefined,
                  dot: myPendingVetOutbound ? 'gold' : 'teal',
                },
              ]
            : []),
          {
            v: 'fixtures',
            label: 'Fixtures',
            icon: Icon.Field,
            // A postponement awaiting this club's answer outranks the "NEW" release badge.
            dot: myPostponementAttention
              ? 'gold'
              : hasReleased
                ? 'teal'
                : affiliationSubmitted(activeClub)
                  ? 'gold'
                  : 'muted',
            num: myPostponementAttention || (hasReleased ? 'NEW' : undefined),
          },
          // Post-match umpire ratings (the union's Captain's Report on Umpires).
          ...(vertical.sport === 'cricket'
            ? [{ v: 'captains-report', label: "Captain's Report", icon: Icon.Whistle }]
            : []),
          { v: '_help', label: 'Need Help?', icon: Icon.Mail, action: () => setShowHelp(true) },
        ].sort((a, b) => a.label.localeCompare(b.label))
      : [];

  const nav = role === 'admin' ? adminNav : clubNav;
  // The league drill-down is a sub-view of Insights — keep its nav item lit.
  const navView =
    view === 'insights_league' ? 'insights' : view === 'umpire_upload' ? 'umpires' : view;
  const orgName = branding?.name ?? 'Smart Club';
  const orgFooter = branding?.copy?.footer ?? 'Powered by Medicoach';

  // The league catalogue: its own page (Leagues) and embedded in Fixtures & Venues →
  // Leagues & tournaments, beside the competitions built on it.
  const leaguesCatalogue = (embedded: boolean) => (
    <AdminLeagues
      embedded={embedded}
      allLeagues={allLeagues}
      clubs={clubs}
      onCreate={() => setShowLeagueForm({})}
      onEdit={(L) => setShowLeagueForm(L)}
      onDeleteLeague={deleteLeague}
      toast={toastShow}
      structures={allStructures}
      calendars={allCalendars}
      seasonRuns={allSeasonRuns}
      allSeries={allSeries}
      seasonSetupLoading={seasonSetupLoading}
      seasonSetupFailed={structuresFailed || seasonRunsFailed}
      onCreateSeasonRun={createSeasonRun}
      onRefreshSeasonSetup={refetchSeasonSetup}
      onOpenSeason={(runId) =>
        navigate(`/admin/fixtures?tab=series&run=${encodeURIComponent(runId)}`)
      }
      onOpenClub={setActiveClub}
    />
  );

  function renderMain() {
    if (role === 'admin') {
      const gotoList = () => gotoAdminView('clubs_list');
      if (view === 'dashboard')
        return (
          <AdminDashboard
            clubs={clubs}
            gotoClub={setActiveClub}
            gotoList={gotoList}
            gotoAdminView={gotoAdminView}
            onInviteAdmin={() => gotoAdminView('team')}
            onShareLink={openShareLink}
            toast={toastShow}
            submissionDeadline={submissionDeadline}
            onUpdateDeadline={setSubmissionDeadline}
            support={branding?.copy?.support}
            onUpdateSupport={setSupportContact}
            requiredDocs={requiredDocs}
          />
        );
      if (view === 'clubs_list')
        return (
          <AdminClubsList
            clubs={clubs}
            gotoClub={setActiveClub}
            toast={toastShow}
            submissionDeadline={submissionDeadline}
            onInvite={inviteUser}
            signupLink={signupLink}
            onGenerateSignupLink={generateSignupLink}
            onRevokeSignupLink={revokeSignupLink}
            showShareLink={showShareLink}
            setShowShareLink={setShowShareLink}
            requiredDocs={requiredDocs}
          />
        );
      if (view === 'club_detail')
        return (
          <AdminClubDetail
            club={activeClub}
            gotoList={gotoList}
            onGenerateLink={() => generatePlayerRegLink(activeClub.id)}
            onInvite={inviteUser}
            toast={toastShow}
            allLeagues={allLeagues}
            requiredDocs={requiredDocs}
            onSetLeagues={(keys) => {
              // Prune leagueTeams to the new key set so changing a club's leagues here can't
              // strand orphaned per-league counts (the server PUTs the whole object, and the
              // validator only cross-checks orphans when leagueTeams rides in the same patch).
              const prior = activeClub.leagueTeams || {};
              const leagueTeams: Record<string, number> = {};
              for (const k of keys) if (prior[k]) leagueTeams[k] = prior[k];
              // RETURN the promise — the editor's Save button holds its busy state on
              // it, so swallowing it here made "Saving…" clear before the PATCH landed
              // (and buried version-conflict failures entirely).
              return updateClub({ leagues: keys, leagueTeams });
            }}
            onUpdateChair={({ name, email, cell }) => {
              // A different name drops the previous chair's governance fields (idNumber,
              // term dates, gender, race); the same name keeps them (contact correction).
              const chair = nextChairContact(activeClub?.exco?.chair, { name, email, cell });
              return updateClub({
                chair: name,
                // Shallow-merge on the server replaces the whole exco object, so send the
                // full exco with siblings preserved and only the chair slot updated.
                exco: { ...(activeClub?.exco || {}), chair },
              });
            }}
            onAddNote={addNote}
            onSaveCqi={({ cqi, cqiAnswers }) => {
              // Auto-note gives the admin correction a visible trace in the comm log —
              // the platform's only history mechanism. Fire-and-forget: an audit hiccup
              // must not fail (or appear to fail) the save itself.
              const prev = activeClub?.cqi || 0;
              return updateClub({ cqi, cqiAnswers }).then(() => {
                const detail = !prev
                  ? `form recorded — score ${cqi.toFixed(1)}`
                  : prev.toFixed(1) === cqi.toFixed(1)
                    ? `answers corrected — score unchanged at ${cqi.toFixed(1)}`
                    : `answers corrected — score ${prev.toFixed(1)} → ${cqi.toFixed(1)}`;
                addNote(`CQI ${detail}`).catch(() => {});
              });
            }}
            onRenameClub={(name) => updateClub({ name })}
            onAcknowledgeRename={() => updateClub({ nameChangePending: false, previousName: '' })}
            onDeleteClub={deleteClub}
            onReconfirmAffiliation={() => updateClub({ amendmentPending: false })}
            allSeries={allSeries}
            onMarkCompliant={() =>
              // Optional records are never "compliance" — only the counted docs are
              // overridden, so an admin can't stamp a sentinel onto archive material.
              markComplianceFor(
                activeClub,
                completionDocs(requiredDocs).map((d) => d.key),
              )
            }
            onRevertDoc={(key) => revertComplianceFor(activeClub, [key])}
            onUploadDoc={uploadDoc}
            onRemoveDocFile={removeDocFile}
          />
        );
      if (view === 'affiliations')
        return (
          <AdminFiltered
            clubs={clubs}
            kind="affiliation"
            gotoClub={setActiveClub}
            onGetSignupLink={openShareLink}
            toast={toastShow}
          />
        );
      if (view === 'documents')
        return (
          <AdminFiltered
            clubs={clubs}
            kind="docs"
            gotoClub={setActiveClub}
            onGetSignupLink={openShareLink}
            toast={toastShow}
            requiredDocs={requiredDocs}
          />
        );
      if (view === 'cqi_admin')
        return (
          <AdminFiltered
            clubs={clubs}
            kind="cqi"
            gotoClub={setActiveClub}
            onGetSignupLink={openShareLink}
            toast={toastShow}
          />
        );
      if (view === 'leagues') return leaguesCatalogue(false);
      if (view === 'insights')
        return (
          <AdminInsightsPage
            clubs={clubs}
            leagues={allLeagues}
            districts={allDistricts}
            clearances={allClearances}
            onOpenLeague={(k) => navigate(`/admin/insights/leagues/${encodeURIComponent(k)}`)}
            demographics={demographicsQuery.data}
            toast={toastShow}
            requiredDocs={requiredDocs}
            series={allSeries}
          />
        );
      if (view === 'insights_league')
        return (
          <AdminLeagueDetailPage
            clubs={clubs}
            leagues={allLeagues}
            leagueKey={activeLeagueKey}
            demographics={demographicsQuery.data}
            onBack={() => gotoAdminView('insights')}
            onOpenClub={setActiveClub}
          />
        );
      if (view === 'players')
        return (
          <AdminPlayersView
            clubs={clubs}
            leagues={allLeagues}
            toast={toastShow}
            onErasePlayer={erasePlayerEverywhere}
          />
        );
      if (view === 'fixtures')
        return (
          <AdminFixtures
            defaultTab="week"
            leaguesCatalogue={leaguesCatalogue(true)}
            onCompetitionsChanged={() => invalidate(qk.series())}
            clubs={clubs}
            // With any correction still syncing back laid over its card.
            allSeries={seriesWithCorrections}
            onUpdateSeries={updateSeries}
            onDeleteSeries={deleteSeries}
            onDuplicateSeries={duplicateSeries}
            onSetReleased={setReleased}
            onReveal={revealSeries}
            onSetApproved={setApproved}
            // A STABLE reference on purpose: it is a dependency of the editor's debounced pre-check
            // effect, and an inline lambda here would re-fire that request on every App
            // re-render (toast, refetch) with an unchanged draft.
            onCheckClashes={api.checkSeriesClashes}
            onSetSide={setFixtureSide}
            toast={toastShow}
            allCalendars={allCalendars}
            allSeasonRuns={allSeasonRuns}
            allVenues={allVenues}
            venuesFailed={venuesFailed}
            structuresFailed={structuresFailed}
            seasonRunsFailed={seasonRunsFailed}
            seasonSetupLoading={seasonSetupLoading}
            onSaveVenue={saveVenue}
            onDeleteVenue={deleteVenue}
            onAllocateVenues={allocateSeriesVenues}
            tenantConfig={
              tenantConfig && { ...tenantConfig, structures: allStructures, competitionDefaults }
            }
            allLeagues={allLeagues}
            onCreateSeasonRun={createSeasonRun}
            onSeasonSetupChanged={refetchSeasonSetup}
            onPatchSeasonRun={patchSeasonRun}
            onDeleteSeasonRun={deleteSeasonRun}
            onRebaseSeasonRun={rebaseSeasonRun}
            onFetchSeasonRun={fetchSeasonRun}
            onGenerateStageSeries={generateStageSeries}
            umpires={allUmpires}
            onSaveOfficials={saveOfficials}
            onCreateUmpire={(displayName) => createUmpire({ displayName })}
            scorers={allScorers}
            onSaveScorers={saveScorers}
            onCreateScorer={(displayName: string, contacts?: { phone?: string; email?: string }) =>
              createScorer({ displayName, ...contacts })
            }
            onConfirmResult={confirmResult}
            onUnconfirmResult={unconfirmResult}
            onLoadCorrection={role === 'admin' ? api.getResultCorrection : undefined}
            onSubmitCorrection={role === 'admin' ? submitResultCorrection : undefined}
            myDisplayName={meQuery.data?.displayName}
            correctionsAwaitingSync={role === 'admin' ? correctionsAwaitingSync : undefined}
            onSyncNow={role === 'admin' ? syncNowForResults : undefined}
          />
        );
      if (view === 'umpires' && vertical.sport === 'cricket')
        return (
          <AdminUmpiresView
            umpires={allUmpires}
            allSeries={allSeries}
            loading={umpiresQuery.isLoading}
            onCreate={createUmpire}
            onPatch={patchUmpire}
            onMerge={mergeUmpire}
            onUpload={() => gotoAdminView('umpire_upload')}
            reports={allCaptainsReports}
            {...officialAdminProps('umpire')}
          />
        );
      if (view === 'scorers' && vertical.sport === 'cricket')
        return (
          <AdminScorersView
            scorers={allScorers}
            allSeries={allSeries}
            clubs={clubs}
            loading={scorersQuery.isLoading}
            onCreate={createScorer}
            onPatch={patchScorer}
            onMerge={mergeScorer}
            {...officialAdminProps('scorer')}
          />
        );
      if (view === 'umpire_upload' && vertical.sport === 'cricket')
        return (
          <UmpireAppointmentsUpload
            onBack={() => gotoAdminView('umpires')}
            onDone={() => {
              invalidate(qk.umpires());
              invalidate(qk.series());
            }}
          />
        );
      // Not gated on the flag: with the sync off the page itself says so (and who turns it on),
      // rather than a direct link or a reload landing on an empty pane.
      if (view === 'medicoach_sync')
        return (
          <AdminMedicoachSyncView
            allSeries={allSeries}
            onEditFixture={(seriesId) =>
              navigate(`/admin/fixtures?series=${encodeURIComponent(seriesId)}`)
            }
            onOpenSeries={(seriesId) =>
              navigate(`/admin/fixtures?series=${encodeURIComponent(seriesId)}`)
            }
            onToast={(message, tone) => toastShow(message, tone)}
          />
        );
      if (view === 'squad_requests' && squadLinksOn) return <AdminSquadRequestsView />;
      if (view === 'club_signups') return <AdminClubSignupsView />;
      if (view === RESULT_POSTS_VIEW && resultPostsOn)
        return (
          <AdminResultPostsView
            onToast={(message, tone) => toastShow(message, tone)}
            onNavigate={(href) => navigate(href)}
          />
        );
      if (view === 'captains_reports' && vertical.sport === 'cricket')
        return (
          <AdminCaptainsReportsView
            reports={allCaptainsReports}
            loading={captainsReportsQuery.isLoading}
            umpires={allUmpires}
            onOpenClub={setActiveClub}
            onCreateUmpire={(displayName) => createUmpire({ displayName })}
            onAttribute={(reportId, index, umpireId, action) =>
              withToast(
                () => api.attributeCaptainsReportUmpire(reportId, index, { umpireId, action }),
                'Could not attribute the umpire',
              ).then((r) => {
                invalidate(qk.captainsReports());
                return r;
              })
            }
          />
        );
      if (view === 'clearances')
        return (
          <AdminClearances
            clearances={allClearances}
            leagues={allLeagues}
            clubs={clubs}
            onOverride={overrideClearance}
            onReject={rejectClearanceReq}
            onReassign={reassignClearanceReq}
            onReopen={reopenClearanceReq}
            onRemind={remindClearanceReq}
            onRevokeCertificate={revokeClearanceCertificateReq}
            onCertificateViewed={() => invalidate(qk.allClearances())}
            transferWindowStatus={tenantConfig?.transferWindowStatus}
            busyId={busyClearanceId}
            busyAction={busyClearanceAction}
            clearancesLoaded={allClearancesQuery.isSuccess}
          />
        );
      if (view === 'reg_reviews')
        return (
          <AdminRegistrationReviews
            reviews={allReviews}
            onAck={ackRegistrationReview}
            busyId={busyReviewId}
          />
        );
      if (view === 'vet_requests')
        return (
          <AdminVeteransRequests
            requests={allVeteransRequests}
            leagues={allLeagues}
            onAccept={acceptVeteransReq}
            onDecline={declineVeteransReq}
            busyId={busyVetReqId}
            busyAction={busyVetReqAction}
          />
        );
      if (view === 'postponements')
        return <AdminPostponements allSeries={allSeries} clubs={clubs} toast={toastShow} />;
      if (view === 'team')
        return (
          <AdminTeamAccessView
            users={users}
            clubs={clubs}
            onInvite={inviteUser}
            onPatchUser={patchUser}
            onRemoveUser={removeUser}
            onResend={resendInvite}
            onChangeEmail={changeUserEmail}
            currentUserEmail={userEmail}
            toast={toastShow}
          />
        );
      if (view === 'activity') return <AuditActivityView users={users} clubs={clubs} />;
      if (view === 'settings')
        return (
          <AdminSettingsView
            orgName={orgName}
            submissionDeadline={submissionDeadline}
            support={branding?.copy?.support}
            onSaveOrg={saveOrgName}
            onUpdateDeadline={setSubmissionDeadline}
            onUpdateSupport={setSupportContact}
            onManageTeam={() => gotoAdminView('team')}
            signupLink={signupLink}
            onGenerateSignupLink={generateSignupLink}
            onRevokeSignupLink={revokeSignupLink}
            toast={toastShow}
          />
        );
    } else {
      if (view === 'home' || view === 'affiliation' || view === 'documents')
        return (
          <ClubHome
            club={activeClub}
            goto={gotoClubView}
            toast={toastShow}
            replayOnboarding={() => setShowOnboarding(true)}
            submissionDeadline={submissionDeadline}
            allLeagues={allLeagues}
            requiredDocs={requiredDocs}
            onRenameClub={(name) => updateClub({ name })}
            onSaveExco={saveExco}
            onSetRemindersOptIn={(remindersOptIn) => updateClub({ remindersOptIn })}
          />
        );
      if (view === 'cqi')
        return (
          <CQIView
            club={activeClub}
            goto={gotoClubView}
            toast={toastShow}
            submissionDeadline={submissionDeadline}
            allLeagues={allLeagues}
            requiredDocs={requiredDocs}
            onSubmit={(score, answers) => {
              updateClub({ cqi: score, cqiAnswers: answers }).catch(() => {});
              gotoClubView('home');
            }}
            onSaveDraft={(answers) => updateClub({ cqiAnswers: answers })}
          />
        );
      if (view === 'fixtures') {
        if (!affiliationSubmitted(activeClub))
          return (
            <ComingSoon title="Fixtures & Venues" phase="02" unlocked={false} eta="Aug 2026" />
          );
        return (
          <ClubFixturesView
            club={activeClub}
            allSeries={allSeries}
            clubs={clubs}
            toast={toastShow}
            onSendFixtures={sendFixtures}
            travel={travel}
            postponements={postponementsQuery.data}
          />
        );
      }
      if (view === 'players') {
        return (
          <ClubPlayersView
            club={activeClub}
            players={players}
            clearances={clearances}
            leagues={allLeagues}
            onGenerateLink={() => generatePlayerRegLink(activeClub.id)}
            onDeletePlayer={deletePlayer}
            toast={toastShow}
            veteransRequests={veteransRequests}
            onAcceptVeteransRequest={acceptVeteransRequest}
            onDeclineVeteransRequest={declineVeteransRequest}
            busyVeteransId={busyVeteransId}
            districts={allDistricts}
          />
        );
      }
      if (view === 'captains-report' && vertical.sport === 'cricket') {
        return (
          <CaptainsReportView
            club={activeClub}
            allSeries={allSeries}
            clubs={clubs}
            players={players}
            directory={clubDirectory}
            // An admin's register also holds erased stubs and pending registrations; neither
            // may be picked as the umpire who stood (the server refuses both).
            umpires={allUmpires.filter((u) => !isErased(u) && !u.pending)}
            toast={toastShow}
          />
        );
      }
      if (view === 'veterans') {
        return (
          <ClubVeteransSquadView
            club={activeClub}
            allLeagues={allLeagues}
            requests={veteransRequests}
            onRequest={requestVeteransPlayer}
            onWithdraw={withdrawVeteransRequest}
          />
        );
      }
      if (view === 'clearances') {
        return (
          <ClubClearancesView
            club={activeClub}
            clearances={clearances}
            leagues={allLeagues}
            onClearFees={(req) => toggleClearanceFlag(req, 'feesCleared')}
            onClearMisconduct={(req) => toggleClearanceFlag(req, 'misconductCleared')}
            onApprove={approveClearance}
            onOpenRequest={() => setShowRequestPlayer(true)}
            busyId={busyClearanceId}
            onCertificateViewed={() => invalidate(qk.clearances(clubId))}
            clearancesLoaded={clearancesQuery.isSuccess}
          />
        );
      }
    }
    return null;
  }

  // Explicit cross-club denial: a rep on a URL for a club not in their membership. Returned
  // here — after all hooks, before any chrome — so it's a clean FULL-SCREEN denial (not the
  // rep's own header/sidebar wrapped around an access-denied panel). Safe from a loading
  // false-positive: AuthedApp only renders Shell past its dataLoading gate, and a rep's
  // `clubs` come from repClubQueries keyed on membership.clubIds, so only a genuinely-foreign
  // clubId fails this check. Admins are unaffected (role-scoped).
  if (role === 'club' && clubId && !clubs.some((c) => c.id === clubId)) {
    const ownClub = membership?.clubIds?.[0];
    return (
      <Splash
        message={`You don't have access to that ${vertical.terms.club}.`}
        action={
          ownClub ? (
            <Btn tone="ink" size="sm" onClick={() => navigate(`/club/${ownClub}`)}>
              Go to my {vertical.terms.club}
            </Btn>
          ) : (
            <Btn tone="ink" size="sm" onClick={signOutUser}>
              Sign out
            </Btn>
          )
        }
      />
    );
  }

  const userName = role === 'admin' ? userEmail || 'Admin' : activeClub.chair;
  const userInitials =
    role === 'admin'
      ? (userEmail || 'A').slice(0, 2).toUpperCase()
      : activeClub.chair
          .split(' ')
          .map((w) => w[0])
          .slice(0, 2)
          .join('');

  // Refetch the season setup: the runs list, the authenticated config (structures) and the
  // public tenant (leagues with their operator-created setup, and the calendars). The Start
  // a season modal calls it on open so what it shows is what the server will freeze.
  function refetchSeasonSetup() {
    return refreshSeasonSetup(invalidate);
  }

  const shellView = (
    <div data-screen-label={role === 'admin' ? 'Admin · ' + view : 'Club · ' + view}>
      <header className="app-header">
        <div className="h-logo">
          {branding?.logoUrl && <img className="h-logo-img" src={branding.logoUrl} alt={orgName} />}
        </div>
        <div className="h-divider" />
        <span className="h-sub">{branding?.copy?.tagline ?? 'Smart Club Integration'}</span>

        <div className="h-spacer" />

        {role === 'club' && clubs.length > 1 && (
          <select
            className="field-select"
            style={{
              height: 34,
              width: 'auto',
              minWidth: 180,
              background: 'rgba(255,255,255,0.06)',
              color: '#fff',
              border: '1px solid rgba(255,255,255,0.08)',
              paddingRight: 30,
              fontSize: 12.5,
            }}
            value={clubId}
            onChange={(e) => changeClub(e.target.value)}
          >
            {clubs.map((c) => (
              <option key={c.id} value={c.id} style={{ background: '#fff', color: '#000' }}>
                {c.name}
              </option>
            ))}
          </select>
        )}

        <button className="h-switch" onClick={switchProfile} title="Sign out">
          <svg viewBox="0 0 16 16" fill="none">
            <path
              d="M9 2H4a1 1 0 00-1 1v10a1 1 0 001 1h5"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M11 5l3 3-3 3M7 8h7"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          Sign out
        </button>

        <div className="h-user">
          <div
            className="h-avatar"
            style={{
              background: role === 'admin' ? 'var(--gold)' : 'var(--teal)',
              color: role === 'admin' ? 'var(--ink)' : '#fff',
            }}
          >
            {userInitials}
          </div>
          <div>
            <div className="h-user-name">{userName}</div>
            <div className="h-user-role">
              {role === 'admin'
                ? `${orgName} · Admin`
                : `${activeClub.name} · ${vertical.sport === 'cricket' ? 'Chair' : terms.Chair}`}
            </div>
          </div>
        </div>
      </header>

      <div className="shell">
        <aside className="nav">
          <div className="nav-section">{role === 'admin' ? 'Cohort' : 'Integration journey'}</div>
          {nav.map((n) => (
            <button
              key={n.v}
              className={`nav-item ${navView === n.v ? 'active' : ''}`}
              onClick={() => {
                if (n.action) {
                  n.action();
                  return;
                }
                role === 'admin' ? gotoAdminView(n.v) : gotoClubView(n.v);
              }}
            >
              <span className="ni-icon">
                <n.icon />
              </span>
              <span className="ni-label">{n.label}</span>
              {n.num && <span className={`ni-num ${n.num === 'NEW' ? 'new' : ''}`}>{n.num}</span>}
              {!n.num && n.dot && <NavDot tone={n.dot} label={n.dotLabel} />}
              {/* Self-registrations waiting for review (Umpires / Scorers). */}
              {n.pending > 0 && (
                <span
                  className="ni-dot gold"
                  role="img"
                  aria-label={`${n.pending} pending`}
                  title={`${n.pending} registration${n.pending === 1 ? '' : 's'} waiting for review`}
                  data-testid={`nav-pending-${n.v}`}
                />
              )}
            </button>
          ))}

          {role === 'admin' && (
            <>
              <div className="nav-section" style={{ marginTop: 18 }}>
                Workspace
              </div>
              {[
                {
                  v: 'settings',
                  label: 'Settings',
                  icon: Icon.Shield,
                  action: () => gotoAdminView('settings'),
                },
                {
                  v: '_help',
                  label: 'Need Help?',
                  icon: Icon.Mail,
                  action: () => setShowHelp(true),
                },
              ]
                .sort((a, b) => a.label.localeCompare(b.label))
                .map((n) => (
                  <button
                    key={n.v}
                    className={`nav-item ${view === n.v ? 'active' : ''}`}
                    onClick={n.action}
                  >
                    <span className="ni-icon">
                      <n.icon />
                    </span>
                    <span className="ni-label">{n.label}</span>
                  </button>
                ))}
            </>
          )}

          {showOperatorNav && (
            <>
              <div className="nav-section" style={{ marginTop: 18 }}>
                Platform
              </div>
              <button className="nav-item" onClick={() => navigate('/platform')}>
                <span className="ni-icon">
                  <Icon.Shield />
                </span>
                <span className="ni-label">Operator portal</span>
              </button>
              {/* One-click hop into another client's console (full page load). */}
              <ClientSwitcher currentSlug={hostTenantId} />
            </>
          )}

          <div className="nav-footer">
            <strong>{orgName}</strong> · Smart Club Integration
            <br />v 1.0.0 · {vertical.terms.Sport} Services · {seasonLabel}
            <br />
            <span style={{ color: 'var(--muted-3)' }}>{orgFooter}</span>
          </div>
        </aside>

        {/* Admin is always fullbleed on fixtures (the season panels render regardless of
            series count); the rep view keeps its original series-gated fullbleed. */}
        <main
          className={`main ${
            view === 'fixtures' && (role === 'admin' || allSeries.length > 0) ? 'fullbleed' : ''
          }`}
        >
          <ErrorBoundary
            FallbackComponent={ViewErrorFallback}
            resetKeys={[view]}
            onError={(error, info) => {
              // Report render errors that the boundary catches. No-op without a DSN.
              Sentry.captureException(error, {
                contexts: { react: { componentStack: info?.componentStack } },
              });
              console.error('View render error:', error, info?.componentStack);
            }}
          >
            {renderMain()}
          </ErrorBoundary>
        </main>
      </div>

      {showOnboarding && role === 'club' && (
        <Onboarding
          club={activeClub}
          submissionDeadline={submissionDeadline}
          requiredDocs={requiredDocs}
          onClose={() => {
            // Dismissing also marks the walkthrough seen (persisted via setOnboarded →
            // patchMe), so it doesn't re-auto-open on every visit. The Home "Walkthrough"
            // button still lets the chair replay it intentionally.
            setOnboarded((o) => ({ ...o, [clubId]: true }));
            setShowOnboarding(false);
          }}
          onComplete={(contact) => {
            setOnboarded((o) => ({ ...o, [clubId]: true }));
            setShowOnboarding(false);
            toastShow('Welcome, ' + activeClub.chair.split(' ')[0] + " · let's get started");
            // Persist just the reminders opt-in (a non-affiliation field, so it's never
            // locked). The FixtureReminders cron reads it (only an explicit false opts out);
            // the club-home toggle edits it afterwards.
            // Best-effort: a stale-version 409 here just means the flag didn't persist, so
            // log it (don't swallow) rather than surfacing an error toast over the welcome.
            if (contact && !!contact.notify !== !!activeClub.remindersOptIn) {
              updateClub({ remindersOptIn: !!contact.notify }).catch((err) =>
                console.warn('reminders opt-in not persisted', err),
              );
            }
          }}
          onStart={() => gotoClubView('affiliation')}
        />
      )}

      {role === 'club' && view === 'affiliation' && (
        <Modal
          closeLabel="Close (your inputs are saved)"
          eyebrow={`Phase 01 · ${activeClub.name}`}
          title={
            <>
              {seasonLabel} <em>Affiliation Form</em>
            </>
          }
          onClose={() => gotoClubView('home')}
        >
          <AffiliationForm
            club={activeClub}
            goto={gotoClubView}
            toast={toastShow}
            allLeagues={allLeagues}
            districts={allDistricts}
            onSaveDraft={(payload) =>
              updateClub({
                district: payload.district,
                exco: payload.exco,
                coaches: payload.coaches,
                ground: payload.ground,
                leagues: payload.leagues,
                leagueTeams: payload.leagueTeams,
              })
            }
            onSubmit={(payload) => {
              // Affiliation submit marks the club complete. The form is no longer locked
              // — reps may re-edit, which re-flags the club for admin re-confirmation.
              // docs.exco is flipped only when this tenant's catalogue defines exco as a
              // form doc: the server 400s unknown doc keys, so sending it unconditionally
              // failed the whole submit for any catalogue without an exco entry.
              const submitDocs = affiliationSubmitDocs(activeClub.docs, requiredDocs);
              updateClub({
                affiliation: 'complete',
                district: payload.district,
                exco: payload.exco,
                coaches: payload.coaches || [],
                ground: payload.ground || {},
                leagues: payload.leagues || [],
                leagueTeams: payload.leagueTeams || {},
                ...(submitDocs ? { docs: submitDocs } : {}),
              }).catch(() => {});
              gotoClubView('home');
            }}
          />
        </Modal>
      )}

      {role === 'club' && view === 'documents' && (
        <Modal
          closeLabel="Close (your inputs are saved)"
          maxWidth={820}
          eyebrow={`Compliance · ${activeClub.name}`}
          title={
            <>
              Required <em>compliance documents</em>
            </>
          }
          onClose={() => gotoClubView('home')}
        >
          <DocumentsView
            club={activeClub}
            goto={gotoClubView}
            toast={toastShow}
            requiredDocs={requiredDocs}
            onUpload={uploadDoc}
            onRemoveFile={removeDocFile}
            onMarkUnavailable={setDocUnavailable}
            onSetCourseBooked={setCourseBooked}
            onClearCourseBooked={clearCourseBooked}
            onSetMeetingBooked={setMeetingBooked}
            onClearMeetingBooked={clearMeetingBooked}
            onSaveExco={saveExco}
            submissionDeadline={submissionDeadline}
            unionEmail={unionEmail}
          />
        </Modal>
      )}

      {role === 'club' && showRequestPlayer && activeClub && (
        <Modal
          closeLabel="Close (your inputs are saved)"
          maxWidth={820}
          eyebrow={`Clearances · ${activeClub.name}`}
          title={
            <>
              Request a <em>player</em>
            </>
          }
          onClose={() => setShowRequestPlayer(false)}
        >
          <RequestPlayerForm
            club={activeClub}
            directory={clubDirectory}
            busy={busyClearanceId === 'new'}
            onSubmit={requestClearance}
            onCancel={() => setShowRequestPlayer(false)}
          />
        </Modal>
      )}

      {role === 'admin' && showLeagueForm && (
        <Modal
          closeLabel="Close (your inputs are saved)"
          eyebrow={`Catalogue · ${vertical.terms.Sport} Services`}
          maxWidth={820}
          title={
            showLeagueForm.key ? (
              <>
                Edit <em>league</em>
              </>
            ) : (
              <>
                Create a <em>league</em>
              </>
            )
          }
          onClose={() => setShowLeagueForm(null)}
        >
          <LeagueForm
            league={showLeagueForm.key ? showLeagueForm : null}
            allLeagues={allLeagues}
            districts={allDistricts}
            onCreate={onCreateLeague}
            onUpdate={updateLeague}
            onClose={() => setShowLeagueForm(null)}
            toast={toastShow}
          />
        </Modal>
      )}
    </div>
  );

  // One help drawer for the whole admin/club shell: every HelpLink inside opens it.
  return <HelpProvider>{shellView}</HelpProvider>;
}

/* ─── Filtered admin views (Affiliation / Docs / CQI) ─── */
function AdminFiltered({
  clubs,
  kind,
  gotoClub,
  onGetSignupLink,
  toast,
  requiredDocs = DEFAULT_REQUIRED_DOCS,
}) {
  const docsCols = activeDocs(requiredDocs);
  const vertical = useVertical();
  const t = vertical.terms;
  const seasonLabel = useSeasonLabel();
  // Column/export header for the lead contact: cricket keeps its short "Chair".
  const chairHeader = vertical.sport === 'cricket' ? 'Chair' : t.Chair;
  const titles = {
    affiliation: {
      t: 'Affiliation tracker',
      crumb: 'Affiliations',
      desc: `Track which ${t.clubs} have completed the ${seasonLabel} ${t.union} affiliation form.`,
      icon: Icon.Form,
      empty: `${t.Clubs} register themselves via your signup link and appear here — then track who has completed the ${seasonLabel} affiliation form.`,
    },
    docs: {
      t: 'Compliance docs tracker',
      crumb: 'Compliance Docs',
      desc: `Monitor compliance document uploads across all ${t.clubs}.`,
      icon: Icon.Upload,
      empty: `${t.Clubs} register themselves via your signup link and appear here — then monitor their compliance document uploads.`,
    },
    cqi: {
      t: 'CQI submission tracker',
      crumb: 'CQI Submissions',
      desc: `Real-time view of CQI self-assessments returned by ${t.clubs} across all five categories.`,
      icon: Icon.Star,
      empty: `${t.Clubs} register themselves via your signup link and appear here — then collect CQI self-assessments across all five categories.`,
    },
  }[kind];

  // "Outstanding" depends on the tracker: affiliation not submitted (affiliation),
  // any missing doc (docs), or no CQI submission (cqi).
  const isOutstanding = (c) =>
    kind === 'affiliation'
      ? !affiliationSubmitted(c)
      : kind === 'docs'
        ? !docsAllComplete(c, requiredDocs)
        : c.cqi === 0;

  function remindOutstanding() {
    openBccReminder({
      emails: clubs.filter(isOutstanding).map((c) => c.exco?.chair?.email),
      subject: {
        affiliation: `${seasonLabel} affiliation outstanding — please complete`,
        docs: 'Compliance documents outstanding — please upload',
        cqi: 'CQI self-assessment outstanding — please submit',
      }[kind],
      toast,
      emptyMessage: `No outstanding ${t.clubs} with a ${t.chair} email on file`,
    });
  }

  function exportTracker() {
    const rows = clubs.map((c) => {
      const base = { [t.Club]: c.name, [chairHeader]: c.chair };
      if (kind === 'affiliation')
        return {
          ...base,
          Status: c.affiliation,
          Submitted: affiliationSubmitted(c)
            ? 'Submitted'
            : c.affiliation === 'in_progress'
              ? 'Draft saved'
              : '—',
        };
      if (kind === 'docs')
        return {
          ...base,
          ...Object.fromEntries(
            docsCols.map((d) => [
              d.name,
              c.docs[d.key] ? 'Uploaded' : d.optional ? 'Optional' : 'Missing',
            ]),
          ),
          'Progress %': docCompletion(c, requiredDocs),
        };
      return {
        ...base,
        Score: c.cqi > 0 ? c.cqi : '—',
        Band: cqiBand(c.cqi).label,
        Submitted: c.cqi > 0 ? 'Submitted' : '—',
        Players: c.players || '—',
      };
    });
    exportRowsToXlsx(`${kind}-tracker.xlsx`, titles.crumb, rows).catch(() =>
      toast?.('Export failed — please retry'),
    );
  }

  return (
    <div>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">Admin Console / {titles.crumb}</div>
          <h1 className="ph-title">{titles.t}</h1>
          <p className="ph-desc">{titles.desc}</p>
        </div>
        <div className="ph-actions">
          <Btn tone="outline" size="sm" icon={Icon.Mail} onClick={remindOutstanding}>
            Send reminder to outstanding
          </Btn>
          <Btn tone="ink" size="sm" icon={Icon.Download} onClick={exportTracker}>
            Export
          </Btn>
        </div>
      </div>

      {clubs.length === 0 ? (
        <EmptyState
          icon={titles.icon}
          title={`No ${t.clubs} in your cohort yet`}
          sub={titles.empty}
          action={
            <Btn tone="teal" icon={Icon.Mail} onClick={onGetSignupLink}>
              Get the {t.club} signup link
            </Btn>
          }
        />
      ) : (
        <div className="tbl-w">
          <ScrollX hint="Scroll for more documents" label="Documents table">
            <table className="tbl">
              <thead>
                <tr>
                  <th>{t.Club}</th>
                  <th>{chairHeader}</th>
                  {kind === 'affiliation' && (
                    <>
                      <th>Status</th>
                      <th>Submitted</th>
                    </>
                  )}
                  {kind === 'docs' && (
                    <>
                      {docsCols.map((d) => (
                        <th key={d.key}>{d.name}</th>
                      ))}
                      <th>Progress</th>
                    </>
                  )}
                  {kind === 'cqi' && (
                    <>
                      <th>Score</th>
                      <th>Band</th>
                      <th>Submitted</th>
                      <th>Players</th>
                    </>
                  )}
                  <th style={{ width: 60 }}></th>
                </tr>
              </thead>
              <tbody>
                {clubs.map((c) => (
                  <tr key={c.id} className="clickable" onClick={() => gotoClub(c.id)}>
                    <td>
                      <ClubNameCell club={c} />
                    </td>
                    <td>
                      <span style={{ fontSize: 12.5 }}>{c.chair}</span>
                    </td>

                    {kind === 'affiliation' && (
                      <>
                        <td>{affPill(c.affiliation)}</td>
                        <td>
                          {affiliationSubmitted(c) ? (
                            <Pill tone="teal" dot>
                              Submitted
                            </Pill>
                          ) : (
                            <Pill tone="coral" dot>
                              Outstanding
                            </Pill>
                          )}
                        </td>
                      </>
                    )}

                    {kind === 'docs' && (
                      <>
                        {docsCols.map((d) => (
                          <td key={d.key}>
                            {c.docs[d.key] ? (
                              <Pill tone="teal" dot>
                                Uploaded
                              </Pill>
                            ) : d.optional ? (
                              // An optional record is never "missing" — it isn't required.
                              <Pill dot>Optional</Pill>
                            ) : (
                              <Pill tone="coral" dot>
                                Missing
                              </Pill>
                            )}
                          </td>
                        ))}
                        <td>
                          <ProgChip
                            value={docCompletion(c, requiredDocs)}
                            tone={
                              docCompletion(c, requiredDocs) === 100
                                ? 'teal'
                                : docCompletion(c, requiredDocs) > 0
                                  ? 'gold'
                                  : 'coral'
                            }
                          />
                        </td>
                      </>
                    )}

                    {kind === 'cqi' && (
                      <>
                        <td>
                          <span
                            style={{
                              fontFamily: "'Montserrat',sans-serif",
                              fontSize: 15,
                              fontWeight: 800,
                              color:
                                c.cqi >= 80
                                  ? 'var(--teal-deep)'
                                  : c.cqi >= 65
                                    ? 'var(--ink)'
                                    : c.cqi > 0
                                      ? '#076B36'
                                      : 'var(--muted-2)',
                            }}
                          >
                            {c.cqi > 0 ? c.cqi.toFixed(1) : '—'}
                          </span>
                        </td>
                        <td>
                          <Pill tone={cqiBand(c.cqi).tone}>{cqiBand(c.cqi).label}</Pill>
                        </td>
                        <td>
                          <span
                            style={{
                              fontSize: 11.5,
                              color: 'var(--muted)',
                              fontFamily: "'Montserrat',sans-serif",
                            }}
                          >
                            {c.cqi > 0 ? 'Submitted' : '—'}
                          </span>
                        </td>
                        <td>
                          <span style={{ fontFamily: "'Montserrat',sans-serif", fontSize: 12 }}>
                            {c.players || '—'}
                          </span>
                        </td>
                      </>
                    )}

                    <td style={{ textAlign: 'right', paddingRight: 18 }}>
                      <Icon.Arrow />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollX>
        </div>
      )}
    </div>
  );
}

/* ─── Coming soon placeholder ─── */
function ComingSoon({ title, phase, unlocked, eta }) {
  const t = useVertical().terms;
  const headline = unlocked ? 'Coming soon' : 'This phase unlocks after affiliation';
  const detailDesc = unlocked
    ? `Phase ${phase} of the Smart Club Integration journey. Your affiliation is in — this module is in final development and will arrive shortly.`
    : `Phase ${phase} of the Smart Club Integration journey. Activates automatically once your ${t.club} has completed affiliation and uploaded compliance documents.`;
  const detailBody = unlocked
    ? "We're putting the finishing touches on this module. You'll be notified by email and on your home page the moment it's ready — no action needed from your side."
    : `Once your ${t.club} has been confirmed by the ${t.office}, this module activates with live data — fixtures, player registration, scoring, and clinical management — all sourced from the Medicoach platform.`;
  const ring = unlocked ? 'var(--teal)' : 'var(--paper3)';
  const ringBg = unlocked ? 'var(--teal-pale)' : 'var(--paper)';
  const ringFg = unlocked ? 'var(--teal-deep)' : 'var(--muted-2)';

  return (
    <div>
      <div className="page-head">
        <div className="ph-left">
          <div className="ph-crumb">
            Phase {phase}{' '}
            {unlocked && (
              <>
                · <span style={{ color: 'var(--teal-deep)' }}>Unlocked</span>
              </>
            )}
          </div>
          <h1 className="ph-title">{title}</h1>
          <p className="ph-desc">{detailDesc}</p>
        </div>
        {unlocked && (
          <div className="ph-actions">
            <span className="pill pill-teal" style={{ padding: '5px 12px' }}>
              <span className="sdot teal" />
              Available {eta || 'Q3 2026'}
            </span>
          </div>
        )}
      </div>

      <div
        style={{
          background: 'var(--white)',
          border: '1px solid var(--line)',
          borderRadius: 14,
          padding: '60px 40px',
          textAlign: 'center',
        }}
      >
        <div
          style={{
            width: 96,
            height: 96,
            margin: '0 auto 20px',
            borderRadius: '50%',
            background: ringBg,
            border: `2px ${unlocked ? 'solid' : 'dashed'} ${ring}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: ringFg,
          }}
        >
          {unlocked ? (
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.5" />
              <path
                d="M12 7v5l3 2"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          ) : (
            <svg width="36" height="36" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="1.5" />
              <path
                d="M12 7v6M12 16v.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          )}
        </div>
        <div
          style={{
            fontFamily: "'Montserrat',sans-serif",
            fontSize: 18,
            fontWeight: 700,
            marginBottom: 8,
          }}
        >
          {headline}
        </div>
        <div
          style={{
            fontSize: 13,
            color: 'var(--muted)',
            maxWidth: 460,
            margin: '0 auto',
            lineHeight: 1.6,
          }}
        >
          {detailBody}
        </div>
        {unlocked && (
          <div style={{ marginTop: 22, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Btn tone="outline" size="sm" icon={Icon.Bell}>
              Notify me when ready
            </Btn>
            <Btn tone="ghost" size="sm" icon={Icon.Mail}>
              Talk to the {t.union} office
            </Btn>
          </div>
        )}
      </div>
    </div>
  );
}

// D5: a vanity tenant reached on the shared wildcard host is bounced to its own origin
// before we render, so sessions/links stay single-host. When it redirects, skip the
// render entirely to avoid a flash of the app on the wrong origin.
if (!redirectToCanonicalOrigin()) {
  createRoot(document.getElementById('root')).render(<App />);
}
