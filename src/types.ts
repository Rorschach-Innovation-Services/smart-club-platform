/**
 * Frontend domain types.
 *
 * CANONICAL SOURCE: packages/api/src/types.ts — the backend owns these shapes.
 * This is a deliberate hand-port (the repo is not an npm workspace and the api
 * package has no build output, so a cross-package `import type` isn't viable).
 * Keep this file in sync when the API contract changes. The competition/season types
 * are no longer ported: they live in packages/engine/src/types.ts and are re-exported
 * below, so both sides share one definition.
 *
 * DELIBERATE DIVERGENCE from the backend: fields the server authoritatively
 * produces but the client doesn't always have on hand (e.g. optimistic-concurrency
 * `version`) are marked OPTIONAL here even where the backend requires them. Such
 * fields are annotated `// server-authoritative`.
 */

// Competition/season domain types live in the engine (packages/engine/src/types.ts) — one
// definition shared with the API, not a hand-port.
import type {
  Cadence,
  ClubGround,
  ClubTeam,
  CompetitionDefaults,
  CompetitionStructure,
  DerivationNote,
  EntrantSpec,
  FormatSpec,
  GroupPlan,
  IsoDate,
  IsoTime,
  League,
  SeasonBlock,
  SeasonBreak,
  SeasonCalendar,
  SeasonRun,
  Series,
  SeriesSchedule,
  StageRun,
  StageSchedule,
  StageSpec,
  TimeSlot,
  Venue,
  VenueStatus,
  VenueUnavailable,
  Weekday,
} from '../packages/engine/src/types';
export type {
  Cadence,
  ClubGround,
  ClubTeam,
  CompetitionDefaults,
  CompetitionStructure,
  DerivationNote,
  EntrantSpec,
  FormatSpec,
  GroupPlan,
  IsoDate,
  IsoTime,
  League,
  SeasonBlock,
  SeasonBreak,
  SeasonCalendar,
  SeasonRun,
  Series,
  SeriesSchedule,
  StageRun,
  StageSchedule,
  StageSpec,
  TimeSlot,
  Venue,
  VenueStatus,
  VenueUnavailable,
  Weekday,
};
export { TEAM_ID_PREFIX } from '../packages/engine/src/types';
// Umpire allocation shapes — shared with the API through the engine, not hand-ported.
export type {
  Umpire,
  UmpirePublic,
  OfficialRef,
  FixtureOfficials,
  Scorer,
  ScorerRef,
} from '../packages/engine/src/umpires';
// Result corrections (contract §9): the API's own import-free type module, shared as-is.
export type {
  CorrectedResult,
  CorrectionOrigin,
  CorrectionOverride,
  CorrectionWindow,
  MedicoachCorrectionErrorCode,
  ResultCorrectionErrorBody,
  ResultCorrectionOutcome,
  ResultCorrectionPrefill,
  ResultCorrectionResponse,
  ResultCorrectionSubmitBody,
  SmartClubCorrectionErrorCode,
} from '../packages/api/src/result-correction-types';
// Captain's reports — the rating rules/shapes live in the engine; the stored report view is
// what the API's club/admin/link routes return (recipient's opaque id stripped, late derived).
export type { ReportUmpireEntry, AppointedUmpire } from '../packages/engine/src/captainsReport';
import type {
  ReportUmpireEntry as _ReportUmpireEntry,
  AppointedUmpire as _AppointedUmpire,
} from '../packages/engine/src/captainsReport';
export interface CaptainsReport {
  id: string;
  seriesId: string;
  fixtureId: string;
  clubId: string;
  status: 'pending' | 'submitted' | 'void';
  /** `manual-unlisted`: filed for a match that is not in the fixture list. */
  source: 'auto' | 'manual' | 'manual-unlisted';
  fixtureRef?: string;
  matchDate: string;
  side: 'home' | 'away';
  clubName: string;
  opponentName: string;
  competition: string;
  venue?: string;
  /** The series withholds the venue from clubs for now (the venue is left out). */
  venueWithheld?: true;
  resultSummary?: string | null;
  umpiresSnapshot: _AppointedUmpire[];
  recipient: {
    kind: 'captain' | 'chair' | 'portal';
    name: string;
    forwardedBy?: { name: string; via: 'link' | 'portal'; at: string };
  };
  captainName: string;
  umpires: _ReportUmpireEntry[];
  general: string;
  declaration?: boolean;
  /** The answer on the match scorecard (MIRRORS the API's CaptainsReportScorecardAnswer). */
  scorecard?: CaptainsReportScorecardAnswer;
  ref?: string;
  submittedBy?: string;
  submittedVia?: 'portal' | 'link';
  submittedAt?: string;
  voidedAt?: string;
  /** Why a void report was voided, as stored (e.g. 'match abandoned in medicoach'). */
  voidReason?: string;
  flagged?: { reason: string; at: string };
  /** When the emailed/WhatsApp link stops working (ISO). */
  linkExpiresAt?: string;
  deliveries?: CaptainsReportDelivery[];
  /** When a notice first reached someone. */
  notifiedAt?: string;
  reminderSentAt?: string;
  forwardCount?: number;
  createdAt: string;
  updatedAt: string;
}
/** One channel of one notice about a report (MIRRORS the API's CaptainsReportDelivery). */
export interface CaptainsReportDelivery {
  channel: 'email' | 'whatsapp';
  status: 'sent' | 'failed' | 'skipped';
  reason?:
    | 'no-contact'
    | 'no-email'
    | 'no-cell'
    | 'dry-run'
    | 'template-pending'
    | 'send-failed'
    | 'dead-link-base';
  at: string;
  purpose: 'opened' | 'forwarded' | 'reminder';
  recipientKind: 'captain' | 'chair';
  providerStatus?: 'sent' | 'delivered' | 'read' | 'failed';
  providerAt?: string;
  providerError?: string;
}
/**
 * A report's answer on the match scorecard. `againstFetchedAt` is the card version answered
 * against (the form echoes the `fetchedAt` it rendered; the server clamps it); `stale` is
 * server-only — a newer card arrived after the answer.
 */
export interface CaptainsReportScorecardAnswer {
  action: 'confirmed' | 'correction';
  feedback?: string;
  againstFetchedAt?: string;
  stale?: true;
}
/** The editable part of a report, as PUT/POST bodies carry it. */
export interface CaptainsReportFields {
  captainName: string;
  umpires: _ReportUmpireEntry[];
  general: string;
  declaration: boolean;
  scorecard?: CaptainsReportScorecardAnswer;
}
/**
 * The match scorecard a report's form shows (MIRRORS the API's ScorecardContext): an
 * available card (its `fetchedAt` is echoed back with the answer), else the headline result
 * and medicoach's link. Empty for an unlisted match or before the result is in.
 */
export interface ScorecardContext {
  scorecard?: { matchState?: string; innings: InningsScorecard[]; fetchedAt: string };
  result?: {
    homeScore: string | null;
    awayScore: string | null;
    summary?: string;
    winner?: 'home' | 'away' | 'tie' | 'none';
  };
  medicoachMatchUrl?: string;
  /** A manual result with no usable card: why, and the scoring site's page when known. */
  scorecardAbsentNote?: { text: string; url?: string };
}
/**
 * Operator console: GET /platform/captains-report-scorecards (MIRRORS the API's
 * ScorecardConsole* types). `n/a` = no available card; `pending` = report open + card;
 * `not-asked` = report closed without an answer while a card exists; `stale` = a submitted
 * answer against a card that has since changed (wins over confirmed / correction).
 */
export type ScorecardConsoleStatus =
  | 'n/a'
  | 'pending'
  | 'not-asked'
  | 'confirmed'
  | 'correction'
  | 'stale';
export type ScorecardConsoleFilter =
  | 'all'
  | 'pending'
  | 'confirmed'
  | 'correction'
  | 'stale'
  | 'not-asked';
export interface ScorecardConsoleCell {
  reportId: string;
  reportRef?: string;
  clubId: string;
  clubName: string;
  reportStatus: CaptainsReport['status'];
  scorecardStatus: ScorecardConsoleStatus;
  answeredAction?: CaptainsReportScorecardAnswer['action'];
  feedback?: string;
  submittedAt?: string;
}
export interface ScorecardConsoleRow {
  seriesId: string;
  fixtureId: string;
  matchDate: string;
  competition: string;
  homeTeamName: string;
  awayTeamName: string;
  home?: ScorecardConsoleCell;
  away?: ScorecardConsoleCell;
}
export interface ScorecardConsolePayload {
  days: number;
  status: ScorecardConsoleFilter;
  /** The one tenant the response is scoped to (`?tenant=`), when it is. */
  tenant?: string;
  since: string;
  total: number;
  truncated: boolean;
  /** Rows per status filter in the window + tenant scope, before the status filter. */
  counts: Record<ScorecardConsoleFilter, number>;
  /** Every tenant on the platform, by name — the client picker's options. */
  tenantOptions: Array<{ tenant: string; tenantName: string }>;
  tenants: Array<{ tenant: string; tenantName: string; rows: ScorecardConsoleRow[] }>;
}
/** GET /club/captains-reports/:id — one report plus its match scorecard context. */
export interface ClubCaptainsReportDetail extends CaptainsReport {
  scorecardContext?: ScorecardContext;
}
/** GET /captains-report-link/:token — one report, the registry names, the tenant's look. */
export interface LinkedCaptainsReport extends ScorecardContext {
  report: CaptainsReport;
  /** The chair's link: may "Send to captain". */
  canForward?: boolean;
  forwardsRemaining?: number;
  registry: { id: string; displayName: string }[];
  tenantBranding: { name: string; logoUrl: string; colors: Record<string, string> };
}

export type Role = 'admin' | 'rep' | 'operator';

/**
 * Sentinel tenantId for the platform-operator membership `{tenantId: '*',
 * role: 'operator'}` — grants the cross-tenant /platform/* portal, never a
 * tenant console. Mirrors PLATFORM_TENANT in packages/api/src/types.ts.
 */
export const PLATFORM_TENANT = '*';

export interface Membership {
  tenantId: string;
  role: Role;
  /** Clubs a rep is scoped to. Ignored for admins (who see the whole tenant). */
  clubIds: string[];
  invitedAt?: string;
  invitedBy?: string;
}

export interface UserProfile {
  sub: string;
  email: string;
  memberships: Membership[];
  onboardingSeen: Record<string, boolean>;
  /** First-ever sign-in (ISO). Absent ⇒ invited but never signed in ('pending'). */
  lastLoginAt?: string;
  /** The name they go by (≤ 80 chars): the actor medicoach shows for a result correction. */
  displayName?: string;
  /**
   * The user's own cell (`+27821234567`), set via PUT /me/cell; only on their own GET /me.
   * Used only for the results-posts change alerts on WhatsApp.
   */
  cell?: string;
  /**
   * The user's own display name, set via PUT /me/name. Shown to other admins (who downloaded or
   * edited results posts) and used to greet them in alerts.
   */
  name?: string;
}

/** A short how-to-use-the-app tutorial video, surfaced on the public /tutorials page. */
export interface TutorialVideo {
  title: string;
  url: string;
  poster?: string;
}

/**
 * Org copy strings keyed by slot. All optional — resolveCopy (src/branding.ts)
 * supplies the fallback chain. Stays a string map on disk (index signature) so
 * legacy `branding.copy.support`-style access keeps working.
 */
export interface BrandingCopy {
  welcome?: string;
  eyebrow?: string;
  /** Small-caps brand strip above the logo (login, signup) and in the app header. */
  tagline?: string;
  office?: string;
  admin?: string;
  support?: string;
  footer?: string;
  orgShort?: string;
  cohortName?: string;
  heroTitle?: string;
  heroBlurb?: string;
  crumbRoot?: string;
  [slot: string]: string | undefined;
}

export interface TenantBranding {
  name: string;
  title: string;
  logoUrl: string;
  /** Favicon override; applyTheme falls back to logoUrl when absent. */
  faviconUrl?: string;
  /**
   * CSS theme tokens injected at runtime. Canonical keys are the semantic ROLE tokens
   * (--brand-primary, --brand-accent, --hero-image …, see src/platform-theme.ts); legacy
   * value-named keys (--green …) still render via the alias layer in index.html.
   */
  colors: Record<string, string>;
  /** Optional per-tenant typeface; applyTheme sets --brand-font and injects the web font. */
  font?: { family: string; url?: string };
  copy: BrandingCopy;
}

/** An entry in the operator-managed club directory (TenantConfig.knownClubs). */
export interface DirectoryClub {
  /** Stable slug derived server-side from the name at save time. */
  id: string;
  name: string;
}

/** File formats a compliance doc can accept (mirror of packages/api types). */
export type DocFormat =
  | 'pdf'
  | 'doc'
  | 'docx'
  | 'odt'
  | 'xls'
  | 'xlsx'
  | 'ods'
  | 'ppt'
  | 'pptx'
  | 'jpg'
  | 'jpeg'
  | 'png';

/**
 * One required compliance document in the tenant's catalogue (ADR 0009). Mirror of
 * RequiredDoc in packages/api/src/types.ts — behavior is declared as flags, and the
 * shared default list lives in data.ts DEFAULT_REQUIRED_DOCS.
 */
export interface RequiredDoc {
  key: string;
  name: string;
  desc?: string;
  /** 'form' = satisfied by an on-platform form (the exco pattern), not a file. */
  kind?: 'file' | 'form';
  /** Multi-file doc (safeguarding pattern): docMeta[key] = { files: [...] }. */
  multiFile?: boolean;
  minFiles?: number;
  maxFiles?: number;
  /** "We don't have these" escape hatch (financials pattern). */
  allowUnavailable?: boolean;
  /** "Meeting booked for <date>" escape hatch (AGM pattern). Single-file only. */
  allowMeetingBooked?: boolean;
  /** "Course booked for <date>" escape hatch (safeguarding pattern). multiFile only. */
  allowCourseBooked?: boolean;
  /** Accepted upload formats; absent ⇒ pdf/doc/docx. */
  accepts?: DocFormat[];
  /** Operator intake-classifier hints — present only on /platform payloads. */
  matchHints?: string[];
  /** Excluded from completion counts; stored files stay viewable. */
  archived?: boolean;
  /**
   * An optional record (archive material, not a requirement): uploadable and visible
   * like any active doc, but excluded from every completion count and gate.
   */
  optional?: boolean;
  /**
   * Which structural role this document satisfies for self-serve onboarding
   * (ADR 0010). The roster/committee-extract wizards gate on THIS, never a literal
   * doc key — a self-serve tenant's operator-authored catalogue (slugified doc
   * names) can never produce the Titans-only literal keys `memberDatabase`/
   * `committee`. At most one active doc per role.
   */
  role?: 'memberDatabase' | 'committee';
}

export interface TenantConfig {
  tenant: string;
  branding: TenantBranding;
  /** Sport vertical (src/vertical.ts). Absent ⇒ cricket. Operator-only. */
  sport?: 'cricket' | 'football';
  /** Display season label, e.g. '2027'. Absent ⇒ the built-in label. Operator-only. */
  seasonLabel?: string;
  /** Per-tenant feature flags (e.g. whatsappInvites). Absent key ⇒ caller default. */
  features?: Record<string, boolean>;
  /** Results posts (operator-only): the template key, e.g. 'dolphins-pipeline'. */
  resultPosts?: { template: string };
  /** Third-party integrations (operator-only). `medicoach.playerSync`: ADR 0019. */
  integrations?: { medicoach?: { goLiveDate?: string; playerSync?: boolean } };
  submissionDeadline: string;
  /**
   * Operator-managed directory of clubs not yet on the system — feeds the
   * previous-club dropdown on public registration. Operator-console only.
   */
  knownClubs: DirectoryClub[];
  clubSignupLink?: ClubSignupLink;
  /** Server-owned official self-registration link pointers (never written by Settings). */
  officialSignupLinks?: { umpire?: ClubSignupLink; scorer?: ClubSignupLink };
  leagues?: League[];
  /**
   * Operator-managed district list. Absent ⇒ frontend falls back to the shared
   * DISTRICTS constant (data.ts); [] ⇒ new client awaiting operator setup.
   */
  districts?: string[];
  /**
   * Per-tenant compliance-doc catalogue (ADR 0009). Absent ⇒ the frontend falls back
   * to DEFAULT_REQUIRED_DOCS (data.ts). Served on GET /tenant minus matchHints.
   */
  requiredDocs?: RequiredDoc[];
  adminCount?: number;
  tutorials?: TutorialVideo[];
  /**
   * true ⇒ an empty `tutorials` list shows the public page's "coming soon" empty
   * state instead of falling back to the backend's shared default set. Absent/false
   * ⇒ the existing fallback behaviour (DEFAULT_TUTORIALS) is unchanged.
   */
  tutorialsNoFallback?: boolean;
  /**
   * Operator-managed season calendars — the playing blocks, mid-season breaks and
   * excluded dates fixture generation schedules against (ADR 0008). Absent/[] ⇒ the
   * create-series form falls back to its legacy single start/end window, so a tenant
   * that has never had a calendar configured keeps working unchanged.
   */
  calendars?: SeasonCalendar[];
  /**
   * Operator-managed competition structures — the stage pipelines leagues bind to
   * (ADR 0008). Shared across leagues: every EMCU division uses one flat round robin,
   * every T20 stream uses one pools-and-knockout. Operator-only: PUT /tenant/config
   * strips it. Absent ⇒ no league has a structure and everything runs the flat path.
   */
  structures?: CompetitionStructure[];
  /**
   * Tenant-configured defaults (ADR 0014) — read through `resolveCompetitionDefaults`
   * (engine defaults.ts), never directly, so an absent field gets its fallback. Only
   * `travel` and `venueAliases` survive; the anonymous GET /tenant carries neither.
   */
  competitionDefaults?: CompetitionDefaults;
  /** Operator "setup complete" milestone (D6). Present ⇒ setup marked done. */
  setupCompletedAt?: string;
  setupCompletedBy?: string;
  /**
   * Clearance transfer-certificate layout. Operator-only. Absent ⇒ 'classic'
   * (landscape certificate); 'confirmation' = portrait form/table layout.
   */
  clearanceCertTemplate?: ClearanceCertTemplate;
  /** Union contact details for the certificate footer. Operator-only; missing fields omitted. */
  orgContact?: OrgContact;
  /**
   * Scheduled fixture reminders to club chairs. Operator-only (PUT /platform/tenants/:slug);
   * not projected by GET /tenant/config, so only the operator portal sees it.
   */
  fixtureReminders?: FixtureRemindersConfig;
  /**
   * Closing contact line of umpire/referee appointment notices (e.g. "Titans umpire - 083 709
   * 2976"). Absent/empty ⇒ DEFAULT_OFFICIALS_CONTACT_LINE; scorer notices always use the default.
   * Operator-only: PUT /tenant/config strips it, only PUT /platform/tenants/:slug writes it.
   */
  officialsContactLine?: string;
  /**
   * Extra recipients (lower-cased, deduped, ≤10) of captain's-report scorecard-correction emails,
   * on top of the platform operators. Operator-only, like `officialsContactLine`.
   */
  scorecardCorrectionRecipients?: string[];
  /**
   * Transfer windows (inclusive YYYY-MM-DD ranges). Absent or empty ⇒ no restriction.
   * Operator-only to write; served on GET /tenant and GET /tenant/config.
   */
  transferWindows?: TransferWindow[];
  /**
   * Server-computed status for TODAY (tenant wall-clock) — present only when windows are
   * configured. Read-only; UI copy must use this, never the device clock.
   */
  transferWindowStatus?: TransferWindowStatus;
}

/** Mirror of the API's TransferWindow. */
export interface TransferWindow {
  label: string;
  start: string;
  end: string;
}

/** Mirror of the API's TransferWindowStatus. */
export interface TransferWindowStatus {
  open: boolean;
  current?: TransferWindow;
  next?: TransferWindow;
}

/** `rejectedBy` on a clearance auto-rejected because it arrived outside every transfer window. */
export const TRANSFER_WINDOW_REJECTOR = 'system:transfer-window';

/**
 * What one tenant-wide player erasure (`DELETE /admin/players/:nk`) removed, per category.
 * Mirrors packages/api/src/types.ts — counts only, never the person's identity.
 */
export interface PlayerErasureCounts {
  playerRows: number;
  clearances: number;
  registrationReviews: number;
  veteransRequests: number;
  documents: number;
  certificates: number;
  captainsReportsScrubbed: number;
  reportOpenMarkers: number;
}

export type FixtureReminderChannel = 'email' | 'whatsapp';

/** Mirror of the API's FixtureRemindersConfig (leadDays 1..30, ≤4 entries). */
export interface FixtureRemindersConfig {
  enabled: boolean;
  leadDays: number[];
  channels: FixtureReminderChannel[];
}

/** One innings of a medicoach scorecard (MIRRORS InningsScorecardWire in the sync contract). */
export interface InningsScorecard {
  battingTeamName: string;
  totalRuns: number;
  wickets: number;
  overs: string;
  extras: {
    byes: number;
    legByes: number;
    wides: number;
    noBalls: number;
    penalties: number;
    total: number;
  };
  batters: Array<{
    order: number;
    name: string;
    runs: number;
    ballsFaced: number;
    fours: number;
    sixes: number;
    strikeRate: number;
    howOut: string;
    dismissal?: string;
  }>;
  bowlers: Array<{
    order: number;
    name: string;
    overs: string;
    maidens: number;
    runsConceded: number;
    wickets: number;
    economy: number;
    wides: number;
    noBalls: number;
  }>;
  fallOfWickets: Array<{ wicket: number; runs: number; overs: string; batterName: string }>;
}

export type ClearanceCertTemplate = 'classic' | 'confirmation';

export interface OrgContact {
  regNo?: string;
  address?: string;
  phone?: string;
  website?: string;
  email?: string;
}

/** One row of GET /platform/tenants — a registry projection, not the full config. */
export interface TenantSummary {
  tenant: string;
  name: string;
  title: string;
  logoUrl: string;
  submissionDeadline: string;
  adminCount: number;
  features: Record<string, boolean>;
  /** Present ⇒ operator marked setup done; absent ⇒ still in setup. Drives the list chip. */
  setupCompletedAt?: string;
  /**
   * The client's public web address label (ADR 0024): equals `tenant` until an operator
   * changes it. Console links are built from it, never from `tenant`.
   */
  publicSlug: string;
  /** Labels this client has retired, oldest first (never the current one). */
  publicSlugHistory?: string[];
  liveUrl?: string | null;
  /** Fleet rollup counts. Optional: react-query rows cached before the rollup shipped lack them. */
  clubCount?: number;
  teamCount?: number;
  playerCount?: number;
}

/**
 * One series with released fixtures Smart Club holds but the Match Centre (medicoach) has
 * no mapping for — they need a one-off carry (bundle top-up); the automatic sync cannot
 * create fixtures. `count` is fixtures; `firstSeen`/`lastSeen` are ISO timestamps.
 */
export interface MedicoachAwaitingSeries {
  seriesId: string;
  seriesName: string;
  leagueKey: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

/**
 * GET /platform/tenants/:slug/medicoach/connection (ADR 0020 phase 1, read-only). `stage`
 * is INFERRED from config until the Match Centre connection summary exists — `inferred` is
 * always true today and the UI must label it so. `mcReachable` is null when never probed.
 */
export interface MedicoachConnection {
  stage: 'not_connected' | 'live';
  inferred: true;
  syncEnabled: boolean;
  playerSync: boolean;
  goLiveDate: string | null;
  /** Sync secrets missing ⇒ every sync run is a silent dry-run. */
  dryRun: boolean;
  mcReachable: boolean | null;
  lastReconcileAt: string | null;
  health: {
    status: 'ok' | 'failing' | 'dry-run' | 'never';
    lastSuccessAt: string | null;
    lastError: string | null;
  };
  /**
   * The match monitor's live endpoint, recorded on each real live fetch. Optional only so a
   * page newer than its API still renders.
   */
  live?: {
    status: 'reachable' | 'failing' | 'never';
    lastOkAt: string | null;
    lastErrorAt: string | null;
    failingSince: string | null;
    lastError: string | null;
    /** A live match came without a medicoach link (LIVE_BASE_URL / institution slug unset). */
    linksUnconfigured: boolean;
  };
  awaitingTotal: number;
  awaiting: MedicoachAwaitingSeries[];
}

/** One row of GET /platform/medicoach/overview — the client list's per-tenant badge. */
export interface MedicoachOverviewRow {
  tenant: string;
  name: string;
  syncEnabled: boolean;
  dryRun: boolean;
  healthStatus: MedicoachConnection['health']['status'];
  awaitingTotal: number;
  lastReconcileAt: string | null;
}

/** Chair contact fields the league drill-down renders. All optional (legacy clubs). */
export interface ChairContact {
  name?: string;
  email?: string;
  cell?: string;
}

/**
 * Cross-tenant-safe club projection served by GET /platform/tenants/:slug/overview.
 * A deliberate allowlist — the league drill-down widened it to include chair
 * name/email/cell (`chair`/`chairContact`) and named-side ids/names (`teamRosters`),
 * but coach ID numbers, chair ID numbers, notes, comm log, doc metadata, CQI answers,
 * ground addresses/coords, and live registration tokens still never cross the
 * operator surface. The full admin Club satisfies this shape structurally, so
 * InsightsBreakdown (src/insights.tsx) accepts both.
 */
export interface InsightsClub {
  id: string;
  name: string;
  district: string;
  affiliation: 'not_started' | 'in_progress' | 'complete';
  cqi: number;
  docs: Record<string, boolean>;
  /** Denormalized registered-player count. */
  players: number;
  leagues?: string[];
  leagueTeams?: Record<string, number>;
  /** Named sides per league key — id/name only on the operator wire (no venue/coords). */
  teamRosters?: Record<string, Array<Pick<ClubTeam, 'id' | 'name'>>>;
  /** Chair display name (Club.chair on the admin side; projected on the operator wire). */
  chair?: string;
  /** Operator-wire chair contact, picked field-by-field (never the full exco.chair). */
  chairContact?: ChairContact;
  /** Admin-side office bearers; `exco.chair` carries the chair contact fields. */
  exco?: Record<string, unknown>;
  /**
   * Self-serve onboarding (ADR 0010): per-role classification of this club's stored
   * documents, resolved through `RequiredDoc.role` (not literal doc keys) — drives
   * the roster wizard's per-club gating and the onboarding checklist's progress
   * bars. Absent on an older backend that hasn't shipped the field yet.
   */
  intake?: {
    memberDatabase: 'absent' | 'parseable' | 'unparseable';
    committee: 'absent' | 'parseable' | 'unparseable';
  };
}

/** One anonymised demographic bucket — counts only, no player rows. */
export interface DemographicBucket {
  label: string;
  count: number;
}

/** Aggregated player demographics (age bands / gender / race) for one cohort slice. */
export interface DemographicsSummary {
  totalPlayers: number;
  ageGroups: DemographicBucket[];
  gender: DemographicBucket[];
  race: DemographicBucket[];
}

/**
 * GET /admin/insights/demographics (and TenantOverview.demographics) — the cohort
 * summary plus optional per-league split. `perLeague`/`unattributed` are optional for
 * deploy skew (an older backend serves the bare summary). `'unattributed'` is never a
 * `perLeague` key — it's the separate field.
 */
export type DemographicsResponse = DemographicsSummary & {
  perLeague?: Record<string, DemographicsSummary>;
  unattributed?: DemographicsSummary;
};

/** GET /platform/tenants/:slug/overview — exactly what the operator breakdown renders. */
export interface TenantOverview {
  tenant: string;
  name: string;
  leagues: League[];
  districts: string[];
  clubs: InsightsClub[];
  clearances: Array<{ status: ClearanceStatus }>;
  /** Anonymised player demographics; absent while an older backend serves the route. */
  demographics?: DemographicsResponse;
  /**
   * This tenant's resolved compliance-doc catalogue (matchHints stripped), so the
   * breakdown's compliance card counts THIS client's docs. Absent on an older backend —
   * the card then falls back to the standard set and says so.
   */
  requiredDocs?: RequiredDoc[];
}

/** Presigned-POST grant from POST /platform/tenants/:slug/logo-upload. */
export interface LogoUploadPost {
  url: string;
  fields: Record<string, string>;
  objectKey: string;
  publicUrl: string;
}

/**
 * Upload grant from POST /platform/tenants/:slug/tutorial-upload. `mode: 'post'` is a
 * standard presigned-POST (poster, or a video ≤ 100 MiB) — submit via uploadPostToS3,
 * same shape as LogoUploadPost. `mode: 'multipart'` is a video over the single-POST
 * cap — PUT each `partUrls[].url` slice, then finish with
 * platformTutorialUploadComplete. Discriminated on `mode` so callers must branch.
 */
export type TutorialUploadGrant =
  | {
      mode: 'post';
      url: string;
      fields: Record<string, string>;
      objectKey: string;
      publicUrl: string;
    }
  | {
      mode: 'multipart';
      uploadId: string;
      objectKey: string;
      publicUrl: string;
      partSizeBytes: number;
      partUrls: { partNumber: number; url: string }[];
    };

// ── Operator bulk document-intake (POST /platform/tenants/:slug/doc-intake/*) ──

/** One request row for POST /platform/tenants/:slug/doc-intake/presign. */
export interface DocIntakePresignItem {
  clubId: string;
  docKey: string;
  contentType: string;
  size: number;
}
/**
 * One positional result from .../doc-intake/presign — index-aligned with the
 * request `items` array. A bad row (unknown club/doc key, unaccepted type,
 * oversize) fails ONLY that row; the batch never 400s wholesale.
 */
export type DocIntakePresignResult =
  | { ok: true; uploadUrl: string; objectKey: string; contentType: string }
  | { ok: false; error: string };

/** One request row for POST /platform/tenants/:slug/doc-intake/commit, built from
 *  an already-uploaded .../presign result plus the picked file's own name/size. */
export interface DocIntakeCommitItem {
  clubId: string;
  docKey: string;
  objectKey: string;
  size: number;
  contentType?: string;
  sourceName?: string;
}
/** One per-club result from .../doc-intake/commit — never index-aligned with the
 *  request (items are grouped server-side by clubId into one write per club). */
export type DocIntakeCommitClubResult =
  | { clubId: string; ok: true; docs: Record<string, boolean> }
  | { clubId: string; ok: false; error: string };

/** A note appended to a club's admin communication log. */
export interface ClubNote {
  id: string;
  text: string;
  author: string;
  at: string;
}

/** Stored club record. Catalogue-derived fields stay client-side. */
export interface Club {
  id: string;
  name: string;
  district: string;
  sub: string;
  chair: string;
  affiliation: 'not_started' | 'in_progress' | 'complete';
  cqi: number;
  cqiAnswers?: Record<string, unknown>;
  docs: Record<string, boolean>;
  /** Per-doc upload metadata, keyed by doc key (single-file object or multi-file `{ files }`). */
  docMeta?: Record<string, unknown>;
  players: number;
  playerCount?: number; // server-authoritative (denormalized count)
  teams: number;
  women: number;
  juniors: number;
  color: string;
  ground: ClubGround;
  leagues?: string[]; // server-authoritative (may be absent on legacy client records)
  /** Teams entered per league key (a club may field >1 side in a league); absent ⇒ 1. */
  leagueTeams?: Record<string, number>;
  /**
   * Named sides per league key, present ONLY for leagues with `leagueTeams[key] >= 2`.
   * Roster length tracks the count; ids are stable (`tm_…`). A count-1 league has no
   * entry — the club is its own single team.
   */
  teamRosters?: Record<string, ClubTeam[]>;
  /** Office bearers; `exco.chair` carries chair contact + governance fields. */
  exco?: Record<string, unknown>;
  /** Coaches by league; entries carry idNumber/yearStarted/yearsExperience. */
  coaches?: unknown[];
  amendmentPending?: boolean;
  /** Set when a rep renames the club (change applies live, flagged for admin review). */
  nameChangePending?: boolean;
  /** Name prior to a flagged rep rename — drives the admin "Renamed from …" pill. */
  previousName?: string;
  notes?: ClubNote[];
  commLog?: ClubCommEvent[];
  /** Chair's reminders choice. Absent counts as opted in; only `false` stops fixture reminders. */
  remindersOptIn?: boolean;
  /**
   * Whether the club has a player registration link, since when, and (on links minted since
   * the security plan's Task 4.3) when it stops working. Never the token: the share dialog
   * fetches it from the audited copy route at click time.
   */
  playerRegLink?: { createdAt: string; expiresAt?: string };
  /** Marks a club loaded from the demo snapshot; gates illustrative-only UI. */
  demo?: boolean;
  onboardedAt?: string;
  onboardedVia?: 'self-signup';
  signupConsentAt?: string;
  version?: number; // server-authoritative (optimistic-concurrency)
  changedBy?: string;
  changedAt?: string;
}

/** Onboard payload: a Club plus the flat chair contact fields the admin form sends. */
export type ClubSpec = Partial<Club> & {
  chairEmail?: string;
  chairCell?: string;
};

/** Outbound invite channels. */
export type Channel = 'email' | 'whatsapp';

/** Per-channel outcome of an invite send (returned to the client + stored on the marker). */
export interface SendResult {
  channel: Channel;
  status: 'sent' | 'failed' | 'skipped';
  to?: string;
  messageId?: string;
  error?: string;
  summary?: string;
}

/** One real outbound send (onboarding invite or fixtures broadcast). */
export interface ClubCommEvent {
  id: string;
  channel: Channel;
  to?: string;
  status: 'sent' | 'failed' | 'skipped';
  messageId?: string;
  error?: string;
  at: string;
  by: string;
  /** Server bookkeeping: never returned on a club read. */
  idempotencyKey?: string;
  kind?:
    | 'invite'
    // Bulk staff invite recorded by the contact-import CLI (chair/coach/officer) — kept
    // distinct from 'invite' so the comm log doesn't mislabel it "Onboarding invite".
    | 'staff-invite'
    | 'fixtures'
    | 'reglink'
    | 'clearance'
    | 'clearance-approved'
    | 'clearance-rejected'
    | 'clearance-reopened'
    // Veterans squad-selection requests (ADR 0013) — kept in sync with the API union so the
    // two stop drifting (packages/api/src/types.ts).
    | 'veterans-request'
    | 'veterans-request-accepted'
    | 'veterans-request-declined'
    // Fixture postponement negotiation (ADR 0015) — kept in sync with the API union.
    | 'postponement-request'
    | 'postponement-counter'
    | 'postponement-agreed'
    | 'postponement-admin-final'
    | 'postponement-declined'
    | 'postponement-withdrawn'
    // Scheduled fixture reminder to the chair (FixtureReminders cron).
    | 'fixture-reminder'
    // Destination chair's clearance heads-up, and the pending-clearance reminder (manual or cron).
    | 'clearance-inbound'
    | 'clearance-reminder'
    // Admin document request to the club's players (PII-free per-channel summary).
    | 'doc-request';
  summary?: string;
}

export type WithheldField = 'venue' | 'time';

/**
 * A ground/date/time double-booking the venue clash gate found (ADR 0011 addendum).
 * Mirrors `Clash` in packages/api/src/venue-clash.ts — the server is the source of
 * truth. `fixtureId`/`round` describe the SUBJECT fixture (the one being edited); the
 * `with` block names the OTHER fixture already holding that ground. `home`/`away` under
 * `with` are display names (participant snapshot, else club name, else the raw ref).
 * Carried on a 409 (`{ error, code: 'venue_clash', clashes }`) and returned by the
 * clash-check pre-check so the fixture editor can point at the exact conflict.
 */
export interface Clash {
  fixtureId: string;
  round?: number;
  ground: string;
  date: string;
  time?: string;
  home?: string;
  away?: string;
  with: {
    seriesId: string;
    seriesName?: string;
    fixtureId: string;
    round?: number;
    home?: string;
    away?: string;
  };
}

/** Stored object metadata for a player's uploaded ID document. */
export interface PlayerIdDocMeta {
  objectKey: string;
  size: number;
  uploadedAt: string;
  contentType?: string;
}

// `'clearance-rejected'` is LEGACY — reject no longer writes it. A rejected transfer now
// cancels the move and the player ends up active at the source club (reversible via reopen).
// Rows written before this change still carry the status and must keep rendering.
export type PlayerStatus = 'active' | 'clearance-pending' | 'inactive' | 'clearance-rejected';

export interface PlayerRegistration {
  naturalKey: string;
  clubId: string;
  firstName: string;
  lastName: string;
  dob: string;
  cell?: string;
  email?: string;
  isMinor: boolean;
  guardianName?: string;
  consentAt: string;
  createdAt: string;
  // Official Union registration fields — all optional (absent on legacy rows and
  // public-link self-registrations; populated by the in-portal chair form).
  // SA citizens give a 13-digit RSA ID (dob derived from it); non-SA citizens give a
  // passport/visa number + a manually-entered dob. `idType` defaults to 'sa-id'.
  idType?: 'sa-id' | 'passport';
  idNumber?: string;
  /** Player nationality (demonym, e.g. 'South African'); defaults to 'South African' for SA-ID registrants. */
  nationality?: string;
  race?: string;
  gender?: string;
  postalAddress?: string;
  postalCode?: string;
  team?: string;
  district?: string;
  lastClub?: string;
  /**
   * Veterans second-club affiliation (capture-only): the club this player plays veterans
   * cricket for, when it is not their own. `veteransClub` (the name) is derived server-side;
   * `veteransClubId` is always set alongside it. Does not create a second roster row and never
   * affects playerCount/demographics/clearances.
   */
  veteransClub?: string;
  veteransClubId?: string;
  battingHand?: 'Right' | 'Left';
  bowlingHand?: 'Right' | 'Left';
  battingType?: string;
  bowlerType?: string;
  isAllRounder?: boolean;
  isWk?: boolean;
  /** Playing position ('positions'-profile verticals only). */
  position?: string;
  /** Set when a registration moved this person between clubs without a clearance. */
  transferNote?: string;
  idDocMeta?: PlayerIdDocMeta;
  /** Previous club's vetted ID doc, carried over when a registration-origin clearance is approved. */
  previousIdDocMeta?: PlayerIdDocMeta;
  status?: PlayerStatus;
  /**
   * LEGACY (read-only). Was set when a registration-origin clearance was rejected under the
   * old behaviour: the player stayed on this (current) club's roster flagged
   * 'clearance-rejected'. Reject no longer writes these — it now cancels the move (see
   * repo.rejectClearance) — but pre-existing rows may still carry them, so activation paths
   * still scrub them (see rekeyPlayer / resolveClearance). Meaningful ONLY while
   * status === 'clearance-rejected'.
   */
  clearanceRejectedAt?: string;
  clearanceRejectedReason?: string;
  registeredBy?: string;
  registeredVia?: 'link' | 'portal';
  version?: number;
}

/**
 * One row of `GET /clubs/:id/players` (security plan Task 2.2): the LIST projection. It never
 * carries the ID number, date of birth, contacts, address, guardian, race, ID-document keys or the
 * previous club; open the player (`getPlayer`) for those. `hasIdDoc` and `hasContact` stand in for
 * what the list used to infer from them. Keep in step with packages/api/src/player-projection.ts.
 */
export type PlayerListRow = Pick<
  PlayerRegistration,
  | 'naturalKey'
  | 'clubId'
  | 'firstName'
  | 'lastName'
  | 'team'
  | 'status'
  | 'gender'
  | 'district'
  | 'nationality'
  | 'isMinor'
  | 'battingHand'
  | 'bowlingHand'
  | 'battingType'
  | 'bowlerType'
  | 'isAllRounder'
  | 'isWk'
  | 'position'
  | 'veteransClub'
  | 'veteransClubId'
  | 'registeredVia'
  | 'createdAt'
  | 'version'
> & {
  hasIdDoc: boolean;
  hasContact: boolean;
  /** A minimal source-club stand-in row (see the API's PlayerRegistration.placeholder). */
  placeholder?: true;
};

/**
 * A veterans second-club affiliation record (stored under the veterans club). Written only
 * while the primary player row is `active` (write-on-activation). `naturalKey` is the player's
 * ID number (PII) — the affiliates GET returns {@link VeteransAffiliatePublic} without it.
 */
export interface VeteransAffiliation {
  naturalKey: string;
  playerName: string;
  veteransClubId: string;
  primaryClubId: string;
  primaryClubName: string;
  createdAt: string;
  source: 'registration' | 'admin' | 'portal';
}

/** The affiliates GET projection: what a veterans club may see, WITHOUT the PII naturalKey. */
export type VeteransAffiliatePublic = Omit<VeteransAffiliation, 'naturalKey'>;

export type VeteransRequestStatus = 'pending' | 'accepted' | 'declined' | 'withdrawn';

/**
 * MIRRORS the API's `VeteransRequestPublic` (packages/api/src/types.ts) — a veterans
 * squad-selection request (ADR 0013) as any HTTP response returns it. Inbound items
 * (GET /clubs/:id/veterans-requests) carry the PII `playerNaturalKey`; outbound items and
 * the admin list project it out.
 * A veterans club found a player tenant-wide and asked the player's primary club to confirm the
 * affiliation; accept calls the same `setPlayerVeteransClub` the capture-only paths use, so no
 * roster row / playerCount / demographics change occurs.
 */
export interface VeteransRequestPublic {
  id: string;
  /** Opaque HMAC handle the finder returned (never the natural key) — matches an outbound row. */
  candidateId: string;
  playerName: string;
  /** The player's natural key — present on INBOUND items only (outbound / admin list omit it). */
  playerNaturalKey?: string;
  /** The player's OWN club — it confirms the request (inbound in its portal). */
  primaryClubId: string;
  primaryClubName: string;
  /** The veterans club that made the request (outbound in its portal). */
  veteransClubId: string;
  veteransClubName: string;
  /** Veterans league the request targets, when the veterans club plays more than one. */
  leagueKey?: string;
  note?: string;
  requestedAt: string;
  requestedBy?: string;
  status: VeteransRequestStatus;
  resolvedAt?: string;
  resolvedBy?: string;
  resolvedVia?: 'portal' | 'admin';
  declineReason?: string;
  /** TTL (epoch seconds): set on a terminal row so it self-expires after 90 days. */
  expiresAt?: number;
  version: number;
}

/**
 * MIRRORS the API's `PostponementProposal` (packages/api/src/types.ts) — one proposed new date
 * in a fixture postponement negotiation (ADR 0015). `time` only while the fixture's kick-off is
 * revealed; `venueId`/`venueName` only on an admin override.
 */
export interface PostponementProposal {
  by: 'requesting' | 'opposing' | 'admin';
  date: string;
  time?: string;
  venueId?: string;
  venueName?: string;
  note?: string;
  at: string;
  byUser: string;
}

export type PostponementStatus = 'open' | 'applied' | 'admin-final' | 'declined' | 'withdrawn';

/**
 * MIRRORS the API's `PostponementRequest` — a fixture postponement request (ADR 0015) as the
 * club and admin routes return it. Club-facing responses strip withheld time/venue fields
 * (ADR 0011) from the snapshot and proposals.
 */
export interface PostponementRequest {
  id: string;
  seriesId: string;
  fixtureId: string;
  requestingClubId: string;
  opposingClubId: string;
  originalDate: string;
  originalTime?: string;
  reason?: string;
  /** Every proposal in order; the LAST one is the current proposal. */
  proposals: PostponementProposal[];
  awaiting: 'requesting' | 'opposing' | 'none';
  status: PostponementStatus;
  /** clubId → acknowledgement of an admin-final ruling. */
  acknowledgements?: Record<string, { at: string; byUser: string }>;
  requestedAt: string;
  requestedBy: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolvedVia?: 'portal' | 'admin';
  declineReason?: string;
  expiresAt?: number;
  version: number;
}

/**
 * MIRRORS the API's `VeteransCandidate` — one finder result row (GET
 * /clubs/:id/veterans-candidates). Everything a requesting club may see about a tenant-wide
 * player; NEVER the natural key / ID number / dob / contact — `candidateId` (an HMAC handle) is
 * the only identifier that leaves the API.
 */
export interface VeteransCandidate {
  candidateId: string;
  playerName: string;
  primaryClubId: string;
  primaryClubName: string;
}

export type ClearanceStatus = 'pending' | 'approved' | 'admin-override' | 'rejected';

/**
 * What a reject did to the player's registration — set on reject, cleared on reopen. Drives the
 * admin toast and the club-portal card copy. Mirrors the API's RejectOutcome:
 *   source-reactivated  — the move is cancelled; the player is (or returns to) active at the source.
 *   moved-to-source     — the registration (details + ID doc) is moved to the source club.
 *   stays-at-destination — the source is not on the system, so the player stays at the destination.
 *   not-registered      — auto-rejected outside a transfer window; the registration was never
 *                         completed, so the player remains unregistered / at their current club.
 */
export type RejectOutcome =
  | 'source-reactivated'
  | 'moved-to-source'
  | 'stays-at-destination'
  | 'not-registered';

/** An inter-club transfer/clearance request. */
export interface PlayerClearance {
  id: string;
  playerNaturalKey: string;
  playerName: string;
  idNumber?: string;
  team?: string;
  fromClubId: string;
  toClubId: string;
  fromClubName: string;
  toClubName: string;
  requestedAt: string;
  requestedBy?: string;
  note?: string;
  /** 'registration' ⇒ opened by the public registration page; absent ⇒ rep-initiated request. */
  origin?: 'registration' | 'request';
  /**
   * True ⇔ the source is a directory (off-system) club. Drives the "Not on
   * system" pill and the Reallocate action in the admin clearances view.
   */
  fromClubDirectory?: boolean;
  feesCleared: boolean;
  misconductCleared: boolean;
  status: ClearanceStatus;
  clubApprovedAt?: string | null;
  adminOverrideAt?: string | null;
  rejectedAt?: string | null;
  rejectedBy?: string;
  rejectReason?: string;
  /** How the reject resolved (see RejectOutcome). Public; set on reject, cleared on reopen. */
  rejectOutcome?: RejectOutcome;
  /** Set when a rejected clearance was reopened (rejected → pending); cleared again on re-reject. */
  reopenedAt?: string;
  reopenedBy?: string;
  /**
   * Free text on an override: why the union issued the clearance on the clubs' behalf. Written
   * only on an ADMIN override, but SHOWN TO BOTH CLUBS — it rides the mirror as well as the
   * canonical, exactly like rejectReason. Load-bearing when override is used to DISPOSE of a
   * clearance that should never have existed (junk registration, or a player who named a club
   * they never played for) — reject is refused for sourceless clearances and deletion is
   * blocked while pending, so override is the only exit, and without this the resolved record
   * reads as a genuine approved transfer.
   */
  overrideReason?: string;
  /** Email of the union admin who overrode, mirroring rejectedBy. Admin overrides only. */
  overriddenBy?: string;
  /** Email of the source-club official who approved (ECTA approval identity). Club approvals only. */
  clubApprovedBy?: string;
  /** Present once a transfer certificate has been issued for this clearance. */
  certificateMeta?: ClearanceCertificateMeta;
  /**
   * An admin override declined a certificate (a disposal, not a transfer) — none will ever be
   * issued, and the view-url route 409s. Admin overrides only.
   */
  certificateDeclined?: boolean;
  version: number;
}

/**
 * A destination club's view of a clearance it is waiting on (`outbound` of
 * `GET /clubs/:id/clearances`, rep callers). Until the source club or the union office accepts,
 * it carries none of the source roster's details (security plan Task 2.2): no ID number or team;
 * no name for a rep-initiated request (`idNumberTail` instead); no source club for a
 * registration-origin one. `redacted` marks a row cut down this way. Accepted rows are whole.
 */
/**
 * A clearance in a club's `outbound` list (it is the destination). Until the source club accepts,
 * the API sends an allowlisted view (`redacted: true`): the request, the destination, dates,
 * status, origin and reject outcome, plus the typed name (registration-origin) or the chosen source
 * club and the ID's last four digits (rep-initiated). Notes and reasons arrive once accepted.
 */
export type OutboundClearance = Partial<PlayerClearance> &
  Pick<
    PlayerClearance,
    'id' | 'playerNaturalKey' | 'toClubId' | 'toClubName' | 'requestedAt' | 'status'
  > & {
    redacted?: true;
    idNumberTail?: string;
  };

export interface ClearanceCertificateMeta {
  serial: string;
  objectKey: string;
  contentType: string;
  generatedAt: string;
  template: ClearanceCertTemplate;
  revokedAt?: string;
  /** Issued with the historical-records approval copy (backfill --include-imported). */
  historical?: boolean;
}

/** GET /admin/users — one tenant user with their role, club scope and sign-in status. */
export interface TenantUser {
  sub: string;
  email: string;
  role: 'admin' | 'rep';
  clubIds: string[];
  invitedAt?: string;
  status: 'active' | 'pending';
}

/** The tenant-wide club self-registration link token (the copy route only). */
export interface ClubSignupLink {
  token: string;
  createdAt: string;
  /** When the link stops working (30 days after it was made). */
  expiresAt?: string;
}

/** GET /admin/club-signups: one signup waiting for the office to approve or reject it. */
export interface PendingClubSignup {
  clubId: string;
  clubName: string;
  district: string;
  repName: string;
  repEmail: string;
  repCell: string;
  submittedAt: string;
  /** The rep has signed in once with the emailed code (Approve needs this). */
  emailConfirmed: boolean;
  status: 'pending' | 'approved';
}

/** Whether the club signup link is active, since when and until when (GET /admin/club-signup-link). */
export interface ClubSignupLinkState {
  createdAt: string;
  /** When the link stops working (derived for a link made before link expiry). */
  expiresAt?: string;
}

/** GET /club-signup — the tenant a signup token opens. */
export interface ClubSignupInfo {
  tenant: string;
  orgName: string;
  districts: string[];
}

/**
 * POST /club-signup — 202 { clubId, clubName, email, status: 'pending' }; a 200 replay
 * { clubId, replayed, status } ('active' when the club already exists).
 */
export interface ClubSignupResult {
  clubId: string;
  clubName?: string;
  email?: string;
  replayed?: boolean;
  status?: 'pending' | 'active';
}

/** GET /verify/:serial — public certificate check. Revoked certificates are status-only. */
export type CertificateVerifyResult =
  | {
      serial: string;
      status: 'valid';
      issuedAt: string;
      playerName: string;
      idNumberMasked: string;
      fromClubName: string;
      toClubName: string;
      effectiveDate: string;
      orgName: string;
      tenantBranding: { name: string; logoUrl: string; colors: Record<string, string> };
      signedPayload: string;
      /** Null when the signing key was unavailable (KMS fail-soft) — the registry answer stands. */
      publicKeyPem: string | null;
      /** Signing key id (the JWS header `kid`). */
      kid?: string;
      /** Hex SHA-256 of the issued PDF bytes — lets the holder check a digital copy. */
      sha256: string;
    }
  | { serial: string; status: 'revoked'; issuedAt: string; revokedAt: string };

/**
 * A clearance as GET /admin/clearances returns it — the stored row plus two derived fields.
 * Deliberately NOT on PlayerClearance: every writer spreads a whole clearance, so a derived
 * field on the persisted type is one pass-through away from being stored.
 *
 * `predictedRejectCase` predicts which reject case applies, computed server-side from the SAME
 * detection the reject itself uses (the actual roster state), so the console never has to infer
 * it from a boolean. Present only on PENDING clearances. ABSENT means the API could not work it
 * out (older API, the derivation failed, or that pair could not be read) and must be treated as
 * its own state — the console fails closed and DISABLES Reject when it is, because a reject may
 * create or replace a row at another club and the admin must see the right consequence first.
 *
 * `sourceRostered` is retained (informational, pending only) — it still drives the Reallocate
 * offer; it no longer drives Reject enablement.
 *
 * NOTE this copy is DOCUMENTATION ONLY for now. The compiler enforcement it describes is real
 * on the API side (packages/api/src/types.ts); here AdminClearances' props are untyped and
 * tsconfig.app.json still has noImplicitAny off, so nothing checks it until the strict ratchet
 * lands. Do not read it as a guarantee on this side of the wire.
 */
export type AdminClearanceView = PlayerClearance & {
  sourceRostered?: boolean;
  predictedRejectCase?: 'A' | 'B' | 'B-placeholder' | 'B-active' | 'C' | 'D';
};

export type RegistrationReviewKind = 'off-system-alert' | 'cross-club-hold';
export type RegistrationReviewStatus = 'open' | 'resolved';
export type RegistrationReviewResolution = 'acknowledged' | 'accepted' | 'declined';

/**
 * A self-registration needing a human look. `off-system-alert` = admin-only FYI that a
 * player named an off-system previous club (row already active). `cross-club-hold` = a
 * registration that chose a different club than the link, parked (no row yet) for the
 * destination chair to accept/decline. Mirror of the backend type.
 */
export interface RegistrationReview {
  id: string;
  kind: RegistrationReviewKind;
  playerNaturalKey: string;
  playerName: string;
  idNumber?: string;
  destClubId: string;
  destClubName: string;
  linkClubId: string;
  linkClubName: string;
  typedPreviousClub?: string;
  previousClubName?: string;
  /** Present only on open cross-club holds (self-asserted; the chair needs it to decide). */
  pendingPlayer?: PlayerRegistration;
  pendingLastClubId?: string;
  createdAt: string;
  status: RegistrationReviewStatus;
  resolution?: RegistrationReviewResolution;
  resolvedAt?: string;
  resolvedBy?: string;
  version: number;
}

// ── Self-serve onboarding suite (ADR 0010, /platform/tenants/:slug/*) ──
// Backend routes land alongside the frontend wizards (a later wave); these shapes
// ARE the contract, taken verbatim from the plan's wire-shape sections.

// ── Roster intake (1.1) ──

/** POST /platform/tenants/:slug/roster-intake/parse body — one club per call, the UI
 *  fans out with bounded concurrency. Both fields are PARSE inputs, per-club: an
 *  exception carries no identity, so re-parsing (not client-side promotion) is how a
 *  flipped `allowMissingId` or an edited `ageGroupMap` entry takes effect. */
export interface RosterIntakeParseRequest {
  clubId: string;
  allowMissingId?: boolean;
  ageGroupMap?: Record<string, string>;
}

/** One committable draft row — no identity fields beyond what a historical register
 *  structurally has (see the DECISION note on the commit shape below). */
export interface RosterDraftRow {
  rowNumber: number;
  firstName: string;
  lastName: string;
  dob: string;
  idNumber?: string;
  missingId: boolean;
  gender?: string;
  race?: string;
  team?: string;
}

/** An unparseable/rejected row. Carries NO identity (never a name/id) — flipping
 *  `allowMissingId` or remapping an age band re-parses the club instead of promoting
 *  an exception row client-side. `reason` is a stable machine key, not display prose —
 *  mirrors RosterException['reason'] in packages/api/src/roster-parse.ts exactly (that
 *  module is the only place these values are ever produced). */
export interface RosterIntakeException {
  rowNumber: number;
  sheet: string;
  reason:
    | 'bad-id'
    | 'no-usable-identity'
    | 'bad-id-checksum'
    | 'unmapped-age-group'
    | 'missing-surname';
  maskedId?: string;
}

export interface RosterSheetParseResult {
  name: string;
  skipped: boolean;
  hasIdColumn: boolean;
  totalDataRows: number;
  rows: RosterDraftRow[];
  exceptions: RosterIntakeException[];
  unknownGenderRaw: string[];
  unknownRaceRaw: string[];
}

/** One distinct raw age-band string found in the workbook, and the league key it
 *  maps to — `null` is the junior-confirm table's attention-flagged row (a band
 *  `ageGroupToLeagueKey` doesn't know, which would otherwise commit team-less). */
export interface AgeGroupRaw {
  raw: string;
  leagueKey: string | null;
}

/** `parseable:false` covers a PDF/scan or any non-workbook contentType — a designed
 *  200, never an error the wizard has to special-case as a failure. */
export type RosterIntakeParseResponse =
  | {
      parseable: true;
      sheets: RosterSheetParseResult[];
      dobOnlyCount: number;
      juniorLeagueKeys: string[];
      ageGroupRaws: AgeGroupRaw[];
    }
  | { parseable: false; reason: string };

export const ROSTER_INTAKE_MAX_ITEMS = 500;

/** One flat commit row (server groups by clubId). Deliberately the IMPORT shape —
 *  no cell/nationality/district/guardian, which historical registers structurally
 *  lack — plus explicit status/version so these rows read identically to portal
 *  registrations for later edits/clearances. Client-supplied identity is
 *  authoritative for the review table; the server still recomputes the natural key
 *  and re-validates the checksum/dob pairing rather than trusting it blindly. */
export interface RosterIntakeCommitItem {
  clubId: string;
  rowNumber: number;
  firstName: string;
  lastName: string;
  dob: string;
  idNumber?: string;
  gender?: string;
  race?: string;
  team?: string;
}

export interface RosterIntakeCommitRequest {
  items: RosterIntakeCommitItem[];
}

/** A cross-club duplicate the commit excluded rather than failing outright — either
 *  another row in THIS batch (in-batch, via the shared duplicate detector) or an
 *  already-registered player elsewhere (`alreadyRegisteredAt` present). */
export interface RosterIntakeCrossClubConflict {
  rowNumber: number;
  clubId: string;
  playerNaturalKey: string;
  claimedBy: string;
  alreadyRegisteredAt?: string;
}

export interface RosterIntakeCommitResponse {
  batchId: string;
  created: number;
  /** Idempotent re-commit of an already-created row (ConditionalCheckFailed) —
   *  counted, never an error. */
  alreadyPresent: number;
  crossClubConflicts: RosterIntakeCrossClubConflict[];
  /** Authoritative post-write count per touched club (one `reconcilePlayerCount`
   *  per club, not per row). */
  playerCount: Record<string, number>;
}

// ── Structure intake (1.2) ──

/** POST /platform/tenants/:slug/structure-intake/parse body — base64 JSON, no S3
 *  round-trip (workbooks are small: 30–500KB, capped at 2MB base64-string length
 *  before decoding). */
export interface StructureIntakeParseRequest {
  filename: string;
  dataBase64: string;
}

export interface StructureSectionRow {
  raw: string;
  venue?: string;
}

/** One header-shaped block of rows from one sheet. NO league mapping, NO club
 *  resolution — both are operator UI choices made client-side (`matchClub` in
 *  intake-match.ts; league picks happen in the sections screen). */
export interface StructureSection {
  sheet: string;
  header: string;
  rows: StructureSectionRow[];
}

export interface StructureIntakeParseResponse {
  sections: StructureSection[];
  sheetsScanned: number;
  sheetsWithSections: number;
}

export const STRUCTURE_MAX_WORKBOOK_BYTES = 2 * 1024 * 1024;
export const STRUCTURE_COMMIT_MAX_CLUBS = 100;

export interface StructureClubTeamPlanRow {
  name: string;
  venue?: string;
}

/** A club's team plan for commit. Team ids are NOT sent — the server mints the
 *  `tm_${clubId}_${key}_${n}` ids so that convention stays enforceable in one place. */
export interface StructureClubPlan {
  leagues: string[];
  leagueTeams: Record<string, number>;
  teamRosters: Record<string, StructureClubTeamPlanRow[]>;
  firstTeamVenue?: string;
}

/** `overwrite` must be explicit `true` to replace an existing plan wholesale (the
 *  operator-confirmed mirror of the CLI's manifest-ownership rule) — omitted/false
 *  against a club with an existing plan comes back as a per-club 409, not a write. */
export interface StructureIntakeCommitClub {
  clubId: string;
  overwrite?: boolean;
  plan: StructureClubPlan;
}

/** `newLeagues` are client-side DRAFT leagues (from "Create league…" in the sections
 *  step) — nothing writes tenant config until commit; validated + appended
 *  fail-fast, before any club write. */
export interface StructureIntakeCommitRequest {
  newLeagues?: League[];
  clubs: StructureIntakeCommitClub[];
}

export interface StructureIntakeCommitClubResult {
  clubId: string;
  ok: boolean;
  error?: string;
  teams?: number;
  women?: number;
  juniors?: number;
}

export interface StructureIntakeCommitResponse {
  batchId: string;
  leaguesAppended: string[];
  clubs: StructureIntakeCommitClubResult[];
}

// ── Rep invites (1.3) ──

export interface TenantRepSummary {
  sub: string;
  email: string;
  clubIds: string[];
  invitedAt?: string;
  invitedBy?: string;
  status: 'pending' | 'active';
}

/** Included even for a club with zero reps — the coverage table's whole point is
 *  surfacing the gaps, not just what exists. */
export interface TenantRepCoverage {
  clubId: string;
  repCount: number;
}

export interface TenantRepsResponse {
  reps: TenantRepSummary[];
  coverage: TenantRepCoverage[];
}

/** POST /platform/tenants/:slug/reps body. `channels` absent/empty ⇒ link-only (no
 *  send attempted); `link` overrides the resolved tenant-canonical login URL. */
export interface InviteRepRequest {
  email: string;
  clubIds: string[];
  channels?: Channel[];
  link?: string;
}

export interface InviteRepResponse {
  sub: string;
  email: string;
  loginUrl: string;
  results?: SendResult[];
  /** Present only when the login URL fell back to the request Origin (a dormant
   *  tenant with no canonical web origin yet) instead of failing silently. */
  warning?: string;
}

/** One committee-extract candidate. `confidence` follows the extractor's scoring
 *  tiers (chair ⇒ high, vice/deputy ⇒ medium, any officer with an email ⇒ low). */
export interface CommitteeExtractCandidate {
  name: string;
  role: string;
  email?: string;
  cell?: string;
  confidence: 'high' | 'medium' | 'low';
  sheet: string;
  rowNumber: number;
}

/** `unparseable` covers a PDF/doc/image committee file — a designed 200 (the reps
 *  page's manual-form-plus-view-document path is a first-class equal, not an error
 *  state), never a failure the caller has to branch around specially. */
export type CommitteeExtractResponse =
  | { status: 'ok'; candidates: CommitteeExtractCandidate[] }
  | { status: 'unparseable'; reason: string };

/** POST /platform/tenants/:slug/clubs/:clubId/docs/:key/view-url — the operator twin
 *  of the tenant-side `getDocViewUrl` (same on-record objectKey gate), so the reps
 *  page can show a committee PDF beside the manual invite form. */
export interface PlatformDocViewUrlResponse {
  viewUrl: string;
  // The operator committee preview holds no docMeta of its own, so the route echoes the
  // stored file's contentType (+ objectKey + size) — enough for docPreviewKind to pick a
  // renderer and for the inline renderers to gate oversized files to the download path.
  contentType?: string;
  objectKey?: string;
  size?: number;
}

/* ─── Pre-match captain squad links (MIRRORS packages/api/src/squad-requests.ts views) ─── */

/** A squad request as the link page / admin console see it: never a natural key or contact. */
export interface SquadRequestView {
  id: string;
  seriesId: string;
  fixtureId: string;
  teamId: string;
  clubId: string;
  status: 'pending' | 'submitted' | 'void';
  fixtureRef: string;
  teamRef?: string;
  matchDate: string;
  side: 'home' | 'away';
  clubName: string;
  teamName: string;
  opponentName: string;
  competition: string;
  venue?: string;
  recipient: {
    kind: 'captain' | 'chair';
    name: string;
    forwardedBy?: { name: string; via: 'link' | 'portal'; at: string };
  };
  forwardCount?: number;
  /** Roster ids + names on the link page; names only in the admin console. */
  selection?: {
    players: Array<{ id?: string; name: string }>;
    guests: Array<{ name: string }>;
    captainId?: string;
    captainName?: string;
  };
  linkExpiresAt: string;
  submittedAt?: string;
  submittedVia?: 'link';
  voidedAt?: string;
  voidReason?: string;
  /** CAS token: every save sends back the value it rendered as `expectedModified`. */
  modified: string;
  deliveries?: CaptainsReportDelivery[];
  notifiedAt?: string;
  pushedAt?: string;
  pushOutcome?: {
    at: string;
    applied: boolean;
    reason?: 'stale' | 'fixture-unmapped' | 'scoring-started' | 'gave-up';
    mappedPlayers?: number;
    unmappedAsGuest?: number;
    guests?: number;
  };
  createdAt: string;
  updatedAt: string;
}

/** GET/PUT /squad-link/:token — the request plus the club roster (names + opaque ids). */
/** The public /d/<token> page payload (first name + doc + branding; never a key). */
export interface LinkedDocRequest {
  state: 'pending' | 'completed';
  firstName: string;
  docName: string;
  clubName: string;
  linkExpiresAt: string;
  maxBytes: number;
  tenantBranding: { name: string; logoUrl: string; colors: Record<string, string> };
}

/** One row of GET /admin/doc-requests (the player register's "ID doc requested" indicator). */
export interface DocRequestSummary {
  clubId: string;
  naturalKey: string;
  docKey: string;
  status: 'pending' | 'completed' | 'cancelled';
  createdAt: string;
  lastSentAt: string;
  linkExpiresAt: string;
  completedAt?: string;
}

export type DocRequestSendStatus =
  | 'sent'
  | 'failed'
  | 'skipped_minor'
  | 'skipped_no_contact'
  | 'skipped_whatsapp_unavailable'
  | 'skipped_not_found';

export interface DocRequestSendResult {
  clubId: string;
  displayName: string;
  status: DocRequestSendStatus;
}

export interface LinkedSquadRequest {
  request: SquadRequestView;
  roster: Array<{ id: string; name: string }>;
  canForward: boolean;
  forwardsRemaining: number;
  maxPlayers: number;
  tenantBranding: { name: string; logoUrl: string; colors: Record<string, string> };
}

/** PUT /squad-link/:token body. */
export interface SquadSaveBody {
  players: string[];
  guests: Array<{ name: string }>;
  captainId?: string | null;
  submit?: boolean;
  expectedModified: string;
}

/** A designated captain as served: `candidateId` is opaque (never the natural key / ID number). */
export interface TeamCaptainView {
  candidateId: string;
  name: string;
  affiliate?: true;
  setBy: string;
  setAt: string;
}

/**
 * One competition a club team currently plays in, with its designated captain. Captains are
 * per team AND competition: a club's men's, women's and veterans sides can share one teamId.
 * `scope` is the opaque competition key the PUT takes back.
 */
export interface TeamCaptainCompetition {
  scope: string;
  name: string;
  captain: TeamCaptainView | null;
}

/** GET /clubs/:id/teams/:teamId/captain */
export interface TeamCaptainResponse {
  teamId: string;
  competitions: TeamCaptainCompetition[];
}

/** PUT /clubs/:id/teams/:teamId/captain — the one competition that changed. */
export interface TeamCaptainPutResponse extends TeamCaptainCompetition {
  teamId: string;
}

/** GET /clubs/:id/teams/:teamId/captain-candidates */
export interface CaptainCandidatesResponse {
  candidates: Array<{ id: string; name: string; affiliate?: true }>;
}

/* ─── Audit trail (ADR 0023; contract: docs/api/audit.md) ─── */

/** Who made a change: a signed-in person, a public link, or nothing attributable. */
export interface AuditActor {
  kind: 'user' | 'link' | 'system';
  /** Stable key: the Cognito sub, or `link:<kind>:<recipient|request|shared>`. */
  key: string;
  sub?: string;
  /** Snapshot at the time of the change. */
  email?: string;
  /** The name the person gave for this change (a result correction's "Your name"), if any. */
  name?: string;
  role?: string;
  /** Held the platform operator membership. */
  operator?: boolean;
  /** 'console' | 'platform' | the link kind ('captains-report', 'squad', …). */
  via: string;
  recipientKind?: string;
  recipientId?: string;
}

export interface AuditRef {
  type: string;
  id: string;
}

export type AuditValue = string | number | boolean | null | AuditValue[];

/** One field change. `masked` ⇒ changed, value not stored; `scrubbed` ⇒ removed by an erasure. */
export interface AuditChange {
  field: string;
  from?: AuditValue;
  to?: AuditValue;
  masked?: true;
  ref?: AuditRef;
  fromRef?: AuditRef;
  scrubbed?: true;
}

export interface AuditMention extends AuditRef {
  label?: string;
  /** The club the record belonged to when it was named (deleting that club strips the label). */
  clubId?: string;
}

export interface AuditTargetHead {
  type: string;
  /** '' once an erasure blanked it. */
  id: string;
  label?: string;
  op: string;
  clubId?: string;
  /** The club behind each side of a `<home> v <away>` label ('' = no club record). */
  clubIds?: string[];
  changeCount: number;
  scrubbed?: true;
}

export interface AuditTruncation {
  targets?: number;
  changes?: number;
  mentions?: number;
  values?: number;
  rows?: number;
  detail?: number;
}

export type AuditOutcome = 'started' | 'ok' | 'failed';

export interface AuditEntry {
  id: string;
  at: string;
  /** Union slug, or '*' for platform actions with no union. */
  tenant: string;
  requestId?: string;
  actor: AuditActor;
  action: string;
  /** `read`: a person viewed personal information or signed in (absent on changes). */
  kind?: 'read';
  route?: { method: string; pattern: string };
  status: number;
  outcome: AuditOutcome;
  visibility: 'tenant' | 'operator';
  targets: AuditTargetHead[];
  counts?: Record<string, number>;
  truncated?: AuditTruncation;
  expiresAt: number;
}

export interface AuditDetail {
  targets: Array<{ type: string; id: string; changes: AuditChange[] }>;
  mentions: AuditMention[];
}

/** One page of a feed or a record's history, newest first. No `cursor` ⇒ nothing older. */
export interface AuditPage {
  items: AuditEntry[];
  cursor?: string;
}

/** GET …/audit/entry/:at/:id */
export interface AuditEntryWithDetail {
  entry: AuditEntry;
  detail: AuditDetail | null;
}
